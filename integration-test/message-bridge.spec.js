import { test, expect } from './helpers/playwrightHarness';
import backgroundWait from './helpers/backgroundWait';
import { serviceWorkerControl } from './helpers/serviceWorker';
import { isChromiumEmbedded } from './helpers/platform';

// The bundled Windows config enables aiChat on duckduckgo.com, not on other sites.
const PAGE_URL = 'https://duckduckgo.com/message-bridge-test';
const OTHER_SITE_URL = 'https://example.com/message-bridge-test';

/**
 * @param {{ backgroundPage: import('@playwright/test').Worker, context: import('@playwright/test').BrowserContext, page: import('@playwright/test').Page }} fixtures
 * @param {string} [url]
 */
async function openPage({ backgroundPage, context, page }, url = PAGE_URL) {
    await backgroundWait.forExtensionLoaded(context);
    await backgroundWait.forAllConfiguration(backgroundPage);
    await backgroundPage.evaluate(() => globalThis.components.scriptInjection.ready);
    await page.route(url, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>bridge</title>' }));
    const trackedUrl = () =>
        backgroundPage.evaluate(async (tabUrl) => {
            const [tab] = await chrome.tabs.query({ url: tabUrl });
            return tab && globalThis.dbg.tabManager.get({ tabId: tab.id })?.site.url;
        }, url);
    // The background can miss a fresh tab's first navigation, so reload until it tracks the page.
    await page.goto(url);
    for (let attempt = 0; attempt < 3; attempt++) {
        await page.waitForTimeout(300);
        if ((await trackedUrl()) === url) return;
        await page.reload();
    }
    throw new Error(`The background did not track ${url}`);
}

/** @param {import('@playwright/test').Page} page */
async function waitForBridge(page) {
    await page.waitForFunction(() => {
        try {
            return Boolean(navigator.duckduckgo.createMessageBridge('aiChat'));
        } catch {
            return false;
        }
    });
}

/**
 * @param {import('@playwright/test').Worker} backgroundPage
 */
async function mockBrowserBridge(backgroundPage) {
    await backgroundPage.evaluate(() => {
        globalThis.bridgeCalls = [];
        globalThis.chrome.ddg = {
            sendBridgeMessage: async (documentId, message) => {
                globalThis.bridgeCalls.push({ documentId, message });
                return message.id ? { answer: 42 } : undefined;
            },
        };
    });
}

/**
 * @param {import('@playwright/test').Worker} backgroundPage
 * @param {string} url
 */
function topDocument(backgroundPage, url) {
    return backgroundPage.evaluate(async (tabUrl) => {
        const [tab] = await chrome.tabs.query({ url: tabUrl });
        const frame = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 });
        return { tabId: tab.id, documentId: frame.documentId };
    }, url);
}

test.describe('Message bridge', () => {
    test.skip(!isChromiumEmbedded(), 'The message bridge is only included in the chromium-embedded build');

    test('is not installed on a site the bundled config does not enable it for', async ({ backgroundPage, context, page }) => {
        await openPage({ backgroundPage, context, page }, OTHER_SITE_URL);
        await page.waitForFunction(() => typeof navigator.duckduckgo?.createMessageBridge === 'function');
        await page.waitForTimeout(500);

        const installed = await page.evaluate(() => {
            try {
                return Boolean(navigator.duckduckgo.createMessageBridge('aiChat'));
            } catch {
                return false;
            }
        });
        expect(installed).toBe(false);
    });

    test.describe('on a site the bundled config enables it for', () => {
        test.beforeEach(async ({ backgroundPage, context, page }) => {
            await openPage({ backgroundPage, context, page });
            await waitForBridge(page);
        });

        test('answers requests with an error where the browser does not handle them', async ({ page }) => {
            const error = await page.evaluate(() =>
                navigator.duckduckgo
                    .createMessageBridge('aiChat')
                    .request('getAIChatNativeConfigValues')
                    .then(
                        () => null,
                        (e) => e.message,
                    ),
            );
            expect(error).toBe('Feature not found: aiChat');
        });

        test('forwards requests and notifications to the browser with the sending document', async ({ page, backgroundPage }) => {
            await mockBrowserBridge(backgroundPage);
            const { documentId } = await topDocument(backgroundPage, PAGE_URL);

            const result = await page.evaluate(async () => {
                const bridge = navigator.duckduckgo.createMessageBridge('aiChat');
                bridge.notify('reportMetric', { metricName: 'test' });
                return bridge.request('getAIChatNativeConfigValues', { a: 1 });
            });

            expect(result).toEqual({ answer: 42 });
            const calls = await backgroundPage.evaluate(() => globalThis.bridgeCalls);
            expect(calls).toEqual([
                { documentId, message: { featureName: 'aiChat', method: 'reportMetric', params: { metricName: 'test' } } },
                {
                    documentId,
                    message: { featureName: 'aiChat', method: 'getAIChatNativeConfigValues', id: expect.any(String), params: { a: 1 } },
                },
            ]);
        });

        test('delivers a push to the page after the service worker restarts', async ({ page, backgroundPage }) => {
            await page.evaluate(() => {
                navigator.duckduckgo.createMessageBridge('aiChat').subscribe('testPush', (params) => {
                    window.received = params;
                });
            });
            const serviceWorker = await serviceWorkerControl(page, backgroundPage);
            await serviceWorker.stop();
            await serviceWorker.start();

            const { tabId, documentId } = await topDocument(backgroundPage, PAGE_URL);
            await backgroundPage.evaluate(
                (target) =>
                    globalThis.components.injectedMessaging.deliverPush(target.tabId, target.documentId, {
                        context: 'contentScopeScripts',
                        featureName: 'aiChat',
                        subscriptionName: 'testPush',
                        params: { hello: 'world' },
                    }),
                { tabId, documentId },
            );
            await expect.poll(() => page.evaluate(() => window.received)).toEqual({ hello: 'world' });
        });

        test("is there for the page's first script when the service worker has stopped", async ({ page, backgroundPage }) => {
            const firstScript = `<!doctype html><script>
                window.firstScript = navigator.duckduckgo.createMessageBridge('aiChat')
                    .request('getAIChatNativeConfigValues')
                    .then(() => 'answered', (e) => e.message);
            </script>`;
            await page.route(PAGE_URL, (route) => route.fulfill({ contentType: 'text/html', body: firstScript }));
            const serviceWorker = await serviceWorkerControl(page, backgroundPage);
            await serviceWorker.stop();

            await page.reload();

            expect(await page.evaluate(() => window.firstScript)).toBe('Feature not found: aiChat');
        });
    });
});
