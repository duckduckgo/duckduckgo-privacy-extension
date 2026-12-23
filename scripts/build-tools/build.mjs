/**
 * Builds the extension.
 *
 *   node scripts/build-tools/build.mjs --browser <chrome|firefox|embedded|chromium-embedded> --type <dev|release> [--clean] [--watch] [--no-reloader]
 *
 * Output goes to build/<browser>/<type>. It runs on Linux, macOS and Windows
 * with no tools beyond Node and the npm dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { bundleJs } from './lib/bundles.mjs';
import { clean } from './lib/clean.mjs';
import { TARGET_OPTIONS, TARGET_USAGE, resolveTarget } from './lib/cli.mjs';
import {
    AUTOFILL_DIR,
    CONTENT_SCOPE_SCRIPTS_DIR,
    DASHBOARD_DIR,
    DDG_PACKAGES_DIR,
    ROOT_DIR,
    SURROGATES_DIR,
    buildDirectories,
} from './lib/config.mjs';
import { buildInjectScript, isContentScopeScriptsLinked, watchedPaths as contentScopeScriptsPaths } from './lib/contentScopeScripts.mjs';
import { copyStaticFiles } from './lib/copy.mjs';
import { writeFilesGni } from './lib/filesGni.mjs';
import { copyFonts } from './lib/fonts.mjs';
import { ensureDir, isBackupFile, isWithin, timestamp } from './lib/fs.mjs';
import { LOCALE_RESOURCES_FILE, writeLocaleResources } from './lib/locales.mjs';
import { settleAll } from './lib/run.mjs';
import { generateSmarterEncryptionRules } from './lib/smarterEncryption.mjs';
import { compileStyles } from './lib/styles.mjs';
import { writeSurrogatesList } from './lib/surrogates.mjs';
import { writeTrackerData } from './lib/trackerData.mjs';

const USAGE = `Usage: node scripts/build-tools/build.mjs ${TARGET_USAGE} [--clean] [--watch] [--no-reloader]`;

/** @typedef {import('./lib/config.mjs').BuildConfig} BuildConfig */

/**
 * Update buildtime.txt for development builds. The devbuild-reloader module
 * polls it and reloads the extension when it changes.
 * @param {BuildConfig} config
 */
function writeBuildTime({ dev, out }) {
    if (dev) {
        fs.writeFileSync(`${out.root}/buildtime.txt`, `${timestamp()}\n`);
    }
}

/**
 * A full build. Everything runs concurrently, except that the committed
 * locale-resources.js is written first because the base.js bundle imports it.
 * A warm rebuild takes well under a second, so watch mode simply calls this
 * on every change rather than working out which steps a change affects.
 *
 * Whatever fails, every step that was started is waited for before the error
 * is thrown, so a failed build never leaves steps writing output while the
 * next build starts.
 * @param {BuildConfig} config
 * @returns {Promise<string[]>} Every source file the JS bundles were built from (for watch mode).
 */
async function build(config) {
    const started = Date.now();
    buildDirectories(config).forEach(ensureDir);
    if (config.ui) {
        writeLocaleResources();
    }
    const steps = [bundleJs(config), compileStyles(config)];
    try {
        copyStaticFiles(config);
        if (config.ui) {
            writeSurrogatesList(config);
            buildInjectScript(config);
            steps.push(copyFonts(config));
        }
        if (config.browser === 'chromium-embedded' && !config.dev) {
            steps.push(writeTrackerData(config.out.dataBundled));
        }
        if (config.smarterEncryption) {
            steps.push(generateSmarterEncryptionRules(config));
        }
    } catch (e) {
        // Reported ahead of any failed step, once every step has finished.
        steps.unshift(Promise.reject(e));
    }
    const [bundleInputs] = await settleAll(steps);
    if (config.filesGni && !config.dev) {
        writeFilesGni(config.out.root);
    }
    writeBuildTime(config);
    console.log(`Built ${config.browser} ${config.type} in ${config.out.root} (${Date.now() - started}ms)`);
    return bundleInputs;
}

