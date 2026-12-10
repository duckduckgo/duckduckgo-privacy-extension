import browser from 'webextension-polyfill';
import { getExtensionVersion, getFromSessionStorage, setToSessionStorage } from './wrapper';
import tdsStorage from './storage/tds';
import settings from './settings';
import { parse as tldtsParse } from 'tldts';
import parseUserAgentString from '../shared-utils/parse-user-agent-string';
import sha1 from '../shared-utils/sha1';
const browserInfo = parseUserAgentString();

/**
 * @typedef {import('@duckduckgo/privacy-configuration/schema/config.ts').CurrentGenericConfig} Config
 */

/**
 * Produce a random float, matches the output of Math.random() but much more cryptographically psudo-random.
 * @returns {number}
 */
function getRandomFloat() {
    return crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;
}

export async function getSessionKey() {
    let sessionKey = await getFromSessionStorage('sessionKey');
    if (!sessionKey) {
        sessionKey = await resetSessionKey();
    }
    return sessionKey;
}

export async function resetSessionKey() {
    const sessionKey = sha1(getRandomFloat().toString());
    await setToSessionStorage('sessionKey', sessionKey);
    return sessionKey;
}

export async function sendTabMessage(id, message, details) {
    try {
        await browser.tabs.sendMessage(id, message, details);
    } catch {
        // Ignore errors
    }
}

export async function sendAllTabsMessage(message, details) {
    try {
        for (const { id: tabId } of await browser.tabs.query({})) {
            sendTabMessage(tabId, message, details);
        }
    } catch {
        // Ignore errors
    }
}

/**
 * @param {string} urlString
 * @returns {string | null} etld plus one of the URL
 */
export function getBaseDomain(urlString) {
    const parsedUrl = tldtsParse(urlString, { allowPrivateDomains: true });
    if (parsedUrl.hostname === 'localhost' || parsedUrl.hostname?.endsWith('.localhost') || isCanonicalIpHost(parsedUrl)) {
        return parsedUrl.hostname;
    }
    return parsedUrl.domain;
}

/**
 * tldts (since 7.6) reads hosts as browsers do, so a bare number such as `1234`
 * or a shorthand such as `127.1` counts as an IPv4 address. Only treat a host as
 * an IP address when it is written out in full (dotted-quad IPv4 or IPv6), so
 * that strings like `1234` are not taken as a base domain.
 * @param {ReturnType<typeof tldtsParse>} parsedUrl
 * @returns {boolean}
 */
function isCanonicalIpHost(parsedUrl) {
    const hostname = parsedUrl.hostname;
    if (!parsedUrl.isIp || !hostname) {
        return false;
    }
    return hostname.includes(':') || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
}

export function extractHostFromURL(url, shouldKeepWWW) {
    if (!url) return '';

    // Tweak the URL for Firefox about:* pages to ensure that they are parsed
    // correctly. For example, 'about:example' becomes 'about://example'.
    if (url.startsWith('about:') && url[6] !== '/') {
        url = 'about://' + url.substr(6);
    }

    const urlObj = tldtsParse(url);
    let hostname = urlObj.hostname || '';

    if (!shouldKeepWWW) {
        hostname = hostname.replace(/^www\./, '');
    }

    return hostname;
}

// Removes information from a URL, such as path, user information, and optionally sub domains
// @ts-ignore
export function extractLimitedDomainFromURL(url, { keepSubdomains } = {}) {
    if (!url) return undefined;
    try {
        const parsedURL = new URL(url);
        const tld = tldtsParse(url);
        if (!parsedURL || !tld) return '';
        // tld.domain is null if this is an IP or the domain does not use a known TLD (e.g. localhost)
        // in that case use the hostname (no truncation)
        let finalURL = tld.domain || tld.hostname;
        if (keepSubdomains) {
            finalURL = tld.hostname;
        } else if (tld.subdomain && tld.subdomain.toLowerCase() === 'www') {
            // This is a special case where if a domain requires 'www' to work
            // we keep it, even if we wouldn't normally keep subdomains.
            // note that even mutliple subdomains like www.something.domain.com has
            // subdomain of www.something, and wouldn't trigger this case.
            finalURL = 'www.' + tld.domain;
        }
        const port = parsedURL.port ? `:${parsedURL.port}` : '';

        return `${parsedURL.protocol}//${finalURL}${port}/`;
    } catch (e) {
        // tried to parse invalid URL, such as an extension URL. In this case, don't modify anything
        return undefined;
    }
}

