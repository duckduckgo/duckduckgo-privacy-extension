/**
 * Surrogate script redirects for the embedded extension, as declarativeNetRequest
 * dynamic rules.
 *
 * The native app's content blocker doesn't block tracker rules that have a
 * surrogate script. Instead, this component redirects those requests to the
 * surrogate scripts bundled with the extension. The rules are generated with
 * ddg2dnr from the surrogate subset of the native app's tracker data set (TDS),
 * so that both use the same TDS version.
 *
 * Tracker Allowlist entries from the privacy configuration for those trackers
 * become allow rules, which take priority over the redirects, so that
 * allowlisted surrogate scripts load as normal (as the native content blocker
 * doesn't block them either).
 */
import browser from 'webextension-polyfill';
import { generateTdsRuleset } from '@duckduckgo/ddg2dnr/lib/tds';
import { generateTrackerAllowlistRules } from '@duckduckgo/ddg2dnr/lib/trackerAllowlist';
import { generateDNRRule, getTrackerEntryDomain } from '@duckduckgo/ddg2dnr/lib/utils';

/** Name of the getResourceIfNew resource with the surrogate subset of the native TDS. */
const RESOURCE_NAME = 'surrogateTds';
/** Records the TDS and config versions the current rules were generated from. */
const ETAG_RULE_ID = 1;
const ETAG_SEPARATOR = '::';
const UNKNOWN_VERSION = 'unknown';
/** Config version used when no privacy configuration is available. */
const NO_CONFIG_VERSION = 'none';
const FIRST_RULE_ID = ETAG_RULE_ID + 1;
const ETAG_REQUEST_DOMAIN = 'etag.invalid';
const SURROGATE_PATH_PREFIX = '/web_accessible_resources/';
const SURROGATE_LIST_PATH = '/data/surrogates.txt';
const REFRESH_ALARM_NAME = 'refreshSurrogateRules';
const REFRESH_PERIOD_MINUTES = 30;

/**
 * @typedef {{ tds: string, config: string }} InstalledVersions
 * @typedef {import('@duckduckgo/ddg2dnr/lib/utils').PrivacyConfiguration} PrivacyConfiguration
 */

/**
 * @param {InstalledVersions} versions
 * @returns {chrome.declarativeNetRequest.Rule}
 */
function generateEtagRule({ tds, config }) {
    return generateDNRRule({
        id: ETAG_RULE_ID,
        priority: 1,
        actionType: 'allow',
        urlFilter: `${tds}${ETAG_SEPARATOR}${config}`,
        requestDomains: [ETAG_REQUEST_DOMAIN],
    });
}

/**
 * Tracker Allowlist rules for the trackers in the given (surrogate-only) TDS.
 * Entries for other trackers can't affect a surrogate redirect, so are left out.
 *
 * The native content blocker applies the allowlist entries regardless of the
 * feature's state, so the state is not checked here either.
 * @param {PrivacyConfiguration | null} config
 *   The privacy configuration.
 * @param {{ trackers: Record<string, object> }} tds
 *   The surrogate subset of the TDS.
 * @returns {Omit<chrome.declarativeNetRequest.Rule, 'id'>[]}
 */
export function generateSurrogateAllowlistRules(config, tds) {
    const trackerAllowlist = config?.features?.trackerAllowlist;
    const allowlistedTrackers = trackerAllowlist?.settings?.allowlistedTrackers;
    if (!allowlistedTrackers) {
        return [];
    }

    const surrogateAllowlistedTrackers = Object.fromEntries(
        Object.entries(allowlistedTrackers).filter(([domain]) => getTrackerEntryDomain(tds.trackers, domain)),
    );
    // Cast: the config schema's `features` type doesn't accept a spread of itself.
    const allowlistConfig = /** @type {PrivacyConfiguration} */ ({
        ...config,
        features: {
            trackerAllowlist: {
                ...trackerAllowlist,
                state: 'enabled',
                settings: { ...trackerAllowlist.settings, allowlistedTrackers: surrogateAllowlistedTrackers },
            },
        },
    });
    return Array.from(generateTrackerAllowlistRules(allowlistConfig), ({ rule }) => rule);
}

/**
 * Filenames of the surrogate scripts bundled with the extension, read from the
 * build's surrogate list (lines of the form `domain.com/<file> application/javascript`).
 * @returns {Promise<Set<string>>}
 */
async function loadSupportedSurrogates() {
    const response = await fetch(browser.runtime.getURL(SURROGATE_LIST_PATH));
    const list = await response.text();
    const names = new Set();
    for (const line of list.split('\n')) {
        const match = /^domain\.com\/(\S+)\s/.exec(line);
        if (match) {
            names.add(match[1]);
        }
    }
    return names;
}

