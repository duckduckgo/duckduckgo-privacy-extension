import browser from 'webextension-polyfill';
import { getUserLocale } from '../i18n';
import { getBaseDomain } from '../utils';
import { HISTORY_FEATURE_NAME, SPECIAL_PAGES_MESSAGING_CONTEXT } from '../../ntp/constants';

/**
 * @typedef {import('webextension-polyfill').Runtime.Port} Port
 * @typedef {import('webextension-polyfill').History.HistoryItem} BrowserHistoryItem
 * @typedef {import("@duckduckgo/content-scope-scripts/messaging").RequestMessage} RequestMessage
 * @typedef {import("@duckduckgo/content-scope-scripts/messaging").NotificationMessage} NotificationMessage
 * @typedef {RequestMessage | NotificationMessage} Incoming
 * @typedef {'all'|'today'|'yesterday'|'monday'|'tuesday'|'wednesday'|'thursday'|'friday'|'saturday'|'sunday'|'older'} RangeId
 * @typedef {{ term: string } | { domain: string } | { range: RangeId }} Query
 * @typedef {{
 *  id: string,
 *  dateRelativeDay: string,
 *  dateShort: string,
 *  dateTimeOfDay: string,
 *  domain: string,
 *  etldPlusOne?: string,
 *  title: string,
 *  url: string,
 *  favicon: { src: string, maxAvailableSize: number },
 * }} HistoryItem - one entry of the page's list (special-pages/pages/history/messages/types/history-item.json)
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAYS = /** @type {const} */ (['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']);
const FAVICON_SIZE = 32;

const locale = getUserLocale();
const relativeDay = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
const longDate = new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const shortDate = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric' });
const timeOfDay = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hour12: false });

/**
 * Messaging endpoint for the History page, served at chrome://history (duck://history)
 * from the content-scope-scripts chrome-mv3 build. It uses the same transport as the
 * New Tab Page (see ntp-messaging.js), with featureName `history`.
 *
 * Proof of concept: it lists the browser's history from chrome.history, one entry per
 * URL at its latest visit, and opens entries. Deleting and the entry menus are not
 * wired: they answer `none`, which the page treats as a cancelled action.
 */
export default class HistoryMessaging {
    constructor() {
        browser.runtime.onConnect.addListener((port) => {
            if (port.name !== SPECIAL_PAGES_MESSAGING_CONTEXT) return;
            port.onMessage.addListener((msg) => {
                const incoming = /** @type {Incoming} */ (msg);
                if (incoming.context === SPECIAL_PAGES_MESSAGING_CONTEXT && incoming.featureName === HISTORY_FEATURE_NAME) {
                    this.onMessage(incoming, port);
                }
            });
        });
    }

    /**
     * @param {Incoming} msg
     * @param {Port} port
     */
    async onMessage(msg, port) {
        const { context, featureName, method, params } = msg;
        if ('id' in msg) {
            try {
                const result = await this.handleRequest(method, params);
                port.postMessage({ context, featureName, id: msg.id, result });
            } catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                port.postMessage({ context, featureName, id: msg.id, error: { message } });
            }
        } else {
            this.handleNotification(method, params, port);
        }
    }

    /**
     * @param {string} method
     * @param {any} [params]
     * @returns {Promise<any>}
     */
    async handleRequest(method, params) {
        switch (method) {
            case 'initialSetup':
                return { locale, env: 'production', platform: { name: 'windows' } };
            case 'getRanges':
                return { ranges: await getRanges() };
            case 'query':
                return queryHistory(params);
            case 'entries_menu':
            case 'entries_delete':
            case 'deleteRange':
            case 'deleteDomain':
            case 'deleteTerm':
                return { action: 'none' };
            default:
                throw new Error(`unhandled History request: ${method}`);
        }
    }

    /**
     * @param {string} method
     * @param {any} [params]
     * @param {Port} [port]
     */
    handleNotification(method, params, port) {
        switch (method) {
            case 'open':
                openUrl(params?.url, params?.target, port);
                break;
            case 'reportInitException':
            case 'reportPageException':
                console.error(`History ${method}:`, params?.message);
                break;
            default:
                console.log(`History notification (ignored): ${method}`, params);
        }
    }
}

/**
 * @param {unknown} url
 * @param {unknown} target - 'same-tab', 'new-tab' or 'new-window'
 * @param {Port} [port]
 */
