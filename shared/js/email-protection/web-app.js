/**
 * Signs in and out of Email Protection from its web app on duckduckgo.com/email.
 *
 * The web app talks to DuckDuckGo's browsers with window messages, as duckduckgo-autofill speaks them. This
 * speaks them for the browser, which keeps the account, and passes the web app's answers on over the message
 * bridge's `emailProtection` feature. The web app is told what duckduckgo-autofill's extension version tells it.
 *
 * To the web app: `{isApp: false}`, then the account as `{deviceSignedIn: {value: true, shouldLog, userData,
 * capabilities}}` or `{signMeIn: true}` to ask for one; `{deviceSignedIn: {value: false}}` once signed out.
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
     * What the web app was last told: nothing yet, to sign in, nothing since it answered that, the account, or
     * that the browser is signed out. A page is offered a sign-in once each time it loads.
     * @type {'new' | 'offered' | 'answered' | 'signedIn' | 'signedOut'}
     */
    state = 'new';

    /** @type {UserData | null} The account the web app was last shown. */
    shown = null;

    /** Runs one exchange with the browser at a time, so each answer is shown in the order it was asked for. */
    queue = Promise.resolve();

    /** Counts what the web app has been told of the account, so an answer that comes late doesn't override it. */
    shows = 0;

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
        const account = await this.getAccount();
        if (!account) return false;
        if (account.userData) {
            this.showAccount(account.userData, false);
            return true;
        }
        this.post({ isApp: false });
        if (this.state === 'new' || this.state === 'offered') {
            this.state = 'offered';
            this.post({ signMeIn: true });
        } else if (this.state === 'signedIn') {
            this.showSignedOut();
        }
        return true;
    }

    async catchUp() {
        // The browser answers again, so a page it couldn't greet is greeted now.
        if (this.state === 'new') {
            await this.greet();
            return;
        }
        const account = await this.getAccount();
        if (!account) return;
        if (account.userData) {
            // As in duckduckgo-autofill, a new private address alone isn't shown.
            if (this.state === 'signedIn' && isSameAccount(account.userData, this.shown)) return;
            // shouldLog is true on every open page, not only the one that signed in: duckduckgo-autofill's
            // extension version tells every tab of a sign-in the same way.
            this.showAccount(account.userData, true);
        } else if (this.state === 'signedIn') {
            this.showSignedOut();
        }
    }

    /**
     * @param {MessageEvent} event
     */
    onPageMessage(event) {
        // Stricter than duckduckgo-autofill, which takes removeUserData from any window.
        if (event.source !== this.page || event.origin !== this.page.origin) return;
        const data = event.data;
        if (!data || typeof data !== 'object') return;
        if (data.addUserData && typeof data.addUserData === 'object') {
            // Only an answer to an offer that still stands counts. duckduckgo-autofill also takes one after a
            // sign-in elsewhere, and it would replace that account.
            if (this.state !== 'offered') return;
            const { userName, token, cohort } = data.addUserData;
            this.enqueue(() => this.signIn({ userName, token, cohort }));
        } else if (data.removeUserData) {
            // As in duckduckgo-autofill, only a page that was shown an account can sign out, so one whose
            // sign-in is still being stored can't.
            if (this.state === 'signedIn' || this.state === 'signedOut') this.signOut();
        }
    }

    /**
     * @param {{ userName: unknown, token: unknown, cohort: unknown }} account
     */
    async signIn(account) {
        if (this.state !== 'offered') return;
        // The answer uses up the offer.
        this.state = 'answered';
        try {
            await this.messaging.request('storeUserData', account);
        } catch {
            // As in duckduckgo-autofill, the web app gets no answer to an account the browser refused. Where only
            // the answer was lost, accountChanged shows the account.
            return;
        }
        const current = await this.getAccount();
        if (current?.userData) this.showAccount(current.userData, true);
    }

    async signOut() {
        const shows = this.shows;
        try {
            // Sent once, as duckduckgo-autofill does: sent again, it could sign out an account signed in meanwhile.
            await this.messaging.request('removeUserData');
        } catch {
            // As in duckduckgo-autofill, the web app gets no answer to a sign-out the browser refused. Where only
            // the answer was lost, accountChanged shows the sign-out.
            return;
        }
        // duckduckgo-autofill tells pages of a sign-out as it happens, so nothing it told them since is overridden.
        if (this.shows === shows) this.showSignedOut();
    }

    /**
     * @param {UserData} userData
     * @param {boolean} shouldLog True after a sign-in, false when the page is greeted.
     */
    showAccount(userData, shouldLog) {
        this.shows++;
        this.state = 'signedIn';
        this.shown = userData;
        // duckduckgo-autofill repeats isApp before each account it shows.
        this.post({ isApp: false });
        this.post({ deviceSignedIn: { value: true, shouldLog, userData, capabilities: CAPABILITIES } });
    }

    showSignedOut() {
        this.shows++;
        this.state = 'signedOut';
        this.shown = null;
        this.post({ deviceSignedIn: { value: false } });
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
function isSameAccount(a, b) {
    return a.userName === b?.userName && a.token === b.token;
}
