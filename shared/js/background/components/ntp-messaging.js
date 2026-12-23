import browser from 'webextension-polyfill';
import { NewTabTrackerStats } from '../newtab-tracker-stats';
import { emitter, TrackerBlockedEvent } from '../before-request';
import { getUserLocale } from '../i18n';
import { getBaseDomain } from '../utils';
import { getFromSessionStorage, setToSessionStorage } from '../wrapper';
import { pageDomain } from './ntp-activity';
import { NTP_FEATURE_NAME, NTP_OTHER_COMPANY_IDENTIFIER, SPECIAL_PAGES_MESSAGING_CONTEXT } from '../../ntp/constants';
import { values as NTP_VALUES } from '@duckduckgo/content-scope-scripts/special-pages/pages/new-tab/app/customizer/values.js';

/**
 * @typedef {typeof import('../settings.js')} Settings
 * @typedef {import('webextension-polyfill').Runtime.Port} Port
 * @typedef {import('./ntp-activity').default} NTPActivity
 * @typedef {import('./ntp-activity').SiteActivity} SiteActivity
 * @typedef {import('./cookie-popup-stats').default} CookiePopupStats
 * @typedef {import('./cookie-prompt-management').PopupHandledDetail} PopupHandledDetail
 */

// Mirrors of the C-S-S NTP message types (special-pages/pages/new-tab/types/new-tab.ts).
// TODO: import them from C-S-S once new-tab.ts resolves outside C-S-S; its
// `declare module "../src/index.js"` augmentation currently breaks our tsc.
/**
 * @typedef {import("@duckduckgo/content-scope-scripts/messaging").RequestMessage} RequestMessage
 * @typedef {import("@duckduckgo/content-scope-scripts/messaging").NotificationMessage} NotificationMessage
 * @typedef {RequestMessage | NotificationMessage} Incoming
 * @typedef {{ id: string, visibility: 'visible' | 'hidden' }} WidgetConfig
 * @typedef {{ totalCount: number, totalCookiePopUpsBlocked?: number | null }} ProtectionsData
 * @typedef {{ displayName: string, count: number }} TrackerCompany
 * @typedef {{ trackerCompanies: TrackerCompany[] }} PrivacyStatsData
 * @typedef {{ urls: string[], totalTrackersBlocked: number }} UrlInfo
 * @typedef {{
 *  title: string,
 *  url: string,
 *  etldPlusOne: string,
 *  favicon: null | { src: string, maxAvailableSize?: number },
 *  trackingStatus: { trackerCompanies: { displayName: string }[], totalCount: number },
 *  trackersFound: boolean,
 *  history: { title: string, url: string, relativeTime: string }[],
 *  favorite: boolean,
 *  cookiePopUpBlocked: boolean | null,
 * }} DomainActivity
 */

/** Settings keys used to persist NTP UI configuration. */
const FAVORITES_CONFIG_SETTING = 'ntpFavoritesConfig';
const PROTECTIONS_CONFIG_SETTING = 'ntpProtectionsConfig';
const NEW_LABEL_FIRST_SHOWN_SETTING = 'ntpCookiePopUpsNewLabelFirstShown';
const NEW_LABEL_DAYS = 7;

/**
 * Which of the page's widgets are shown: its Sections, as duck://settings shows them.
 * @typedef {{ search: boolean, favorites: boolean, protections: boolean }} Sections
 * @typedef {'light' | 'dark' | 'system'} Theme
 */

// The browser's prefs for the page's choices, which duck://settings shares, read and set
// through chrome.settingsPrivate. The browser lets the bundled extension reach only these.
/** @type {Record<keyof Sections, string>} */
const SECTION_PREFS = {
    search: 'ddg.new_tab_page.search.visible',
    favorites: 'ddg.new_tab_page.favorites.visible',
    protections: 'ddg.new_tab_page.protections_report.visible',
};
const DUCK_AI_IN_SEARCH_PREF = 'ddg.new_tab_page.search.duck_ai.visible';
// The browser color scheme, which re-themes the browser when set.
const THEME_PREF = 'browser.theme.color_scheme2';
// The page's theme by the browser color scheme's value (ThemeService::BrowserColorScheme).
/** @type {Theme[]} */
const THEMES = ['system', 'light', 'dark'];
// The page's background, as the page names it, and the custom color last picked
// ("#rrggbb"). Both are empty until the user picks one. The browser refuses a
// background it does not store, such as an image the user added.
const BACKGROUND_PREF = 'ddg.new_tab_page.background';
const USER_COLOR_PREF = 'ddg.new_tab_page.user_color';

