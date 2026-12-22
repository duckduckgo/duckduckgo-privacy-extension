import NativeMessaging from '../../shared/js/background/components/native-messaging';
import {
    SURROGATE_REDIRECTION_CHANGED_SUBSCRIPTION,
    SurrogateRedirectionSetting,
} from '../../shared/js/background/components/surrogate-redirection-setting';

describe('SurrogateRedirectionSetting', () => {
    /** @type {Map<string, { featureName: string, callback: (params: any) => void }>} */
    let subscriptions;
    let isSubFeatureEnabled;

    const emit = (name, params) => subscriptions.get(name)?.callback(params);

    function createSetting() {
        return new SurrogateRedirectionSetting({ isSubFeatureEnabled });
    }

    beforeEach(() => {
        subscriptions = new Map();
        spyOn(NativeMessaging.prototype, 'subscribe').and.callFake(function (name, callback) {
            subscriptions.set(name, { featureName: this._featureName, callback });
            return () => subscriptions.delete(name);
        });
        isSubFeatureEnabled = jasmine.createSpy('isSubFeatureEnabled').and.resolveTo(false);
    });

    it('subscribes synchronously, and is off until native answers', () => {
        const setting = createSetting();
        expect(subscriptions.get(SURROGATE_REDIRECTION_CHANGED_SUBSCRIPTION)?.featureName).toBe('trackerProtection');
        expect(setting.enabled).toBeFalse();
    });

    it('pulls the setting from native on start', async () => {
        isSubFeatureEnabled.and.resolveTo(true);
        const setting = createSetting();
        await setting.ready;

        expect(isSubFeatureEnabled).toHaveBeenCalledWith('trackerProtection', 'appleSurrogateRedirection');
        expect(setting.enabled).toBeTrue();
    });

    it('follows change events, telling listeners only about actual changes', async () => {
        const setting = createSetting();
        await setting.ready;
        const listener = jasmine.createSpy('listener');
        const values = [];
        listener.and.callFake(() => values.push(setting.enabled));
        setting.addEventListener('change', listener);

        emit(SURROGATE_REDIRECTION_CHANGED_SUBSCRIPTION, { enabled: true });
        emit(SURROGATE_REDIRECTION_CHANGED_SUBSCRIPTION, { enabled: true });
        emit(SURROGATE_REDIRECTION_CHANGED_SUBSCRIPTION, { enabled: false });

        expect(values).toEqual([true, false]);
        expect(setting.enabled).toBeFalse();
    });

    it('discards a startup pull that a change event overtook', async () => {
        let answer;
        isSubFeatureEnabled.and.returnValue(
            new Promise((resolve) => {
                answer = resolve;
            }),
        );
        const setting = createSetting();
        emit(SURROGATE_REDIRECTION_CHANGED_SUBSCRIPTION, { enabled: true });
        answer(false);
        await setting.ready;

        expect(setting.enabled).toBeTrue();
    });

    it('ignores malformed values, and stays off when the query fails', async () => {
        isSubFeatureEnabled.and.rejectWith(new Error('no handler'));
        const setting = createSetting();
        await setting.ready;
        emit(SURROGATE_REDIRECTION_CHANGED_SUBSCRIPTION, { enabled: 'yes' });
        emit(SURROGATE_REDIRECTION_CHANGED_SUBSCRIPTION, undefined);

        expect(setting.enabled).toBeFalse();
    });
});
