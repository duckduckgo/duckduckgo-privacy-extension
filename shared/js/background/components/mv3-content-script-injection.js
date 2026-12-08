// With Manifest V2 the content scripts are run directly from the manifest and
// they inject into the main world of websites by adding a <script> element to
// the DOM. With Manifest V3 however the chrome.scripting API must be used to
// inject scripts into the main world.
// Note: It's important that the isolated world script runs first. The order the
//       scripts are added by registerContentScripts is based on the script ID,
//       but note that's an implementation detail (from use of std::set for new
//       script IDs[1]) and could change in the future.
// 1 - https://source.chromium.org/chromium/chromium/src/+/main:chrome/browser/extensions/api/scripting/scripting_api.cc;l=929
//
// Frames with no URL of their own to match against (about:blank, about:srcdoc,
// blob: and data:) are only injected into when matchOriginAsFallback is set.
// Without it, a page can read the unprotected APIs from a frame it creates.
//
// The chromium-embedded build also runs the message bridge (isolated.js) in
// the isolated world of top-level https documents. It must run before the
// other two scripts: it takes the main-world script's secret from the same
// one-shot event as content-scope-messaging.js, which stops the event. Its
// config is written into it at build time, so it doesn't wait for the service
// worker and is ready before a page's first script.

/* global BUILD_TARGET */
import browser from 'webextension-polyfill';

export async function registerContentScripts(scripts) {
    // check if scripts were already registered - registering duplicate scripts will throw an error.
    const existingScripts = await browser.scripting.getRegisteredContentScripts();
    const duplicateIds = existingScripts.filter((s) => scripts.some((newScript) => newScript.id === s.id)).map((s) => s.id);
    if (duplicateIds.length > 0) {
        await unregisterContentScripts(duplicateIds);
    }
    await browser.scripting.registerContentScripts(scripts);
}

export async function unregisterContentScripts(scriptIds) {
    await browser.scripting.unregisterContentScripts({ ids: scriptIds });
}

export default class MV3ContentScriptInjection {
    constructor() {
        this.ready = this.registerScripts();
    }

    async registerScripts() {
        await registerContentScripts([
            ...(BUILD_TARGET === 'chromium-embedded'
                ? [
                      {
                          id: '0-message-bridge-isolated-world',
                          allFrames: false,
                          js: ['public/js/isolated.js'],
                          runAt: 'document_start',
                          world: 'ISOLATED',
                          matches: ['https://*/*'],
                      },
                  ]
                : []),
            {
                id: '1-script-injection-isolated-world',
                allFrames: true,
                js: ['public/js/content-scripts/content-scope-messaging.js'],
                runAt: 'document_start',
                world: 'ISOLATED',
                matches: ['<all_urls>'],
                matchOriginAsFallback: true,
                excludeMatches: ['*://localhost/*', '*://*.localhost/'],
            },
            {
                id: '2-script-injection-main-world',
                allFrames: true,
                js: ['public/js/inject.js'],
                runAt: 'document_start',
                world: 'MAIN',
                matches: ['<all_urls>'],
                matchOriginAsFallback: true,
                excludeMatches: ['*://localhost/*', '*://*.localhost/'],
            },
        ]);
    }
}
