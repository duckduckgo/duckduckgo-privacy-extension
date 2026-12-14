import { getFromStorage, syncToStorage } from '../wrapper';

/**
 * @typedef {object} CookiePopupTotals
 * @property {number} totalPopUpsBlocked
 * @property {number} totalClicks - the clicks that handling them took
 * @property {number} totalSeconds - the time that handling them took
 */

/** @type {Readonly<CookiePopupTotals>} */
const EMPTY = Object.freeze({ totalPopUpsBlocked: 0, totalClicks: 0, totalSeconds: 0 });

/**
 * The cookie pop-ups handled since install or the last burn, as on Windows: how
 * many, and the clicks and time handling them took. Saved on every change, since
 * the service worker can stop at any time.
 *
 * Fires 'change' after each change is saved.
 */
export default class CookiePopupStats extends EventTarget {
    static storageKey = 'cookiePopupStats';

    /** @type {CookiePopupTotals} */
    totals = { ...EMPTY };

    /**
     * Must be constructed on the first tick of the service worker, so that its
     * burn listener wakes it.
     */
    constructor() {
        super();
        /** @type {Promise<void>} resolves once the saved totals are loaded */
        this.restored = this.restore();
        /** Each change waits for the one before, so they are saved in order. */
        this.queue = this.restored;

        if (chrome.ddg?.onBurnStarted) {
            chrome.ddg.onBurnStarted.addListener(() => this.clear());
        } else {
            console.error('chrome.ddg.onBurnStarted is unavailable: the cookie pop-up count will survive a burn');
        }
    }

    async restore() {
        try {
            const saved = await getFromStorage(CookiePopupStats.storageKey);
            if (saved) {
                this.totals = { ...EMPTY, ...saved };
            }
        } catch (e) {
            console.error('Cookie pop-up stats could not be loaded:', e);
        }
    }

    /**
     * @param {{ duration: number, totalClicks: number }} popup - `duration` in milliseconds
     * @returns {Promise<void>}
     */
    record({ duration, totalClicks }) {
        return this.change((totals) => ({
            totalPopUpsBlocked: totals.totalPopUpsBlocked + 1,
            totalClicks: totals.totalClicks + (Number.isFinite(totalClicks) ? totalClicks : 0),
            totalSeconds: totals.totalSeconds + (Number.isFinite(duration) ? duration / 1000 : 0),
        }));
    }

    /** @returns {Promise<void>} */
    clear() {
        return this.change(() => ({ ...EMPTY }));
    }

    /**
     * @param {(totals: CookiePopupTotals) => CookiePopupTotals} update
     * @returns {Promise<void>}
     */
    change(update) {
        this.queue = this.queue
            .then(async () => {
                this.totals = update(this.totals);
                await syncToStorage({ [CookiePopupStats.storageKey]: this.totals });
                this.dispatchEvent(new Event('change'));
            })
            .catch((e) => console.error('Cookie pop-up stats could not be saved:', e));
        return this.queue;
    }
}