/**
 * Paths whose changes trigger a rebuild: the extension's own sources, the
 * dependency assets that are copied as-is, and the directories of every file
 * the JS bundles were built from that belongs to a DuckDuckGo package itself
 * (not to a dependency installed inside one) or resolves outside node_modules
 * (an npm-linked checkout). Other installed packages only change on npm
 * install. All of them must exist; a missing one means the dependencies are
 * not installed. Symlinks are resolved and directories nested in another are
 * dropped, so each real directory is watched once.
 * @param {BuildConfig} config
 * @param {string[]} bundleInputs From the esbuild metafiles.
 * @returns {[string, string][]} Pairs of path as named and its real path.
 */
function watchTargets(config, bundleInputs) {
    const dirs = ['browsers', 'shared', 'packages', DASHBOARD_DIR, AUTOFILL_DIR, SURROGATES_DIR, ...contentScopeScriptsPaths(config)];
    const byRealPath = new Map(dirs.map((dir) => [fs.realpathSync(dir), dir]));
    const inNodeModules = (p) => p.split(/[\\/]/).includes('node_modules');
    for (const dir of new Set(bundleInputs.map((input) => path.dirname(input)))) {
        const real = fs.realpathSync(dir);
        const linked = !inNodeModules(real);
        const ddgPackage = isWithin(DDG_PACKAGES_DIR, dir) && !inNodeModules(path.relative(DDG_PACKAGES_DIR, dir));
        if ((linked || ddgPackage) && !byRealPath.has(real)) {
            byRealPath.set(real, dir);
        }
    }
    const reals = [...byRealPath.keys()];
    return [...byRealPath].filter(([real]) => !reals.some((other) => isWithin(other, real))).map(([real, dir]) => [dir, real]);
}

/**
 * Hidden and backup files are ignored so that editors' and sync tools'
 * temporary files do not trigger rebuilds, and so is the one source file the
 * build writes itself. Anything else under a watched directory does.
 * @param {string} dir The watched directory, as named.
 * @param {string} filename The changed file, relative to it.
 */
function shouldIgnore(dir, filename) {
    return (
        filename.split(/[\\/]/).some((part) => part.startsWith('.')) ||
        isBackupFile(filename) ||
        path.resolve(dir, filename) === path.resolve(LOCALE_RESOURCES_FILE)
    );
}

/**
 * Builds, then rebuilds whenever a watched file changes. Changes are debounced
 * (editors often write a file several times), and any number of changes that
 * arrive during a build result in exactly one more build after it. A failed
 * build is reported and watching continues.
 * @param {BuildConfig} config
 */
async function watch(config) {
    const bundleInputs = await build(config);

    let running = false;
    let pending = false;
    const rebuild = async () => {
        if (running) {
            pending = true;
            return;
        }
        running = true;
        do {
            pending = false;
            await build(config).catch(console.error);
        } while (pending);
        running = false;
    };
    let timer;
    const scheduleBuild = () => {
        clearTimeout(timer);
        timer = setTimeout(rebuild, 250);
    };

    for (const [name, real] of watchTargets(config, bundleInputs)) {
        // A file is watched through its directory, which keeps working when an
        // editor replaces the file rather than rewriting it in place.
        const file = fs.statSync(real).isDirectory() ? null : path.basename(real);
        fs.watch(file ? path.dirname(real) : real, { recursive: !file }, (_, filename) => {
            if (filename && (file ? filename === file : !shouldIgnore(name, filename))) {
                scheduleBuild();
            }
        }).on('error', (e) => console.error(`Stopped watching ${name}:`, e.message));
    }

    if (isContentScopeScriptsLinked()) {
        console.log(`Note: ${CONTENT_SCOPE_SCRIPTS_DIR} is npm-linked to a local checkout, which will be rebuilt when its sources change.`);
    }
    console.log('\n** Build ready - Watching for changes **\n');
}

async function main() {
    const { values } = parseArgs({
        options: {
            ...TARGET_OPTIONS,
            clean: { type: 'boolean' },
            watch: { type: 'boolean' },
            reloader: { type: 'boolean', default: true },
            help: { type: 'boolean', short: 'h' },
        },
        allowNegative: true,
    });
    if (values.help) {
        console.log(USAGE);
        process.exit(0);
    }
    const config = resolveTarget(values, USAGE);

    process.chdir(ROOT_DIR);
    if (!fs.existsSync('node_modules/esbuild')) {
        console.error('Dependencies are not installed. Run `npm run install-ci` (or `npm ci --ignore-scripts`) first.');
        process.exit(1);
    }

    if (values.clean) {
        clean(config.out.root);
    }
    await (values.watch ? watch(config) : build(config));
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
