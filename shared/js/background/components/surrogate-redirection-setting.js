/**
 * Whether the native app has handed surrogate serving to this extension (the `trackerProtection`
 * `appleSurrogateRedirection` sub-feature, combined with the app's other conditions).
 *
 * Changes arrive as `SURROGATE_REDIRECTION_CHANGED_SUBSCRIPTION` events. A subscription has no initial value, so on
 * every background start the setting is also pulled with an `isSubFeatureEnabled` request. Until that answers, the
 * setting is off.
 */
import NativeMessaging from './native-messaging';

/** Subscription event native sends, with `{ enabled }`, when surrogate redirection turns on or off. */
export const SURROGATE_REDIRECTION_CHANGED_SUBSCRIPTION = 'onSurrogateRedirectionChanged';
export const SURROGATE_REDIRECTION_FEATURE = 'trackerProtection';
export const SURROGATE_REDIRECTION_SUBFEATURE = 'appleSurrogateRedirection';

/**
 * Dispatches a `change` event each time the setting changes.
 */
export class SurrogateRedirectionSetting extends EventTarget {
    /**
     * @param {object} options
     * @param {(featureName: string, subfeatureName: string) => Promise<boolean>} options.isSubFeatureEnabled - asks
     *   native for a sub-feature's state (see EmbeddedMessaging)
     * @param {(message: string) => void} [options.log]
     */
    constructor({ isSubFeatureEnabled, log = () => {} }) {
        super();
        this.isSubFeatureEnabled = isSubFeatureEnabled;
        this.log = log;
        this._enabled = false;
        /** Counts received change events, so a pull that started before one can't overwrite it. */
        this._eventCount = 0;

        // Subscribed synchronously, so native can wake the background to deliver changes.
        new NativeMessaging('ddgInternalExtension', SURROGATE_REDIRECTION_FEATURE).subscribe(
            SURROGATE_REDIRECTION_CHANGED_SUBSCRIPTION,
            (params) => {
                this._eventCount++;
                this._set(params?.enabled);
            },
        );

        this.ready = this._pull();
    }

    async _pull() {
        const eventCount = this._eventCount;
        let enabled;
        try {
            enabled = await this.isSubFeatureEnabled(SURROGATE_REDIRECTION_FEATURE, SURROGATE_REDIRECTION_SUBFEATURE);
        } catch (e) {
            this.log(`surrogate redirection: failed to query setting: ${e}`);
            return;
        }
        // A change event that arrived during the request may be newer than this response.
        if (eventCount === this._eventCount) {
            this._set(enabled);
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
        this.dispatchEvent(new Event('change'));
    }

    /** @returns {boolean} */
    get enabled() {
        return this._enabled;
    }
}
