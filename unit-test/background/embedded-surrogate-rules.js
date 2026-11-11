import browser from 'webextension-polyfill';
import EmbeddedSurrogateRules from '../../shared/js/background/components/embedded-surrogate-rules';

const SURROGATE_LIST = 'domain.com/analytics.js application/javascript\n\ndomain.com/ga.js application/javascript\n\n';

function surrogateTds() {
    return {
        trackers: {
            'google-analytics.com': {
                domain: 'google-analytics.com',
                owner: { name: 'Google LLC' },
                default: 'block',
                rules: [
                    { rule: 'google-analytics\\.com\\/ga\\.js', surrogate: 'ga.js' },
                    { rule: 'google-analytics\\.com\\/collect', action: 'block' },
                    { rule: 'google-analytics\\.com\\/missing\\.js', surrogate: 'missing.js' },
                ],
            },
        },
        entities: { 'Google LLC': { domains: ['google.com', 'google-analytics.com'] } },
        domains: { 'google.com': 'Google LLC', 'google-analytics.com': 'Google LLC' },
        cnames: {},
    };
}

describe('EmbeddedSurrogateRules', () => {
    let nativeMessaging;
    let dynamicRules;

    beforeEach(() => {
        dynamicRules = [];
        nativeMessaging = {
            notify: jasmine.createSpy('notify').and.resolveTo(),
            request: jasmine.createSpy('request').and.resolveTo({ updated: true, version: 'etag-1', data: surrogateTds() }),
        };
        spyOn(chrome.declarativeNetRequest, 'getDynamicRules').and.callFake(async () => dynamicRules);
        spyOn(chrome.declarativeNetRequest, 'updateDynamicRules').and.callFake(async ({ removeRuleIds, addRules }) => {
            dynamicRules = dynamicRules.filter((rule) => !removeRuleIds.includes(rule.id)).concat(addRules);
        });
        spyOn(globalThis, 'fetch').and.callFake(async () => new Response(SURROGATE_LIST));
        spyOn(browser.alarms, 'create');
    });

    it('installs surrogate redirect rules from the native tracker data', async () => {
        const surrogateRules = new EmbeddedSurrogateRules({ nativeMessaging });
        await surrogateRules.ready;

        expect(nativeMessaging.request).toHaveBeenCalledWith('getResourceIfNew', { name: 'surrogateTds', version: 'unknown' });
        expect(await surrogateRules.getInstalledVersion()).toBe('etag-1');

        const rules = dynamicRules.filter((rule) => rule.condition.requestDomains?.[0] !== 'etag.invalid');
        expect(rules.map(({ action, condition }) => [action.type, condition.urlFilter, action.redirect?.extensionPath])).toEqual([
            // Surrogate script not bundled with the extension: blocked
            ['block', '||google-analytics.com/missing.js', undefined],
            ['redirect', '||google-analytics.com/ga.js', '/web_accessible_resources/ga.js'],
        ]);
    });

    it('schedules periodic refreshes', () => {
        // eslint-disable-next-line no-new
        new EmbeddedSurrogateRules({ nativeMessaging });
        expect(browser.alarms.create).toHaveBeenCalledWith('refreshSurrogateRules', jasmine.objectContaining({ periodInMinutes: 30 }));
    });

    it('keeps the installed rules when the tracker data is unchanged', async () => {
        const surrogateRules = new EmbeddedSurrogateRules({ nativeMessaging });
        await surrogateRules.ready;
        const installed = dynamicRules;
        chrome.declarativeNetRequest.updateDynamicRules.calls.reset();
        nativeMessaging.request.and.resolveTo({ updated: false });

        await surrogateRules.refresh();

        expect(nativeMessaging.request).toHaveBeenCalledWith('getResourceIfNew', { name: 'surrogateTds', version: 'etag-1' });
        expect(chrome.declarativeNetRequest.updateDynamicRules).not.toHaveBeenCalled();
        expect(dynamicRules).toBe(installed);
    });

    it('replaces all rules when the tracker data changes', async () => {
        const surrogateRules = new EmbeddedSurrogateRules({ nativeMessaging });
        await surrogateRules.ready;
        const tds = surrogateTds();
        tds.trackers['google-analytics.com'].rules = [{ rule: 'google-analytics\\.com\\/analytics\\.js', surrogate: 'analytics.js' }];
        nativeMessaging.request.and.resolveTo({ updated: true, version: 'etag-2', data: tds });

        await surrogateRules.refresh();

        expect(await surrogateRules.getInstalledVersion()).toBe('etag-2');
        const urlFilters = dynamicRules.map((rule) => rule.condition.urlFilter);
        expect(urlFilters).toContain('||google-analytics.com/analytics.js');
        expect(urlFilters).not.toContain('||google-analytics.com/ga.js');
        expect(new Set(dynamicRules.map((rule) => rule.id)).size).toBe(dynamicRules.length);
    });

    it('logs and keeps working when the native request fails', async () => {
        const log = jasmine.createSpy('log');
        nativeMessaging.request.and.rejectWith(new Error('no data'));
        const surrogateRules = new EmbeddedSurrogateRules({ nativeMessaging, log });
        await surrogateRules.ready;

        expect(log).toHaveBeenCalledWith(jasmine.stringContaining('no data'));
        expect(dynamicRules).toEqual([]);

        nativeMessaging.request.and.resolveTo({ updated: true, version: 'etag-1', data: surrogateTds() });
        await surrogateRules.refresh();
        expect(await surrogateRules.getInstalledVersion()).toBe('etag-1');
    });
});
