import { test, expect } from './helpers/playwrightHarness';
import backgroundWait from './helpers/backgroundWait';
import { serviceWorkerControl } from './helpers/serviceWorker';
import { isFirefox } from './helpers/platform';

const PAGE_URL = 'https://example.com/';

/** @param {import('@playwright/test').Page} page */
function waitForContentScopeScripts(page) {
    // navigator.duckduckgo is defined by content-scope-scripts once it has its settings.
    return page.waitForFunction(() => typeof navigator.duckduckgo === 'object');
}

test('content-scope-scripts initialises on the page whose navigation wakes the service worker', async ({
    backgroundPage,
    context,
    page,
}) => {
    test.skip(isFirefox(), 'The Firefox build has a persistent background page, not a service worker');
    await backgroundWait.forExtensionLoaded(context);
    await backgroundWait.forAllConfiguration(backgroundPage);
    await context.route('https://example.com/**', (route) =>
        route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>test</title>' }),
    );
    await page.goto(`${PAGE_URL}?before`);
    // A reload makes sure the background tracks the tab before the worker stops.
    await page.reload();
    await waitForContentScopeScripts(page);

    const serviceWorker = await serviceWorkerControl(page, backgroundPage);
    await serviceWorker.stop();

    // The navigation wakes the worker, and the page's content scripts ask it for their settings
    // before the privacy config has loaded.
    await page.goto(`${PAGE_URL}?after`);
    await waitForContentScopeScripts(page);
    expect(await page.evaluate(() => typeof navigator.duckduckgo)).toBe('object');
});