// The page's widget for each of the browser's Sections, in the order the page shows them.
/** @type {Record<keyof Sections, string>} */
const SECTION_WIDGETS = {
    search: 'omnibar',
    favorites: 'favorites',
    protections: 'protections',
};
const WIDGETS = Object.values(SECTION_WIDGETS).map((id) => ({ id }));
const WIDGET_SECTIONS = /** @type {Record<string, keyof Sections>} */ (
    Object.fromEntries(Object.entries(SECTION_WIDGETS).map(([section, id]) => [id, section]))
);
// The parts of the omnibar config the browser does not store. It opens in search
// mode, and Duck.ai's setting is on duck://settings, not in the page.
const OMNIBAR_CONFIG = {
    mode: 'search',
    showAiSetting: false,
    enableRecentAiChats: false,
};
// The settings the browser stores: each page message that changes some, and the
// update messages every page is sent with their new values.
/** @type {Record<string, string[]>} */
const BROWSER_SETTINGS = {
    widgets_setConfig: ['widgets_onConfigUpdated'],
    customizer_setTheme: ['customizer_onThemeUpdate'],
    // A custom color is also kept as the one the page offers again.
    customizer_setBackground: ['customizer_onBackgroundUpdate', 'customizer_onColorUpdate'],
    omnibar_setConfig: ['omnibar_onConfigUpdate'],
};
// The update message each of the browser's prefs is sent to the pages as.
/** @type {Record<string, string>} */
const PREF_UPDATES = {
    ...Object.fromEntries(Object.values(SECTION_PREFS).map((pref) => [pref, 'widgets_onConfigUpdated'])),
    [THEME_PREF]: 'customizer_onThemeUpdate',
    [BACKGROUND_PREF]: 'customizer_onBackgroundUpdate',
    [USER_COLOR_PREF]: 'customizer_onColorUpdate',
    [DUCK_AI_IN_SEARCH_PREF]: 'omnibar_onConfigUpdate',
};
// The parts of the customizer the browser does not store: images the user adds are not supported.
const DEFAULT_CUSTOMIZER = { userImages: [] };
const DEFAULT_BACKGROUND = { kind: 'default' };
// The browser's event for each kind of background picked, which it sends a pixel for.
/** @type {Record<string, string>} */
const BACKGROUND_PICKED_EVENTS = {
    default: 'ntp_background_reset',
    color: 'ntp_background_selected_solid_color',
    hex: 'ntp_background_selected_solid_color',
    gradient: 'ntp_background_selected_gradient',
};
const DEFAULT_FAVORITES_CONFIG = { expansion: 'expanded' };
const DEFAULT_PROTECTIONS_CONFIG = { expansion: 'expanded', feed: 'privacy-stats' };

const SEARCH_URL = 'https://duckduckgo.com/';
const FAVICON_SIZE = 64;
/** The most pages the page lists for a site. */
const MAX_SITE_HISTORY = 10;
const relativeTimeFormat = new Intl.RelativeTimeFormat(getUserLocale());
const JUST_NOW = new Intl.RelativeTimeFormat(getUserLocale(), { numeric: 'auto' }).format(0, 'second');
/** Session storage key for the favorite URLs the activity feed's stars were last given. */
const STARRED_URLS_KEY = 'ntpStarredUrls';

/**
 * `chrome.ddg`; throws where the browser does not provide it.
 */
function ddgApi() {
    if (!chrome.ddg) {
        throw new Error('chrome.ddg is unavailable');
    }
    return chrome.ddg;
}

/**
 * `chrome.settingsPrivate`; throws where the browser does not provide it.
 */
function settingsApi() {
    if (!chrome.settingsPrivate) {
        throw new Error('chrome.settingsPrivate is unavailable');
    }
    return chrome.settingsPrivate;
}

/**
 * Messaging endpoint for the New Tab Page, which uses content-scope-scripts'
 * extension messaging transport:
 *  - requests `{context, featureName, method, params, id}` and notifications
 *    (no `id`) arrive on the `specialPages` runtime port, and requests are
 *    answered on it with `{context, featureName, id, result|error}`;
 *  - subscription events are broadcast with runtime.sendMessage as
 *    `{context, featureName, subscriptionName, params}`.
 *
 * Privacy stats come from NewTabTrackerStats, favorites from the browser's
 * bookmarks over chrome.ddg and the activity feed from NTPActivity; suggestions
 * are empty. The theme, which widgets show and whether Duck.ai shows in the
 * omnibar are the browser's prefs, through chrome.settingsPrivate, the same
 * choices duck://settings makes. So are the background and the custom color
 * last picked, which only the page sets.
 */
export default class NTPMessaging {
    /** @type {ReturnType<typeof setTimeout>?} */
    pushTimer = null;

    /** @type {ReturnType<typeof setTimeout>?} */
    activityPushTimer = null;

    /**
     * Domains whose activity changed since the last activity push.
     * @type {Set<string>}
     */
    changedDomains = new Set();

    /**
     * The updates for the browser's settings waiting to be sent to the pages.
     * @type {Set<string>}
     */
    queuedSettingsUpdates = new Set();

