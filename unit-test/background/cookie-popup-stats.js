import browser from 'webextension-polyfill';
import CookiePopupStats from '../../shared/js/background/components/cookie-popup-stats';

describe('CookiePopupStats', () => {
    /** @type {Record<string, any>} */
    let stored;
    /** @type {jasmine.Spy} */
    let set;
    /** @type {Function | undefined} */
    let burn;

    beforeEach(() => {
        stored = {};
        burn = undefined;
        spyOn(browser.storage.local, 'get').and.callFake(async (key) => ({ [key]: stored[key] }));
        set = spyOn(browser.storage.local, 'set').and.callFake(async (values) => Object.assign(stored, structuredClone(values)));
        chrome.ddg = { onBurnStarted: { addListener: (listener) => (burn = listener) } };
    });

    afterEach(() => {
        delete chrome.ddg;
    });

    it('starts empty', async () => {
        const stats = new CookiePopupStats();
        await stats.restored;
        expect(stats.totals).toEqual({ totalPopUpsBlocked: 0, totalClicks: 0, totalSeconds: 0 });
    });

    it('counts each pop-up with the clicks and time it took, and saves them', async () => {
        const stats = new CookiePopupStats();
        let changes = 0;
        stats.addEventListener('change', () => changes++);

        await stats.record({ duration: 1500, totalClicks: 2 });
        await stats.record({ duration: 500, totalClicks: 1 });

        expect(stats.totals).toEqual({ totalPopUpsBlocked: 2, totalClicks: 3, totalSeconds: 2 });
        expect(stored.cookiePopupStats).toEqual({ totalPopUpsBlocked: 2, totalClicks: 3, totalSeconds: 2 });
        expect(changes).toBe(2);
    });

    it('counts a pop-up reported without clicks or time', async () => {
        const stats = new CookiePopupStats();
        // @ts-ignore - as a message from an older autoconsent would be
        await stats.record({});
        expect(stats.totals).toEqual({ totalPopUpsBlocked: 1, totalClicks: 0, totalSeconds: 0 });
    });

    it('adds to the saved totals, after a service worker restart', async () => {
        stored.cookiePopupStats = { totalPopUpsBlocked: 41, totalClicks: 80, totalSeconds: 60 };
        const stats = new CookiePopupStats();

        // recorded before the saved totals are loaded
        await stats.record({ duration: 1000, totalClicks: 1 });

        expect(stats.totals).toEqual({ totalPopUpsBlocked: 42, totalClicks: 81, totalSeconds: 61 });
    });

    it('saves concurrent changes in order', async () => {
        const stats = new CookiePopupStats();
        await Promise.all([stats.record({ duration: 0, totalClicks: 1 }), stats.record({ duration: 0, totalClicks: 1 }), stats.clear()]);
        await stats.record({ duration: 0, totalClicks: 1 });

        expect(set.calls.allArgs().map(([values]) => values.cookiePopupStats.totalPopUpsBlocked)).toEqual([1, 2, 0, 1]);
    });

    it('empties and saves the totals on a burn', async () => {
        stored.cookiePopupStats = { totalPopUpsBlocked: 5, totalClicks: 9, totalSeconds: 12 };
        const stats = new CookiePopupStats();
        let changed = false;
        stats.addEventListener('change', () => (changed = true));

        await burn?.({ trigger: 'in-session' });

        expect(stats.totals).toEqual({ totalPopUpsBlocked: 0, totalClicks: 0, totalSeconds: 0 });
        expect(stored.cookiePopupStats).toEqual({ totalPopUpsBlocked: 0, totalClicks: 0, totalSeconds: 0 });
        expect(changed).toBeTrue();
    });

    it('keeps counting when a save fails', async () => {
        const consoleError = spyOn(console, 'error');
        set.and.rejectWith(new Error('quota'));
        const stats = new CookiePopupStats();

        await stats.record({ duration: 0, totalClicks: 0 });
        set.and.resolveTo();
        await stats.record({ duration: 0, totalClicks: 0 });

        expect(stats.totals.totalPopUpsBlocked).toBe(2);
        expect(consoleError).toHaveBeenCalledOnceWith('Cookie pop-up stats could not be saved:', jasmine.any(Error));
    });

    it('logs when the browser has no burn event to clear it on', () => {
        delete chrome.ddg;
        const consoleError = spyOn(console, 'error');
        new CookiePopupStats(); // eslint-disable-line no-new
        expect(consoleError).toHaveBeenCalledOnceWith(jasmine.stringContaining('chrome.ddg.onBurnStarted is unavailable'));
    });
});
