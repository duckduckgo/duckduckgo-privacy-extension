import { EmailProtectionWebApp, pageReady } from '../../shared/js/email-protection/web-app';

const ACCOUNT = { userName: 'dax', nextAlias: 'abc123', token: 'secret-token' };

/** Stands in for the browser's emailProtection feature: keeps one account and announces each change. */
class FakeBrowser {
    /** @type {typeof ACCOUNT | null} */
    account = null;
    refuses = false;
    /** @type {{ method: string, params?: object }[]} */
    calls = [];
    /** @type {(() => void) | null} */
    onAccountChanged = null;
    /** @type {Promise<void> | null} While set, getUserData answers only once it resolves. */
    held = null;
    /** @type {Promise<void> | null} While set, storeUserData stores the account only once it resolves. */
    storeHeld = null;
    /** @type {Promise<void> | null} While set, removeUserData answers only once it resolves. */
    removeAnswerHeld = null;
    /** How many of the next requests are handled without their answers arriving, as when the port closes. */
    lostAnswers = 0;

    /**
     * @param {string} method
     * @param {any} [params]
     */
    async request(method, params) {
        this.calls.push({ method, params });
        if (this.refuses) throw new Error('This page may not send emailProtection.' + method);
        const answer = await this.handle(method, params);
        if (this.lostAnswers > 0) {
            this.lostAnswers--;
            throw new Error(`${method}: disconnected before a response was received`);
        }
        return answer;
    }

    /**
     * @param {string} method
     * @param {any} [params]
     */
    async handle(method, params) {
        if (method === 'getUserData') {
            const answer = this.account ? { userData: this.account } : {};
            if (this.held) await this.held;
            return answer;
        }
        if (method === 'storeUserData') {
            if (typeof params.userName !== 'string' || typeof params.token !== 'string') {
                throw new Error('The account is not valid');
            }
            if (this.storeHeld) await this.storeHeld;
            this.setAccount({ userName: params.userName, nextAlias: 'abc123', token: params.token });
            return {};
        }
        if (method === 'removeUserData') {
            this.setAccount(null);
            if (this.removeAnswerHeld) await this.removeAnswerHeld;
            return {};
        }
        throw new Error(`emailProtection.${method} is not supported`);
    }

    /**
     * @param {string} name
     * @param {() => void} callback
     */
    subscribe(name, callback) {
        expect(name).toBe('accountChanged');
        this.onAccountChanged = callback;
        return () => {
            this.onAccountChanged = null;
        };
    }

    /** @param {typeof ACCOUNT | null} account */
    setAccount(account) {
        const changed = JSON.stringify(account) !== JSON.stringify(this.account);
        this.account = account;
        if (changed) this.onAccountChanged?.();
    }

    /** @param {string} method */
    callsOf(method) {
        return this.calls.filter((call) => call.method === method);
    }
}

/** Lets posted messages, and the answers and messages they lead to, arrive. */
async function settle() {
    for (let i = 0; i < 10; i++) {
        await new Promise((resolve) => setTimeout(resolve));
    }
}

