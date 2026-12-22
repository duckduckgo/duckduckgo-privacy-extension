/*
 * Copyright (C) 2012, 2016 DuckDuckGo, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/*
 * This is a stripped-down version of the extension for embedding in native apps.
 * Much of the functionality is offloaded to the native app.
 */
/* global RELOADER */

import browser from 'webextension-polyfill';
import CookiePromptManagement from './components/cookie-prompt-management';
import { CPMEmbeddedMessaging } from './components/cpm-embedded-messaging';
import { createSiteRankLookup } from './components/cpm-site-rank';
import EmbeddedSurrogateRules from './components/embedded-surrogate-rules';
import { SurrogateRedirectionSetting } from './components/surrogate-redirection-setting';
import { EmbeddedMessaging } from './components/embedded-messaging';
import MessageRouter from './components/message-router';
import initReloader from './devbuild-reloader';
import topSites from '../../data/bundled/site-buckets.json';

import NativeMessaging from './components/native-messaging';
import { UserAllowlistSync } from './components/user-allowlist-sync';
const nativeMessaging = new NativeMessaging('ddgInternalExtension', 'autoconsent');

// On Apple, JS console logs don't work in MV3 extensions, so we try to pass them to the native app.
globalThis.addEventListener('error', (event) => {
    nativeMessaging
        .notify('extensionException', {
            message: `Uncaught error: ${event.error?.message ?? event.message}`,
            stack: event.error?.stack,
        })
        .catch((e) => {
            /* ignore errors */
        });
});

globalThis.addEventListener('unhandledrejection', (event) => {
    nativeMessaging
        .notify('extensionException', {
            message: `Unhandled promise rejection: ${event.reason}`,
            stack: event.reason?.stack,
        })
        .catch((e) => {
            /* ignore errors */
        });
});

const cpmMessaging = new CPMEmbeddedMessaging(nativeMessaging);
const embeddedMessaging = new EmbeddedMessaging(nativeMessaging);

// Created synchronously at the top level so it subscribes in the background's first turn, which lets WebKit wake
// the background to deliver native subscription events.
const userAllowlist = new UserAllowlistSync(new NativeMessaging('ddgInternalExtension', 'userAllowlist'));
// Also subscribes in the first turn, for the same reason.
const surrogateRedirection = new SurrogateRedirectionSetting({
    isSubFeatureEnabled: (featureName, subfeatureName) => embeddedMessaging.isSubFeatureEnabled(featureName, subfeatureName),
    log: (message) => cpmMessaging.logMessage(message),
});

// MessageRouter sets up browser.runtime.onMessage dispatching from the shared
// message registry. It must be created before components that register handlers.
const messaging = new MessageRouter();

const cpm = new CookiePromptManagement({
    cpmMessaging,
    siteRankLookup: createSiteRankLookup(topSites),
});

const surrogateRules = new EmbeddedSurrogateRules({
    getSurrogateTds: (version) => embeddedMessaging.getSurrogateTds(version),
    getConfig: () => cpmMessaging.refreshRemoteConfig(),
    redirectionSetting: surrogateRedirection,
    userAllowlist,
    log: (message) => cpmMessaging.logMessage(message),
});

/**
 * Components exposed for debugging and native app integration
 * @type {{
 *  messaging: MessageRouter;
 *  cpm: CookiePromptManagement;
 *  userAllowlist: UserAllowlistSync;
 *  surrogateRedirection: SurrogateRedirectionSetting;
 *  surrogateRules: EmbeddedSurrogateRules;
 * }}
 */
const components = {
    messaging,
    cpm,
    userAllowlist,
    surrogateRedirection,
    surrogateRules,
};

Promise.all([
    browser.scripting.getRegisteredContentScripts(),
    browser.alarms.getAll(),
    // @ts-ignore - getBytesInUse is not available in the type
    browser.storage.session.getBytesInUse(null),
]).then(([scripts, alarms, bytesInSessionStorage]) => {
    // @ts-ignore - QUOTA_BYTES is not available in the type
    const quotaBytes = browser.storage.session.QUOTA_BYTES;
    cpmMessaging.logMessage(
        `DuckDuckGo Embedded Extension loaded.
        Content scripts: ${JSON.stringify(scripts)}
        Alarms: ${JSON.stringify(alarms)}
        Current time: ${Date.now()}
        Bytes in session storage: ${bytesInSessionStorage} (Quota ${quotaBytes})
        `,
    );
});
// @ts-ignore
self.components = components;

RELOADER && initReloader();
