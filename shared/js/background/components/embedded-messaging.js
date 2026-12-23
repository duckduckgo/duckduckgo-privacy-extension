/**
 * Native app requests for the embedded extension's components, other than cookie prompt management's
 * (see CPMEmbeddedMessaging).
 */

/**
 * @typedef {import('./native-messaging').NativeMessagingInterface} NativeMessagingInterface
 * @typedef {{ updated: false } | { updated: true, version: string, data: any }} ResourceResult
 */

/**
 * Name of the getResourceIfNew resource with the part of the native tracker data set (TDS) that the native app wants
 * the extension to enforce with DNR rules. It is in the TDS format, and comes from the TDS native compiled its content
 * blocker from.
 */
export const TDS_RESOURCE = 'tds';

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
     * The tracker data native hands to the extension (see TDS_RESOURCE), if its version differs from `version`.
     * @param {string} version - the version the caller already has
     * @returns {Promise<ResourceResult>}
     */
    async getTds(version) {
        const result = await this.nativeMessaging.request('getResourceIfNew', { name: TDS_RESOURCE, version });
        return result ?? { updated: false };
    }
}
