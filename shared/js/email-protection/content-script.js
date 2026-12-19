/**
 * The Email Protection web app's content script. See web-app.js.
 *
 * It speaks to the web app where duckduckgo-autofill does: on duckduckgo.com and its subdomains one level deep,
 * at any path that starts with /email, so /emails too.
 */
import { ExtensionMessagingConfig, Messaging, MessagingContext } from '@duckduckgo/content-scope-scripts/messaging/index.js';
import { EmailProtectionWebApp, pageReady } from './web-app';

// duckduckgo-autofill's DDG_DOMAIN_REGEX. The manifest's match pattern can't limit how deep a subdomain is.
const WEB_APP_URL = /^https:\/\/(([a-z0-9-_]+?)\.)?duckduckgo\.com\/email/;

// Fire Windows keep the browser's account from the page.
if (WEB_APP_URL.test(location.href) && !chrome.extension.inIncognitoContext) {
    // Relayed to the browser by the background's InjectedMessaging, as the message bridge's other pages are.
    const messaging = new Messaging(
        new MessagingContext({ context: 'contentScopeScripts', featureName: 'emailProtection', env: 'production' }),
        new ExtensionMessagingConfig({ portName: 'injected' }),
    );
    pageReady().then(() => new EmailProtectionWebApp({ messaging }).start());
}