    /**
     * @param {{
     *  settings: Settings,
     *  newTabTrackerStats: NewTabTrackerStats,
     *  statsRestored?: Promise<void>,
     *  ntpActivity: NTPActivity,
     *  cpm?: EventTarget,
     *  cookiePopupStats?: CookiePopupStats,
     *  cookiePopupStatsEnabled?: () => Promise<boolean>,
     * }} options - `statsRestored` resolves once `newTabTrackerStats` has been restored from storage
     */
    constructor({
        settings,
        newTabTrackerStats,
        statsRestored = Promise.resolve(),
        ntpActivity,
        cpm,
        cookiePopupStats,
        cookiePopupStatsEnabled = async () => false,
    }) {
        this.settings = settings;
        this.newTabTrackerStats = newTabTrackerStats;
        this.statsRestored = statsRestored;
        this.ntpActivity = ntpActivity;
        this.cookiePopupStats = cookiePopupStats;
        this.cookiePopupStatsEnabled = cookiePopupStatsEnabled;

        browser.runtime.onConnect.addListener((port) => {
            if (port.name !== SPECIAL_PAGES_MESSAGING_CONTEXT) return;
            port.onMessage.addListener((msg) => {
                const incoming = this.toMsg(msg);
                if (incoming.featureName === NTP_FEATURE_NAME) {
                    this.onMessage(incoming, port);
                }
            });
        });

        // The theme, background, Sections and Duck.ai prefs, wherever they were changed: any page's
        // customize panel or duck://settings. Every page is sent each change, the page
        // that made it included. Top level, so the browser can wake the worker to deliver
        // it. It reports any shared pref, Chromium's own too, so the rest are ignored.
        if (chrome.settingsPrivate?.onPrefsChanged) {
            chrome.settingsPrivate.onPrefsChanged.addListener((prefs) => this.queueBrowserSettingsPush(prefs.map(({ key }) => key)));
        } else {
            console.error('chrome.settingsPrivate.onPrefsChanged is unavailable: open New Tab Pages will not see their settings change');
        }

        // Top level, so the browser can wake the worker to deliver it.
        if (chrome.ddg?.onFavoritesChanged) {
            chrome.ddg.onFavoritesChanged.addListener(async () => {
                try {
                    const [, favoriteUrls] = await Promise.all([this.pushFavoritesUpdate(), getFavoriteUrls()]);
                    const starred = await swapStarredUrls(favoriteUrls);
                    const changed = [...favoriteUrls, ...starred].filter((url) => favoriteUrls.has(url) !== starred.has(url));
                    this.queueActivityPush(changed.map(pageDomain));
                } catch (e) {
                    console.error('NTP activity_onDataPatch failed:', e);
                }
            });
        } else {
            console.error('chrome.ddg.onFavoritesChanged is unavailable: open New Tab Pages will not see favorites change');
        }

        // At most one push a second while trackers are being blocked.
        emitter.on(TrackerBlockedEvent.eventName, () => {
            if (this.pushTimer) return;
            this.pushTimer = setTimeout(() => {
                this.pushTimer = null;
                this.pushDataUpdate();
            }, 1000);
        });

        ntpActivity.addEventListener('change', (event) => this.queueActivityPush(/** @type {CustomEvent<string[]>} */ (event).detail));

        cpm?.addEventListener('popupHandled', (event) =>
            this.onPopupHandled(/** @type {CustomEvent<PopupHandledDetail>} */ (event).detail).catch((e) =>
                console.error('Cookie pop-up not recorded:', e),
            ),
        );
        cookiePopupStats?.addEventListener('change', () => this.pushDataUpdate());

        // As on Windows, a burn empties the tracker total and company list, here and in
        // storage, and pushes that at once. Not before the restore, which would undo it.
        if (chrome.ddg?.onBurnStarted) {
            chrome.ddg.onBurnStarted.addListener(async () => {
                await statsRestored;
                newTabTrackerStats.stats.clearAll();
                await this.pushDataUpdate();
                await newTabTrackerStats.syncToStorage();
            });
        } else {
            console.error('chrome.ddg.onBurnStarted is unavailable: New Tab Pages will keep their tracker stats through a burn');
        }
    }

    /**
     * @param {unknown} incoming
     * @return {Incoming}
     */
    toMsg(incoming) {
        return /** @type {Incoming} */ (incoming);
    }

