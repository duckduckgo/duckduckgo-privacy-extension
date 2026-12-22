import { EmbeddedMessaging } from '../../shared/js/background/components/embedded-messaging';

describe('EmbeddedMessaging', () => {
    let nativeMessaging;
    let messaging;

    beforeEach(() => {
        nativeMessaging = {
            notify: jasmine.createSpy('notify').and.resolveTo(),
            request: jasmine.createSpy('request'),
            subscribe: jasmine.createSpy('subscribe'),
        };
        messaging = new EmbeddedMessaging(nativeMessaging);
    });

    describe('isSubFeatureEnabled', () => {
        it("returns native's answer", async () => {
            nativeMessaging.request.and.resolveTo({ enabled: true });
            expect(await messaging.isSubFeatureEnabled('trackerProtection', 'appleSurrogateRedirection')).toBeTrue();
            expect(nativeMessaging.request).toHaveBeenCalledWith('isSubFeatureEnabled', {
                featureName: 'trackerProtection',
                subfeatureName: 'appleSurrogateRedirection',
            });
        });

        it('rejects a malformed answer', async () => {
            nativeMessaging.request.and.resolveTo({ enabled: 'yes' });
            await expectAsync(messaging.isSubFeatureEnabled('trackerProtection', 'appleSurrogateRedirection')).toBeRejected();
        });
    });

    describe('getSurrogateTds', () => {
        it('requests the surrogate TDS resource with the given version', async () => {
            const result = { updated: true, version: 'etag-2', data: { trackers: {} } };
            nativeMessaging.request.and.resolveTo(result);
            expect(await messaging.getSurrogateTds('etag-1')).toEqual(result);
            expect(nativeMessaging.request).toHaveBeenCalledWith('getResourceIfNew', { name: 'surrogateTds', version: 'etag-1' });
        });

        it('treats an empty answer as not updated', async () => {
            nativeMessaging.request.and.resolveTo(undefined);
            expect(await messaging.getSurrogateTds('etag-1')).toEqual({ updated: false });
        });
    });
});