function openUrl(url, target, port) {
    if (typeof url !== 'string') return;
    const tab = port?.sender?.tab;
    if (target === 'new-window') {
        browser.windows.create({ url });
    } else if (target === 'same-tab' && tab?.id !== undefined) {
        browser.tabs.update(tab.id, { url });
    } else {
        browser.tabs.create({ url, windowId: tab?.windowId, index: tab ? tab.index + 1 : undefined, openerTabId: tab?.id });
    }
}

/**
 * The time span each range covers, as [startTime, endTime). `today` and `yesterday`
 * are the last two local days, the five days before them go by weekday, and `older`
 * is everything before that.
 * @param {number} now
 * @returns {Map<RangeId, [number, number]>}
 */
function rangeSpans(now) {
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    const today = midnight.getTime();
    /** @type {Map<RangeId, [number, number]>} */
    const spans = new Map([
        ['all', [0, Infinity]],
        ['today', [today, Infinity]],
        ['yesterday', [today - DAY_MS, today]],
    ]);
    for (let daysAgo = 2; daysAgo <= 6; daysAgo++) {
        const start = today - daysAgo * DAY_MS;
        spans.set(WEEKDAYS[new Date(start).getDay()], [start, start + DAY_MS]);
    }
    spans.set('older', [0, today - 6 * DAY_MS]);
    return spans;
}

/**
 * Every history entry, newest first.
 * @param {string} [text] - matched against titles and URLs by the browser
 * @returns {Promise<BrowserHistoryItem[]>}
 */
async function searchHistory(text = '') {
    // maxResults 0 lifts the default limit of 100.
    const items = await browser.history.search({ text, startTime: 0, maxResults: 0 });
    return items.sort((a, b) => (b.lastVisitTime ?? 0) - (a.lastVisitTime ?? 0));
}

/**
 * The ranges that have entries, with their counts, in the page's order.
 */
async function getRanges() {
    const items = await searchHistory();
    const ranges = [];
    for (const [id, [start, end]] of rangeSpans(Date.now())) {
        const count = items.filter(({ lastVisitTime = 0 }) => lastVisitTime >= start && lastVisitTime < end).length;
        if (count > 0 || id === 'all') ranges.push({ id, count });
    }
    return ranges;
}

/**
 * @param {{ query: Query, offset: number, limit: number }} params
 */
async function queryHistory({ query, offset, limit }) {
    let items;
    if ('term' in query) {
        items = await searchHistory(query.term);
    } else if ('domain' in query) {
        items = (await searchHistory()).filter(({ url }) => url && hostOf(url) === query.domain);
    } else {
        const span = rangeSpans(Date.now()).get(query.range);
        if (!span) throw new Error(`unknown range: ${query.range}`);
        const [start, end] = span;
        items = (await searchHistory()).filter(({ lastVisitTime = 0 }) => lastVisitTime >= start && lastVisitTime < end);
    }
    const now = Date.now();
    return {
        info: { finished: offset + limit >= items.length, query },
        value: items.slice(offset, offset + limit).map((item) => toHistoryItem(item, now)),
    };
}

/**
 * @param {BrowserHistoryItem} item
 * @param {number} now
 * @returns {HistoryItem}
 */
function toHistoryItem({ id, url = '', title, lastVisitTime = 0 }, now) {
    const domain = hostOf(url);
    return {
        id,
        dateRelativeDay: dayLabel(lastVisitTime, now),
        dateShort: shortDate.format(lastVisitTime),
        dateTimeOfDay: timeOfDay.format(lastVisitTime),
        domain,
        etldPlusOne: getBaseDomain(url) || undefined,
        title: title || url,
        url,
        favicon: {
            // The page appends `?preferredSize=N` verbatim; the trailing '&' keeps it out of `size`.
            src: `/_favicon/?pageUrl=${encodeURIComponent(url)}&size=${FAVICON_SIZE}&`,
            maxAvailableSize: FAVICON_SIZE,
        },
    };
}

/**
 * "Today" or "Yesterday", else the full date. The page starts a new day's group where
 * this label changes.
 * @param {number} time
 * @param {number} now
 */
function dayLabel(time, now) {
    const startOfDay = (/** @type {number} */ t) => new Date(t).setHours(0, 0, 0, 0);
    const daysAgo = Math.round((startOfDay(now) - startOfDay(time)) / DAY_MS);
    if (daysAgo <= 1) {
        const label = relativeDay.format(-daysAgo, 'day');
        return label.charAt(0).toLocaleUpperCase(locale) + label.slice(1);
    }
    return longDate.format(time);
}

/** @param {string} url */
function hostOf(url) {
    try {
        return new URL(url).hostname;
    } catch {
        return '';
    }
}