export function extractTopSubdomainFromHost(host) {
    if (typeof host !== 'string') return false;
    const rgx = /\./g;
    // @ts-ignore
    if (host.match(rgx) && host.match(rgx).length > 1) {
        return host.split('.')[0];
    }
    return false;
}

// pull off subdomains and look for parent companies
export function findParent(url) {
    const parts = extractHostFromURL(url).split('.');

    while (parts.length > 1) {
        const joinURL = parts.join('.');

        // check if tracker owner has 'ownedBy' to indicate a parent.
        if (tdsStorage.tds.trackers[joinURL]?.owner?.ownedBy) {
            return tdsStorage.tds.trackers[joinURL].owner.ownedBy;
        } else if (tdsStorage.tds.domains[joinURL]) {
            return tdsStorage.tds.domains[joinURL];
        }
        parts.shift();
    }
}

/**
 * There are situations where we want to access the parent's displayName
 * only - for instance in the NewtabTrackerStats feature.
 * @param {string} url
 * @returns {string}
 */
export function findParentDisplayName(url) {
    const parent = findParent(url);
    const entity = tdsStorage.tds.entities[parent];

    if (entity && entity.displayName) {
        return entity.displayName;
    }

    return 'unknown';
}

/**
 * Return the details of the currently focused tab, if available.
 *
 * @returns {Promise<browser.Tabs.Tab|undefined>}
 */
export async function getCurrentTab() {
    // If the current tab ID is already known, fetch the details for that tab.
    const tabId = await getFromSessionStorage('currentTabId');

    if (tabId) {
        try {
            return await browser.tabs.get(tabId);
        } catch (e) {}
    }

    // Otherwise, fetch the details for the currently focused tab.
    const tabData = await browser.tabs.query({
        active: true,
        lastFocusedWindow: true,
    });
    if (tabData.length) {
        return tabData[0];
    }
}

// Browser / Version detection
// Get correct name for fetching UI assets
export function getBrowserName() {
    if (!browserInfo || !browserInfo.browser) return;

    let browserName = browserInfo.browser.toLowerCase();
    if (browserName === 'firefox') browserName = 'moz';

    return browserName;
}

export function getOsName() {
    if (!browserInfo || !browserInfo.os) return;
    return browserInfo.os;
}

// Determine if upgradeToSecure supported (Firefox 59+)
export function getUpgradeToSecureSupport() {
    let canUpgrade = false;
    if (getBrowserName() !== 'moz') return canUpgrade;

    if (browserInfo && browserInfo.version >= 59) {
        canUpgrade = true;
    }

    return canUpgrade;
}

// return true if browser allows to handle request async
export function getAsyncBlockingSupport() {
    const browserName = getBrowserName();

    if (browserName === 'moz' && browserInfo && browserInfo.version >= 52) {
        return true;
    } else if (['edg', 'edge', 'brave', 'chrome'].includes(browserName)) {
        return false;
    }

    console.warn(`Unrecognized browser "${browserName}" - async response disallowed`);
    return false;
}

/**
 * @param {number} statusCode
 * @returns {boolean}
 */
export function isRedirect(statusCode) {
    return statusCode >= 300 && statusCode <= 399;
}

/*
 * check to see if this is a broken site reported on github
 */
export function isBroken(url) {
    if (!tdsStorage?.config.unprotectedTemporary) return;
    return brokenListIndex(url, tdsStorage?.config.unprotectedTemporary) !== -1;
}

export function removeBroken(domain, config = tdsStorage.config) {
    const index = brokenListIndex(domain, config.unprotectedTemporary);
    if (index !== -1) {
        console.log('remove', config.unprotectedTemporary.splice(index, 1));
    }
}

export function getEnabledFeaturesAboutBlank(url) {
    if (!tdsStorage.config.features) return [];
    const enabledFeatures = [];
    for (const feature in tdsStorage.config.features) {
        const featureSettings = getFeatureSettings(feature);

        if (featureSettings.aboutBlankEnabled !== 'disabled' && brokenListIndex(url, featureSettings.aboutBlankSites || []) === -1) {
            enabledFeatures.push(feature);
        }
    }
    return enabledFeatures;
}

// Enabled features per site, for the config they were computed from. Every
// request asks for its site's features, so recomputing them over the whole
// config each time keeps the background busy while pages load.
/** @type {{ config: object | null, bySite: Map<string, string[]> }} */
const enabledFeaturesCache = { config: null, bySite: new Map() };
const ENABLED_FEATURES_CACHE_SIZE = 500;

