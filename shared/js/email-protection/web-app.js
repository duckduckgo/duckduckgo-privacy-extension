/**
 * Signs DuckDuckGo-branded Chromium in and out of Email Protection from its web app on duckduckgo.com/email.
 *
 * The web app talks to DuckDuckGo's browsers with window messages, as duckduckgo-autofill speaks them. This
 * speaks them for the browser, which keeps the account, and passes the web app's answers on over the message
 * bridge's `emailProtection` feature.
 *
 * To the web app: `{isApp: false}` first, then the account as `{deviceSignedIn: {value: true, shouldLog, userData,
 * capabilities}}`, `{signMeIn: true}` to ask for one, or `{deviceSignedIn: {value: false}}`.
 * From the web app: `{addUserData: {userName, token, cohort}}`, which counts only as the first answer to
 * `signMeIn`, and `{removeUserData: true}`.
 */

/**
 * @typedef {{ userName: string, nextAlias: string, token: string }} UserData
 * @typedef {{ userData?: UserData }} Account The browser's answer to getUserData: no `userData` while signed out.
 * @typedef {Pick<import('@duckduckgo/content-scope-scripts/messaging/index.js').Messaging, 'request' | 'subscribe'>} Messaging
 */

const CAPABILITIES = { addUserData: true, getUserData: true, removeUserData: true };

/**
 * Resolves once the page has loaded, as the web app listens from then on, and is shown, not prerendered.
 * @param {Window} [page]
 */
export async function pageReady(page = window) {
    const pageDocument = /** @type {Document & { prerendering?: boolean }} */ (page.document);
    if (pageDocument.prerendering) {
        await new Promise((resolve) => pageDocument.addEventListener('prerenderingchange', resolve, { once: true }));
    }
    if (pageDocument.readyState !== 'complete') {
        await new Promise((resolve) => page.addEventListener('load', resolve, { once: true }));
    }
}

export class EmailProtectionWebApp {
    /**
     * What the web app was last told: nothing yet, to sign in, the account, that the browser is signed out, or
     * nothing since its sign-in or sign-out, as the browser's answer was lost.
     * Only the web app's first answer to an offer counts. A page that signed out, or was told of a sign-out,
     * is offered a sign-in again only once it is reloaded.
     * @type {'new' | 'offered' | 'signedIn' | 'signedOut' | 'unknown'}
     */
    state = 'new';

    /** @type {UserData | null} The account the web app was last shown. */
    shown = null;

    /** Runs one exchange with the browser at a time, so each answer is shown in the order it was asked for. */
    queue = Promise.resolve();

    /**
     * The web app's account while the browser stores it. A sign-out waits for it, so it can't be stored after.
     * @type {Promise<unknown>}
     */
    storing = Promise.resolve();

    /** Counts the web app's sign-outs. One takes effect at once, and the exchange under way then shows nothing more. */
    signOuts = 0;

    /**
     * @param {object} options
     * @param {Messaging} options.messaging The message bridge's `emailProtection` feature.
     * @param {Window} [options.page] The web app's window.
     * @param {AbortSignal} [options.signal] Stops listening to the web app.
     */
    constructor({ messaging, page = window, signal }) {
        this.messaging = messaging;
        this.page = page;
        this.signal = signal;
    }

    /**
     * Greets the web app, then follows it and the browser's account changes. Resolves with false where the
     * browser refuses the bridge, such as in a Fire Window, or the page left before it was greeted.
     * @returns {Promise<boolean>}
     */
    start() {
        const options = { signal: this.signal };
        this.page.addEventListener('message', (event) => this.onPageMessage(event), options);
        // A page restored from the back/forward cache missed the account changes made meanwhile.
        this.page.addEventListener('pageshow', (event) => event.persisted && this.enqueue(() => this.greet()), options);
        const unsubscribe = this.messaging.subscribe('accountChanged', () => this.enqueue(() => this.catchUp()));
        this.signal?.addEventListener('abort', unsubscribe);
        return this.enqueue(() => this.greet());
    }

    /**
     * @template T
     * @param {() => Promise<T>} exchange
     * @returns {Promise<T>}
     */
    enqueue(exchange) {
        const result = this.queue.then(exchange);
        this.queue = result.then(
            () => {},
            () => {},
        );
        return result;
    }