    /**
     * @param {Incoming} msg
     * @param {Port} port
     */
    async onMessage(msg, port) {
        const { context, featureName, method, params } = msg;
        if (context !== SPECIAL_PAGES_MESSAGING_CONTEXT || featureName !== NTP_FEATURE_NAME) {
            return;
        }
        if ('id' in msg) {
            try {
                const result = await this.handleRequest(method, params, port);
                port.postMessage({ context, featureName, id: msg.id, result });
            } catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                port.postMessage({ context, featureName, id: msg.id, error: { message } });
            }
        } else {
            try {
                await this.handleNotification(method, params, port);
            } catch (e) {
                console.error(`NTP ${method} failed:`, e);
            }
        }
    }

    /**
     * @param {string} method
     * @param {any} [params]
     * @param {Port} [port]
     * @returns {Promise<any>}
     */
    async handleRequest(method, params, port) {
        switch (method) {
            case 'initialSetup': {
                const [widgetConfigs, theme, background, userColor, autoOpen] = await Promise.all([
                    getWidgetConfigs(),
                    getTheme(),
                    getBackground(),
                    getUserColor(),
                    customizerRequested(port),
                ]);
                return {
                    widgets: WIDGETS,
                    widgetConfigs,
                    customizer: { ...DEFAULT_CUSTOMIZER, theme, ...background, ...userColor },
                    settings: { customizerDrawer: { state: 'enabled', autoOpen } },
                    platform: { name: 'windows' },
                    env: 'production',
                    locale: getUserLocale(),
                    updateNotification: null,
                };
            }

            // Omnibar
            case 'omnibar_getConfig':
                return getOmnibarConfig();
            case 'omnibar_getSuggestions':
                return { suggestions: { topHits: [], duckduckgoSuggestions: [], localSuggestions: [] } };

            // Favorites
            case 'favorites_getConfig':
                await this.settings.ready();
                return this.settings.getSetting(FAVORITES_CONFIG_SETTING) || DEFAULT_FAVORITES_CONFIG;
            case 'favorites_getData':
                return this.getFavoritesData();

            // Protections
            case 'protections_getConfig':
                await this.settings.ready();
                return {
                    ...(this.settings.getSetting(PROTECTIONS_CONFIG_SETTING) || DEFAULT_PROTECTIONS_CONFIG),
                    showProtectionsReportNewLabel: await this.showNewLabel(),
                };
            case 'protections_getData':
                return this.getProtectionsData();
            case 'stats_getData':
                return this.getPrivacyStatsData();
            case 'activity_getUrls':
                return toUrlInfo(await this.ntpActivity.getSites());
            case 'activity_getDataForUrls':
                return this.getActivityData(params?.urls);

            default:
                throw new Error(`unhandled NTP request: ${method}`);
        }
    }

    /**
     * @param {string} method
     * @param {any} [params]
     * @param {Port} [port]
     */
    async handleNotification(method, params, port) {
        switch (method) {
            // The browser stores these, and tells the worker each change, which every open
            // page is then sent.
            case 'widgets_setConfig':
            case 'customizer_setTheme':
            case 'customizer_setBackground':
            case 'omnibar_setConfig':
                try {
                    await setBrowserSetting(method, params);
                } catch (e) {
                    // No change is reported for one that was refused, so undo the page's.
                    if (port) {
                        await this.pushBrowserSettings(BROWSER_SETTINGS[method], port);
                    }
                    throw e;
                }
                break;
            case 'contextMenu': {
                const tabId = port?.sender?.tab?.id;
                const items = params?.visibilityMenuItems;
                if (tabId === undefined || !Array.isArray(items)) {
                    throw new Error('the context menu has no tab to open over or no items');
                }
                const configs = await getWidgetConfigs();
                const chosen = await ddgApi().showContextMenu(
                    tabId,
                    items.map(({ id, title }) => ({
                        id,
                        title,
                        checked: configs.some((config) => config.id === id && config.visibility === 'visible'),
                    })),
                );
                const section = chosen && WIDGET_SECTIONS[chosen];
                if (section) {
                    // Toggles the widget as it is once the menu closes. The browser's change
                    // tells the pages.
                    await setPref(SECTION_PREFS[section], (await getPref(SECTION_PREFS[section])) !== true);
                }
                break;
            }

            // Omnibar
            case 'omnibar_submitSearch':
                if (typeof params?.term === 'string') {
                    this.openUrl(`${SEARCH_URL}?q=${encodeURIComponent(params.term)}`, params?.target, port);
                }
                break;
            case 'omnibar_openSuggestion': {
                const suggestion = params?.suggestion;
                if (suggestion?.kind === 'phrase') {
                    this.openUrl(`${SEARCH_URL}?q=${encodeURIComponent(suggestion.phrase)}`, params?.target, port);
                } else {
                    this.openUrl(suggestion?.url, params?.target, port);
                }
                break;
            }

            // Favorites
            case 'favorites_setConfig':
                await this.settings.ready();
                this.settings.updateSetting(FAVORITES_CONFIG_SETTING, params);
                break;
            case 'favorites_open':
                this.openUrl(params?.url, params?.target, port, false);
                break;
            case 'favorites_move':
                // The page has already moved it; onFavoritesChanged echoes the order back.
                if (typeof params?.id === 'string' && Number.isInteger(params?.targetIndex)) {
                    try {
                        await ddgApi().moveFavorite(params.id, params.targetIndex);
                    } catch (e) {
                        // Undo the page's move.
                        await this.pushFavoritesUpdate();
                        throw e;
                    }
                }
                break;
            case 'favorites_add': {
                // The browser's bookmark dialog adds it; onFavoritesChanged brings it back.
                const tabId = port?.sender?.tab?.id;
                if (tabId === undefined || !(await ddgApi().showAddFavoriteBubble(tabId))) {
                    throw new Error('the add favorite dialog did not open');
                }
                break;
            }
            case 'favorites_openContextMenu': {
                // The browser runs the item chosen; onFavoritesChanged brings back any change.
                const tabId = port?.sender?.tab?.id;
                if (tabId === undefined || typeof params?.id !== 'string') {
                    throw new Error('the favorite menu has no tab to open over or no favorite');
                }
                await ddgApi().showFavoriteContextMenu(tabId, params.id);
                break;
            }

            // Protections
            case 'protections_setConfig': {
                await this.settings.ready();
                const { showProtectionsReportNewLabel, ...config } = params || {};
                this.settings.updateSetting(PROTECTIONS_CONFIG_SETTING, config);
                // As on Windows, every open page is sent the new config, the sender included.
                // The sender's New label may be days old, and each page takes what it is sent.
                this.pushSubscriptionEvent('protections_onConfigUpdate', {
                    ...config,
                    showProtectionsReportNewLabel: await this.showNewLabel(),
                });
                break;
            }
            case 'activity_open':
                this.openUrl(params?.url, params?.target, port, false);
                break;
            case 'activity_removeItem':
                await this.ntpActivity.removeDomain(pageDomain(params?.url));
                break;
            // The page has already toggled the star; pushing the site puts it back if that fails.
            case 'activity_addFavorite':
                if (typeof params?.url === 'string') {
                    const domain = pageDomain(params.url);
                    const site = (await this.ntpActivity.getSites()).get(domain);
                    // A new bookmark is titled like the site's latest page, as on Windows.
                    const title = site?.pages[0].title.trim() || domain;
                    try {
                        await ddgApi().addFavorite(params.url, title);
                    } catch (e) {
                        this.queueActivityPush([domain]);
                        throw e;
                    }
                }
                break;
            case 'activity_removeFavorite':
                if (typeof params?.url === 'string') {
                    try {
                        await ddgApi().removeFavorite(params.url);
                    } catch (e) {
                        this.queueActivityPush([pageDomain(params.url)]);
                        throw e;
                    }
                }
                break;

            case 'reportInitException':
            case 'reportPageException':
                console.error(`NTP ${method}:`, params?.message);
                break;
            default:
                // telemetryEvent etc.
                console.log(`NTP notification (ignored): ${method}`, params);
        }
    }

    /**
     * @param {unknown} url
     * @param {string} [target] - 'same-tab' targets the NTP's own tab and 'new-window' a
     *   new window; otherwise a new tab opens directly to the right of the NTP
     * @param {Port} [port] - the connection the request arrived on
     * @param {boolean} [active] - whether that new tab is selected
     */
    openUrl(url, target, port, active = true) {
        if (typeof url !== 'string') return;
        const tab = port?.sender?.tab;
        if (target === 'new-window') {
            browser.windows.create({ url });
        } else if (!tab?.id) {
            browser.tabs.create({ url, active });
        } else if (target === 'same-tab') {
            browser.tabs.update(tab.id, { url });
        } else {
            browser.tabs.create({ url, active, windowId: tab.windowId, index: tab.index + 1, openerTabId: tab.id });
        }
    }

    /**
     * Sends the pages the browser's settings, as the browser's changes to them would be.
     * @param {string[]} [subscriptionNames] - the updates to send, by default all of them
     * @param {Port} [port] - the one page to send them to, instead of every open page
     */
    async pushBrowserSettings(subscriptionNames = Object.values(BROWSER_SETTINGS).flat(), port) {
        try {
            /** @type {Record<string, () => Promise<unknown>>} */
            const getters = {
                widgets_onConfigUpdated: getWidgetConfigs,
                customizer_onThemeUpdate: async () => ({ theme: await getTheme() }),
                customizer_onBackgroundUpdate: getBackground,
                customizer_onColorUpdate: getUserColor,
                omnibar_onConfigUpdate: getOmnibarConfig,
            };
            // Reads only the prefs for the updates sent.
            const updates = await Promise.all(subscriptionNames.map((name) => getters[name]()));
            subscriptionNames.forEach((name, i) => this.pushSubscriptionEvent(name, updates[i], port));
        } catch (e) {
            console.error("NTP: the browser's settings were not sent to the pages:", e);
        }
    }

    /**
     * Sends every open page the updates for the prefs `keys`, which the browser reports
     * changed. The browser reports each pref on its own, so a change to several Sections
     * arrives as several reports, but the pages are sent the prefs as they are now, read
     * once the reports that arrive together are in, never a change half made: the
     * worker sets the Sections of one change all at once, so by the time the first
     * report arrives, the browser has the rest of the change to apply ahead of the read.
     * @param {string[]} keys
     */
    queueBrowserSettingsPush(keys) {
        const names = keys.map((key) => PREF_UPDATES[key]).filter(Boolean);
        if (!names.length) return;
        const queued = this.queuedSettingsUpdates.size > 0;
        names.forEach((name) => this.queuedSettingsUpdates.add(name));
        if (queued) return;
        setTimeout(() => {
            const updates = [...this.queuedSettingsUpdates];
            // Cleared before the read, so a report during it is read again rather than lost.
            this.queuedSettingsUpdates.clear();
            this.pushBrowserSettings(updates);
        });
    }

    /**
     * Incognito is left out, like trackers, and as Windows leaves out Fire windows.
     * @param {PopupHandledDetail} detail
     */
    async onPopupHandled({ tabUrl, incognito, duration, totalClicks }) {
        if (incognito || !this.cookiePopupStats || !(await this.cookiePopupStatsEnabled())) return;
        await Promise.all([this.cookiePopupStats.record({ duration, totalClicks }), this.ntpActivity.recordCookiePopUp(tabUrl)]);
    }

    /** As on Windows: for a week from the first time the page asks, while cookie pop-up stats are on. */
    async showNewLabel() {
        if (!(await this.cookiePopupStatsEnabled())) return false;
        const firstShown = this.settings.getSetting(NEW_LABEL_FIRST_SHOWN_SETTING);
        if (typeof firstShown !== 'number') {
            this.settings.updateSetting(NEW_LABEL_FIRST_SHOWN_SETTING, Date.now());
            return true;
        }
        return Date.now() - firstShown < NEW_LABEL_DAYS * 24 * 60 * 60 * 1000;
    }

    /**
     * @returns {Promise<ProtectionsData>}
     */
    async getProtectionsData() {
        const cookiePopupStats = (await this.cookiePopupStatsEnabled()) ? this.cookiePopupStats : undefined;
        await Promise.all([this.statsRestored, cookiePopupStats?.restored]);
        return {
            totalCount: this.newTabTrackerStats.stats.totalCount,
            totalCookiePopUpsBlocked: cookiePopupStats ? cookiePopupStats.totals.totalPopUpsBlocked : null,
        };
    }

    /**
     * @returns {PrivacyStatsData}
     */
    getPrivacyStatsData() {
        const trackerCompanies = this.newTabTrackerStats.stats.sorted(Date.now()).map(({ key, count }) => ({
            displayName: key === NewTabTrackerStats.otherCompaniesKey ? NTP_OTHER_COMPANY_IDENTIFIER : key,
            count,
        }));
        // the page expects the aggregated 'other' entry at the end of the list
        const otherIndex = trackerCompanies.findIndex(({ displayName }) => displayName === NTP_OTHER_COMPANY_IDENTIFIER);
        if (otherIndex > -1) {
            trackerCompanies.push(...trackerCompanies.splice(otherIndex, 1));
        }
        return { trackerCompanies };
    }

    /**
     * Favorites in the page's format.
     */
    async getFavoritesData() {
        const favorites = await ddgApi().getFavorites();
        return {
            favorites: favorites.map(({ id, title, url }) => ({
                id,
                title,
                url,
                etldPlusOne: getBaseDomain(url),
                favicon: favicon(url),
            })),
        };
    }

    async pushFavoritesUpdate() {
        try {
            this.pushSubscriptionEvent('favorites_onDataUpdate', await this.getFavoritesData());
        } catch (e) {
            console.error('NTP favorites_onDataUpdate failed:', e);
        }
    }

    /**
     * @param {unknown} urls - site URLs, as listed by activity_getUrls
     * @returns {Promise<{ activity: DomainActivity[] }>}
     */
    async getActivityData(urls) {
        const [sites, favoriteUrls, cookiePopUps] = await Promise.all([
            this.ntpActivity.getSites(),
            getFavoriteUrls(),
            this.cookiePopupStatsEnabled(),
        ]);
        await setToSessionStorage(STARRED_URLS_KEY, [...favoriteUrls]);
        const activity = [];
        for (const url of Array.isArray(urls) ? urls : []) {
            const domain = pageDomain(url);
            const site = sites.get(domain);
            if (site) {
                activity.push(toDomainActivity(url, domain, site, favoriteUrls.has(url), cookiePopUps));
            }
        }
        return { activity };
    }

    async pushDataUpdate() {
        try {
            this.pushSubscriptionEvent('protections_onDataUpdate', await this.getProtectionsData());
            this.pushSubscriptionEvent('stats_onDataUpdate', this.getPrivacyStatsData());
        } catch (e) {
            console.error('NTP protections_onDataUpdate failed:', e);
        }
    }

    /**
     * Push the activity of the given domains within a second, at most one push a second.
     * @param {string[]} domains
     */
    queueActivityPush(domains) {
        domains.forEach((domain) => this.changedDomains.add(domain));
        this.activityPushTimer ||= setTimeout(() => {
            this.activityPushTimer = null;
            const changed = [...this.changedDomains];
            this.changedDomains.clear();
            this.pushActivityUpdate(changed).catch((e) => console.error('NTP activity_onDataPatch failed:', e));
        }, 1000);
    }

    /**
     * Push the activity feed's URLs, with each of the given domains that still
     * has activity as a patch.
     * @param {string[]} changedDomains
     */
    async pushActivityUpdate(changedDomains) {
        // Skip reading the browser's favorites when no New Tab Page is open.
        const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.TAB] });
        const ntpUrl = browser.runtime.getURL('ntp/index.html');
        if (!contexts.some((context) => context.documentUrl?.startsWith(ntpUrl))) return;
        const [sites, favoriteUrls, cookiePopUps] = await Promise.all([
            this.ntpActivity.getSites(),
            getFavoriteUrls(),
            this.cookiePopupStatsEnabled(),
        ]);
        const urlInfo = toUrlInfo(sites);
        let patched = false;
        for (const domain of new Set(changedDomains)) {
            const site = sites.get(domain);
            if (!site) continue;
            const url = siteUrl(domain, site);
            this.pushSubscriptionEvent('activity_onDataPatch', {
                ...urlInfo,
                patch: toDomainActivity(url, domain, site, favoriteUrls.has(url), cookiePopUps),
            });
            patched = true;
        }
        if (!patched) {
            this.pushSubscriptionEvent('activity_onDataPatch', urlInfo);
        }
    }

    /**
     * Broadcast a subscription event to every open New Tab Page, or send it to the one on `port`.
     * @param {string} subscriptionName
     * @param {unknown} params
     * @param {Port} [port]
     */
    pushSubscriptionEvent(subscriptionName, params, port) {
        const msg = { context: SPECIAL_PAGES_MESSAGING_CONTEXT, featureName: NTP_FEATURE_NAME, subscriptionName, params };
        if (port) {
            // The page's transport hands what arrives on its port to its subscriptions too.
            port.postMessage(msg);
            return;
        }
        browser.runtime.sendMessage(msg).catch(() => {});
    }
}

