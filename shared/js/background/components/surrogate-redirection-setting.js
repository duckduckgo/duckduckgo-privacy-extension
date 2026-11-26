/**
 * Whether the native app has handed surrogate serving to this extension (the `trackerProtection`
 * `appleSurrogateRedirection` sub-feature, combined with the app's other conditions).
 *
 * Changes arrive as `SURROGATE_REDIRECTION_CHANGED_SUBSCRIPTION` events. A subscription has no initial value, so on
 * every background start the setting is also pulled with an `isSubFeatureEnabled` request. Until that answers, the
 * setting is off.
 */

/** Subscription event native sends, with `{ enabled }`, when surrogate redirection turns on or off. */
export const SURROGATE_REDIRECTION_CHANGED_SUBSCRIPTION = 'onSurrogateRedirectionChanged';
export const SURROGATE_REDIRECTION_FEATURE = 'trackerProtection';
export const SURROGATE_REDIRECTION_SUBFEATURE = 'appleSurrogateRedirection';

/**
 * @typedef {import('./native-messaging').NativeMessagingInterface} NativeMessagingInterface
 */

export class SurrogateRedirectionSetting {
    /**
     * @param {object} options
     * @param {NativeMessagingInterface} options.subscriptionMessaging - messaging for the native `trackerProtection`
     *   feature, which sends the change events
     * @param {NativeMessagingInterface} options.queryMessaging - messaging for the native feature that answers
     *   `isSubFeatureEnabled` (`autoconsent`)
     * @param {(message: string) => void} [options.log]
     */
    constructor({ subscriptionMessaging, queryMessaging, log = () => {} }) {
        this.queryMessaging = queryMessaging;
        this.log = log;
        this._enabled = false;
        /** Counts received change events, so a pull that started before one can't overwrite it. */
        this._eventCount = 0;
        /** @type {Set<(enabled: boolean) => void>} */
        this._listeners = new Set();

        // Subscribed synchronously, so native can wake the background to deliver changes.
        subscriptionMessaging.subscribe(SURROGATE_REDIRECTION_CHANGED_SUBSCRIPTION, (params) => {
            this._eventCount++;
            this._set(params?.enabled);
        });

        this.ready = this._pull();
    }

    async _pull() {
        const eventCount = this._eventCount;
        let result;
        try {
            result = await this.queryMessaging.request('isSubFeatureEnabled', {
                featureName: SURROGATE_REDIRECTION_FEATURE,
                subfeatureName: SURROGATE_REDIRECTION_SUBFEATURE,
            });
        } catch (e) {
            this.log(`surrogate redirection: failed to query setting: ${e}`);
            return;
        }
        // A change event that arrived during the request may be newer than this response.
        if (eventCount === this._eventCount) {
            this._set(result?.enabled);
        }
    }

    /**
     * @param {unknown} enabled - native's value, checked rather than trusted to be a boolean
     */
    _set(enabled) {
        if (typeof enabled !== 'boolean' || enabled === this._enabled) {
            return;
        }
        this._enabled = enabled;
        this.log(`surrogate redirection ${enabled ? 'enabled' : 'disabled'}`);
        for (const listener of this._listeners) {
            listener(enabled);
        }
    }

    /** @returns {boolean} */
    get enabled() {
        return this._enabled;
    }

    /**
     * Calls `listener` each time the setting changes.
     * @param {(enabled: boolean) => void} listener
     */
    onChange(listener) {
        this._listeners.add(listener);
    }
}
