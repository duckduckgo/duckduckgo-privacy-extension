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
 * doesn't block them either). On sites on the user's allowlist, an
 * allowAllRequests rule stops all redirects, as the native content blocker
 * blocks nothing there.
 *
 * The rules are only installed while the native app has handed surrogates to
 * the extension (see SurrogateRedirectionSetting). Otherwise, all of them are
 * removed.
 */
import browser from 'webextension-polyfill';
import { generateTdsRuleset } from '@duckduckgo/ddg2dnr/lib/tds';
import { generateTrackerAllowlistRules } from '@duckduckgo/ddg2dnr/lib/trackerAllowlist';
import { generateDNRRule, getTrackerEntryDomain } from '@duckduckgo/ddg2dnr/lib/utils';
import { USER_ALLOWLISTED_PRIORITY } from '@duckduckgo/ddg2dnr/lib/rulePriorities';
import { USER_ALLOWLIST_RULE_ID } from '../dnr-utils';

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
/** A lower case, ASCII (punycode) hostname, as DNR requestDomains need. */
const VALID_HOSTNAME = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;

/**
 * @typedef {{ tds: string, config: string }} InstalledVersions
 * @typedef {import('@duckduckgo/ddg2dnr/lib/utils').PrivacyConfiguration} PrivacyConfiguration
 * @typedef {Pick<import('./surrogate-redirection-setting').SurrogateRedirectionSetting, 'enabled' | 'ready' | 'onChange'>} RedirectionSetting
 * @typedef {Pick<import('./user-allowlist-sync').UserAllowlistSync, 'domains' | 'onChange'>} UserAllowlist
 */

/** For callers that don't follow the native setting: redirection is always on. */
const ALWAYS_ENABLED = { enabled: true, ready: Promise.resolve(), onChange() {} };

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
 * The rule that stops surrogate redirects on the sites the user has turned
 * protections off for, or null if there are none.
 * @param {string[]} domains
 * @returns {chrome.declarativeNetRequest.Rule | null}
 */
export function generateUserAllowlistRule(domains) {
    const requestDomains = new Set();
    for (const domain of domains) {
        // Native's list is checked: an invalid domain would make the whole rule update fail.
        try {
            const hostname = new URL(`https://${domain}`).hostname;
            if (VALID_HOSTNAME.test(hostname)) {
                requestDomains.add(hostname);
            }
        } catch (e) {}
    }
    if (requestDomains.size === 0) {
        return null;
    }
    return generateDNRRule({
        id: USER_ALLOWLIST_RULE_ID,
        priority: USER_ALLOWLISTED_PRIORITY,
        actionType: 'allowAllRequests',
        resourceTypes: ['main_frame'],
        requestDomains: [...requestDomains],
    });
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
     *  redirectionSetting?: RedirectionSetting;
     *  userAllowlist?: UserAllowlist | null;
     *  log?: (message: string) => void;
     * }} options
     */
    constructor({
        nativeMessaging,
        getConfig = async () => null,
        redirectionSetting = ALWAYS_ENABLED,
        userAllowlist = null,
        log = () => {},
    }) {
        this.nativeMessaging = nativeMessaging;
        this.getConfig = getConfig;
        this.redirectionSetting = redirectionSetting;
        this.userAllowlist = userAllowlist;
        this.log = log;
        /** @type {Promise<Set<string>> | null} */
        this._supportedSurrogates = null;
        // Serialises rule updates, so that they never interleave.
        /** @type {Promise<void>} */
        this._lock = Promise.resolve();

        browser.alarms.onAlarm.addListener((alarm) => {
            if (alarm.name === REFRESH_ALARM_NAME) {
                this.refresh();
            }
        });
        browser.alarms.create(REFRESH_ALARM_NAME, { periodInMinutes: REFRESH_PERIOD_MINUTES });
        redirectionSetting.onChange(() => this.refresh());
        userAllowlist?.onChange(() => this.updateUserAllowlistRule());
        // Until the setting is known, the installed rules are left as they are. A refresh that finds nothing new
        // leaves the user allowlist rule alone, so it is brought up to date separately.
        this.ready = redirectionSetting.ready.then(() => this.refresh()).then(() => this.updateUserAllowlistRule());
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
        return this._enqueue('refresh', () => this._refresh());
    }

    /**
     * Updates only the user allowlist rule, when surrogate rules are installed.
     * @returns {Promise<void>}
     */
    updateUserAllowlistRule() {
        return this._enqueue('user allowlist update', async () => {
            const rules = await chrome.declarativeNetRequest.getDynamicRules();
            if (!this.redirectionSetting.enabled || !rules.some((rule) => rule.id === ETAG_RULE_ID)) {
                return;
            }
            const rule = this._userAllowlistRule();
            await chrome.declarativeNetRequest.updateDynamicRules({
                removeRuleIds: [USER_ALLOWLIST_RULE_ID],
                addRules: rule ? [rule] : [],
            });
            this.log(`surrogate rules: user allowlist rule updated (${rule?.condition.requestDomains?.length ?? 0} domains)`);
        });
    }

    /**
     * Runs `task` after the ones queued before it, so that rule updates never interleave.
     * @param {string} name
     * @param {() => Promise<void>} task
     * @returns {Promise<void>}
     */
    _enqueue(name, task) {
        this._lock = this._lock.then(task).catch((e) => this.log(`surrogate rules: ${name} failed: ${e}`));
        return this._lock;
    }

    /** @returns {chrome.declarativeNetRequest.Rule | null} */
    _userAllowlistRule() {
        return generateUserAllowlistRule(this.userAllowlist?.domains ?? []);
    }

    async _removeAllRules() {
        const existingRules = await chrome.declarativeNetRequest.getDynamicRules();
        if (existingRules.length === 0) {
            return;
        }
        await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: existingRules.map((rule) => rule.id), addRules: [] });
        this.log(`surrogate rules: removed ${existingRules.length} rules, as surrogate redirection is disabled`);
    }

    async _refresh() {
        if (!this.redirectionSetting.enabled) {
            await this._removeAllRules();
            return;
        }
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

        if (FIRST_RULE_ID + ruleset.length + allowlistRules.length > USER_ALLOWLIST_RULE_ID) {
            throw new Error(`too many rules (${ruleset.length + allowlistRules.length})`);
        }
        const userAllowlistRule = this._userAllowlistRule();

        const versions = { tds: result.version, config: configVersion };
        const existingRules = await chrome.declarativeNetRequest.getDynamicRules();
        await chrome.declarativeNetRequest.updateDynamicRules({
            removeRuleIds: existingRules.map((rule) => rule.id),
            addRules: [generateEtagRule(versions), ...ruleset, ...allowlistRules, ...(userAllowlistRule ? [userAllowlistRule] : [])],
        });
        this.log(
            `surrogate rules: installed ${ruleset.length} surrogate and ${allowlistRules.length} allowlist rules, ` +
                `${userAllowlistRule ? 'with' : 'without'} a user allowlist rule, ` +
                `for TDS ${versions.tds}, config ${versions.config} (was ${installed.tds}, ${installed.config})`,
        );
    }
}
