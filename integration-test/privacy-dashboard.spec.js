import { test, expect } from './helpers/playwrightHarness';
import backgroundWait from './helpers/backgroundWait';
import { routeFromLocalhost } from './helpers/testPages';
import { overridePrivacyConfig } from './helpers/testConfig';
import { getPlatform, isChromiumEmbedded } from './helpers/platform';

const testSite = 'https://privacy-test-pages.site/privacy-protections/request-blocking/';

test.describe('Test privacy dashboard', () => {
    test('Should load the dashboard with correct link text', async ({ context, backgroundPage, page, backgroundNetworkContext }) => {
        await overridePrivacyConfig(backgroundNetworkContext, 'serviceworker-blocking.json');
        await backgroundWait.forExtensionLoaded(context);
        await backgroundWait.forAllConfiguration(backgroundPage);
        await routeFromLocalhost(page);

        await page.goto(testSite, { waitUntil: 'networkidle' });
        await page.bringToFront();
        await page.click('#start');

        const panelUrl = await backgroundPage.evaluate(
            async (defaultPopupKey) => {
                const currentTab = await globalThis.dbg.utils.getCurrentTab();
                const popup = chrome.runtime.getManifest()[defaultPopupKey].default_popup;
                return chrome.runtime.getURL(`${popup}?tabId=${currentTab.id}`);
            },
            getPlatform() === 'firefox' ? 'browser_action' : 'action',
        );

        const panel = await context.newPage();
        await panel.goto(panelUrl);
        await panel.bringToFront();

        const links = await linksText(panel);
        expect(links).toEqual(['Connection Is Encrypted', 'Requests Blocked from Loading', 'No Third-Party Requests Found']);

        if (isChromiumEmbedded()) {
            await expect(panel.locator('body')).toHaveClass(/appearance--windows/);
            await expect(panel.locator('.primary-hero')).toHaveCSS('padding-top', '16px');
            await expect(panel.locator('.search')).toBeHidden();

            const body = panel.locator('body');
            const popupHeight = () => body.evaluate((element) => element.offsetHeight);
            const primaryHeight = await popupHeight();
            expect(primaryHeight).toBeGreaterThan(0);
            expect(primaryHeight).toBeLessThanOrEqual(600);

            await panel.locator('[aria-label="View Connection Information"]').click();
            await expect(panel.locator('[data-current="true"] [data-page="connection"]')).toBeVisible();
            await expect.poll(popupHeight).toBeGreaterThan(0);
            await expect.poll(popupHeight).toBeLessThan(primaryHeight);

            await panel.locator('[data-current="true"] .top-nav__back').click();
            await expect.poll(popupHeight).toBe(primaryHeight);
        }
    });
});

async function linksText(panel) {
    // the list of CSS selectors for the main-nav links
    const links = [
        '[aria-label="View Connection Information"]',
        '[aria-label="View Tracker Companies"]',
        '[aria-label="View Non-Tracker Companies"]',
    ];

    // create 1 combined css selector for all elements
    const cssSelector = links.join(',');

    // we don't want to make any assertions until the elements are rendered
    await panel.waitForFunction((selector) => document.querySelectorAll(selector).length === 3, cssSelector);

    // now we can read the text-content of each element
    return panel.evaluate((selector) => {
        const elements = Array.from(document.querySelectorAll(selector));
        return elements.map((li) => {
            return li.textContent.trim();
        });
    }, cssSelector);
}
