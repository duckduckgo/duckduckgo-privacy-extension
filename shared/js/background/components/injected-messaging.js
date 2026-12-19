/**
 * Relays message bridge traffic between content scripts on the `injected` port (public/js/isolated.js for web
 * pages, and shared/js/email-protection/content-script.js) and the browser (chrome.ddg).
 * Pushes use tabs.sendMessage because the port closes when the service worker stops.
 */

/**
 * @typedef {import('webextension-polyfill').Runtime.Port} Port
 * @typedef {import('webextension-polyfill').Runtime.MessageSender & { documentId?: string }} Sender
 * @typedef {{ context: string, featureName: string, method: string, id?: string, params?: Record<string, unknown> }} BridgeMessage
 * @typedef {{ context: string, featureName: string, subscriptionName: string, params?: Record<string, unknown> }} BridgePush
 */

import browser from 'webextension-polyfill';

export const PORT_NAME = 'injected';
const CONTEXT = 'contentScopeScripts';

/**
 * The browser fills in `sender`, so a page can't forge it.
 * @param {Sender | undefined} sender
 * @returns {sender is Sender & { documentId: string, tab: { id: number } }}
 */
export function isBridgeSender(sender) {
    return (
        typeof sender?.tab?.id === 'number' &&
        sender.frameId === 0 &&
        typeof sender.documentId === 'string' &&
        typeof sender.url === 'string' &&
        sender.url.startsWith('https:')
    );
}

/**
 * @param {unknown} msg
 * @returns {msg is BridgeMessage}
 */
export function isBridgeMessage(msg) {
    if (typeof msg !== 'object' || msg === null) return false;
    const { context, featureName, method, id, params } = /** @type {Record<string, unknown>} */ (msg);
    return (
        context === CONTEXT &&
        typeof featureName === 'string' &&
        typeof method === 'string' &&
        (id === undefined || typeof id === 'string') &&
        (params === undefined || (typeof params === 'object' && params !== null))
    );
}

export class InjectedMessaging {
    constructor() {
        browser.runtime.onConnect.addListener((port) => {
            if (port.name !== PORT_NAME) return;
            if (!isBridgeSender(port.sender)) {
                port.disconnect();
                return;
            }
            port.onMessage.addListener((msg) => this.onMessage(port, msg));
        });
        // Registered on the first tick, so a push wakes the service worker.
        chrome.ddg?.onBridgeMessage?.addListener(({ tabId, documentId, featureName, subscriptionName, params }) => {
            this.deliverPush(tabId, documentId, { context: CONTEXT, featureName, subscriptionName, params });
        });
    }

    /**
     * @param {Port} port
     * @param {unknown} msg
     */
    async onMessage(port, msg) {
        if (!isBridgeMessage(msg)) {
            console.warn('Ignoring a malformed message bridge message', msg);
            return;
        }
        const documentId = /** @type {Sender} */ (port.sender).documentId;
        const { context, featureName, method, id, params } = msg;
        if (id === undefined) {
            try {
                await this.forward(documentId, { featureName, method, params });
            } catch (e) {
                console.error(`Message bridge notification ${featureName}.${method} failed:`, e);
            }
            return;
        }
        let response;
        try {
            const result = await this.forward(documentId, { featureName, method, id, params });
            response = { context, featureName, id, result: result ?? {} };
        } catch (e) {
            response = { context, featureName, id, error: { message: e instanceof Error ? e.message : String(e) } };
        }
        try {
            port.postMessage(response);
        } catch {
            // The page has gone.
        }
    }

    /**
     * @param {string | undefined} documentId
     * @param {{ featureName: string, method: string, id?: string, params?: Record<string, unknown> }} message
     * @returns {Promise<unknown>}
     */
    async forward(documentId, message) {
        const ddg = chrome.ddg;
        if (!ddg?.sendBridgeMessage || !documentId) {
            if (message.id === undefined) return undefined;
            throw new Error(`Feature not found: ${message.featureName}`);
        }
        return ddg.sendBridgeMessage(documentId, message);
    }

    /**
     * @param {number} tabId
     * @param {string} documentId
     * @param {BridgePush} push
     */
    async deliverPush(tabId, documentId, push) {
        try {
            await browser.tabs.sendMessage(tabId, push, { documentId });
        } catch {
            // The page has gone.
        }
    }
}