/**
 * Whether the browser asked for the page to open with the customizer showing.
 * Only decides that, so any failure (no tab, chrome.ddg missing, the browser
 * refusing a tab not yet showing the New Tab Page) is false, not a page that
 * fails to load.
 * @param {Port | undefined} port - the page's connection
 * @returns {Promise<boolean>}
 */
async function customizerRequested(port) {
    try {
        const tabId = port?.sender?.tab?.id;
        if (tabId === undefined) {
            throw new Error('the page has no tab');
        }
        return await ddgApi().isNewTabPageCustomizerRequested(tabId);
    } catch (e) {
        console.warn('NTP customizer auto-open unknown, leaving it closed:', e);
        return false;
    }
}

/**
 * @param {string} name
 * @returns {Promise<unknown>} the browser's value for pref `name`
 */
async function getPref(name) {
    return (await settingsApi().getPref(name)).value;
}

/**
 * Sets pref `name`; throws if the browser refuses it.
 * @param {string} name
 * @param {unknown} value
 */
async function setPref(name, value) {
    if (!(await settingsApi().setPref(name, value))) {
        throw new Error(`the browser refused ${name}`);
    }
}

/**
 * @returns {Promise<Theme>} the page's theme for the browser color scheme
 */
async function getTheme() {
    // Only a damaged pref holds anything else.
    return THEMES[/** @type {number} */ (await getPref(THEME_PREF))] ?? 'system';
}

