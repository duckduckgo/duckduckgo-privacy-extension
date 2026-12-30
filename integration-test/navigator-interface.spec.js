import { test, expect } from './helpers/playwrightHarness';
import backgroundWait from './helpers/backgroundWait';
import { TEST_SERVER_ORIGIN } from './helpers/testPages';
import { isChromiumEmbedded } from './helpers/platform';

// The chromium-embedded build names the browser it is part of, not itself.
const expectedPlatform = isChromiumEmbedded() ? 'windows' : 'extension';

test.describe('navigatorInterface', () => {
    test('injects navigator.duckduckgo interface into pages', async ({ backgroundPage, page, context, manifestVersion }) => {
        await backgroundWait.forExtensionLoaded(context);
        await backgroundWait.forAllConfiguration(backgroundPage);
        if (manifestVersion === 3) {
            // wait for content-script registration to complete
            await backgroundPage.evaluate(() => {
                return globalThis.components.scriptInjection.ready;
            });
        }
        await page.goto('https://privacy-test-pages.site/features/navigator-interface.html');

        // Ensure the test page's detection code runs after the content script
        // injects navigator.duckduckgo. Otherwise, the race condition causes
        // the test to fail occasionally.
        await page.waitForFunction(() => 'duckduckgo' in navigator);
        await page.evaluate(() => window.detectInterface());

        expect(await page.locator('#interface').innerText()).toBe('interface: true');
        expect(await page.locator('#isDuckDuckGo').innerText()).toBe('isDuckDuckGo: true');
        expect(await page.locator('#platform').innerText()).toBe(`platform: ${expectedPlatform}`);
    });

    // duckduckgo.com gets the interface before the background has answered.
    test('names the platform on duckduckgo.com', async ({ backgroundPage, page, context, manifestVersion }) => {
        await backgroundWait.forExtensionLoaded(context);
        await backgroundWait.forAllConfiguration(backgroundPage);
        if (manifestVersion === 3) {
            await backgroundPage.evaluate(() => globalThis.components.scriptInjection.ready);
        }
        const url = 'https://duckduckgo.com/navigator-interface-test';
        await page.route(url, (route) =>
            route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>navigator interface</title>' }),
        );
        await page.goto(url);
        await page.waitForFunction(() => 'duckduckgo' in navigator);
        expect(await page.evaluate(() => navigator.duckduckgo.platform)).toBe(expectedPlatform);
    });

    test('does not inject into localhost', async ({ page, context }) => {
        await backgroundWait.forExtensionLoaded(context);
        await page.goto(`${TEST_SERVER_ORIGIN}/features/navigator-interface.html`);
        expect(await page.locator('#interface').innerText()).toBe('interface: false');
        expect(await page.locator('#isDuckDuckGo').innerText()).toBe('isDuckDuckGo: false');
    });
});
