import { getFromSessionStorage, setToSessionStorage } from '../wrapper';

/* global DEBUG */

/**
 * @typedef {import('./cookie-prompt-management').CPMMessagingBase} CPMMessagingBase
 * @typedef {import('./cookie-prompt-management').CpmDashboardState} CpmDashboardState
 * @typedef {import('./native-messaging').NativeMessagingInterface} NativeMessagingInterface
 * @typedef {{ time: number, value: any }} CacheEntry
 */

export const SUBFEATURE_CHECK_TTL = 30 * 1000; // 30s
export const SETTING_CHECK_TTL = 10 * 1000; // 10s
export const SITE_CHECK_TTL = 3 * 1000; // 3s (to be able to respond to Protections toggle changes)
export const MAX_CACHE_SIZE = 100;
export const NATIVE_MESSAGE_TIMEOUT_MS = 20 * 1000;

/**
 * CPM messaging for embedded extension.
 * @implements {CPMMessagingBase}
 */
export class CPMEmbeddedMessaging {
    /**
     * @param {NativeMessagingInterface} nativeMessaging
     */
    constructor(nativeMessaging) {
        this.nativeMessaging = nativeMessaging;
        /** @type {Map<string, CacheEntry>} */
        this._cache = new Map();
        // in-memory cached config, will be lost on extension sleep, in which case we fetch from session storage
        /** @type {import('@duckduckgo/privacy-configuration/schema/config.ts').CurrentGenericConfig | null} */
        this._cachedConfig = null;
    }

    /**
     * Send a fire-and-forget notification message to the native app. May reject if the native side didn't acknowledge the message.
     * @param {string} method
     * @param {Record<string, any>} params
     */
    async _notify(method, params, timeout = NATIVE_MESSAGE_TIMEOUT_MS) {
        try {
            await this._withTimeout(this.nativeMessaging.notify(method, params), timeout);
        } catch (e) {
            console.error('error sending native notification', e);
        }
    }

    /**
     * Send a request to the native app and wait for a response.
     * If cacheKey and ttl are provided, the result is cached and
     * returned immediately on subsequent calls within the TTL.
     * @param {string} method
     * @param {Record<string, any>} params
     * @param {string} [cacheKey]
     * @param {number} [ttl]
     * @param {number} [timeout] - milliseconds to wait before abandoning the native request
     * @returns {Promise<any>}
     */
    async _request(method, params, cacheKey, ttl, timeout = NATIVE_MESSAGE_TIMEOUT_MS) {
        if (cacheKey && ttl) {
            const cached = this._cache.get(cacheKey);
            if (cached && Date.now() - cached.time < ttl) {
                return cached.value;
            }
        }

        try {
            const result = await this._withTimeout(this.nativeMessaging.request(method, params), timeout);
            if (cacheKey && ttl) {
                // evict the oldest entry if the cache is full
                if (this._cache.size >= MAX_CACHE_SIZE) {
                    // Map are iterated in insertion order, so the oldest entry is the first one
                    const oldest = this._cache.keys().next().value;
                    if (oldest !== undefined) this._cache.delete(oldest);
                }
                this._cache.set(cacheKey, { time: Date.now(), value: result });
            }
            return result;
        } catch (e) {
            console.error(`error sending native request for ${method}`, e);
        }
    }

    /**
     * Race a native operation against a timeout so a hung native side cannot leave the promise pending forever. Rejects with a timeout error.
     * @param {Promise<any>} operation
     * @param {number} [timeout] - milliseconds before the operation is rejected
     * @returns {Promise<any>}
     */
    async _withTimeout(operation, timeout = NATIVE_MESSAGE_TIMEOUT_MS) {
        /** @type {ReturnType<typeof setTimeout> | undefined} */
        let timeoutId;
        try {
            return await Promise.race([
                operation,
                new Promise((_resolve, reject) => {
                    timeoutId = setTimeout(() => reject(new Error(`native message timed out after ${timeout}ms`)), timeout);
                }),
            ]);
        } finally {
            if (timeoutId !== undefined) clearTimeout(timeoutId);
        }
    }

    async logMessage(message, isDebug = DEBUG) {
        console.log(message);
        if (isDebug) {
            await this._notify('extensionLog', {
                message,
            });
        }
    }

    /**
     * @param {Partial<CpmDashboardState>} dashboardState
     */
    async refreshDashboardState(tabId, url, dashboardState) {
        await this._notify('refreshCpmDashboardState', {
            tabId,
            url,
            consentStatus: dashboardState,
        });
    }

    async showCpmAnimation(tabId, topUrl, isCosmetic) {
        await this._notify('showCpmAnimation', {
            tabId,
            topUrl,
            isCosmetic,
        });
    }

    /**
     * CPM measurement (local branch only): fire-and-forget perf record, logged natively as a CPMPERF line.
     * @param {Record<string, any>} params
     */
    async cpmPerf(params) {
        await this._notify('cpmPerf', params);
    }

    async notifyPopupHandled(tabId, msg) {
        await this._notify('cookiePopupHandled', {
            tabId,
            msg,
        });
    }

    /**
     * Check autoconsent enabled state and user preference.
     * @returns {Promise<import('./cookie-prompt-management').AutoconsentUserSettings>}
     */
    async checkAutoconsentSetting() {
        const result = await this._request('isAutoconsentSettingEnabled', {}, 'userSetting', SETTING_CHECK_TTL);
        return result ?? { enabled: false };
    }

    async checkAutoconsentEnabledForSite(url) {
        const result = await this._request('isFeatureEnabled', { featureName: 'autoconsent', url }, `site:${url}`, SITE_CHECK_TTL);
        return result?.enabled ?? false;
    }

    async checkSubfeatureEnabled(subfeatureName) {
        const result = await this._request(
            'isSubFeatureEnabled',
            { featureName: 'autoconsent', subfeatureName },
            `subfeature:${subfeatureName}`,
            SUBFEATURE_CHECK_TTL,
        );
        return result?.enabled ?? false;
    }

    async sendPixel(pixelName, type, params) {
        await this._notify('sendPixel', {
            pixelName,
            type,
            params,
        });
    }

    async reportCoverage(counts, siteRank) {
        await this._notify('reportCpmCoverage', {
            unhandled: counts.unhandled,
            pages: counts.pages,
            ...(siteRank ? { siteRank } : {}),
        });
    }

    async refreshRemoteConfig() {
        const cachedConfig = this._cachedConfig || (await getFromSessionStorage('config')) || { version: 'unknown' };
        const cachedConfigVersion = `${cachedConfig.version}`;
        DEBUG && console.log(`cachedConfig: ${JSON.stringify(cachedConfig)}`);

        try {
            console.log(`fetching config from native, cachedConfigVersion: ${cachedConfigVersion}`);
            const result = await this._withTimeout(
                this.nativeMessaging.request('getResourceIfNew', { name: 'config', version: cachedConfigVersion }),
            );
            if (result.updated) {
                this._cachedConfig = result.data;
                try {
                    await setToSessionStorage('config', this._cachedConfig);
                } catch (e) {
                    // this can happen if quota is exceeded
                    this.logMessage(`error setting cached config to session storage: ${e}`);
                }
                return this._cachedConfig;
            }
            return cachedConfig;
        } catch (e) {
            this.logMessage(`error refreshing remote config: ${e}`);
            if (cachedConfigVersion !== 'unknown') {
                return cachedConfig;
            }
            throw e;
        }
    }
}
