/**
 * The Email Protection web app's content script. See web-app.js.
 *
 * The chromium-embedded manifest runs it where duckduckgo-autofill speaks to the web app: on duckduckgo.com and
 * its subdomains, at any path that starts with /email, so /emails too.
 */
import { ExtensionMessagingConfig, Messaging, MessagingContext } from '@duckduckgo/content-scope-scripts/messaging/index.js';
import { EmailProtectionWebApp, pageReady } from './web-app';

// Fire Windows keep the browser's account from the page.
if (!chrome.extension.inIncognitoContext) {
    // Relayed to the browser by the background's InjectedMessaging, as the message bridge's other pages are.
    const messaging = new Messaging(
        new MessagingContext({ context: 'contentScopeScripts', featureName: 'emailProtection', env: 'production' }),
        new ExtensionMessagingConfig({ portName: 'injected' }),
    );
    pageReady().then(() => new EmailProtectionWebApp({ messaging }).start());
}
