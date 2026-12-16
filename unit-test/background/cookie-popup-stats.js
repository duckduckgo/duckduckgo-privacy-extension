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

    it('adds to the saved totals, after a service worker restart', async () => {
        stored.cookiePopupStats = { totalPopUpsBlocked: 41, totalClicks: 80, totalSeconds: 60 };
        const stats = new CookiePopupStats();

        // recorded before the saved totals are loaded
        await stats.record({ duration: 1000, totalClicks: 1 });

        expect(stats.totals).toEqual({ totalPopUpsBlocked: 42, totalClicks: 81, totalSeconds: 61 });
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
});
