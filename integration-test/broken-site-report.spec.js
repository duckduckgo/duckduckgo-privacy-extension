import { test, expect, mockAtb } from './helpers/playwrightHarness';
import backgroundWait from './helpers/backgroundWait';
import { routeFromLocalhost } from './helpers/testPages';
import { listenForBreakageReport, pixelBrowserSuffix } from './helpers/pixels';
import { getPlatform, isChromiumEmbedded, isFirefox } from './helpers/platform.js';

// The chromium-embedded build does not include ATB, so no atb parameter is
// expected in its breakage reports.
function expectCorrectAtbParam(pixel) {
    expect(pixel.params.atb).toBe(isChromiumEmbedded() ? undefined : mockAtb.version);
}

test.describe('Broken site reports', () => {
    test('Sends broken site reports with current page context', async ({ context, backgroundPage, page, backgroundNetworkContext }) => {
        await backgroundWait.forExtensionLoaded(context);
        await routeFromLocalhost(page);
        const breakageReport = listenForBreakageReport(backgroundNetworkContext);
        const extensionVersion = require(`../browsers/${getPlatform()}/manifest.json`).version;

        await page.goto('https://privacy-test-pages.site/', { waitUntil: 'networkidle' });
        await page.bringToFront();
        await backgroundPage.evaluate(() => globalThis.components.dashboardMessaging.submitBrokenSiteReport({ category: 'dislike' }));
        const pixel = await breakageReport;
        expectCorrectAtbParam(pixel);
        expect(pixel).toMatchObject({
            name: 'epbf' + pixelBrowserSuffix,
            params: {
                adAttributionRequests: '',
                blockedTrackers: '',
                category: 'dislike',
                errorDescriptions: '[]',
                extensionVersion,
                ignoreRequests: '',
                ignoredByUserRequests: '',
                // jsPerformance: '',
                // locale: 'en-GB',
                noActionRequests: '',
                openerContext: 'external',
                performanceWarning: 'false',
                protectionsState: 'true',
                remoteConfigEtag: 'test',
                remoteConfigVersion: '1697802863205',
                siteUrl: 'https://privacy-test-pages.site/',
                surrogates: '',
                tds: 'test',
                upgradedHttps: 'false',
                urlParametersRemoved: 'false',
                userRefreshCount: '0',
            },
        });
        // jsPerformance may be undefined if content-scope-scripts breakageReporting feature isn't enabled
        if (pixel.params.jsPerformance) {
            expect(pixel.params.jsPerformance).toMatch(/^[0-9]+$/);
        }
        expect(pixel.params.locale).toMatch(/^[a-z]{2}-[A-Z]{2}$/);
    });

    test('Includes correct metadata when blocklist fetch fails', async ({ context, backgroundPage, page, backgroundNetworkContext }) => {
        // On Firefox the extension fetches and applies its config during context
        // creation, before the test body can register the abort route below.
        test.skip(isFirefox(), 'Cannot simulate missing remote config on Firefox');

        // block all CDN requests
        context.route('https://staticcdn.duckduckgo.com/**/*', (route) => {
            return route.abort();
        });
        // The chromium-embedded build bundles the Windows config.
        const bundledConfigName = isChromiumEmbedded() ? 'windows-config' : 'extension-config';
        const bundledConfigEtag = require('../shared/data/etags.json')[isChromiumEmbedded() ? 'windows-config-etag' : 'config-etag'];
        const bundledConfigVersion = String(require(`../shared/data/bundled/${bundledConfigName}.json`).version);
        await backgroundWait.forExtensionLoaded(context);
        await routeFromLocalhost(page);
        const breakageReport = listenForBreakageReport(backgroundNetworkContext);
        await page.goto('https://privacy-test-pages.site/', { waitUntil: 'networkidle' });
        await page.bringToFront();
        await backgroundPage.evaluate(() => globalThis.components.dashboardMessaging.submitBrokenSiteReport({ category: 'dislike' }));
        const pixel = await breakageReport;
        expectCorrectAtbParam(pixel);
        expect(pixel).toMatchObject({
            name: 'epbf' + pixelBrowserSuffix,
            params: {
                adAttributionRequests: '',
                blockedTrackers: '',
                category: 'dislike',
                errorDescriptions: '[]',
                ignoreRequests: '',
                ignoredByUserRequests: '',
                // jsPerformance: '',
                // locale: 'en-GB',
                noActionRequests: '',
                openerContext: 'external',
                performanceWarning: 'false',
                protectionsState: 'true',
                remoteConfigEtag: bundledConfigEtag,
                remoteConfigVersion: bundledConfigVersion,
                siteUrl: 'https://privacy-test-pages.site/',
                surrogates: '',
                tds: '',
                upgradedHttps: 'false',
                urlParametersRemoved: 'false',
                userRefreshCount: '0',
            },
        });
    });
});