/**
 * Uses the browser's isRegexSupported where available. Otherwise, regular
 * expression rules are assumed to be supported.
 * @param {chrome.declarativeNetRequest.RegexOptions} options
 * @returns {Promise<chrome.declarativeNetRequest.IsRegexSupportedResult>}
 */
async function isRegexSupported(options) {
    if (typeof chrome.declarativeNetRequest.isRegexSupported === 'function') {
        return chrome.declarativeNetRequest.isRegexSupported(options);
    }
    return { isSupported: true };
}

export default class EmbeddedSurrogateRules {
    /**
     * @param {{
     *  nativeMessaging: import('./native-messaging').NativeMessagingInterface;
     *  getConfig?: () => Promise<PrivacyConfiguration | null>;
     *  log?: (message: string) => void;
     * }} options
     */
    constructor({ nativeMessaging, getConfig = async () => null, log = () => {} }) {
        this.nativeMessaging = nativeMessaging;
        this.getConfig = getConfig;
        this.log = log;
        /** @type {Promise<Set<string>> | null} */
        this._supportedSurrogates = null;
        // Serialises refreshes, so that rule updates never interleave.
        this._lock = Promise.resolve();

        browser.alarms.onAlarm.addListener((alarm) => {
            if (alarm.name === REFRESH_ALARM_NAME) {
                this.refresh();
            }
        });
        browser.alarms.create(REFRESH_ALARM_NAME, { periodInMinutes: REFRESH_PERIOD_MINUTES });
        this.ready = this.refresh();
    }

    /**
     * The TDS and config versions the current dynamic rules were generated from.
     * @returns {Promise<InstalledVersions>}
     */
    async getInstalledVersions() {
        const rules = await chrome.declarativeNetRequest.getDynamicRules();
        const etag = rules.find((rule) => rule.id === ETAG_RULE_ID)?.condition.urlFilter;
        const [tds, config] = etag?.split(ETAG_SEPARATOR) || [];
        return { tds: tds || UNKNOWN_VERSION, config: config || UNKNOWN_VERSION };
    }

    /**
     * Fetches the surrogate tracker data and the privacy configuration, and if
     * either changed, replaces the dynamic rules with ones generated from them.
     * @returns {Promise<void>}
     */
    refresh() {
        this._lock = this._lock.then(() => this._refresh()).catch((e) => this.log(`surrogate rules: refresh failed: ${e}`));
        return this._lock;
    }

    async _refresh() {
        const installed = await this.getInstalledVersions();

        /** @type {PrivacyConfiguration | null} */
        let config = null;
        try {
            config = await this.getConfig();
        } catch (e) {
            // Better to keep redirecting surrogates without the allowlist, than not at all.
            this.log(`surrogate rules: no privacy config, tracker allowlist not applied: ${e}`);
        }
        const configVersion = config ? `${config.version}` : NO_CONFIG_VERSION;
        const configChanged = configVersion !== installed.config;

        // The TDS isn't kept by the extension, so it is requested again if only the config changed.
        const result = await this.nativeMessaging.request('getResourceIfNew', {
            name: RESOURCE_NAME,
            version: configChanged ? UNKNOWN_VERSION : installed.tds,
        });
        if (!result?.updated) {
            return;
        }

        if (!this._supportedSurrogates) {
            this._supportedSurrogates = loadSupportedSurrogates();
        }
        const supportedSurrogates = await this._supportedSurrogates;

        const { ruleset } = await generateTdsRuleset(
            result.data,
            supportedSurrogates,
            SURROGATE_PATH_PREFIX,
            isRegexSupported,
            FIRST_RULE_ID,
            { surrogatesOnly: true },
        );

        const allowlistRules = generateSurrogateAllowlistRules(config, result.data).map((rule, i) => ({
            ...rule,
            id: FIRST_RULE_ID + ruleset.length + i,
        }));

        const versions = { tds: result.version, config: configVersion };
        const existingRules = await chrome.declarativeNetRequest.getDynamicRules();
        await chrome.declarativeNetRequest.updateDynamicRules({
            removeRuleIds: existingRules.map((rule) => rule.id),
            addRules: [generateEtagRule(versions), ...ruleset, ...allowlistRules],
        });
        this.log(
            `surrogate rules: installed ${ruleset.length} surrogate and ${allowlistRules.length} allowlist rules ` +
                `for TDS ${versions.tds}, config ${versions.config} (was ${installed.tds}, ${installed.config})`,
        );
    }
}