describe('EmailProtectionWebApp', () => {
    /** @type {FakeBrowser} */
    let browser;
    /** @type {AbortController} */
    let stop;
    /** @type {string[]} What the web app was told. */
    let told;
    /** @type {any} The last deviceSignedIn the web app was told. */
    let lastSignIn;

    /** @param {MessageEvent} event */
    function record(event) {
        const { isApp, signMeIn, deviceSignedIn } = event.data ?? {};
        if (isApp === false) told.push('isApp');
        if (signMeIn) told.push('signMeIn');
        if (deviceSignedIn) {
            told.push(deviceSignedIn.value ? 'signedIn' : 'signedOut');
            lastSignIn = deviceSignedIn;
        }
    }

    /** @param {any} data */
    function fromWebApp(data) {
        window.postMessage(data, window.origin);
    }

    async function start() {
        const started = await new EmailProtectionWebApp({ messaging: browser, page: window, signal: stop.signal }).start();
        await settle();
        return started;
    }

    beforeEach(() => {
        browser = new FakeBrowser();
        stop = new AbortController();
        told = [];
        lastSignIn = undefined;
        window.addEventListener('message', record);
    });

    afterEach(() => {
        stop.abort();
        window.removeEventListener('message', record);
    });

    it('asks a signed-out browser for an account and signs in with the answer', async () => {
        expect(await start()).toBe(true);
        expect(told).toEqual(['isApp', 'signMeIn']);

        fromWebApp({ addUserData: { userName: 'dax', token: 'secret-token', cohort: 'c' } });
        await settle();

        expect(browser.callsOf('storeUserData')).toEqual([
            { method: 'storeUserData', params: { userName: 'dax', token: 'secret-token', cohort: 'c' } },
        ]);
        // The account change the sign-in announced is not reported again.
        expect(told).toEqual(['isApp', 'signMeIn', 'isApp', 'signedIn']);
        expect(lastSignIn).toEqual({
            value: true,
            shouldLog: true,
            userData: ACCOUNT,
            capabilities: { addUserData: true, getUserData: true, removeUserData: true },
        });
    });

    it('greets the web app though the first answer is lost', async () => {
        browser.lostAnswers = 1;

        expect(await start()).toBe(true);

        expect(told).toEqual(['isApp', 'signMeIn']);
    });

    it('shows the account the browser stored though the answer is lost', async () => {
        await start();
        browser.lostAnswers = 1;

        fromWebApp({ addUserData: { userName: 'dax', token: 'secret-token' } });
        await settle();

        expect(browser.callsOf('storeUserData').length).toBe(1);
        expect(told).toEqual(['isApp', 'signMeIn', 'isApp', 'signedIn']);
        expect(lastSignIn.userData).toEqual(ACCOUNT);
        expect(lastSignIn.shouldLog).toBe(true);
    });

    it('greets the web app with the account of a signed-in browser', async () => {
        browser.account = ACCOUNT;

        await start();

        expect(told).toEqual(['isApp', 'signedIn']);
        expect(lastSignIn.shouldLog).toBe(false);
        expect(lastSignIn.userData).toEqual(ACCOUNT);
    });

    it('greets the web app once a browser that could not answer announces a change', async () => {
        browser.lostAnswers = 2;
        expect(await start()).toBe(false);

        browser.setAccount(ACCOUNT);
        await settle();

        expect(told).toEqual(['isApp', 'signedIn']);
    });

    it('tells the web app nothing where the browser refuses the bridge', async () => {
        browser.refuses = true;

        expect(await start()).toBe(false);
        fromWebApp({ removeUserData: true });
        await settle();

        expect(told).toEqual([]);
        expect(browser.callsOf('removeUserData')).toEqual([]);
    });

    it('takes only the first answer to an offer', async () => {
        await start();

        fromWebApp({ addUserData: { userName: 'dax', token: 'secret-token' } });
        fromWebApp({ addUserData: { userName: 'mallory', token: 'other-token' } });
        await settle();

        expect(browser.callsOf('storeUserData').length).toBe(1);
        expect(browser.account?.userName).toBe('dax');
    });

    it('ignores an account the web app sends before it is offered a sign-in', async () => {
        /** @type {() => void} */
        let answer = () => {};
        browser.held = new Promise((resolve) => {
            answer = resolve;
        });
        const started = new EmailProtectionWebApp({ messaging: browser, page: window, signal: stop.signal }).start();
        await settle();

        fromWebApp({ addUserData: { userName: 'mallory', token: 'other-token' } });
        await settle();
        answer();
        expect(await started).toBe(true);
        await settle();

        expect(browser.callsOf('storeUserData')).toEqual([]);
        expect(told).toEqual(['isApp', 'signMeIn']);
    });

    it('ignores an account the web app was not asked for', async () => {
        browser.account = ACCOUNT;
        await start();

        fromWebApp({ addUserData: { userName: 'mallory', token: 'other-token' } });
        await settle();

        expect(browser.callsOf('storeUserData')).toEqual([]);
        expect(told).toEqual(['isApp', 'signedIn']);
    });

    it('tells the web app nothing of an account the browser refuses, and uses up the offer', async () => {
        await start();

        fromWebApp({ addUserData: { userName: 42 } });
        await settle();
        fromWebApp({ addUserData: { userName: 'dax', token: 'secret-token' } });
        await settle();

        expect(browser.callsOf('storeUserData').length).toBe(1);
        expect(told).toEqual(['isApp', 'signMeIn']);
        expect(browser.account).toBeNull();
    });

    it('signs out when the web app asks', async () => {
        browser.account = ACCOUNT;
        await start();

        fromWebApp({ removeUserData: true });
        await settle();

        expect(browser.callsOf('removeUserData').length).toBe(1);
        expect(browser.account).toBeNull();
        expect(told).toEqual(['isApp', 'signedIn', 'signedOut']);
    });

    it('shows a page that signed out a sign-in elsewhere, but offers it none', async () => {
        browser.account = ACCOUNT;
        await start();
        fromWebApp({ removeUserData: true });
        await settle();

        browser.setAccount(ACCOUNT);
        await settle();

        expect(told).toEqual(['isApp', 'signedIn', 'signedOut', 'isApp', 'signedIn']);
        expect(lastSignIn.shouldLog).toBe(true);

        browser.setAccount(null);
        await settle();

        expect(told).toEqual(['isApp', 'signedIn', 'signedOut', 'isApp', 'signedIn', 'signedOut']);
    });

    it('ignores a sign-out from a page that was not shown an account', async () => {
        await start();

        fromWebApp({ removeUserData: true });
        await settle();

        expect(browser.callsOf('removeUserData')).toEqual([]);
        expect(told).toEqual(['isApp', 'signMeIn']);

        fromWebApp({ addUserData: { userName: 'dax', token: 'secret-token' } });
        await settle();

        expect(browser.account).toEqual(ACCOUNT);
    });

    it('sends a sign-out once though its answer is lost, and shows it from the browser', async () => {
        browser.account = ACCOUNT;
        await start();
        browser.lostAnswers = 1;

        fromWebApp({ removeUserData: true });
        await settle();

        expect(browser.callsOf('removeUserData').length).toBe(1);
        expect(browser.account).toBeNull();
        expect(told).toEqual(['isApp', 'signedIn', 'signedOut']);
    });

    it('does not override an account signed in elsewhere with a late answer to a sign-out', async () => {
        browser.account = ACCOUNT;
        await start();
        /** @type {() => void} */
        let answer = () => {};
        browser.removeAnswerHeld = new Promise((resolve) => {
            answer = resolve;
        });
        fromWebApp({ removeUserData: true });
        await settle();
        browser.removeAnswerHeld = null;

        browser.setAccount({ ...ACCOUNT, userName: 'duck' });
        await settle();
        answer();
        await settle();

        expect(told).toEqual(['isApp', 'signedIn', 'signedOut', 'isApp', 'signedIn']);
        expect(lastSignIn.userData.userName).toBe('duck');
    });

    it('shows an account change elsewhere that arrives during a sign-out the browser refuses', async () => {
        browser.account = ACCOUNT;
        await start();
        /** @type {() => void} */
        let answer = () => {};
        browser.held = new Promise((resolve) => {
            answer = resolve;
        });
        browser.setAccount({ ...ACCOUNT, userName: 'duck' });
        await settle();

        browser.refuses = true;
        fromWebApp({ removeUserData: true });
        await settle();
        browser.refuses = false;
        answer();
        await settle();

        expect(told).toEqual(['isApp', 'signedIn', 'isApp', 'signedIn']);
        expect(lastSignIn.userData.userName).toBe('duck');
    });

    it('tells the web app of no sign-out the browser refuses', async () => {
        browser.account = ACCOUNT;
        await start();
        browser.refuses = true;

        fromWebApp({ removeUserData: true });
        await settle();

        expect(browser.account).toEqual(ACCOUNT);
        expect(told).toEqual(['isApp', 'signedIn']);
    });

    it('tells the web app of a sign-out elsewhere after a sign-out the browser refused', async () => {
        browser.account = ACCOUNT;
        await start();
        browser.refuses = true;
        fromWebApp({ removeUserData: true });
        await settle();
        browser.refuses = false;

        browser.setAccount(null);
        await settle();

        expect(told).toEqual(['isApp', 'signedIn', 'signedOut']);
    });

    it('ignores a sign-out while the sign-in is being stored', async () => {
        await start();
        /** @type {() => void} */
        let store = () => {};
        browser.storeHeld = new Promise((resolve) => {
            store = resolve;
        });

        fromWebApp({ addUserData: { userName: 'dax', token: 'secret-token' } });
        await settle();
        fromWebApp({ removeUserData: true });
        await settle();
        store();
        await settle();

        expect(browser.callsOf('removeUserData')).toEqual([]);
        expect(browser.account).toEqual(ACCOUNT);
        expect(told).toEqual(['isApp', 'signMeIn', 'isApp', 'signedIn']);
    });

    it('ends signed out when an account read before a sign-out is shown after it', async () => {
        browser.account = ACCOUNT;
        await start();
        /** @type {() => void} */
        let answer = () => {};
        browser.held = new Promise((resolve) => {
            answer = resolve;
        });
        browser.setAccount({ ...ACCOUNT, userName: 'duck' });
        await settle();

        fromWebApp({ removeUserData: true });
        await settle();

        expect(browser.callsOf('removeUserData').length).toBe(1);
        expect(told).toEqual(['isApp', 'signedIn', 'signedOut']);

        answer();
        await settle();

        // The account read before the sign-out is shown, then the sign-out the browser announced.
        expect(told).toEqual(['isApp', 'signedIn', 'signedOut', 'isApp', 'signedIn', 'signedOut']);
        expect(browser.account).toBeNull();
    });

    it('withdraws an open offer when the browser signs in elsewhere', async () => {
        await start();

        browser.setAccount(ACCOUNT);
        await settle();
        fromWebApp({ addUserData: { userName: 'mallory', token: 'other-token' } });
        await settle();

        expect(told).toEqual(['isApp', 'signMeIn', 'isApp', 'signedIn']);
        expect(lastSignIn.shouldLog).toBe(true);
        expect(browser.callsOf('storeUserData')).toEqual([]);
    });

    it('tells the web app of a sign-out elsewhere', async () => {
        browser.account = ACCOUNT;
        await start();

        browser.setAccount(null);
        await settle();

        expect(told).toEqual(['isApp', 'signedIn', 'signedOut']);
    });

    it('tells the web app of another account signing in elsewhere', async () => {
        browser.account = ACCOUNT;
        await start();

        browser.setAccount({ ...ACCOUNT, userName: 'duck' });
        await settle();

        expect(told).toEqual(['isApp', 'signedIn', 'isApp', 'signedIn']);
        expect(lastSignIn.userData.userName).toBe('duck');
        expect(lastSignIn.shouldLog).toBe(true);
    });

    it('does not tell the web app of a new private address alone', async () => {
        browser.account = ACCOUNT;
        await start();

        browser.setAccount({ ...ACCOUNT, nextAlias: 'def456' });
        await settle();

        expect(told).toEqual(['isApp', 'signedIn']);
    });

    it('ignores messages from other windows and origins', async () => {
        browser.account = ACCOUNT;
        await start();

        window.dispatchEvent(new MessageEvent('message', { data: { removeUserData: true }, origin: window.origin }));
        window.dispatchEvent(
            new MessageEvent('message', { data: { removeUserData: true }, origin: 'https://example.com', source: window }),
        );
        await settle();

        expect(browser.callsOf('removeUserData')).toEqual([]);
    });

    it('greets a page restored from the back/forward cache again', async () => {
        browser.account = ACCOUNT;
        await start();
        // A cached page gets no account changes.
        browser.account = null;

        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        await settle();

        expect(told).toEqual(['isApp', 'signedIn', 'isApp', 'signedOut']);
    });

    it('offers a sign-in again to a restored page that was offered one', async () => {
        await start();

        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        await settle();

        expect(told).toEqual(['isApp', 'signMeIn', 'isApp', 'signMeIn']);
    });

    it('greets a restored page that left before it was greeted', async () => {
        browser.refuses = true;
        expect(await start()).toBe(false);
        browser.refuses = false;

        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        await settle();

        expect(told).toEqual(['isApp', 'signMeIn']);
    });

    it('stops following the browser once stopped', async () => {
        browser.account = ACCOUNT;
        await start();

        stop.abort();
        fromWebApp({ removeUserData: true });
        browser.setAccount(null);
        await settle();

        expect(browser.callsOf('removeUserData')).toEqual([]);
        expect(told).toEqual(['isApp', 'signedIn']);
    });
});

