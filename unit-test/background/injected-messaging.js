import browser from 'webextension-polyfill';
import { InjectedMessaging, isBridgeMessage, isBridgeSender } from '../../shared/js/background/components/injected-messaging';

describe('InjectedMessaging component', () => {
    const sender = { tab: { id: 3 }, frameId: 0, documentId: 'doc-1', url: 'https://duckduckgo.com/' };

    /** @type {InjectedMessaging} */
    let injectedMessaging;

    function createFakePort() {
        return {
            name: 'injected',
            posted: [],
            postMessage(msg) {
                this.posted.push(msg);
            },
            sender,
        };
    }

    function request(method, params) {
        return { context: 'contentScopeScripts', featureName: 'aiChat', method, id: 'req-1', ...(params && { params }) };
    }

    beforeEach(() => {
        injectedMessaging = new InjectedMessaging();
    });

    afterEach(() => {
        delete chrome.ddg;
    });

    describe('isBridgeSender', () => {
        it('accepts the top-level frame of an https page', () => {
            expect(isBridgeSender(sender)).toBe(true);
        });

        it('rejects subframes, missing documents, non-https pages and non-tab senders', () => {
            expect(isBridgeSender({ ...sender, frameId: 1 })).toBe(false);
            expect(isBridgeSender({ ...sender, documentId: undefined })).toBe(false);
            expect(isBridgeSender({ ...sender, url: 'http://duckduckgo.com/' })).toBe(false);
            expect(isBridgeSender({ ...sender, tab: undefined })).toBe(false);
            expect(isBridgeSender(undefined)).toBe(false);
        });
    });

    describe('isBridgeMessage', () => {
        it('accepts requests and notifications', () => {
            expect(isBridgeMessage(request('m', { a: 1 }))).toBe(true);
            expect(isBridgeMessage({ context: 'contentScopeScripts', featureName: 'aiChat', method: 'm' })).toBe(true);
        });

        it('rejects other shapes', () => {
            expect(isBridgeMessage(null)).toBe(false);
            expect(isBridgeMessage('aiChat')).toBe(false);
            expect(isBridgeMessage({ ...request('m'), context: 'specialPages' })).toBe(false);
            expect(isBridgeMessage({ ...request('m'), featureName: 1 })).toBe(false);
            expect(isBridgeMessage({ ...request('m'), id: 1 })).toBe(false);
            expect(isBridgeMessage({ ...request('m'), params: 'x' })).toBe(false);
        });
    });

    describe('where the browser handles bridge messages', () => {
        /** @type {jasmine.Spy} */
        let sendBridgeMessage;

        beforeEach(() => {
            sendBridgeMessage = jasmine.createSpy('sendBridgeMessage');
            chrome.ddg = /** @type {any} */ ({ sendBridgeMessage });
        });

        it('forwards a request with the sending document and answers with the result', async () => {
            sendBridgeMessage.and.resolveTo({ ok: true });
            const port = createFakePort();
            await injectedMessaging.onMessage(port, request('getConfig', { a: 1 }));

            expect(sendBridgeMessage).toHaveBeenCalledWith('doc-1', {
                featureName: 'aiChat',
                method: 'getConfig',
                id: 'req-1',
                params: { a: 1 },
            });
            expect(port.posted).toEqual([{ context: 'contentScopeScripts', featureName: 'aiChat', id: 'req-1', result: { ok: true } }]);
        });

        it('answers an empty result with {}', async () => {
            sendBridgeMessage.and.resolveTo(undefined);
            const port = createFakePort();
            await injectedMessaging.onMessage(port, request('getConfig'));

            expect(port.posted).toEqual([{ context: 'contentScopeScripts', featureName: 'aiChat', id: 'req-1', result: {} }]);
        });

        it('answers with an error when the browser rejects the request', async () => {
            sendBridgeMessage.and.rejectWith(new Error('Method not found'));
            const port = createFakePort();
            await injectedMessaging.onMessage(port, request('unknown'));

            expect(port.posted).toEqual([
                { context: 'contentScopeScripts', featureName: 'aiChat', id: 'req-1', error: { message: 'Method not found' } },
            ]);
        });

        it('forwards a notification without answering', async () => {
            sendBridgeMessage.and.resolveTo(undefined);
            const port = createFakePort();
            await injectedMessaging.onMessage(port, { context: 'contentScopeScripts', featureName: 'aiChat', method: 'reportMetric' });

            expect(sendBridgeMessage).toHaveBeenCalledWith('doc-1', { featureName: 'aiChat', method: 'reportMetric', params: undefined });
            expect(port.posted).toEqual([]);
        });

        it('ignores a malformed message', async () => {
            const port = createFakePort();
            spyOn(console, 'warn');
            await injectedMessaging.onMessage(port, { featureName: 'aiChat' });

            expect(sendBridgeMessage).not.toHaveBeenCalled();
            expect(port.posted).toEqual([]);
        });
    });

    describe('where the browser does not handle bridge messages', () => {
        it('answers a request with a feature not found error', async () => {
            const port = createFakePort();
            await injectedMessaging.onMessage(port, request('getConfig'));

            expect(port.posted).toEqual([
                { context: 'contentScopeScripts', featureName: 'aiChat', id: 'req-1', error: { message: 'Feature not found: aiChat' } },
            ]);
        });

        it('drops a notification', async () => {
            const port = createFakePort();
            await injectedMessaging.onMessage(port, { context: 'contentScopeScripts', featureName: 'aiChat', method: 'reportMetric' });

            expect(port.posted).toEqual([]);
        });
    });

    it('delivers a push to the named document only', async () => {
        const sendMessage = spyOn(browser.tabs, 'sendMessage').and.resolveTo(undefined);
        const push = { context: 'contentScopeScripts', featureName: 'aiChat', subscriptionName: 'onUpdate', params: { a: 1 } };
        await injectedMessaging.deliverPush(3, 'doc-1', push);

        expect(sendMessage).toHaveBeenCalledWith(3, push, { documentId: 'doc-1' });
    });

    it('swallows a push to a document that has gone', async () => {
        spyOn(browser.tabs, 'sendMessage').and.rejectWith(new Error('No receiving end'));
        await expectAsync(
            injectedMessaging.deliverPush(3, 'doc-1', { context: 'contentScopeScripts', featureName: 'aiChat', subscriptionName: 'x' }),
        ).toBeResolved();
    });
});