    /** @returns {Promise<boolean>} */
    async greet() {
        const signOuts = this.signOuts;
        const account = await this.getAccount();
        if (!account) return false;
        if (this.signOuts !== signOuts) return true;
        this.post({ isApp: false });
        if (!account.userData && (this.state === 'new' || this.state === 'offered')) {
            this.state = 'offered';
            this.post({ signMeIn: true });
        } else {
            this.show(account, { shouldLog: false, always: true });
        }
        return true;
    }

    async catchUp() {
        // The browser answers again, so a page it couldn't greet is greeted now.
        if (this.state === 'new') {
            await this.greet();
            return;
        }
        if (this.state === 'signedOut') return;
        const signOuts = this.signOuts;
        const account = await this.getAccount();
        if (account && this.signOuts === signOuts) {
            this.show(account, { shouldLog: false, always: this.state === 'unknown' });
        }
    }

    /**
     * @param {MessageEvent} event
     */
    onPageMessage(event) {
        if (event.source !== this.page || event.origin !== this.page.origin) return;
        const data = event.data;
        if (!data || typeof data !== 'object') return;
        if (data.addUserData && typeof data.addUserData === 'object') {
            // Only an answer to an offer the web app has already been given counts.
            if (this.state !== 'offered') return;
            const { userName, token, cohort } = data.addUserData;
            this.enqueue(() => this.signIn({ userName, token, cohort }));
        } else if (data.removeUserData) {
            // Until the web app is greeted, the browser may yet refuse the bridge.
            if (this.state === 'new') this.enqueue(() => this.signOut());
            else this.signOut();
        }
    }

    /**
     * @param {{ userName: unknown, token: unknown, cohort: unknown }} account
     */
    async signIn(account) {
        if (this.state !== 'offered') return;
        // The answer uses up the offer.
        this.state = 'signedOut';
        const signOuts = this.signOuts;
        const store = this.messaging.request('storeUserData', account).then(
            () => true,
            () => false,
        );
        this.storing = store;
        const stored = await store;
        // A refused account leaves the browser as it was, and a lost answer leaves it unknown: show what it has.
        const current = await this.getAccount();
        if (this.signOuts !== signOuts) return;
        if (current) this.show(current, { shouldLog: stored, always: true });
        else this.state = 'unknown';
    }

    async signOut() {
        // The web app was never told of the browser.
        if (this.state === 'new') return;
        const signOuts = ++this.signOuts;
        this.state = 'signedOut';
        this.shown = null;
        await this.storing;
        try {
            await this.requestTwice('removeUserData');
        } catch {
            // The browser kept the account, such as where it no longer lets this page use the feature.
            const account = await this.getAccount();
            if (this.signOuts !== signOuts) return;
            if (account) this.show(account, { shouldLog: false, always: true });
            else this.state = 'unknown';
            return;
        }
        if (this.signOuts === signOuts) this.post({ deviceSignedIn: { value: false } });
    }

    /**
     * Tells the web app of `account`. Unless `always`, only a change from what it was last told: an open offer
     * stands while the browser is signed out.
     * @param {Account} account
     * @param {object} options
     * @param {boolean} options.shouldLog Whether the web app signed the browser in itself.
     * @param {boolean} [options.always]
     */
    show({ userData }, { shouldLog, always = false }) {
        if (userData) {
            if (!always && this.state === 'signedIn' && isSameUserData(userData, this.shown)) return;
            this.state = 'signedIn';
            this.shown = userData;
            this.post({ deviceSignedIn: { value: true, shouldLog, userData, capabilities: CAPABILITIES } });
        } else if (always || this.state === 'signedIn') {
            this.state = 'signedOut';
            this.shown = null;
            this.post({ deviceSignedIn: { value: false } });
        }
    }

    /**
     * The browser's account, once it has decrypted a stored token and fetched the next private address; null
     * where it refuses the bridge.
     * @returns {Promise<Account | null>}
     */
    async getAccount() {
        try {
            return await this.requestTwice('getUserData');
        } catch {
            return null;
        }
    }

    /**
     * Asks the browser again if the first answer doesn't come, as when the port closes first: the next request
     * reconnects. Only for requests that may be repeated.
     * @param {string} method
     */
    async requestTwice(method) {
        try {
            return await this.messaging.request(method);
        } catch {
            return await this.messaging.request(method);
        }
    }

    /**
     * @param {object} message
     */
    post(message) {
        this.page.postMessage(message, this.page.origin);
    }
}

/**
 * @param {UserData} a
 * @param {UserData | null} b
 */
function isSameUserData(a, b) {
    return a.userName === b?.userName && a.nextAlias === b.nextAlias && a.token === b.token;
}
