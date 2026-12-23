import browser from 'webextension-polyfill';
import NTPMessaging from '../../shared/js/background/components/ntp-messaging';
import { NewTabTrackerStats } from '../../shared/js/background/newtab-tracker-stats';
import { TrackerStats } from '../../shared/js/background/classes/tracker-stats';
import { MockSettings } from '../helpers/mocks';
import { setToSessionStorage } from '../../shared/js/background/wrapper';
import { emitter, TrackerBlockedEvent } from '../../shared/js/background/before-request';

describe('NTPMessaging component', () => {
    /** @type {NTPMessaging} */
    let ntpMessaging;
    /** @type {MockSettings} */
    let settings;
    /** @type {NewTabTrackerStats} */
    let newTabTrackerStats;
    let changedListeners;
    /** @type {Map<string, import('../../shared/js/background/components/ntp-activity').SiteActivity>} */
    let activitySites;
    /** @type {jasmine.Spy} */
    let removeDomain;
    /** @type {any} */
    let ntpActivity;
    /**
     * Subscription events broadcast with runtime.sendMessage.
     * @type {any[]}
     */
    let pushed;
    /**
     * TrackerBlockedEvent listeners there before each test: NTPMessaging and
     * NewTabTrackerStats each add one, which afterEach removes.
     * @type {Function[]}
     */
    let trackerBlockedListeners;

    const favorite = { id: '7', title: 'Example', url: 'https://www.example.co.uk/a?b' };
    const pageFavorite = {
        ...favorite,
        etldPlusOne: 'example.co.uk',
        favicon: { src: '/_favicon/?pageUrl=https%3A%2F%2Fwww.example.co.uk%2Fa%3Fb&size=64&', maxAvailableSize: 64 },
    };

    /**
     * Minimal stand-in for a runtime Port connected to the NTP page.
     */
    function createFakePort() {
        return {
            name: 'specialPages',
            posted: [],
            postMessage(msg) {
                this.posted.push(msg);
            },
            sender: {},
        };
    }

    /**
     * A port from the NTP page in tab `id`.
     * @param {number} [id]
     */
    function createTabPort(id = 7) {
        return { ...createFakePort(), sender: { tab: { id } } };
    }

    // The browser's prefs for the page's choices.
    const SEARCH = 'ddg.new_tab_page.search.visible';
    const FAVORITES = 'ddg.new_tab_page.favorites.visible';
    const PROTECTIONS = 'ddg.new_tab_page.protections_report.visible';
    const DUCK_AI = 'ddg.new_tab_page.search.duck_ai.visible';
    const THEME = 'browser.theme.color_scheme2';
    const BACKGROUND = 'ddg.new_tab_page.background';
    const USER_COLOR = 'ddg.new_tab_page.user_color';

    /**
     * Stands in for chrome.settingsPrivate over the prefs for the theme, background, Sections
     * and Duck.ai choice the browser keeps. Like the browser, it refuses any other
     * pref and a value of the wrong type.
     */
    function fakeSettingsPrivate() {
        /** @type {Record<string, unknown>} */
        const prefs = {
            [SEARCH]: true,
            [FAVORITES]: true,
            [PROTECTIONS]: true,
            [DUCK_AI]: true,
            [THEME]: 0,
            // Empty until one is picked.
            [BACKGROUND]: {},
            [USER_COLOR]: '',
        };
        /** @type {((prefs: {key: string, value: unknown}[]) => void)[]} */
        const listeners = [];
        const fake = {
            getPref: jasmine.createSpy('getPref').and.callFake(async (name) => ({ key: name, value: prefs[name] })),
            setPref: jasmine.createSpy('setPref').and.callFake(async (name, value) => {
                if (!(name in prefs) || typeof value !== typeof prefs[name]) {
                    return false;
                }
                prefs[name] = value;
                // As the browser does, reports the change on its own, after the write.
                setTimeout(() => fake.reportChange(name));
                return true;
            }),
            onPrefsChanged: { addListener: (listener) => listeners.push(listener) },
            /** Reports pref `name` changed, as a change made anywhere would be. */
            reportChange(name) {
                listeners.forEach((listener) => listener([{ key: name, value: prefs[name] }]));
            },
        };
        return fake;
    }

    /** Lets the browser's change reports, and the reads they start, run. */
    async function settle() {
        for (let i = 0; i < 3; i++) {
            await new Promise((resolve) => setTimeout(resolve));
        }
    }

    /**
     * Build a request message in the content-scope-scripts messaging format the page sends.
     */
    function requestMessage(method, params = {}, id = 'test-id-1') {
        return { context: 'specialPages', featureName: 'newTabPage', method, params, id };
    }

    /**
     * Build a notification message (no id) in the content-scope-scripts messaging format.
     */
    function notificationMessage(method, params = {}) {
        return { context: 'specialPages', featureName: 'newTabPage', method, params };
    }

    beforeEach(() => {
        trackerBlockedListeners = emitter.listeners(TrackerBlockedEvent.eventName);
        pushed = [];
        spyOn(browser.runtime, 'sendMessage').and.callFake((msg) => {
            pushed.push(msg);
            return Promise.resolve();
        });
        // An open New Tab Page, as runtime.getContexts reports it (the shim's getURL returns the path as is).
        chrome.runtime.ContextType = { TAB: 'TAB' };
        chrome.runtime.getContexts = () => Promise.resolve([{ documentUrl: 'ntp/index.html' }]);
        changedListeners = [];
        chrome.ddg = {
            getFavorites: () => Promise.resolve([favorite]),
            moveFavorite: jasmine.createSpy('moveFavorite').and.resolveTo(),
            showAddFavoriteBubble: jasmine.createSpy('showAddFavoriteBubble').and.resolveTo(true),
            onFavoritesChanged: { addListener: (listener) => changedListeners.push(listener) },
            onBurnStarted: { addListener() {} },
            isNewTabPageCustomizerRequested: jasmine.createSpy('isNewTabPageCustomizerRequested').and.resolveTo(false),
            reportEvent: jasmine.createSpy('reportEvent').and.resolveTo(),
        };
        chrome.settingsPrivate = fakeSettingsPrivate();
        settings = new MockSettings();
        newTabTrackerStats = new NewTabTrackerStats(new TrackerStats());
        activitySites = new Map();
        removeDomain = jasmine.createSpy('removeDomain').and.returnValue(Promise.resolve());
        ntpActivity = Object.assign(new EventTarget(), { getSites: () => Promise.resolve(activitySites), removeDomain });
        // @ts-ignore - MockSettings and ntpActivity stand in for Settings and NTPActivity
        ntpMessaging = new NTPMessaging({ settings, newTabTrackerStats, ntpActivity });
    });

    afterEach(() => {
        delete chrome.ddg;
        delete chrome.runtime.getContexts;
        delete chrome.runtime.ContextType;
        delete chrome.settingsPrivate;
        // Past 10, eventemitter2 logs a memory leak warning with console.error,
        // which tests spying on console.error would see.
        for (const listener of emitter.listeners(TrackerBlockedEvent.eventName)) {
            if (!trackerBlockedListeners.includes(listener)) {
                emitter.off(TrackerBlockedEvent.eventName, listener);
            }
        }
    });

    it('answers initialSetup with the browser choices, completed, and whether its tab opens the customize panel', async () => {
        chrome.ddg.isNewTabPageCustomizerRequested.and.resolveTo(true);
        await chrome.settingsPrivate.setPref(THEME, 2);
        const result = await ntpMessaging.handleRequest('initialSetup', undefined, createTabPort());

        expect(chrome.ddg.isNewTabPageCustomizerRequested).toHaveBeenCalledOnceWith(7);
        expect(result.widgets).toEqual([{ id: 'omnibar' }, { id: 'favorites' }, { id: 'protections' }]);
        expect(result.widgetConfigs).toEqual([
            { id: 'omnibar', visibility: 'visible' },
            { id: 'favorites', visibility: 'visible' },
            { id: 'protections', visibility: 'visible' },
        ]);
        // No background or custom color is picked yet, and images are not supported.
        expect(result.customizer).toEqual({ theme: 'dark', userColor: null, background: { kind: 'default' }, userImages: [] });
        expect(result.settings).toEqual({ customizerDrawer: { state: 'enabled', autoOpen: true } });
        expect(result.platform).toEqual({ name: 'windows' });
        expect(['development', 'production']).toContain(result.env);
        expect(typeof result.locale).toBe('string');
        expect(result.updateNotification).toBeNull();
    });

    it('answers the omnibar config with the browser Duck.ai choice', async () => {
        expect(await ntpMessaging.handleRequest('omnibar_getConfig', undefined, createTabPort())).toEqual({
            mode: 'search',
            enableAi: true,
            showAiSetting: false,
            enableRecentAiChats: false,
        });
    });

    it("sends the omnibar config to the browser, leaving the pages to the browser's report", async () => {
        const sender = createTabPort();

        // @ts-ignore - fake port
        await ntpMessaging.onMessage(notificationMessage('omnibar_setConfig', { mode: 'ai', enableAi: false }), sender);

        expect(chrome.settingsPrivate.setPref).toHaveBeenCalledOnceWith(DUCK_AI, false);
        expect(sender.posted).toEqual([]);
        await settle();
        // In search mode, so a page in Duck.ai mode returns to search.
        expect(pushed.map((msg) => [msg.subscriptionName, msg.params])).toEqual([
            ['omnibar_onConfigUpdate', { mode: 'search', showAiSetting: false, enableRecentAiChats: false, enableAi: false }],
        ]);
    });

    it('leaves the Duck.ai choice as it is for an omnibar config without it', async () => {
        // @ts-ignore - fake port
        await ntpMessaging.onMessage(notificationMessage('omnibar_setConfig', { mode: 'ai' }), createTabPort());

        expect(chrome.settingsPrivate.setPref).not.toHaveBeenCalled();
    });

    it('rejects an omnibar config whose Duck.ai choice is not a boolean, before telling the browser', async () => {
        const consoleError = spyOn(console, 'error');
        // @ts-ignore - fake port
        await ntpMessaging.onMessage(notificationMessage('omnibar_setConfig', { enableAi: 'yes' }), createTabPort());

        expect(chrome.settingsPrivate.setPref).not.toHaveBeenCalled();
        expect(consoleError).toHaveBeenCalledWith(
            'NTP omnibar_setConfig failed:',
            jasmine.objectContaining({ message: 'enableAi must be a boolean' }),
        );
    });

    it("sends a new theme to the browser, leaving the pages to the browser's report", async () => {
        const sender = createTabPort();

        // @ts-ignore - fake port
        await ntpMessaging.onMessage(notificationMessage('customizer_setTheme', { theme: 'dark' }), sender);

        // The browser color scheme's value for dark.
        expect(chrome.settingsPrivate.setPref).toHaveBeenCalledOnceWith(THEME, 2);
        expect(pushed).toEqual([]);
        await settle();
        expect(pushed.map((msg) => [msg.subscriptionName, msg.params])).toEqual([['customizer_onThemeUpdate', { theme: 'dark' }]]);
    });

    describe('background', () => {
        it('answers initialSetup with the background and custom color the browser keeps', async () => {
            await chrome.settingsPrivate.setPref(BACKGROUND, { kind: 'gradient', value: 'gradient02.01' });
            await chrome.settingsPrivate.setPref(USER_COLOR, '#17afa8');

            const result = await ntpMessaging.handleRequest('initialSetup', undefined, createTabPort());

            expect(result.customizer.background).toEqual({ kind: 'gradient', value: 'gradient02.01' });
            expect(result.customizer.userColor).toEqual({ kind: 'hex', value: '#17afa8' });
        });

        it("sends a new color or gradient to the browser, leaving the pages to the browser's report", async () => {
            const sender = createTabPort();

            // @ts-ignore - fake port
            await ntpMessaging.onMessage(
                notificationMessage('customizer_setBackground', { background: { kind: 'color', value: 'color05' } }),
                sender,
            );

            // The custom color is left as it is.
            expect(chrome.settingsPrivate.setPref).toHaveBeenCalledOnceWith(BACKGROUND, { kind: 'color', value: 'color05' });
            expect(pushed).toEqual([]);
            await settle();
            expect(pushed.map((msg) => [msg.subscriptionName, msg.params])).toEqual([
                ['customizer_onBackgroundUpdate', { background: { kind: 'color', value: 'color05' } }],
            ]);
        });

        it('keeps a custom color as the one the page offers again', async () => {
            // @ts-ignore - fake port
            await ntpMessaging.onMessage(
                notificationMessage('customizer_setBackground', { background: { kind: 'hex', value: '#17afa8' } }),
                createTabPort(),
            );

            expect(chrome.settingsPrivate.setPref.calls.allArgs()).toEqual([
                [BACKGROUND, { kind: 'hex', value: '#17afa8' }],
                [USER_COLOR, '#17afa8'],
            ]);
            await settle();
            expect(pushed.map((msg) => [msg.subscriptionName, msg.params])).toEqual([
                ['customizer_onBackgroundUpdate', { background: { kind: 'hex', value: '#17afa8' } }],
                ['customizer_onColorUpdate', { userColor: { kind: 'hex', value: '#17afa8' } }],
            ]);
        });

        it('sends the default back to the browser', async () => {
            await chrome.settingsPrivate.setPref(BACKGROUND, { kind: 'color', value: 'color05' });

            // @ts-ignore - fake port
            await ntpMessaging.onMessage(
                notificationMessage('customizer_setBackground', { background: { kind: 'default' } }),
                createTabPort(),
            );

            expect(chrome.settingsPrivate.setPref).toHaveBeenCalledWith(BACKGROUND, { kind: 'default' });
            expect((await ntpMessaging.handleRequest('initialSetup', undefined, createTabPort())).customizer.background).toEqual({
                kind: 'default',
            });
        });

        it('sends only the sender the background and custom color the browser keeps, when it refuses a background', async () => {
            await chrome.settingsPrivate.setPref(BACKGROUND, { kind: 'color', value: 'color05' });
            await chrome.settingsPrivate.setPref(USER_COLOR, '#17afa8');
            await settle();
            pushed = [];
            const sender = createTabPort();
            const consoleError = spyOn(console, 'error');
            chrome.settingsPrivate.setPref.and.resolveTo(false);

            // @ts-ignore - fake port
            await ntpMessaging.onMessage(
                notificationMessage('customizer_setBackground', { background: { kind: 'hex', value: '#000000' } }),
                sender,
            );
            await settle();

            expect(consoleError).toHaveBeenCalledOnceWith(
                'NTP customizer_setBackground failed:',
                jasmine.objectContaining({ message: `the browser refused ${BACKGROUND}` }),
            );
            expect(sender.posted.map(({ subscriptionName, params }) => [subscriptionName, params])).toEqual([
                ['customizer_onBackgroundUpdate', { background: { kind: 'color', value: 'color05' } }],
                ['customizer_onColorUpdate', { userColor: { kind: 'hex', value: '#17afa8' } }],
            ]);
            expect(pushed).toEqual([]);
        });

        it('still sets up the page, with the default background and no custom color, on a browser without their prefs', async () => {
            const getPref = chrome.settingsPrivate.getPref;
            chrome.settingsPrivate.getPref = async (name) => {
                if (name === BACKGROUND || name === USER_COLOR) {
                    throw new Error(`Pref ${name} does not exist`);
                }
                return getPref(name);
            };
            const consoleWarn = spyOn(console, 'warn');

            const result = await ntpMessaging.handleRequest('initialSetup', undefined, createTabPort());

            expect(result.customizer.background).toEqual({ kind: 'default' });
            expect(result.customizer.userColor).toBeNull();
            expect(consoleWarn).toHaveBeenCalledWith('NTP background unknown, showing the default:', jasmine.any(Error));
            expect(consoleWarn).toHaveBeenCalledWith('NTP custom color unknown, offering none:', jasmine.any(Error));
        });

        it("shows the default for a color or gradient the page doesn't have", async () => {
            for (const background of [
                { kind: 'color', value: 'color20' },
                { kind: 'gradient', value: 'gradient08' },
                { kind: 'color', value: 'toString' },
            ]) {
                await chrome.settingsPrivate.setPref(BACKGROUND, background);

                const result = await ntpMessaging.handleRequest('initialSetup', undefined, createTabPort());

                expect(result.customizer.background).withContext(background.value).toEqual({ kind: 'default' });
            }
        });

        it('reports each background picked to the browser, for its pixel, every time', async () => {
            for (const background of [
                { kind: 'color', value: 'color05' },
                { kind: 'hex', value: '#17afa8' },
                { kind: 'gradient', value: 'gradient02.01' },
                { kind: 'gradient', value: 'gradient02.01' },
                { kind: 'default' },
            ]) {
                // @ts-ignore - fake port
                await ntpMessaging.onMessage(notificationMessage('customizer_setBackground', { background }), createTabPort());
            }

            // With no tab, so the browser counts the same pick twice.
            expect(chrome.ddg.reportEvent.calls.allArgs()).toEqual([
                ['ntp_background_selected_solid_color'],
                ['ntp_background_selected_solid_color'],
                ['ntp_background_selected_gradient'],
                ['ntp_background_selected_gradient'],
                ['ntp_background_reset'],
            ]);
        });

        it('reports no background the browser refuses', async () => {
            spyOn(console, 'error');
            chrome.settingsPrivate.setPref.and.resolveTo(false);

            // @ts-ignore - fake port
            await ntpMessaging.onMessage(
                notificationMessage('customizer_setBackground', { background: { kind: 'color', value: 'color05' } }),
                createTabPort(),
            );

            expect(chrome.ddg.reportEvent).not.toHaveBeenCalled();
        });

        it('keeps the background picked when the browser cannot take its report', async () => {
            chrome.ddg.reportEvent.and.rejectWith(new Error('chrome.ddg.reportEvent is unavailable'));
            const consoleWarn = spyOn(console, 'warn');
            const consoleError = spyOn(console, 'error');
            const sender = createTabPort();

            // @ts-ignore - fake port
            await ntpMessaging.onMessage(
                notificationMessage('customizer_setBackground', { background: { kind: 'color', value: 'color05' } }),
                sender,
            );

            expect(consoleWarn).toHaveBeenCalledWith('NTP ntp_background_selected_solid_color not reported:', jasmine.any(Error));
            expect(consoleError).not.toHaveBeenCalled();
            // Not undone on the page.
            expect(sender.posted).toEqual([]);
            expect((await chrome.settingsPrivate.getPref(BACKGROUND)).value).toEqual({ kind: 'color', value: 'color05' });
        });
    });

    it('sends every open page the changes the browser reports, made anywhere', async () => {
        // As duck://settings would make them.
        await chrome.settingsPrivate.setPref(FAVORITES, false);
        await settle();
        await chrome.settingsPrivate.setPref(THEME, 2);
        await settle();
        // A Chromium pref the browser shares too, which no page shows.
        chrome.settingsPrivate.reportChange('browser.show_home_button');
        await settle();

        expect(pushed.map(({ subscriptionName, params }) => ({ subscriptionName, params }))).toEqual([
            {
                subscriptionName: 'widgets_onConfigUpdated',
                params: [
                    { id: 'omnibar', visibility: 'visible' },
                    { id: 'favorites', visibility: 'hidden' },
                    { id: 'protections', visibility: 'visible' },
                ],
            },
            { subscriptionName: 'customizer_onThemeUpdate', params: { theme: 'dark' } },
        ]);
    });

    it('logs the changes the browser refuses and sends only the sender the state it keeps', async () => {
        const sender = createTabPort();
        const consoleError = spyOn(console, 'error');
        chrome.settingsPrivate.setPref.and.resolveTo(false);
        // @ts-ignore - fake port
        const notify = (name, data) => ntpMessaging.onMessage(notificationMessage(name, data), sender);

        await notify('customizer_setTheme', { theme: 'dark' });
        await notify('widgets_setConfig', [{ id: 'favorites', visibility: 'hidden' }]);
        await notify('omnibar_setConfig', { mode: 'ai', enableAi: false });
        // Checked before the browser is told, and undone all the same.
        await notify('customizer_setTheme', { theme: 'sepia' });
        await settle();

        expect(consoleError.calls.allArgs().map(([message, error]) => [message, error.message])).toEqual([
            ['NTP customizer_setTheme failed:', `the browser refused ${THEME}`],
            ['NTP widgets_setConfig failed:', `the browser refused ${FAVORITES}`],
            ['NTP omnibar_setConfig failed:', `the browser refused ${DUCK_AI}`],
            ['NTP customizer_setTheme failed:', 'theme must be light, dark or system'],
        ]);
        expect(sender.posted.map(({ subscriptionName, params }) => ({ subscriptionName, params }))).toEqual([
            { subscriptionName: 'customizer_onThemeUpdate', params: { theme: 'system' } },
            {
                subscriptionName: 'widgets_onConfigUpdated',
                params: ['omnibar', 'favorites', 'protections'].map((id) => ({ id, visibility: 'visible' })),
            },
            {
                subscriptionName: 'omnibar_onConfigUpdate',
                params: { mode: 'search', showAiSetting: false, enableRecentAiChats: false, enableAi: true },
            },
            { subscriptionName: 'customizer_onThemeUpdate', params: { theme: 'system' } },
        ]);
        expect(pushed).toEqual([]);
    });

    it('rejects a theme but light, dark and system, before telling the browser', async () => {
        const consoleError = spyOn(console, 'error');
        for (const theme of ['sepia', undefined]) {
            // @ts-ignore - fake port
            await ntpMessaging.onMessage(notificationMessage('customizer_setTheme', { theme }), createTabPort());
        }

        expect(chrome.settingsPrivate.setPref).not.toHaveBeenCalled();
        expect(consoleError.calls.allArgs().map(([, error]) => error.message)).toEqual([
            'theme must be light, dark or system',
            'theme must be light, dark or system',
        ]);
    });

    it('sets several Sections at once, and sends the pages the change whole, though the browser reports each', async () => {
        const sender = createTabPort();
        // @ts-ignore - fake port
        await ntpMessaging.onMessage(
            notificationMessage('widgets_setConfig', [
                { id: 'omnibar', visibility: 'hidden' },
                { id: 'protections', visibility: 'hidden' },
            ]),
            sender,
        );
        await settle();

        expect(chrome.settingsPrivate.setPref.calls.allArgs()).toEqual([
            [SEARCH, false],
            [PROTECTIONS, false],
        ]);
        expect(sender.posted).toEqual([]);
        expect(pushed.map((msg) => [msg.subscriptionName, msg.params])).toEqual([
            [
                'widgets_onConfigUpdated',
                [
                    { id: 'omnibar', visibility: 'hidden' },
                    { id: 'favorites', visibility: 'visible' },
                    { id: 'protections', visibility: 'hidden' },
                ],
            ],
        ]);
    });

    it('rejects widget configs naming an unknown widget or visibility, before telling the browser', async () => {
        const port = createTabPort();
        const consoleError = spyOn(console, 'error');
        for (const configs of [
            [
                { id: 'favorites', visibility: 'hidden' },
                { id: 'nextSteps', visibility: 'hidden' },
            ],
            [
                { id: 'favorites', visibility: 'hidden' },
                { id: 'constructor', visibility: 'hidden' },
            ],
            [{ id: 'favorites', visibility: 'collapsed' }],
            { id: 'favorites', visibility: 'hidden' },
        ]) {
            // @ts-ignore - fake port
            await ntpMessaging.onMessage(notificationMessage('widgets_setConfig', configs), port);
        }

        expect(chrome.settingsPrivate.setPref).not.toHaveBeenCalled();
        expect(consoleError.calls.allArgs().map(([, error]) => error.message)).toEqual([
            'unknown widget id "nextSteps"',
            'unknown widget id "constructor"',
            'visibility must be visible or hidden',
            'expected a list of widget configs',
        ]);
    });

    it('still sets up a page with no tab, with the customizer closed', async () => {
        const port = createFakePort();
        // @ts-ignore - fake port
        await ntpMessaging.onMessage(requestMessage('initialSetup'), port);

        expect(chrome.ddg.isNewTabPageCustomizerRequested).not.toHaveBeenCalled();
        expect(port.posted[0].error).toBeUndefined();
        expect(port.posted[0].result.settings.customizerDrawer.autoOpen).toBe(false);
    });

    it('still sets up the page, with the customizer closed, when the browser refuses the auto-open check', async () => {
        chrome.ddg.isNewTabPageCustomizerRequested.and.rejectWith(new Error('not a New Tab Page'));
        const port = createTabPort();
        // @ts-ignore - fake port
        await ntpMessaging.onMessage(requestMessage('initialSetup'), port);

        expect(port.posted[0].error).toBeUndefined();
        expect(port.posted[0].result.settings.customizerDrawer.autoOpen).toBe(false);
    });

    it('answers the stubbed widget requests with empty data', async () => {
        expect(await ntpMessaging.handleRequest('omnibar_getSuggestions', { term: 'test' })).toEqual({
            suggestions: { topHits: [], duckduckgoSuggestions: [], localSuggestions: [] },
        });
        expect(await ntpMessaging.handleRequest('favorites_getConfig')).toEqual({ expansion: 'expanded' });
        expect(await ntpMessaging.handleRequest('protections_getConfig')).toEqual({
            expansion: 'expanded',
            feed: 'privacy-stats',
            showProtectionsReportNewLabel: false,
        });
        expect(await ntpMessaging.handleRequest('activity_getUrls')).toEqual({ urls: [], totalTrackersBlocked: 0 });
        expect(await ntpMessaging.handleRequest('activity_getDataForUrls', { urls: [] })).toEqual({ activity: [] });
    });

    it('answers protections_getData with the total blocked count', async () => {
        const now = Date.now();
        newTabTrackerStats.stats.increment('Google', now);
        newTabTrackerStats.stats.increment('Google', now);
        newTabTrackerStats.stats.increment('Facebook', now);

        const result = await ntpMessaging.handleRequest('protections_getData');
        expect(result).toEqual({ totalCount: 3, totalCookiePopUpsBlocked: null });
    });

    it('answers stats_getData with per-company counts, mapping "other" to the NTP identifier and placing it last', async () => {
        const now = Date.now();
        const stats = newTabTrackerStats.stats;
        // 'other' has the highest count, but must still be listed last
        for (let i = 0; i < 5; i++) {
            stats.increment(NewTabTrackerStats.otherCompaniesKey, now);
        }
        stats.increment('Google', now);
        stats.increment('Google', now);
        stats.increment('Facebook', now);

        const result = await ntpMessaging.handleRequest('stats_getData');
        expect(result.trackerCompanies).toEqual([
            { displayName: 'Google', count: 2 },
            { displayName: 'Facebook', count: 1 },
            { displayName: '__other__', count: 5 },
        ]);
    });

    it('empties the tracker total and company list on a burn, once they are restored, and pushes that', async () => {
        let burn;
        chrome.ddg = { onBurnStarted: { addListener: (listener) => (burn = listener) } };
        let restore;
        const statsRestored = new Promise((resolve) => (restore = resolve));
        // @ts-ignore - MockSettings and ntpActivity stand in for Settings and NTPActivity
        ntpMessaging = new NTPMessaging({ settings, newTabTrackerStats, statsRestored, ntpActivity });
        delete chrome.ddg;
        const syncToStorage = spyOn(newTabTrackerStats, 'syncToStorage').and.resolveTo();

        const burned = burn({ trigger: 'in-session' });
        // the restore lands after the burn started
        newTabTrackerStats.stats.increment('Google', Date.now());
        restore();
        await burned;

        expect(pushed.map((msg) => msg.params)).toEqual([{ totalCount: 0, totalCookiePopUpsBlocked: null }, { trackerCompanies: [] }]);
        expect(syncToStorage).toHaveBeenCalled();
    });

    describe('cookie pop-ups', () => {
        /** @type {EventTarget} */
        let cpm;
        /** @type {any} */
        let cookiePopupStats;
        let enabled;

        /** @param {Partial<import('../../shared/js/background/components/cookie-prompt-management').PopupHandledDetail>} [detail] */
        function popupHandled(detail = {}) {
            const full = { tabUrl: 'https://example.com/a', incognito: false, duration: 1200, totalClicks: 3, ...detail };
            cpm.dispatchEvent(new CustomEvent('popupHandled', { detail: full }));
        }

        beforeEach(() => {
            cpm = new EventTarget();
            enabled = true;
            cookiePopupStats = Object.assign(new EventTarget(), {
                restored: Promise.resolve(),
                totals: { totalPopUpsBlocked: 4, totalClicks: 0, totalSeconds: 0 },
                record: jasmine.createSpy('record').and.resolveTo(),
            });
            ntpActivity.recordCookiePopUp = jasmine.createSpy('recordCookiePopUp').and.resolveTo();
            ntpMessaging = new NTPMessaging({
                // @ts-ignore - MockSettings and ntpActivity stand in for Settings and NTPActivity
                settings,
                newTabTrackerStats,
                ntpActivity,
                cpm,
                cookiePopupStats,
                cookiePopupStatsEnabled: async () => enabled,
            });
        });

        it('answers protections_getData with the cookie pop-ups blocked, once they are restored', async () => {
            let restore;
            cookiePopupStats.restored = new Promise((resolve) => (restore = resolve));
            const answer = ntpMessaging.handleRequest('protections_getData');
            cookiePopupStats.totals = { totalPopUpsBlocked: 9, totalClicks: 0, totalSeconds: 0 };
            restore();

            expect(await answer).toEqual({ totalCount: 0, totalCookiePopUpsBlocked: 9 });
        });

        it('neither counts nor shows them when cookie pop-up stats are off', async () => {
            enabled = false;
            popupHandled();
            await settle();

            expect(cookiePopupStats.record).not.toHaveBeenCalled();
            expect(ntpActivity.recordCookiePopUp).not.toHaveBeenCalled();
            expect(await ntpMessaging.handleRequest('protections_getData')).toEqual({ totalCount: 0, totalCookiePopUpsBlocked: null });
            expect((await ntpMessaging.handleRequest('protections_getConfig')).showProtectionsReportNewLabel).toBeFalse();
        });

        it('shows the New label for a week from the first time the page asks', async () => {
            const DAY = 24 * 60 * 60 * 1000;
            const start = Date.now();
            const now = spyOn(Date, 'now');
            const showsLabelAt = async (time) => {
                now.and.returnValue(time);
                return (await ntpMessaging.handleRequest('protections_getConfig')).showProtectionsReportNewLabel;
            };

            expect(await showsLabelAt(start)).toBeTrue();
            expect(await showsLabelAt(start + 6 * DAY)).toBeTrue();
            expect(await showsLabelAt(start + 8 * DAY)).toBeFalse();
        });

        it('counts each pop-up handled and marks its site in the activity feed', async () => {
            popupHandled();
            await settle();

            expect(cookiePopupStats.record).toHaveBeenCalledOnceWith({ duration: 1200, totalClicks: 3 });
            expect(ntpActivity.recordCookiePopUp).toHaveBeenCalledOnceWith('https://example.com/a');
        });

        it('counts none in incognito, as Windows counts none in Fire windows', async () => {
            popupHandled({ incognito: true });
            await settle();

            expect(cookiePopupStats.record).not.toHaveBeenCalled();
            expect(ntpActivity.recordCookiePopUp).not.toHaveBeenCalled();
        });

        it('pushes the protections data when the cookie pop-up stats change', async () => {
            cookiePopupStats.totals = { totalPopUpsBlocked: 5, totalClicks: 0, totalSeconds: 0 };
            cookiePopupStats.dispatchEvent(new Event('change'));
            await settle();

            expect(pushed.map((msg) => [msg.subscriptionName, msg.params])).toEqual([
                ['protections_onDataUpdate', { totalCount: 0, totalCookiePopUpsBlocked: 5 }],
                ['stats_onDataUpdate', { trackerCompanies: [] }],
            ]);
        });
    });

    describe('activity feed', () => {
        const MINUTE = 60 * 1000;

        beforeEach(() => {
            const now = Date.now();
            activitySites.set('example.com', {
                pages: [
                    { url: 'https://www.example.com/b', title: 'Page B', lastVisitTime: now - 5 * MINUTE },
                    // untitled pages are not listed
                    { url: 'https://www.example.com/', title: ' ', lastVisitTime: now - 6 * MINUTE },
                    { url: 'http://example.com/a', title: 'Page A', lastVisitTime: now - 30 * 60 * MINUTE },
                ],
                trackersFound: true,
                trackersBlocked: 3,
                companies: ['Google', 'Facebook'],
                cookiePopUpBlocked: false,
            });
            activitySites.set('plain.example', {
                pages: [{ url: 'http://plain.example/', title: 'Plain', lastVisitTime: now }],
                trackersFound: false,
                trackersBlocked: 0,
                companies: [],
                cookiePopUpBlocked: true,
            });
        });

        it('lists sites by their https URL unless none of their pages is https', async () => {
            expect(await ntpMessaging.handleRequest('activity_getUrls')).toEqual({
                urls: ['https://example.com/', 'http://plain.example/'],
                totalTrackersBlocked: 3,
            });
        });

        it('answers activity_getDataForUrls with the requested sites that have activity', async () => {
            const { activity } = await ntpMessaging.handleRequest('activity_getDataForUrls', {
                urls: ['https://example.com/', 'https://gone.example/', 'http://plain.example/'],
            });

            expect(activity.map(({ url }) => url)).toEqual(['https://example.com/', 'http://plain.example/']);
            expect(activity[0]).toEqual({
                title: 'example.com',
                url: 'https://example.com/',
                etldPlusOne: 'example.com',
                favicon: { src: '/_favicon/?pageUrl=https%3A%2F%2Fwww.example.com%2Fb&size=64&', maxAvailableSize: 64 },
                trackingStatus: { totalCount: 3, trackerCompanies: [{ displayName: 'Google' }, { displayName: 'Facebook' }] },
                trackersFound: true,
                history: [
                    { title: 'Page B', url: 'https://www.example.com/b', relativeTime: '5 minutes ago' },
                    { title: 'Page A', url: 'http://example.com/a', relativeTime: '1 day ago' },
                ],
                favorite: false,
                cookiePopUpBlocked: null,
            });
            expect(activity[1]).toEqual(
                jasmine.objectContaining({
                    trackingStatus: { totalCount: 0, trackerCompanies: [] },
                    trackersFound: false,
                    history: [{ title: 'Plain', url: 'http://plain.example/', relativeTime: 'now' }],
                    cookiePopUpBlocked: null,
                }),
            );
        });

        it('marks the sites with a cookie pop-up handled when cookie pop-up stats are on', async () => {
            // @ts-ignore - MockSettings and ntpActivity stand in for Settings and NTPActivity
            ntpMessaging = new NTPMessaging({ settings, newTabTrackerStats, ntpActivity, cookiePopupStatsEnabled: async () => true });

            const { activity } = await ntpMessaging.handleRequest('activity_getDataForUrls', {
                urls: ['https://example.com/', 'http://plain.example/'],
            });

            expect(activity.map(({ cookiePopUpBlocked }) => cookiePopUpBlocked)).toEqual([false, true]);
        });

        it('lists at most 10 pages for a site', async () => {
            const pageUrls = Array.from({ length: 12 }, (_, i) => `https://many.example/${i}`);
            activitySites.set('many.example', {
                pages: pageUrls.map((url, i) => ({ url, title: `Page ${i}`, lastVisitTime: Date.now() - i })),
                trackersFound: false,
                trackersBlocked: 0,
                companies: [],
            });

            const { activity } = await ntpMessaging.handleRequest('activity_getDataForUrls', { urls: ['https://many.example/'] });
            expect(activity[0].history.map(({ url }) => url)).toEqual(pageUrls.slice(0, 10));
        });

        it('removes a site from the feed', async () => {
            // @ts-ignore - fake port
            await ntpMessaging.onMessage(notificationMessage('activity_removeItem', { url: 'https://example.com/' }), createFakePort());
            expect(removeDomain).toHaveBeenCalledOnceWith('example.com');
        });

        it('pushes the changed sites that still have activity as patches', async () => {
            const urlInfo = { urls: ['https://example.com/', 'http://plain.example/'], totalTrackersBlocked: 3 };

            await ntpMessaging.pushActivityUpdate(['plain.example', 'gone.example', 'plain.example']);
            await ntpMessaging.pushActivityUpdate(['gone.example']);

            expect(pushed.map(({ subscriptionName }) => subscriptionName)).toEqual(['activity_onDataPatch', 'activity_onDataPatch']);
            expect(pushed[0].params).toEqual({ ...urlInfo, patch: jasmine.objectContaining({ url: 'http://plain.example/' }) });
            expect(pushed[1].params).toEqual(urlInfo);
        });
    });

    it('opens searches and suggestions from the omnibar', async () => {
        const openUrl = spyOn(ntpMessaging, 'openUrl');
        const port = createFakePort();

        // @ts-ignore - fake port
        await ntpMessaging.onMessage(notificationMessage('omnibar_submitSearch', { term: 'a b', target: 'same-tab' }), port);
        expect(openUrl).toHaveBeenCalledWith('https://duckduckgo.com/?q=a%20b', 'same-tab', port);

        const suggestion = { kind: 'phrase', phrase: 'query' };
        // @ts-ignore - fake port
        await ntpMessaging.onMessage(notificationMessage('omnibar_openSuggestion', { suggestion, target: 'same-tab' }), port);
        expect(openUrl).toHaveBeenCalledWith('https://duckduckgo.com/?q=query', 'same-tab', port);

        // @ts-ignore - fake port
        await ntpMessaging.onMessage(
            notificationMessage('favorites_open', { id: 'x', url: 'https://example.com/', target: 'new-tab' }),
            port,
        );
        // favorites and activity links open new tabs in the background
        expect(openUrl).toHaveBeenCalledWith('https://example.com/', 'new-tab', port, false);

        // @ts-ignore - fake port
        await ntpMessaging.onMessage(notificationMessage('activity_open', { url: 'https://example.com/a', target: 'new-tab' }), port);
        expect(openUrl).toHaveBeenCalledWith('https://example.com/a', 'new-tab', port, false);
    });

    it('opens new tabs next to the NTP, same-tab links in the NTP and new-window links in a window', () => {
        const create = spyOn(browser.tabs, 'create').and.returnValue(Promise.resolve({}));
        const update = spyOn(browser.tabs, 'update').and.returnValue(Promise.resolve({}));
        const createWindow = spyOn(browser.windows, 'create').and.returnValue(Promise.resolve({}));
        const port = { ...createFakePort(), sender: { tab: { id: 7, index: 2, windowId: 3 } } };

        // @ts-ignore - fake port
        ntpMessaging.openUrl('https://a.example/', 'new-tab', port);
        expect(create).toHaveBeenCalledWith({ url: 'https://a.example/', active: true, windowId: 3, index: 3, openerTabId: 7 });

        // @ts-ignore - fake port
        ntpMessaging.openUrl('https://a.example/', 'new-tab', port, false);
        expect(create).toHaveBeenCalledWith({ url: 'https://a.example/', active: false, windowId: 3, index: 3, openerTabId: 7 });

        // @ts-ignore - fake port
        ntpMessaging.openUrl('https://b.example/', 'same-tab', port);
        expect(update).toHaveBeenCalledWith(7, { url: 'https://b.example/' });

        // @ts-ignore - fake port
        ntpMessaging.openUrl('https://c.example/', 'new-tab', createFakePort());
        expect(create).toHaveBeenCalledWith({ url: 'https://c.example/', active: true });

        // @ts-ignore - fake port
        ntpMessaging.openUrl('https://d.example/', 'new-window', port);
        expect(createWindow).toHaveBeenCalledWith({ url: 'https://d.example/' });
    });

    it('responds to requests on the port with a matching id', async () => {
        const port = createFakePort();
        // @ts-ignore - fake port
        await ntpMessaging.onMessage(requestMessage('protections_getData', {}, 'abc-123'), port);

        expect(port.posted).toEqual([
            {
                context: 'specialPages',
                featureName: 'newTabPage',
                id: 'abc-123',
                result: { totalCount: 0, totalCookiePopUpsBlocked: null },
            },
        ]);
    });

    it('responds with an error for unknown request methods', async () => {
        const port = createFakePort();
        // @ts-ignore - fake port
        await ntpMessaging.onMessage(requestMessage('not_a_real_method'), port);

        expect(port.posted.length).toBe(1);
        expect(port.posted[0].id).toBe('test-id-1');
        expect(port.posted[0].error.message).toContain('not_a_real_method');
    });

    it('ignores messages for other features', async () => {
        const port = createFakePort();
        // @ts-ignore - fake port
        await ntpMessaging.onMessage({ context: 'contentScopeScripts', featureName: 'other', method: 'x', id: '1' }, port);
        expect(port.posted).toEqual([]);
    });

    it('persists widget, favorites and protections config from notifications', async () => {
        const widgetConfigs = [{ id: 'protections', visibility: 'hidden' }];
        const favoritesConfig = { expansion: 'collapsed' };
        const protectionsConfig = { expansion: 'collapsed', feed: 'activity' };

        const port = createTabPort();
        // @ts-ignore - fake port
        await ntpMessaging.onMessage(notificationMessage('widgets_setConfig', widgetConfigs), port);
        // @ts-ignore - fake port
        await ntpMessaging.onMessage(notificationMessage('favorites_setConfig', favoritesConfig), port);
        // @ts-ignore - fake port
        await ntpMessaging.onMessage(notificationMessage('protections_setConfig', protectionsConfig), port);

        // notifications never get a response
        expect(port.posted).toEqual([]);

        // Widget visibility is stored by the browser, the rest here.
        expect(chrome.settingsPrivate.setPref).toHaveBeenCalledOnceWith(PROTECTIONS, false);
        expect((await ntpMessaging.handleRequest('initialSetup', undefined, port)).widgetConfigs[2]).toEqual(widgetConfigs[0]);
        expect(await ntpMessaging.handleRequest('favorites_getConfig')).toEqual(favoritesConfig);
        expect(await ntpMessaging.handleRequest('protections_getConfig')).toEqual({
            ...protectionsConfig,
            showProtectionsReportNewLabel: false,
        });
    });

    it('broadcasts a new protections config to every open page, with the New label as it is now', async () => {
        const protectionsConfig = { expansion: 'collapsed', feed: 'activity' };

        await ntpMessaging.onMessage(
            // A page opened while the label was still showing
            notificationMessage('protections_setConfig', { ...protectionsConfig, showProtectionsReportNewLabel: true }),
            // @ts-ignore - fake port
            createFakePort(),
        );

        expect(pushed).toEqual([
            {
                context: 'specialPages',
                featureName: 'newTabPage',
                subscriptionName: 'protections_onConfigUpdate',
                params: { ...protectionsConfig, showProtectionsReportNewLabel: false },
            },
        ]);
    });

    describe('context menu', () => {
        const visibilityMenuItems = [
            { id: 'omnibar', title: 'Search' },
            { id: 'favorites', title: 'Favorites' },
            { id: 'protections', title: 'Protections Report' },
        ];
        /** @type {any} */
        let sender;

        beforeEach(async () => {
            sender = createTabPort();
            await chrome.settingsPrivate.setPref(PROTECTIONS, false);
            await settle();
            chrome.settingsPrivate.setPref.calls.reset();
            pushed.length = 0;
        });

        it("shows the widgets over the NTP tab, checked if visible, and toggles the one chosen, for the browser's report to reach every page", async () => {
            chrome.ddg.showContextMenu = jasmine.createSpy('showContextMenu').and.resolveTo('favorites');

            await ntpMessaging.handleNotification('contextMenu', { visibilityMenuItems }, sender);

            expect(chrome.ddg.showContextMenu).toHaveBeenCalledOnceWith(7, [
                { id: 'omnibar', title: 'Search', checked: true },
                { id: 'favorites', title: 'Favorites', checked: true },
                { id: 'protections', title: 'Protections Report', checked: false },
            ]);
            const widgetConfigs = [
                { id: 'omnibar', visibility: 'visible' },
                { id: 'favorites', visibility: 'hidden' },
                { id: 'protections', visibility: 'hidden' },
            ];
            expect(chrome.settingsPrivate.setPref).toHaveBeenCalledOnceWith(FAVORITES, false);
            expect((await ntpMessaging.handleRequest('initialSetup', undefined, sender)).widgetConfigs).toEqual(widgetConfigs);
            expect(pushed).toEqual([]);
            await settle();
            expect(pushed.map((msg) => [msg.subscriptionName, msg.params])).toEqual([['widgets_onConfigUpdated', widgetConfigs]]);
        });

        it('changes nothing when the menu closes without a choice', async () => {
            chrome.ddg.showContextMenu = jasmine.createSpy('showContextMenu').and.resolveTo(undefined);

            await ntpMessaging.handleNotification('contextMenu', { visibilityMenuItems }, sender);

            expect(chrome.ddg.showContextMenu).toHaveBeenCalledTimes(1);
            expect(chrome.settingsPrivate.setPref).not.toHaveBeenCalled();
            expect((await ntpMessaging.handleRequest('initialSetup', undefined, sender)).widgetConfigs[2]).toEqual({
                id: 'protections',
                visibility: 'hidden',
            });
            expect(sender.posted).toEqual([]);
            expect(pushed).toEqual([]);
        });

        it('logs when there is no tab to show the menu over, or no items', async () => {
            chrome.ddg.showContextMenu = jasmine.createSpy('showContextMenu');
            const consoleError = spyOn(console, 'error');
            // @ts-ignore - fake port
            const notify = (data, port) => ntpMessaging.onMessage(notificationMessage('contextMenu', data), port);

            await notify({ visibilityMenuItems }, createFakePort());
            await notify({}, sender);

            expect(chrome.ddg.showContextMenu).not.toHaveBeenCalled();
            expect(consoleError.calls.allArgs().map(([message]) => message)).toEqual([
                'NTP contextMenu failed:',
                'NTP contextMenu failed:',
            ]);
        });
    });

    describe('favorites', () => {
        it('answers favorites_getData from the browser', async () => {
            expect(await ntpMessaging.handleRequest('favorites_getData')).toEqual({ favorites: [pageFavorite] });
        });

        it('moves favorites in the browser', async () => {
            await ntpMessaging.handleNotification('favorites_move', { id: '7', fromIndex: 0, targetIndex: 2 });
            expect(chrome.ddg.moveFavorite).toHaveBeenCalledWith('7', 2);

            await ntpMessaging.handleNotification('favorites_move', { id: '7', targetIndex: 'x' });
            expect(chrome.ddg.moveFavorite).toHaveBeenCalledTimes(1);
        });

        it('pushes the browser order back and logs when a move fails', async () => {
            const error = new Error('The id is not a favorite.');
            chrome.ddg.moveFavorite = jasmine.createSpy('moveFavorite').and.rejectWith(error);
            const consoleError = spyOn(console, 'error');

            // @ts-ignore - fake port
            await ntpMessaging.onMessage(notificationMessage('favorites_move', { id: '7', targetIndex: 0 }), createFakePort());
            expect(pushed.map((msg) => msg.params)).toEqual([{ favorites: [pageFavorite] }]);
            expect(consoleError).toHaveBeenCalledWith('NTP favorites_move failed:', error);
        });

        it('opens the browser add favorite dialog over the NTP tab, and logs when it does not open', async () => {
            const consoleError = spyOn(console, 'error');
            const tabPort = { ...createFakePort(), sender: { tab: { id: 7 } } };
            // @ts-ignore - fake port
            const add = (port) => ntpMessaging.onMessage(notificationMessage('favorites_add'), port);

            await add(tabPort);
            expect(chrome.ddg.showAddFavoriteBubble).toHaveBeenCalledWith(7);
            expect(consoleError).not.toHaveBeenCalled();

            // the browser declines, or there is no tab to open it over
            chrome.ddg.showAddFavoriteBubble.and.resolveTo(false);
            await add(tabPort);
            await add(createFakePort());
            expect(chrome.ddg.showAddFavoriteBubble).toHaveBeenCalledTimes(2);
            expect(consoleError.calls.allArgs().map(([message]) => message)).toEqual([
                'NTP favorites_add failed:',
                'NTP favorites_add failed:',
            ]);
        });

        it('shows the browser menu for a favorite over the NTP tab, and logs when it cannot', async () => {
            chrome.ddg.showFavoriteContextMenu = jasmine.createSpy('showFavoriteContextMenu').and.resolveTo();
            const consoleError = spyOn(console, 'error');
            const tabPort = { ...createFakePort(), sender: { tab: { id: 7 } } };
            const open = (data, port) =>
                // @ts-ignore - fake port
                ntpMessaging.onMessage(notificationMessage('favorites_openContextMenu', data), port);

            await open({ id: '3' }, tabPort);
            expect(chrome.ddg.showFavoriteContextMenu).toHaveBeenCalledOnceWith(7, '3');
            expect(consoleError).not.toHaveBeenCalled();

            // no tab to show it over, no id, or an id the browser does not know as a favorite
            await open({ id: '3' }, createFakePort());
            await open({}, tabPort);
            chrome.ddg.showFavoriteContextMenu.and.rejectWith(new Error('The id is not a favorite.'));
            await open({ id: '4' }, tabPort);
            expect(chrome.ddg.showFavoriteContextMenu).toHaveBeenCalledTimes(2);
            expect(consoleError.calls.allArgs().map(([message]) => message)).toEqual([
                'NTP favorites_openContextMenu failed:',
                'NTP favorites_openContextMenu failed:',
                'NTP favorites_openContextMenu failed:',
            ]);
        });

        describe('in the activity feed', () => {
            const other = { id: '8', title: 'Other', url: 'https://other.example/' };

            beforeEach(async () => {
                const now = Date.now();
                activitySites.set('example.co.uk', {
                    pages: [
                        { url: 'https://www.example.co.uk/', title: 'Latest', lastVisitTime: now },
                        { url: 'https://example.co.uk/c', title: 'Older', lastVisitTime: now - 1 },
                    ],
                    trackersFound: false,
                    trackersBlocked: 0,
                    companies: [],
                });
                activitySites.set('other.example', {
                    pages: [{ url: 'https://other.example/', title: 'Other', lastVisitTime: now }],
                    trackersFound: false,
                    trackersBlocked: 0,
                    companies: [],
                });
                chrome.ddg.getFavorites = () => Promise.resolve([other]);
                await setToSessionStorage('ntpStarredUrls', undefined);
            });

            it('stars the sites whose URL is a favorite', async () => {
                const { activity } = await ntpMessaging.handleRequest('activity_getDataForUrls', {
                    urls: ['https://example.co.uk/', 'https://other.example/'],
                });
                expect(activity.map((item) => item.favorite)).toEqual([false, true]);
            });

            it('adds a favorite titled like the latest page or the domain, and removes one', async () => {
                chrome.ddg.addFavorite = jasmine.createSpy('addFavorite').and.resolveTo();
                chrome.ddg.removeFavorite = jasmine.createSpy('removeFavorite').and.resolveTo();

                await ntpMessaging.handleNotification('activity_addFavorite', { url: 'https://example.co.uk/' });
                await ntpMessaging.handleNotification('activity_addFavorite', { url: 'https://gone.example/' });
                await ntpMessaging.handleNotification('activity_removeFavorite', { url: 'https://other.example/' });

                expect(chrome.ddg.addFavorite.calls.allArgs()).toEqual([
                    ['https://example.co.uk/', 'Latest'],
                    ['https://gone.example/', 'gone.example'],
                ]);
                expect(chrome.ddg.removeFavorite).toHaveBeenCalledOnceWith('https://other.example/');
            });

            it('puts the star back and logs when the browser fails to change it', async () => {
                const error = new Error('not loaded');
                chrome.ddg.addFavorite = jasmine.createSpy('addFavorite').and.rejectWith(error);
                chrome.ddg.removeFavorite = jasmine.createSpy('removeFavorite').and.rejectWith(error);
                const queue = spyOn(ntpMessaging, 'queueActivityPush');
                const consoleError = spyOn(console, 'error');
                // @ts-ignore - fake port
                const notify = (name, url) => ntpMessaging.onMessage(notificationMessage(name, { url }), createFakePort());

                await notify('activity_addFavorite', 'https://example.co.uk/');
                await notify('activity_removeFavorite', 'https://other.example/');

                expect(queue.calls.allArgs()).toEqual([[['example.co.uk']], [['other.example']]]);
                expect(consoleError.calls.allArgs()).toEqual([
                    ['NTP activity_addFavorite failed:', error],
                    ['NTP activity_removeFavorite failed:', error],
                ]);
            });

            it('patches the sites whose star changed in the browser', async () => {
                const queue = spyOn(ntpMessaging, 'queueActivityPush');

                await changedListeners[0]();
                expect(queue).toHaveBeenCalledWith(['other.example']);

                chrome.ddg.getFavorites = () => Promise.resolve([{ ...other, url: 'https://example.co.uk/' }]);
                await changedListeners[0]();
                expect(queue).toHaveBeenCalledWith(['example.co.uk', 'other.example']);
            });

            it('patches a star the page was given before the worker restarted', async () => {
                await ntpMessaging.handleRequest('activity_getDataForUrls', { urls: ['https://other.example/'] });
                changedListeners = [];
                // @ts-ignore - MockSettings and ntpActivity stand in for Settings and NTPActivity
                ntpMessaging = new NTPMessaging({ settings, newTabTrackerStats, ntpActivity });
                const queue = spyOn(ntpMessaging, 'queueActivityPush');

                chrome.ddg.getFavorites = () => Promise.resolve([]);
                await changedListeners[0]();
                expect(queue).toHaveBeenCalledWith(['other.example']);
            });
        });

        it('pushes favorites to open pages when the browser reports a change', async () => {
            spyOn(ntpMessaging, 'queueActivityPush');

            expect(changedListeners.length).toBe(1);
            await changedListeners[0]();

            expect(pushed).toEqual([
                {
                    context: 'specialPages',
                    featureName: 'newTabPage',
                    subscriptionName: 'favorites_onDataUpdate',
                    params: { favorites: [pageFavorite] },
                },
            ]);
        });

        it('answers requests that arrive on a connected port', async () => {
            let onConnect;
            spyOn(browser.runtime.onConnect, 'addListener').and.callFake((listener) => {
                onConnect = listener;
            });
            // @ts-ignore - MockSettings stands in for Settings
            ntpMessaging = new NTPMessaging({ settings, newTabTrackerStats, ntpActivity });

            let onPortMessage;
            const port = { ...createFakePort(), onMessage: { addListener: (listener) => (onPortMessage = listener) } };
            onConnect(port);
            onPortMessage(requestMessage('favorites_getData', {}, 'fav-1'));
            await new Promise((resolve) => setTimeout(resolve));

            expect(port.posted).toEqual([
                { context: 'specialPages', featureName: 'newTabPage', id: 'fav-1', result: { favorites: [pageFavorite] } },
            ]);
            expect(pushed).toEqual([]);
        });
    });

    // Another browser has no chrome.ddg; an older or broken one lacks members.
    describe('when the browser lacks the chrome.ddg API', () => {
        /** @type {jasmine.Spy} */
        let consoleError;
        const failure = (member) => jasmine.objectContaining({ message: jasmine.stringContaining(member) });

        beforeEach(() => {
            consoleError = spyOn(console, 'error');
        });

        it('logs the events it cannot listen to', () => {
            for (const ddg of [undefined, {}]) {
                chrome.ddg = ddg;
                chrome.settingsPrivate = ddg;
                // @ts-ignore - MockSettings stands in for Settings
                new NTPMessaging({ settings, newTabTrackerStats, ntpActivity }); // eslint-disable-line no-new
            }
            // Only these: other code may log too (eventemitter2's leak warning, say).
            const messages = consoleError.calls.allArgs().map(([message]) => String(message).split(' ')[0]);
            expect(messages.filter((name) => name.startsWith('chrome.'))).toEqual([
                'chrome.settingsPrivate.onPrefsChanged',
                'chrome.ddg.onFavoritesChanged',
                'chrome.ddg.onBurnStarted',
                'chrome.settingsPrivate.onPrefsChanged',
                'chrome.ddg.onFavoritesChanged',
                'chrome.ddg.onBurnStarted',
            ]);
        });

        it('answers favorites and activity requests with an error naming what is missing', async () => {
            const errorFor = async (ddg, name, data) => {
                chrome.ddg = ddg;
                const port = createTabPort();
                // @ts-ignore - fake port
                await ntpMessaging.onMessage(requestMessage(name, data), port);
                return port.posted[0].error.message;
            };
            expect(await errorFor(undefined, 'favorites_getData')).toBe('chrome.ddg is unavailable');
            expect(await errorFor({}, 'favorites_getData')).toContain('getFavorites');
            expect(await errorFor({}, 'activity_getDataForUrls', { urls: [] })).toContain('getFavorites');
        });

        it('answers and logs the New Tab Page choices it cannot read or set without chrome.settingsPrivate', async () => {
            delete chrome.settingsPrivate;
            const port = createTabPort();
            // @ts-ignore - fake port
            await ntpMessaging.onMessage(requestMessage('omnibar_getConfig'), port);
            // @ts-ignore - fake port
            await ntpMessaging.onMessage(notificationMessage('customizer_setTheme', { theme: 'dark' }), port);

            expect(port.posted[0].error.message).toBe('chrome.settingsPrivate is unavailable');
            expect(consoleError).toHaveBeenCalledWith('NTP customizer_setTheme failed:', failure('chrome.settingsPrivate is unavailable'));
        });

        it('logs the favorites notifications it cannot carry out', async () => {
            chrome.ddg = {};
            spyOn(ntpMessaging, 'queueActivityPush');
            const port = { ...createFakePort(), sender: { tab: { id: 7 } } };
            // @ts-ignore - fake port
            const notify = (name, data) => ntpMessaging.onMessage(notificationMessage(name, data), port);

            await notify('favorites_move', { id: '7', targetIndex: 0 });
            await notify('favorites_add');
            await notify('activity_addFavorite', { url: 'https://example.com/' });
            await notify('activity_removeFavorite', { url: 'https://example.com/' });
            await notify('contextMenu', { visibilityMenuItems: [{ id: 'omnibar', title: 'Search' }] });
            await notify('favorites_openContextMenu', { id: '7' });

            expect(consoleError).toHaveBeenCalledWith('NTP favorites_move failed:', failure('moveFavorite'));
            expect(consoleError).toHaveBeenCalledWith('NTP favorites_add failed:', failure('showAddFavoriteBubble'));
            expect(consoleError).toHaveBeenCalledWith('NTP activity_addFavorite failed:', failure('addFavorite'));
            expect(consoleError).toHaveBeenCalledWith('NTP activity_removeFavorite failed:', failure('removeFavorite'));
            expect(consoleError).toHaveBeenCalledWith('NTP contextMenu failed:', failure('showContextMenu'));
            expect(consoleError).toHaveBeenCalledWith('NTP favorites_openContextMenu failed:', failure('showFavoriteContextMenu'));
        });

        it('logs the favorites changes it cannot push', async () => {
            chrome.ddg = {};
            await changedListeners[0]();

            expect(consoleError).toHaveBeenCalledWith('NTP favorites_onDataUpdate failed:', failure('getFavorites'));
            expect(consoleError).toHaveBeenCalledWith('NTP activity_onDataPatch failed:', failure('getFavorites'));
        });
    });

    it('pushes the protections and stats data', async () => {
        newTabTrackerStats.stats.increment('Google', Date.now());
        await ntpMessaging.pushDataUpdate();

        expect(pushed).toEqual([
            {
                context: 'specialPages',
                featureName: 'newTabPage',
                subscriptionName: 'protections_onDataUpdate',
                params: { totalCount: 1, totalCookiePopUpsBlocked: null },
            },
            {
                context: 'specialPages',
                featureName: 'newTabPage',
                subscriptionName: 'stats_onDataUpdate',
                params: { trackerCompanies: [{ displayName: 'Google', count: 1 }] },
            },
        ]);
    });
});
