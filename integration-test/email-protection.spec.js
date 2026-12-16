import { test, expect } from './helpers/playwrightHarness';
import backgroundWait from './helpers/backgroundWait';
import { isChromiumEmbedded } from './helpers/platform';

const WEB_APP_URL = 'https://duckduckgo.com/email/';

// Stands in for the Email Protection web app and records what the browser tells it.
const WEB_APP = `<!doctype html><title>Email Protection</title><script>
    window.told = [];
    window.addEventListener('message', ({ source, data }) => {
        if (source === window && ('isApp' in data || 'signMeIn' in data || 'deviceSignedIn' in data)) window.told.push(data);
    });
</script>`;

const ACCOUNT = { userName: 'dax', nextAlias: 'abc123', token: 'secret-token' };
const CAPABILITIES = { addUserData: true, getUserData: true, removeUserData: true };

/**
 * Answers the emailProtection bridge as the browser does, from an account the test sets.
 * @param {import('@playwright/test').Worker} backgroundPage
 * @param {typeof ACCOUNT | null} account
 */
async function mockBrowser(backgroundPage, account) {
    await backgroundPage.evaluate((initialAccount) => {
        globalThis.emailProtection = { calls: [], account: initialAccount };
        globalThis.chrome.ddg = {
            sendBridgeMessage: async (_documentId, { featureName, method, params }) => {
                const state = globalThis.emailProtection;
                if (featureName !== 'emailProtection') throw new Error(`Feature not found: ${featureName}`);
                state.calls.push({ method, params });
                switch (method) {
                    case 'getUserData':
                        return state.account ? { userData: state.account } : {};
                    case 'storeUserData':
                        state.account = { userName: params.userName, nextAlias: 'abc123', token: params.token };
                        return {};
                    case 'removeUserData':
                        state.account = null;
                        return {};
                }
                throw new Error(`Method not found: ${method}`);
            },
        };
    }, account);
}

/**
 * @param {{ backgroundPage: import('@playwright/test').Worker, context: import('@playwright/test').BrowserContext, page: import('@playwright/test').Page }} fixtures
 * @param {typeof ACCOUNT | null} account
 * @param {string} [url]
 */
async function openWebApp({ backgroundPage, context, page }, account, url = WEB_APP_URL) {
    await backgroundWait.forExtensionLoaded(context);
    await mockBrowser(backgroundPage, account);
    await page.route(url, (route) => route.fulfill({ contentType: 'text/html', body: WEB_APP }));
    await page.goto(url);
}

/** @param {import('@playwright/test').Page} page */
function told(page) {
    return page.evaluate(() => window.told);
}

test.describe('Email Protection web app', () => {
    test.skip(!isChromiumEmbedded(), 'Email Protection sign-in is only included in the chromium-embedded build');

    // The pages duckduckgo-autofill speaks to the web app on: any path that starts with /email, so /emails too.
    for (const url of [
        'https://duckduckgo.com/email',
        'https://duckduckgo.com/email/',
        'https://duckduckgo.com/email?origin=extension',
        'https://duckduckgo.com/email/settings',
        'https://duckduckgo.com/emails',
        'https://www.duckduckgo.com/email/',
    ]) {
        test(`is offered a sign-in on ${url}`, async ({ backgroundPage, context, page }) => {
            await openWebApp({ backgroundPage, context, page }, null, url);

            await expect.poll(() => told(page)).toEqual([{ isApp: false }, { signMeIn: true }]);
        });
    }

    for (const url of [
        'https://duckduckgo.com/',
        'https://duckduckgo.com/settings/email',
        'https://a.b.duckduckgo.com/email/',
        'https://example.com/email/',
    ]) {
        test(`is not reached from ${url}`, async ({ backgroundPage, context, page }) => {
            await openWebApp({ backgroundPage, context, page }, ACCOUNT, url);
            await page.waitForTimeout(1000);

            expect(await told(page)).toEqual([]);
            expect(await backgroundPage.evaluate(() => globalThis.emailProtection.calls)).toEqual([]);
        });
    }

    test('signs the browser in with the account the web app sends', async ({ backgroundPage, context, page }) => {
        await openWebApp({ backgroundPage, context, page }, null);
        await expect.poll(() => told(page)).toHaveLength(2);

        await page.evaluate(() => {
            window.postMessage({ addUserData: { userName: 'dax', token: 'secret-token', cohort: 'q' } }, window.origin);
        });

        await expect
            .poll(() => told(page))
            .toEqual([
                { isApp: false },
                { signMeIn: true },
                { isApp: false },
                { deviceSignedIn: { value: true, shouldLog: true, userData: ACCOUNT, capabilities: CAPABILITIES } },
            ]);
        const calls = await backgroundPage.evaluate(() => globalThis.emailProtection.calls);
        expect(calls).toContainEqual({ method: 'storeUserData', params: { userName: 'dax', token: 'secret-token', cohort: 'q' } });
    });

    test('signs the browser out when the web app asks', async ({ backgroundPage, context, page }) => {
        await openWebApp({ backgroundPage, context, page }, ACCOUNT);
        await expect.poll(() => told(page)).toHaveLength(2);

        await page.evaluate(() => window.postMessage({ removeUserData: true }, window.origin));

        await expect
            .poll(() => told(page))
            .toEqual([
                { isApp: false },
                { deviceSignedIn: { value: true, shouldLog: false, userData: ACCOUNT, capabilities: CAPABILITIES } },
                { deviceSignedIn: { value: false } },
            ]);
        await expect
            .poll(() => backgroundPage.evaluate(() => globalThis.emailProtection.calls.map(({ method }) => method)))
            .toContain('removeUserData');
    });

    test('learns of a sign-out elsewhere from the browser', async ({ backgroundPage, context, page }) => {
        await openWebApp({ backgroundPage, context, page }, ACCOUNT);
        await expect.poll(() => told(page)).toHaveLength(2);

        await backgroundPage.evaluate(async (url) => {
            globalThis.emailProtection.account = null;
            const [tab] = await chrome.tabs.query({ url });
            const { documentId } = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 });
            await globalThis.components.injectedMessaging.deliverPush(tab.id, documentId, {
                context: 'contentScopeScripts',
                featureName: 'emailProtection',
                subscriptionName: 'accountChanged',
            });
        }, WEB_APP_URL);

        await expect.poll(() => told(page)).toHaveLength(3);
        expect((await told(page))[2]).toEqual({ deviceSignedIn: { value: false } });
    });
});
