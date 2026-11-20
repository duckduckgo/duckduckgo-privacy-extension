/**
 * Bundles the extension's JavaScript with esbuild.
 *
 * Each entry point is bundled in its own esbuild build.
 * Bundling them together changes the output: several modules `require()`
 * tldts while others `import` it, and esbuild's choice between the package's
 * `main` and `module` fields depends on which it encounters first within a
 * build.
 */
import { build as esbuildBuild } from 'esbuild';
import { settleAll } from './run.mjs';

/** Oldest browser versions the extension's JavaScript is compiled for. */
export const ESBUILD_TARGET = ['firefox91', 'chrome92'];

/**
 * The compile-time constants the extension's sources test.
 * @param {{browser: string, dev: boolean, reloader: boolean, bundledConfig: string, debug?: boolean}} config
 */
export function esbuildDefines({ browser, dev, reloader, bundledConfig, debug = false }) {
    return {
        BUILD_TARGET: JSON.stringify(browser),
        BUNDLED_CONFIG_FILE: JSON.stringify(bundledConfig),
        // Developer builds include the devbuilds module for debugging, and
        // (unless disabled) the auto-reload module. --debug turns on DEBUG
        // (e.g. logging) for release builds too.
        DEBUG: String(dev || debug),
        RELOADER: String(reloader),
    };
}

/**
 * @param {import('./config.mjs').BuildConfig} config
 * @param {{in: string, out: string}} entryPoint
 * @returns {import('esbuild').BuildOptions}
 */
function esbuildOptions(config, entryPoint) {
    return {
        entryPoints: [entryPoint],
        outdir: config.out.js,
        bundle: true,
        target: ESBUILD_TARGET,
        // Inline source maps keep dev and release builds to the same set of files.
        sourcemap: config.dev ? 'inline' : false,
        define: esbuildDefines(config),
        logLevel: 'warning',
        metafile: true,
    };
}

/**
 * Bundles every entry point.
 * @param {import('./config.mjs').BuildConfig} config
 * @returns {Promise<string[]>} Every source file the bundles were built from (for watch mode).
 */
export async function bundleJs(config) {
    const results = await settleAll(config.jsBundles.map((entryPoint) => esbuildBuild(esbuildOptions(config, entryPoint))));
    return results.flatMap((result) => Object.keys(result.metafile.inputs));
}