/**
 * Whether the page can show `background`. It looks its colors and gradients up
 * by id, and one it doesn't have, such as one a newer page stored, keeps it
 * from loading.
 * @param {any} background the stored background
 * @returns {boolean} whether the page can show it
 */
function isBackgroundThePageHas(background) {
    switch (background?.kind) {
        case 'color':
            return Object.prototype.hasOwnProperty.call(NTP_VALUES.colors, background.value);
        case 'gradient':
            return Object.prototype.hasOwnProperty.call(NTP_VALUES.gradients, background.value);
        default:
            return typeof background?.kind === 'string';
    }
}

/**
 * The default stands in for a background the browser has none of, or cannot
 * read, or the page doesn't have: each would otherwise keep the page from
 * loading.
 * @returns {Promise<{ background: { kind: string, value?: string } }>} the page's background
 */
async function getBackground() {
    try {
        const background = /** @type {any} */ (await getPref(BACKGROUND_PREF));
        // Empty until one is picked.
        return { background: isBackgroundThePageHas(background) ? background : DEFAULT_BACKGROUND };
    } catch (e) {
        console.warn('NTP background unknown, showing the default:', e);
        return { background: DEFAULT_BACKGROUND };
    }
}

/**
 * None stands in for a custom color the browser cannot read, as for the background.
 * @returns {Promise<{ userColor: { kind: 'hex', value: string } | null }>} the custom color last picked
 */
