import browser from 'webextension-polyfill';
import EmbeddedSurrogateRules, { generateSurrogateAllowlistRules } from '../../shared/js/background/components/embedded-surrogate-rules';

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

function privacyConfig(version, allowlistedTrackers, state = 'enabled') {
    return { version, features: { trackerAllowlist: { state, settings: { allowlistedTrackers } } } };
}

const GA_ALLOWLIST = {
    'google-analytics.com': {
        rules: [
            { rule: 'google-analytics.com/ga.js', domains: ['allowlisted.example'], reason: 'test' },
            { rule: 'google-analytics.com/missing.js', domains: ['<all>'], reason: 'test' },
        ],
    },
    // Not a tracker with surrogates: can't affect a redirect.
    'other-tracker.example': { rules: [{ rule: 'other-tracker.example/script.js', domains: ['<all>'], reason: 'test' }] },
};

const isEtagRule = (rule) => rule.condition.requestDomains?.[0] === 'etag.invalid';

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
        expect((await surrogateRules.getInstalledVersions()).tds).toBe('etag-1');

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

        expect((await surrogateRules.getInstalledVersions()).tds).toBe('etag-2');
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
        expect((await surrogateRules.getInstalledVersions()).tds).toBe('etag-1');
    });

    describe('tracker allowlist', () => {
        it('adds allow rules that take priority over the surrogate redirects', async () => {
            const getConfig = async () => privacyConfig(42, GA_ALLOWLIST);
            const surrogateRules = new EmbeddedSurrogateRules({ nativeMessaging, getConfig });
            await surrogateRules.ready;

            const redirect = dynamicRules.find((rule) => rule.action.type === 'redirect');
            const allowRules = dynamicRules.filter((rule) => rule.action.type === 'allow' && !isEtagRule(rule));
            expect(allowRules.map(({ condition }) => [condition.urlFilter, condition.initiatorDomains])).toEqual([
                ['||google-analytics.com/missing.js', undefined],
                ['||google-analytics.com/ga.js', ['allowlisted.example']],
            ]);
            for (const rule of allowRules) {
                expect(rule.priority).toBeGreaterThan(redirect.priority);
            }
            expect(new Set(dynamicRules.map((rule) => rule.id)).size).toBe(dynamicRules.length);
            expect(await surrogateRules.getInstalledVersions()).toEqual({ tds: 'etag-1', config: '42' });
        });

        it('leaves out entries for trackers without surrogates', () => {
            const rules = generateSurrogateAllowlistRules(privacyConfig(1, GA_ALLOWLIST), surrogateTds());
            expect(rules.some((rule) => rule.condition.urlFilter?.includes('other-tracker.example'))).toBeFalse();
            expect(rules.length).toBe(2);
        });

        it('applies the entries whatever the feature state, like the native content blocker', () => {
            const rules = generateSurrogateAllowlistRules(privacyConfig(1, GA_ALLOWLIST, 'disabled'), surrogateTds());
            expect(rules.length).toBe(2);
        });

        it('regenerates the rules when only the config changes', async () => {
            let config = privacyConfig(1, {});
            const surrogateRules = new EmbeddedSurrogateRules({ nativeMessaging, getConfig: async () => config });
            await surrogateRules.ready;
            expect(dynamicRules.filter((rule) => rule.action.type === 'allow' && !isEtagRule(rule))).toEqual([]);

            config = privacyConfig(2, GA_ALLOWLIST);
            await surrogateRules.refresh();

            // The TDS is requested again, as the extension doesn't keep it.
            expect(nativeMessaging.request).toHaveBeenCalledWith('getResourceIfNew', { name: 'surrogateTds', version: 'unknown' });
            expect(await surrogateRules.getInstalledVersions()).toEqual({ tds: 'etag-1', config: '2' });
            expect(dynamicRules.filter((rule) => rule.action.type === 'allow' && !isEtagRule(rule)).length).toBe(2);
        });

        it('does not regenerate the rules when neither the config nor the TDS changes', async () => {
            const getConfig = async () => privacyConfig(1, GA_ALLOWLIST);
            const surrogateRules = new EmbeddedSurrogateRules({ nativeMessaging, getConfig });
            await surrogateRules.ready;
            chrome.declarativeNetRequest.updateDynamicRules.calls.reset();
            nativeMessaging.request.and.resolveTo({ updated: false });

            await surrogateRules.refresh();

            expect(nativeMessaging.request).toHaveBeenCalledWith('getResourceIfNew', { name: 'surrogateTds', version: 'etag-1' });
            expect(chrome.declarativeNetRequest.updateDynamicRules).not.toHaveBeenCalled();
        });

        it('still installs the surrogate redirects when the config is unavailable', async () => {
            const log = jasmine.createSpy('log');
            const getConfig = () => Promise.reject(new Error('config unavailable'));
            const surrogateRules = new EmbeddedSurrogateRules({ nativeMessaging, getConfig, log });
            await surrogateRules.ready;

            expect(log).toHaveBeenCalledWith(jasmine.stringContaining('config unavailable'));
            expect(dynamicRules.some((rule) => rule.action.type === 'redirect')).toBeTrue();
            expect(await surrogateRules.getInstalledVersions()).toEqual({ tds: 'etag-1', config: 'none' });
        });
    });
});