export function getEnabledFeatures(url) {
    const config = tdsStorage.config;
    if (!config.features) return [];
    if (enabledFeaturesCache.config !== config || enabledFeaturesCache.bySite.size >= ENABLED_FEATURES_CACHE_SIZE) {
        enabledFeaturesCache.config = config;
        enabledFeaturesCache.bySite.clear();
    }
    let enabledFeatures = enabledFeaturesCache.bySite.get(url);
    if (!enabledFeatures) {
        enabledFeatures = [];
        for (const feature in config.features) {
            if (isFeatureEnabled(feature, config) && brokenListIndex(url, config.features[feature].exceptions || []) === -1) {
                enabledFeatures.push(feature);
            }
        }
        enabledFeaturesCache.bySite.set(url, enabledFeatures);
    }
    return [...enabledFeatures];
}

export function brokenListIndex(url, list) {
    const parsedDomain = tldtsParse(url);
    const hostname = parsedDomain.hostname || url;

    // If root domain in temp unprotected list, return true
    return list.findIndex((brokenSiteDomain) => {
        if (brokenSiteDomain.domain) {
            return hostname === brokenSiteDomain.domain || hostname.endsWith(`.${brokenSiteDomain.domain}`);
        }
        return false;
    });
}

// We inject this into content scripts
export function getBrokenScriptLists() {
    const brokenScripts = {};
    for (const key in tdsStorage.config.features) {
        const featureSettings = getFeatureSettings(key);
        brokenScripts[key] = featureSettings.scripts?.map((obj) => obj.domain) || [];
    }
    return brokenScripts;
}

// return true if the given url is in the safelist. For checking if the current tab is in the safelist,
// tabManager.site.isProtectionEnabled() is the preferred method.
export function isSafeListed(url) {
    const hostname = extractHostFromURL(url);
    const safeList = settings.getSetting('allowlisted');
    const subdomains = hostname.split('.');
    // Check user safe list
    // TODO make the same as brokenListIndex matching
    while (subdomains.length > 1) {
        if (safeList && safeList[subdomains.join('.')]) {
            return true;
        }
        subdomains.shift();
    }

    // Check broken sites
    if (isBroken(hostname)) {
        return true;
    }

    return false;
}

export function isCookieExcluded(url) {
    const domain = new URL(url).host;
    return isDomainCookieExcluded(domain);
}

function isDomainCookieExcluded(domain) {
    const cookieSettings = getFeatureSettings('cookie');
    if (!cookieSettings || !cookieSettings.excludedCookieDomains) {
        return false;
    }

    if (cookieSettings.excludedCookieDomains.find((elem) => elem.domain === domain)) {
        return true;
    }

    const comps = domain.split('.');
    if (comps.length > 2) {
        comps.shift();
        return isDomainCookieExcluded(comps.join('.'));
    }

    return false;
}

/**
 * Tests whether the two URL's belong to the same
 * top level domain.
 */
export function isSameTopLevelDomain(url1, url2) {
    const first = getBaseDomain(url1);
    const second = getBaseDomain(url2);

    if (!first || !second) {
        return false;
    }

    return first === second;
}

export function parseVersionString(versionString) {
    return versionString.split('.').map(Number);
}

/**
 * @param {string} versionString
 * @param {string} otherVersionString
 * @returns {boolean} - true if versionString is at or above otherVersionString
 */
export function isVersionGreaterOrEqualTo(versionString, otherVersionString) {
    const versions = parseVersionString(versionString);
    const otherVersions = parseVersionString(otherVersionString);
    const maxLength = Math.max(versions.length, otherVersions.length);
    for (let i = 0; i < maxLength; i++) {
        const versionPart = versions[i] || 0;
        const otherVersionPart = otherVersions[i] || 0;
        if (versionPart > otherVersionPart) {
            return true;
        }
        if (versionPart < otherVersionPart) {
            return false;
        }
    }
    return true;
}

/**
 * @param {string} minVersionString
 * @param {string} extensionVersionString
 * @returns {boolean} - true if the extension version is at or above minVersionString
 */
export function satisfiesMinVersion(minVersionString, extensionVersionString) {
    return isVersionGreaterOrEqualTo(extensionVersionString, minVersionString);
}

/**
 * @param {string} maxVersionString
 * @param {string} extensionVersionString
 * @returns {boolean} - true if the extension version is at or below maxVersionString
 */
