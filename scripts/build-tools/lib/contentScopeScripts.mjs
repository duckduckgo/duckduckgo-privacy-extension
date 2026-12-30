/**
 * Produces public/js/inject.js (and isolated.js, the message bridge) from the
 * content-scope-scripts package.
 *
 * Releases of content-scope-scripts ship prebuilt bundles, which are used
 * as-is. When the package is instead npm-linked to a local checkout (detected
 * by the presence of a .git directory), the checkout is rebuilt first when its
 * sources are newer than its build output.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CONTENT_SCOPE_SCRIPTS_DIR as CSS_DIR } from './config.mjs';
import { ensureDir, isStale, touch } from './fs.mjs';
import { NTP_BUILD_DIR } from './ntp.mjs';
import { runNpm } from './run.mjs';

const TRACKER_LOOKUP = 'shared/data/bundled/tracker-lookup.json';
const BUNDLED_DIR = 'shared/data/bundled';
const EXTENSION_CONFIG = `${BUNDLED_DIR}/extension-config.json`;

// Layout of the content-scope-scripts package.
const PACKAGE_JSON = `${CSS_DIR}/package.json`;
const INJECTED_DIR = `${CSS_DIR}/injected`;
const BUILD_DIR = `${CSS_DIR}/build`;
const LOCALES_BUILD = `${BUILD_DIR}/locales`;
const prebuiltInject = (cssPlatform) => `${BUILD_DIR}/${cssPlatform}/inject.js`;
const prebuiltIsolated = (cssPlatform) => `${BUILD_DIR}/${cssPlatform}/isolated.js`;

/** Sources that a rebuild of a linked checkout depends on. */
const SOURCE_DIRS = [`${INJECTED_DIR}/src`, `${INJECTED_DIR}/entry-points`, `${INJECTED_DIR}/scripts`, `${CSS_DIR}/messaging`];
const LOCALE_INPUTS = [`${INJECTED_DIR}/src/locales`, `${INJECTED_DIR}/scripts`, PACKAGE_JSON];
const BUNDLE_INPUTS = [...SOURCE_DIRS, PACKAGE_JSON, LOCALES_BUILD];

/** True when node_modules/@duckduckgo/content-scope-scripts is npm-linked to a local checkout. */
export function isContentScopeScriptsLinked() {
    return fs.existsSync(`${CSS_DIR}/.git`);
}

/**
 * What watch mode should watch for this package. For a linked checkout: the
 * source directories its rebuild depends on (so nothing the rebuild writes is
 * watched), its package.json, whose dependencies the rebuild installs, and
 * for a target that ships the New Tab Page the checkout's build of it, which
 * the checkout's own `npm run build` produces, not the rebuild here.
 * Otherwise the prebuilt bundles.
 * @param {import('./config.mjs').BuildConfig} config
 */
export function watchedPaths({ ntp }) {
    if (!isContentScopeScriptsLinked()) {
        return [BUILD_DIR];
    }
    return [...SOURCE_DIRS, PACKAGE_JSON, ...(ntp ? [NTP_BUILD_DIR] : [])];
}

/**
 * Rebuilds the linked content-scope-scripts checkout if needed.
 * @param {import('./config.mjs').BuildConfig} config
 */
function rebuildLinkedCheckout({ cssPlatform, messageBridge }) {
    if (isStale(`${CSS_DIR}/node_modules`, [PACKAGE_JSON])) {
        runNpm(['install'], CSS_DIR);
        touch(`${CSS_DIR}/node_modules`);
    }
    if (isStale(LOCALES_BUILD, LOCALE_INPUTS)) {
        runNpm(['run', 'build-locales'], INJECTED_DIR);
        touch(LOCALES_BUILD);
    }
    if (isStale(prebuiltInject(cssPlatform), BUNDLE_INPUTS) || (messageBridge && isStale(prebuiltIsolated(cssPlatform), BUNDLE_INPUTS))) {
        runNpm(['run', `build-${cssPlatform}`], INJECTED_DIR);
    }
}

/**
 * Splices the bundled tracker lookup and (a subset of) the bundled extension
 * configuration into the content-scope-scripts bundle.
 * @param {string} targetPath
 * @param {string} sourcePath
 * @param {string} [trackerLookupPath]
 * @param {string} [configPath]
 */
export function bundleContentScopeScripts(targetPath, sourcePath, trackerLookupPath = TRACKER_LOOKUP, configPath = EXTENSION_CONFIG) {
    const utf8 = { encoding: 'utf-8' };
    const source = fs.readFileSync(sourcePath, utf8);
    const trackerLookup = fs.readFileSync(trackerLookupPath, utf8);
    const config = JSON.parse(fs.readFileSync(configPath, utf8));
    config.features = {
        navigatorInterface: config.features.navigatorInterface,
        cookie: config.features.cookie,
        adClickAttribution: config.features.adClickAttribution,
    };
    ensureDir(path.dirname(targetPath));
    fs.writeFileSync(
        targetPath,
        source.replace('$TRACKER_LOOKUP$', trackerLookup).replace('$BUNDLED_CONFIG$', JSON.stringify(config)),
        utf8,
    );
}

/**
 * Changes the platform that inject.js starts with. duckduckgo.com gets
 * navigator.duckduckgo at that point, before the background has sent the
 * platform, and it isn't changed after that.
 * @param {string} injectPath
 * @param {string} platformName
 */
function setPlatformName(injectPath, platformName) {
    const utf8 = { encoding: 'utf-8' };
    const parts = fs.readFileSync(injectPath, utf8).split(/(?<=\bplatform: \{\s*name: )"extension"/);
    if (parts.length !== 2) {
        throw new Error(`Expected one platform name in ${injectPath}, found ${parts.length - 1}`);
    }
    fs.writeFileSync(injectPath, parts.join(JSON.stringify(platformName)), utf8);
}

/**
 * Writes the messageBridge part of the bundled config into the bridge bundle.
 * @param {string} targetPath
 * @param {string} sourcePath
 * @param {string} configPath
 */
export function bundleMessageBridge(targetPath, sourcePath, configPath) {
    const utf8 = { encoding: 'utf-8' };
    const source = fs.readFileSync(sourcePath, utf8);
    const { version, unprotectedTemporary, features } = JSON.parse(fs.readFileSync(configPath, utf8));
    if (!features.messageBridge) {
        throw new Error(`${configPath} has no messageBridge feature`);
    }
    const config = { version, unprotectedTemporary, features: { messageBridge: features.messageBridge } };
    ensureDir(path.dirname(targetPath));
    fs.writeFileSync(
        targetPath,
        source.replace('$BUNDLED_CONFIG$', () => JSON.stringify(config)),
        utf8,
    );
}

/** @param {import('./config.mjs').BuildConfig} config */
export function buildInjectScript(config) {
    if (isContentScopeScriptsLinked()) {
        rebuildLinkedCheckout(config);
    }
    bundleContentScopeScripts(`${config.out.js}/inject.js`, prebuiltInject(config.cssPlatform));
    if (config.platformName) {
        setPlatformName(`${config.out.js}/inject.js`, config.platformName);
    }
    if (config.messageBridge) {
        bundleMessageBridge(`${config.out.js}/isolated.js`, prebuiltIsolated(config.cssPlatform), `${BUNDLED_DIR}/${config.bundledConfig}`);
    }
}