async function getUserColor() {
    try {
        const color = await getPref(USER_COLOR_PREF);
        // Empty until one is picked.
        return { userColor: typeof color === 'string' && color ? { kind: 'hex', value: color } : null };
    } catch (e) {
        console.warn('NTP custom color unknown, offering none:', e);
        return { userColor: null };
    }
}

/**
 * Sets the background; a custom color is also kept as the one the page offers
 * again. The browser refuses, changing nothing, a background it cannot show.
 * @param {any} background
 */
async function setBackground(background) {
    await setPref(BACKGROUND_PREF, background);
    if (background?.kind === 'hex') {
        await setPref(USER_COLOR_PREF, background.value);
    }
    await reportBackgroundPicked(background.kind);
}

/**
 * Tells the browser a background was picked, for the pixel it sends, as on Windows:
 * one for a color, custom ones included, one for a gradient and one for the default.
 * Reported with no tab, so each pick counts, the same one again included.
 * @param {string} kind - the kind of background picked, which the browser accepted
 */
async function reportBackgroundPicked(kind) {
    const event = BACKGROUND_PICKED_EVENTS[kind];
    if (!event) return;
    try {
        await ddgApi().reportEvent(event);
    } catch (e) {
        // The background is set all the same.
        console.warn(`NTP ${event} not reported:`, e);
    }
}

/**
 * @returns {Promise<WidgetConfig[]>} the page's widget configs for the browser's Sections
 */
async function getWidgetConfigs() {
    const [search, favorites, protections] = await Promise.all(
        [SECTION_PREFS.search, SECTION_PREFS.favorites, SECTION_PREFS.protections].map(getPref),
    );
    return toWidgetConfigs({ search: search === true, favorites: favorites === true, protections: protections === true });
}

/**
 * The omnibar config always says search mode, so a page in Duck.ai mode returns
 * to search when the Duck.ai setting changes, as on Windows.
 * @returns the page's omnibar config for the browser's Duck.ai-in-search pref
 */
async function getOmnibarConfig() {
    return { ...OMNIBAR_CONFIG, enableAi: (await getPref(DUCK_AI_IN_SEARCH_PREF)) === true };
}

/**
 * Sets the browser color scheme; throws, changing nothing, for anything but
 * light, dark and system.
 * @param {unknown} theme
 */
async function setTheme(theme) {
    const scheme = THEMES.indexOf(/** @type {Theme} */ (theme));
    if (scheme < 0) {
        throw new Error('theme must be light, dark or system');
    }
    await setPref(THEME_PREF, scheme);
}

/**
 * @param {Sections} sections
 * @returns {WidgetConfig[]} the page's widget configs for the browser's Sections
 */
function toWidgetConfigs(sections) {
    return Object.entries(SECTION_WIDGETS).map(([section, id]) => ({
        id,
        visibility: sections[/** @type {keyof Sections} */ (section)] ? 'visible' : 'hidden',
    }));
}

/**
 * @param {unknown} configs - the page's widget configs
 * @returns {Partial<Sections>} the Sections they change; throws, so nothing
 *   changes, unless each names one of them, visible or hidden
 */
