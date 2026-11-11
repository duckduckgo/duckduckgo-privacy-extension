/**
 * Surrogate script redirects for the embedded extension, as declarativeNetRequest
 * dynamic rules.
 *
 * The native app's content blocker doesn't block tracker rules that have a
 * surrogate script. Instead, this component redirects those requests to the
 * surrogate scripts bundled with the extension. The rules are generated with
 * ddg2dnr from the surrogate subset of the native app's tracker data set (TDS),
 * so that both use the same TDS version.
 */
import browser from 'webextension-polyfill';
import { generateTdsRuleset } from '@duckduckgo/ddg2dnr/lib/tds';
import { generateDNRRule } from '@duckduckgo/ddg2dnr/lib/utils';

/** Name of the getResourceIfNew resource with the surrogate subset of the native TDS. */
const RESOURCE_NAME = 'surrogateTds';
/** Records the TDS version the current rules were generated from. */
const ETAG_RULE_ID = 1;
const FIRST_RULE_ID = ETAG_RULE_ID + 1;
const ETAG_REQUEST_DOMAIN = 'etag.invalid';
const SURROGATE_PATH_PREFIX = '/web_accessible_resources/';
const SURROGATE_LIST_PATH = '/data/surrogates.txt';
const REFRESH_ALARM_NAME = 'refreshSurrogateRules';
const REFRESH_PERIOD_MINUTES = 30;

/**
 * @param {string} version
 * @returns {chrome.declarativeNetRequest.Rule}
 */
function generateEtagRule(version) {
    return generateDNRRule({
        id: ETAG_RULE_ID,
        priority: 1,
        actionType: 'allow',
        urlFilter: version,
        requestDomains: [ETAG_REQUEST_DOMAIN],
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
     *  log?: (message: string) => void;
     * }} options
     */
    constructor({ nativeMessaging, log = () => {} }) {
        this.nativeMessaging = nativeMessaging;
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
     * The TDS version the current dynamic rules were generated from, if any.
     * @returns {Promise<string>}
     */
    async getInstalledVersion() {
        const rules = await chrome.declarativeNetRequest.getDynamicRules();
        const etagRule = rules.find((rule) => rule.id === ETAG_RULE_ID);
        return etagRule?.condition.urlFilter || 'unknown';
    }

    /**
     * Fetches the surrogate tracker data from the native app if it changed, and
     * replaces the dynamic rules with ones generated from it.
     * @returns {Promise<void>}
     */
    refresh() {
        this._lock = this._lock.then(() => this._refresh()).catch((e) => this.log(`surrogate rules: refresh failed: ${e}`));
        return this._lock;
    }

    async _refresh() {
        const installedVersion = await this.getInstalledVersion();
        const result = await this.nativeMessaging.request('getResourceIfNew', { name: RESOURCE_NAME, version: installedVersion });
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

        const existingRules = await chrome.declarativeNetRequest.getDynamicRules();
        await chrome.declarativeNetRequest.updateDynamicRules({
            removeRuleIds: existingRules.map((rule) => rule.id),
            addRules: [generateEtagRule(result.version), ...ruleset],
        });
        this.log(`surrogate rules: installed ${ruleset.length} rules for TDS ${result.version} (was ${installedVersion})`);
    }
}
