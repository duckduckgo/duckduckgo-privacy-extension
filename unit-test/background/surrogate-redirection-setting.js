import {
    SURROGATE_REDIRECTION_CHANGED_SUBSCRIPTION,
    SurrogateRedirectionSetting,
} from '../../shared/js/background/components/surrogate-redirection-setting';

function createMockNativeMessaging() {
    /** @type {Map<string, (params: any) => void>} */
    const subscriptions = new Map();
    return {
        notify: jasmine.createSpy('notify').and.resolveTo(),
        request: jasmine.createSpy('request').and.resolveTo({ enabled: false }),
        subscribe: jasmine.createSpy('subscribe').and.callFake((name, callback) => {
            subscriptions.set(name, callback);
            return () => subscriptions.delete(name);
        }),
        emit: (name, params) => subscriptions.get(name)?.(params),
    };
}

describe('SurrogateRedirectionSetting', () => {
    let subscriptionMessaging;
    let queryMessaging;

    function createSetting() {
        return new SurrogateRedirectionSetting({ subscriptionMessaging, queryMessaging });
    }

    beforeEach(() => {
        subscriptionMessaging = createMockNativeMessaging();
        queryMessaging = createMockNativeMessaging();
    });

    it('subscribes synchronously, and is off until native answers', () => {
        const setting = createSetting();
        expect(subscriptionMessaging.subscribe).toHaveBeenCalledWith(SURROGATE_REDIRECTION_CHANGED_SUBSCRIPTION, jasmine.any(Function));
        expect(setting.enabled).toBeFalse();
    });

    it('pulls the setting from native on start', async () => {
        queryMessaging.request.and.resolveTo({ enabled: true });
        const setting = createSetting();
        await setting.ready;

        expect(queryMessaging.request).toHaveBeenCalledWith('isSubFeatureEnabled', {
            featureName: 'trackerProtection',
            subfeatureName: 'appleSurrogateRedirection',
        });
        expect(setting.enabled).toBeTrue();
    });

    it('follows change events, telling listeners only about actual changes', async () => {
        const setting = createSetting();
        await setting.ready;
        const listener = jasmine.createSpy('listener');
        const values = [];
        listener.and.callFake(() => values.push(setting.enabled));
        setting.addEventListener('change', listener);

        subscriptionMessaging.emit(SURROGATE_REDIRECTION_CHANGED_SUBSCRIPTION, { enabled: true });
        subscriptionMessaging.emit(SURROGATE_REDIRECTION_CHANGED_SUBSCRIPTION, { enabled: true });
        subscriptionMessaging.emit(SURROGATE_REDIRECTION_CHANGED_SUBSCRIPTION, { enabled: false });

        expect(values).toEqual([true, false]);
        expect(setting.enabled).toBeFalse();
    });

    it('discards a startup pull that a change event overtook', async () => {
        let answer;
        queryMessaging.request.and.returnValue(
            new Promise((resolve) => {
                answer = resolve;
            }),
        );
        const setting = createSetting();
        subscriptionMessaging.emit(SURROGATE_REDIRECTION_CHANGED_SUBSCRIPTION, { enabled: true });
        answer({ enabled: false });
        await setting.ready;

        expect(setting.enabled).toBeTrue();
    });

    it('ignores malformed values, and stays off when the query fails', async () => {
        queryMessaging.request.and.rejectWith(new Error('no handler'));
        const setting = createSetting();
        await setting.ready;
        subscriptionMessaging.emit(SURROGATE_REDIRECTION_CHANGED_SUBSCRIPTION, { enabled: 'yes' });
        subscriptionMessaging.emit(SURROGATE_REDIRECTION_CHANGED_SUBSCRIPTION, undefined);

        expect(setting.enabled).toBeFalse();
    });
});
