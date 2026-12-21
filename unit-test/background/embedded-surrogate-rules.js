import browser from 'webextension-polyfill';
import EmbeddedSurrogateRules, { generateSurrogateAllowlistRules } from '../../shared/js/background/components/embedded-surrogate-rules';
import { USER_ALLOWLIST_RULE_ID } from '../../shared/js/background/dnr-utils';
import { forgetExtensionVersion, getExtensionVersion } from '../../shared/js/background/wrapper';
import settings from '../../shared/js/background/settings';
const settingHelper = require('../helpers/settings');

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

/** A stand-in for SurrogateRedirectionSetting or UserAllowlistSync, whose value tests change with `set`. */
function fakeSource(key, value, ready = Promise.resolve()) {
    const listeners = [];
    return {
        [key]: value,
        ready,
        addEventListener: (type, listener) => listeners.push(listener),
        set(newValue) {
            this[key] = newValue;
            listeners.forEach((listener) => listener());
        },
    };
}

/** Redirection on, no user allowlist and no config, unless `options` says otherwise. */
function createRules(options) {
    return new EmbeddedSurrogateRules({
        getConfig: async () => null,
        redirectionSetting: fakeSource('enabled', true),
        userAllowlist: fakeSource('domains', []),
        ...options,
    });
}

describe('EmbeddedSurrogateRules', () => {
    let nativeMessaging;
    let dynamicRules;

    beforeEach(() => {
        settingHelper.stub();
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
        spyOn(browser.alarms, 'get').and.resolveTo(undefined);
        spyOn(browser.alarms, 'create');
    });

    it('installs surrogate redirect rules from the native tracker data', async () => {
        const surrogateRules = createRules({ nativeMessaging });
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

    it('schedules periodic refreshes', async () => {
        await createRules({ nativeMessaging }).ready;
        expect(browser.alarms.create).toHaveBeenCalledWith('refreshSurrogateRules', jasmine.objectContaining({ periodInMinutes: 30 }));
    });

    it('keeps an existing refresh alarm', async () => {
        browser.alarms.get.and.resolveTo({ name: 'refreshSurrogateRules', scheduledTime: 0, periodInMinutes: 30 });
        await createRules({ nativeMessaging }).ready;
        expect(browser.alarms.create).not.toHaveBeenCalled();
    });

    it('keeps the installed rules when the tracker data is unchanged', async () => {
        const surrogateRules = createRules({ nativeMessaging });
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
        const surrogateRules = createRules({ nativeMessaging });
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

    it('saves the versions the rules were made from with the etag rule, in the tds rule ID range', async () => {
        const surrogateRules = createRules({ nativeMessaging });
        await surrogateRules.ready;

        expect(settings.getSetting('declarative_net_request-tds')).toEqual(
            jasmine.objectContaining({ etag: 'etag-1', config: 'none', extensionVersion: getExtensionVersion() }),
        );
        expect(dynamicRules.find(isEtagRule)).toEqual(jasmine.objectContaining({ id: 1 }));
        expect(dynamicRules.every((rule) => rule.id >= 1 && rule.id <= 10000)).toBeTrue();
    });

    it('regenerates the rules when the extension version changes', async () => {
        const surrogateRules = createRules({ nativeMessaging });
        await surrogateRules.ready;
        nativeMessaging.request.calls.reset();

        spyOn(browser.runtime, 'getManifest').and.returnValue(/** @type {any} */ ({ version: '9999.1.1' }));
        forgetExtensionVersion();
        try {
            await surrogateRules.refresh();
        } finally {
            forgetExtensionVersion();
        }

        expect(nativeMessaging.request).toHaveBeenCalledWith('getResourceIfNew', { name: 'surrogateTds', version: 'unknown' });
        expect(settings.getSetting('declarative_net_request-tds').extensionVersion).toBe('9999.1.1');
    });

    it('regenerates the rules when they were removed', async () => {
        const surrogateRules = createRules({ nativeMessaging });
        await surrogateRules.ready;
        nativeMessaging.request.calls.reset();
        dynamicRules = [];

        await surrogateRules.refresh();

        expect(nativeMessaging.request).toHaveBeenCalledWith('getResourceIfNew', { name: 'surrogateTds', version: 'unknown' });
        expect(dynamicRules.some((rule) => rule.action.type === 'redirect')).toBeTrue();
    });

    it('logs and keeps working when the native request fails', async () => {
        const log = jasmine.createSpy('log');
        nativeMessaging.request.and.rejectWith(new Error('no data'));
        const surrogateRules = createRules({ nativeMessaging, log });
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
            const surrogateRules = createRules({ nativeMessaging, getConfig });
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
            const surrogateRules = createRules({ nativeMessaging, getConfig: async () => config });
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
            const surrogateRules = createRules({ nativeMessaging, getConfig });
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
            const surrogateRules = createRules({ nativeMessaging, getConfig, log });
            await surrogateRules.ready;

            expect(log).toHaveBeenCalledWith(jasmine.stringContaining('config unavailable'));
            expect(dynamicRules.some((rule) => rule.action.type === 'redirect')).toBeTrue();
            expect(await surrogateRules.getInstalledVersions()).toEqual({ tds: 'etag-1', config: 'none' });
        });
    });

    describe('surrogate redirection setting', () => {
        it('installs nothing while redirection is disabled', async () => {
            const redirectionSetting = fakeSource('enabled', false);
            const surrogateRules = createRules({ nativeMessaging, redirectionSetting });
            await surrogateRules.ready;

            expect(nativeMessaging.request).not.toHaveBeenCalled();
            expect(dynamicRules).toEqual([]);
        });

        it('installs the rules when redirection turns on, and removes them all when it turns off', async () => {
            const redirectionSetting = fakeSource('enabled', false);
            const surrogateRules = createRules({ nativeMessaging, redirectionSetting });
            await surrogateRules.ready;

            redirectionSetting.set(true);
            await surrogateRules.refresh();
            expect(dynamicRules.some((rule) => rule.action.type === 'redirect')).toBeTrue();

            redirectionSetting.set(false);
            await surrogateRules.refresh();
            expect(dynamicRules).toEqual([]);
            expect(settings.getSetting('declarative_net_request-tds')).toBeUndefined();

            // Turning on again regenerates the rules, as the versions they were made from were removed too.
            nativeMessaging.request.calls.reset();
            redirectionSetting.set(true);
            await surrogateRules.refresh();
            expect(nativeMessaging.request).toHaveBeenCalledWith('getResourceIfNew', { name: 'surrogateTds', version: 'unknown' });
            expect(dynamicRules.some((rule) => rule.action.type === 'redirect')).toBeTrue();
        });

        it('writes nothing while disabled when there is nothing to remove', async () => {
            const surrogateRules = createRules({ nativeMessaging, redirectionSetting: fakeSource('enabled', false) });
            await surrogateRules.ready;
            await surrogateRules.refresh();
            expect(chrome.declarativeNetRequest.updateDynamicRules).not.toHaveBeenCalled();
        });

        it('leaves the installed rules alone until the setting is known', async () => {
            let settingKnown;
            const redirectionSetting = fakeSource(
                'enabled',
                false,
                new Promise((resolve) => {
                    settingKnown = resolve;
                }),
            );
            dynamicRules = [
                {
                    id: 1,
                    priority: 1,
                    action: { type: 'allow' },
                    condition: { urlFilter: 'etag-1', requestDomains: ['etag.invalid'] },
                },
            ];
            settings.updateSetting('declarative_net_request-tds', { etag: 'etag-1', config: 'none', extensionVersion: getExtensionVersion() });
            const surrogateRules = createRules({ nativeMessaging, redirectionSetting });
            await Promise.resolve();
            expect(chrome.declarativeNetRequest.updateDynamicRules).not.toHaveBeenCalled();

            redirectionSetting.enabled = true;
            settingKnown();
            await surrogateRules.ready;
            expect(nativeMessaging.request).toHaveBeenCalledWith('getResourceIfNew', { name: 'surrogateTds', version: 'etag-1' });
        });
    });

    describe('user allowlist', () => {
        const userAllowlistRule = () => dynamicRules.find((rule) => rule.id === USER_ALLOWLIST_RULE_ID);

        it('stops redirects on allowlisted sites with a higher priority allowAllRequests rule', async () => {
            const userAllowlist = fakeSource('domains', ['Example.COM', 'not a domain', 'other.example']);
            const surrogateRules = createRules({ nativeMessaging, userAllowlist });
            await surrogateRules.ready;

            const rule = userAllowlistRule();
            expect(rule.action.type).toBe('allowAllRequests');
            expect(rule.condition.resourceTypes).toEqual(['main_frame']);
            expect(rule.condition.requestDomains).toEqual(['example.com', 'other.example']);
            for (const other of dynamicRules.filter((r) => r !== rule)) {
                expect(rule.priority).toBeGreaterThan(other.priority);
            }
        });

        it('updates only the user allowlist rule when the allowlist changes', async () => {
            const userAllowlist = fakeSource('domains', []);
            const surrogateRules = createRules({ nativeMessaging, userAllowlist });
            await surrogateRules.ready;
            expect(userAllowlistRule()).toBeUndefined();
            const otherRules = [...dynamicRules];
            chrome.declarativeNetRequest.updateDynamicRules.calls.reset();

            userAllowlist.set(['site.example']);
            await surrogateRules.updateUserAllowlistRule();
            expect(userAllowlistRule().condition.requestDomains).toEqual(['site.example']);
            expect(dynamicRules.filter((rule) => rule.id !== USER_ALLOWLIST_RULE_ID)).toEqual(otherRules);
            for (const [{ removeRuleIds }] of chrome.declarativeNetRequest.updateDynamicRules.calls.allArgs()) {
                expect(removeRuleIds).toEqual([USER_ALLOWLIST_RULE_ID]);
            }

            userAllowlist.set([]);
            await surrogateRules.updateUserAllowlistRule();
            expect(userAllowlistRule()).toBeUndefined();
        });

        it('does not rewrite an unchanged user allowlist rule', async () => {
            const userAllowlist = fakeSource('domains', ['site.example']);
            const surrogateRules = createRules({ nativeMessaging, userAllowlist });
            await surrogateRules.ready;
            chrome.declarativeNetRequest.updateDynamicRules.calls.reset();

            await surrogateRules.updateUserAllowlistRule();
            expect(chrome.declarativeNetRequest.updateDynamicRules).not.toHaveBeenCalled();
        });

        it('adds no rule while redirection is disabled', async () => {
            const redirectionSetting = fakeSource('enabled', false);
            const userAllowlist = fakeSource('domains', []);
            const surrogateRules = createRules({ nativeMessaging, redirectionSetting, userAllowlist });
            await surrogateRules.ready;

            userAllowlist.set(['site.example']);
            await surrogateRules.updateUserAllowlistRule();
            expect(dynamicRules).toEqual([]);
        });
    });
});
