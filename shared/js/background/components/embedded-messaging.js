/**
 * Native app requests for the embedded extension's components, other than cookie prompt management's
 * (see CPMEmbeddedMessaging).
 */

/**
 * @typedef {import('./native-messaging').NativeMessagingInterface} NativeMessagingInterface
 * @typedef {{ updated: false } | { updated: true, version: string, data: any }} ResourceResult
 */

/** Name of the getResourceIfNew resource with the surrogate subset of the native TDS. */
export const SURROGATE_TDS_RESOURCE = 'surrogateTds';

export class EmbeddedMessaging {
    /**
     * @param {NativeMessagingInterface} nativeMessaging - messaging for the native feature that answers these
     *   requests (`autoconsent`)
     */
    constructor(nativeMessaging) {
        this.nativeMessaging = nativeMessaging;
    }

    /**
     * Whether the native app has a sub-feature enabled, by native's combined state (not only the remote config's).
     * Rejects if native doesn't answer with a boolean.
     * @param {string} featureName
     * @param {string} subfeatureName
     * @returns {Promise<boolean>}
     */
    async isSubFeatureEnabled(featureName, subfeatureName) {
        const result = await this.nativeMessaging.request('isSubFeatureEnabled', { featureName, subfeatureName });
        if (typeof result?.enabled !== 'boolean') {
            throw new Error(`invalid isSubFeatureEnabled response for ${featureName}.${subfeatureName}`);
        }
        return result.enabled;
    }

    /**
     * The surrogate subset of the native tracker data set, if its version differs from `version`.
     * @param {string} version - the version the caller already has
     * @returns {Promise<ResourceResult>}
     */
    async getSurrogateTds(version) {
        const result = await this.nativeMessaging.request('getResourceIfNew', { name: SURROGATE_TDS_RESOURCE, version });
        return result ?? { updated: false };
    }
}
