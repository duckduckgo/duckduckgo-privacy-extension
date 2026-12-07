import browser from 'webextension-polyfill';
import { registerMessageHandler } from '../message-registry';
import { getBrowserName } from '../utils';
import { getExtensionVersion, getFromSessionStorage, removeFromSessionStorage, setToSessionStorage } from '../wrapper';

/**
 * @typedef {import('./devtools').default} Devtools
 * @typedef {import('./tds').default} TDSStorage
 * @typedef {{ available: false } | { available: true, configURL: string | null, error?: string }} PageConfigState
 */

const PAGE_CONFIG_ACTIONS = new Set(['get', 'set', 'clear']);

export async function getDebuggerSettings() {
    const [configURLOverride, debuggerConnection] = await Promise.all([
        getFromSessionStorage('configURLOverride'),
        getFromSessionStorage('debuggerConnection'),
    ]);
    return {
        configURLOverride,
        debuggerConnection,
    };
}

export default class DebuggerConnection {
    /**
     * @param {{
     *   tds: TDSStorage
     *   devtools: Devtools
     *   debugBuild?: boolean
     * }} options
     */
    constructor({ tds, devtools, debugBuild = false }) {
        this.init();
        this.tds = tds;
        this.devtools = devtools;
        this.debugBuild = debugBuild;
        this.socket = null;
        this.subscribedTabs = new Set();
        registerMessageHandler('getDebuggingSettings', getDebuggerSettings);
        registerMessageHandler('enableDebugging', ({ configURLOverride, debuggerConnection }) => {
            return this.enableDebugging(configURLOverride, debuggerConnection);
        });
        registerMessageHandler('disableDebugging', this.disableDebugging.bind(this));
        registerMessageHandler('forceReloadConfig', this.forceReloadConfig.bind(this));
        registerMessageHandler('pageConfigOverride', (options, sender) => this.onPageRequest(options, sender));
    }

    async init() {
        const { configURLOverride, debuggerConnection } = await getDebuggerSettings();
        this.configURLOverride = configURLOverride;
        this.debuggerConnectionEnabled = debuggerConnection;
        if (this.configURLOverride && this.debuggerConnectionEnabled) {
            const url = new URL('./debugger/extension', this.configURLOverride);
            url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
            url.searchParams.append('browserName', getBrowserName());
            url.searchParams.append('version', getExtensionVersion());
            let lastUpdate = 0;
            const socket = new WebSocket(url.href);
            // Replace the socket for an earlier URL, so changing the URL doesn't leave two open
            const previous = this.socket;
            this.socket = socket;
            previous?.close();
            socket.addEventListener('message', (event) => {
                const { messageType, payload } = JSON.parse(event.data);
                if (messageType === 'status') {
                    if (payload.lastBuild > lastUpdate) {
                        lastUpdate = payload.lastBuild;
                        this.tds.remoteConfig.checkForUpdates(true);
                    }
                } else if (messageType === 'subscribe') {
                    const tabId = parseInt(payload.tabId, 10);
                    if (!this.subscribedTabs.has(tabId) && !isNaN(tabId)) {
                        this.subscribedTabs.add(tabId);
                        this.forwardDebugMessagesForTab(tabId);
                    }
                } else if (messageType === 'reloadTab') {
                    const { tabId } = payload;
                    browser.tabs.reload(tabId);
                }
            });
            socket.addEventListener('close', () => {
                // A replaced socket doesn't reconnect
                if (this.socket !== socket) return;
                this.socket = null;
                setTimeout(() => this.init(), 5000);
            });

            // rate limit sending tabs to 1 message per second
            let lastTabSend = 0;
            let nextTabSend = null;
            const sendTabs = async () => {
                if (nextTabSend) {
                    return;
                }
                if (Date.now() - lastTabSend < 1000) {
                    nextTabSend = setTimeout(() => {
                        nextTabSend = null;
                        sendTabs();
                    }, 1000);
                    return;
                }
                lastTabSend = Date.now();
                const tabs = await browser.tabs.query({});
                this.socket?.send(
                    JSON.stringify({
                        messageType: 'tabs',
                        payload: tabs.sort((a, b) => (a.lastAccessed || 0) - (b.lastAccessed || 0)),
                    }),
                );
            };

            socket.addEventListener('open', async () => {
                sendTabs();

                browser.tabs.onUpdated.addListener(() => {
                    sendTabs();
                });

                this.subscribedTabs.forEach((tabId) => {
                    this.forwardDebugMessagesForTab(tabId);
                });
            });
        }
    }

    async isActive() {
        return this.socket !== null;
    }

    async enableDebugging(url, debuggerConnection = false) {
        await Promise.all([setToSessionStorage('configURLOverride', url), setToSessionStorage('debuggerConnection', debuggerConnection)]);
        this.init();
        this.forceReloadConfig();
    }

    async forceReloadConfig() {
        this.tds.remoteConfig.checkForUpdates(true);
    }

    /**
     * Lets a test page point the extension at a privacy config served from its own origin, as the
     * custom config URL in Internal settings does, through the `pageConfigOverride` message (see
     * content-scope-messaging.js). The config decides what runs on every page, so only developer
     * builds act on it, and only for a top frame. Release builds answer `{ available: false }`.
     *
     * `set` takes a URL on the page's origin and reloads the config from it. `clear` goes back to the
     * default config, if the override is on the page's origin. The answer gives the override only when
     * it's on the page's origin.
     *
     * @param {{ action?: unknown, url?: unknown } | undefined} options
     * @param {{ url?: string, frameId?: number } | undefined} sender
     * @returns {Promise<PageConfigState>}
     */
    async onPageRequest(options, sender) {
        const action = options?.action;
        const url = options?.url;
        if (!this.debugBuild || typeof action !== 'string' || !PAGE_CONFIG_ACTIONS.has(action) || sender?.frameId !== 0 || !sender.url) {
            return { available: false };
        }
        const origin = new URL(sender.url).origin;
        /** @param {unknown} value */
        const onPageOrigin = (value) => {
            if (typeof value !== 'string') return false;
            try {
                const parsed = new URL(value);
                return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.origin === origin;
            } catch {
                return false;
            }
        };
        const { configURLOverride } = await getDebuggerSettings();
        let error;
        if (action === 'set') {
            if (typeof url !== 'string' || !onPageOrigin(url)) {
                error = "The config URL must be http or https, on the page's origin";
            } else if (url === configURLOverride) {
                await this.forceReloadConfig();
            } else {
                await this.enableDebugging(url, true);
            }
        } else if (action === 'clear' && onPageOrigin(configURLOverride)) {
            await this.disableDebugging();
            await this.forceReloadConfig();
        }
        const current = (await getDebuggerSettings()).configURLOverride;
        return { available: true, configURL: onPageOrigin(current) ? current : null, ...(error ? { error } : {}) };
    }

    async disableDebugging() {
        await Promise.all([removeFromSessionStorage('configURLOverride'), removeFromSessionStorage('debuggerConnection')]);
        this.socket?.close();
    }

    forwardDebugMessagesForTab(tabId) {
        this.devtools.registerDebugHandler(tabId, (payload) => {
            if (this.socket) {
                this.socket.send(
                    JSON.stringify({
                        messageType: 'devtools',
                        payload,
                    }),
                );
            }
        });
    }
}