export function satisfiesMaxVersion(maxVersionString, extensionVersionString) {
    return isVersionGreaterOrEqualTo(maxVersionString, extensionVersionString);
}

/**
 * Checks the extension version against the minSupportedVersion and maxSupportedVersion
 * of a feature or sub-feature. Both bounds are inclusive.
 *
 * @param {{ minSupportedVersion?: string, maxSupportedVersion?: string }} featureOrSubFeature
 * @returns {boolean}
 */
export function satisfiesSupportedVersions(featureOrSubFeature) {
    const { minSupportedVersion, maxSupportedVersion } = featureOrSubFeature;
    if (!minSupportedVersion && !maxSupportedVersion) {
        return true;
    }
    const extensionVersionString = getExtensionVersion();
    if (minSupportedVersion && !satisfiesMinVersion(minSupportedVersion, extensionVersionString)) {
        return false;
    }
    if (maxSupportedVersion && !satisfiesMaxVersion(maxSupportedVersion, extensionVersionString)) {
        return false;
    }
    return true;
}

/**
 * Checks the config to see if a feature is enabled. You can optionally pass a second "customState"
 * parameter to check if the state is equeal to other states (i.e. state === 'beta').
 *
 * @param {String} featureName - the name of the feature
 * @param {Config} config
 * @returns {boolean} - if feature is enabled
 */
export function isFeatureEnabled(featureName, config = tdsStorage.config) {
    const feature = config.features[featureName];
    if (!feature) {
        return false;
    }

    if (!satisfiesSupportedVersions(feature)) {
        return false;
    }

    return feature.state === 'enabled';
}

/**
 * Returns the settings object associated with featureName in the config
 *
 * @param {String} featureName - the name of the feature
 * @param {Config} config
 * @returns {Object} - Settings associated in the config with featureName
 */
export function getFeatureSettings(featureName, config = tdsStorage.config) {
    const feature = config.features[featureName];
    if (typeof feature !== 'object' || feature === null || !feature.settings) {
        return {};
    }

    return feature.settings;
}

/**
 * Strips off a query string from the URL
 * @param {string} urlString
 * @returns {string}
 */
export function getURLWithoutQueryString(urlString) {
    return urlString?.split('?')[0];
}

export async function reloadCurrentTab() {
    const tab = await getCurrentTab();
    if (tab && tab.id) {
        await browser.tabs.reload(tab.id);
    }
}

const dayMultiplier = 24 * 60 * 60 * 1000;

/**
 * Converts ATB value into date
 * @param {string} atb
 * @returns {number|null}
 */
export function getInstallTimestamp(atb) {
    const match = atb.match(/^v?(\d+)-(\d)(.+)?$/i);
    if (!match) return null;

    const startDate = 1456272000000;
    const weeksSince = (parseInt(match[1], 10) - 1) * 7 * dayMultiplier;
    const daysSince = (parseInt(match[2], 10) - 1) * dayMultiplier;
    const installTimestamp = new Date(startDate + weeksSince + daysSince).getTime();
    return isNaN(installTimestamp) ? null : installTimestamp;
}

/**
 * Checks if the extension was installed within days of the from date
 * @param {number} numberOfDays
 * @param {number} [fromDate]
 * @param {string} [atb]
 * @returns {boolean}
 */
export function isInstalledWithinDays(numberOfDays, fromDate = Date.now(), atb = settings.getSetting('atb')) {
    return daysInstalled(fromDate, atb) <= numberOfDays;
}

/**
 * Returns the days since installed using atb
 * @param {number} [fromDate]
 * @param {string} [atb]
 * @returns {number}
 */
export function daysInstalled(fromDate = Date.now(), atb = settings.getSetting('atb')) {
    if (!atb) return NaN;

    const installTimestamp = getInstallTimestamp(atb);
    // If we can't get the install date, assume it wasn't installed in time period
    if (!installTimestamp) return NaN;

    return (fromDate - installTimestamp) / dayMultiplier;
}

/**
 * Returns a Promise that resolves after the given number of milliseconds.
 * Note: The background ServiceWorker might be restarted before the returned
 *       Promise is resolved. Consider the implications of that happening when
 *       using this function.
 *
 * {number} delay (milliseconds)
 * {returns} Promise<void>
 */
export function resolveAfterDelay(delay) {
    return new Promise((resolve) => {
        setTimeout(resolve, delay);
    });
}