describe('pageReady', () => {
    /** @param {{ prerendering: boolean, readyState: string }} state */
    function fakePage(state) {
        const pageDocument = Object.assign(new EventTarget(), state);
        return /** @type {any} */ (Object.assign(new EventTarget(), { document: pageDocument }));
    }

    /** @param {Promise<void>} promise */
    function tracked(promise) {
        const result = { resolved: false };
        promise.then(() => {
            result.resolved = true;
        });
        return result;
    }

    it('waits until a prerendered page is shown', async () => {
        const page = fakePage({ prerendering: true, readyState: 'complete' });
        const ready = tracked(pageReady(page));
        await settle();
        expect(ready.resolved).toBe(false);

        page.document.prerendering = false;
        page.document.dispatchEvent(new Event('prerenderingchange'));
        await settle();

        expect(ready.resolved).toBe(true);
    });

    it('waits until the page has loaded', async () => {
        const page = fakePage({ prerendering: false, readyState: 'interactive' });
        const ready = tracked(pageReady(page));
        await settle();
        expect(ready.resolved).toBe(false);

        page.dispatchEvent(new Event('load'));
        await settle();

        expect(ready.resolved).toBe(true);
    });

    it('resolves at once for a page that is shown and loaded', async () => {
        const ready = tracked(pageReady(fakePage({ prerendering: false, readyState: 'complete' })));
        await settle();

        expect(ready.resolved).toBe(true);
    });
});