function toSectionsChange(configs) {
    if (!Array.isArray(configs)) {
        throw new Error('expected a list of widget configs');
    }
    /** @type {Partial<Sections>} */
    const change = {};
    for (const config of configs) {
        const section = Object.prototype.hasOwnProperty.call(WIDGET_SECTIONS, config?.id) && WIDGET_SECTIONS[config.id];
        if (!section) {
            throw new Error(`unknown widget id "${config?.id}"`);
        }
        if (config.visibility !== 'visible' && config.visibility !== 'hidden') {
            throw new Error('visibility must be visible or hidden');
        }
        change[section] = config.visibility === 'visible';
    }
    return change;
}

/**
 * Makes the change a page's message asks the browser for.
 * @param {string} method - widgets_setConfig, customizer_setTheme, customizer_setBackground or omnibar_setConfig
 * @param {any} params
 */
async function setBrowserSetting(method, params) {
    switch (method) {
        case 'widgets_setConfig': {
            // Every Section is set at once, which keeps the pages from being sent a
            // change half made (see queueBrowserSettingsPush).
            const change = toSectionsChange(params);
            await Promise.all(
                Object.entries(change).map(([section, visible]) =>
                    setPref(SECTION_PREFS[/** @type {keyof Sections} */ (section)], visible),
                ),
            );
            return;
        }
        case 'customizer_setTheme':
            // Theme variants are not supported, so the variant is ignored.
            return setTheme(params?.theme);
        case 'customizer_setBackground':
            return setBackground(params?.background);
        case 'omnibar_setConfig':
            // The browser stores only `enableAi`; a config without it changes nothing there.
            if (params?.enableAi !== undefined) {
                if (typeof params.enableAi !== 'boolean') {
                    throw new Error('enableAi must be a boolean');
                }
                return setPref(DUCK_AI_IN_SEARCH_PREF, params.enableAi);
            }
    }
}

/**
 * The URL the page knows a domain by: https unless none of its pages are.
 * @param {string} domain
 * @param {SiteActivity} site
 * @returns {string}
 */
function siteUrl(domain, site) {
    return `${site.pages.some((page) => page.url.startsWith('https:')) ? 'https' : 'http'}://${domain}/`;
}

/**
 * @param {Map<string, SiteActivity>} sites
 * @returns {UrlInfo}
 */
function toUrlInfo(sites) {
    const urls = [];
    let totalTrackersBlocked = 0;
    for (const [domain, site] of sites) {
        urls.push(siteUrl(domain, site));
        totalTrackersBlocked += site.trackersBlocked;
    }
    return { urls, totalTrackersBlocked };
}

/**
 * @param {string} url - the site URL the page knows the domain by
 * @param {string} domain
 * @param {SiteActivity} site
 * @param {boolean} favorite
 * @param {boolean} showCookiePopUps
 * @returns {DomainActivity}
 */
function toDomainActivity(url, domain, site, favorite, showCookiePopUps) {
    return {
        title: domain,
        url,
        etldPlusOne: getBaseDomain(url) || domain,
        favicon: favicon(site.pages[0].url),
        trackingStatus: {
            totalCount: site.trackersBlocked,
            trackerCompanies: site.companies.map((displayName) => ({ displayName })),
        },
        trackersFound: site.trackersFound,
        history: site.pages
            .filter((page) => page.title.trim())
            .slice(0, MAX_SITE_HISTORY)
            .map((page) => ({ title: page.title, url: page.url, relativeTime: relativeTime(page.lastVisitTime) })),
        favorite,
        cookiePopUpBlocked: showCookiePopUps ? site.cookiePopUpBlocked : null,
    };
}

/**
 * @returns {Promise<Set<string>>} the URLs of the favorites the browser shows
 */
async function getFavoriteUrls() {
    return new Set((await ddgApi().getFavorites()).map(({ url }) => url));
}

/**
 * Records `favoriteUrls` as the activity feed's stars. Kept for the session, as
 * the favorites change that wakes the worker must be compared with the stars the
 * page was given before it stopped.
 * @param {Set<string>} favoriteUrls
 * @returns {Promise<Set<string>>} the stars recorded before
 */
async function swapStarredUrls(favoriteUrls) {
    const starred = new Set((await getFromSessionStorage(STARRED_URLS_KEY)) || []);
    await setToSessionStorage(STARRED_URLS_KEY, [...favoriteUrls]);
    return starred;
}

/**
 * A page's icon from Chromium's favicon cache (the `favicon` permission). The page
 * appends `?preferredSize=N` to `src` verbatim; the trailing '&' keeps that out of `size`.
 * @param {string} pageUrl
 */
function favicon(pageUrl) {
    return { src: `/_favicon/?pageUrl=${encodeURIComponent(pageUrl)}&size=${FAVICON_SIZE}&`, maxAvailableSize: FAVICON_SIZE };
}

/**
 * @param {number} time - in the past
 * @returns {string} e.g. "5 minutes ago"
 */
function relativeTime(time) {
    const minutes = Math.floor((Date.now() - time) / 60000);
    if (minutes < 1) return JUST_NOW;
    if (minutes < 60) return relativeTimeFormat.format(-minutes, 'minute');
    if (minutes < 24 * 60) return relativeTimeFormat.format(-Math.floor(minutes / 60), 'hour');
    return relativeTimeFormat.format(-Math.floor(minutes / (24 * 60)), 'day');
}
