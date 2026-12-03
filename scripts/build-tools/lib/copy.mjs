/**
 * Copies the static parts of the extension into the build directory.
 */
import fs from 'node:fs';
import path from 'node:path';
import { AUTOFILL_DIR, BROWSERS_DIR, DASHBOARD_DIR, SURROGATES_DIR } from './config.mjs';
import { copy, copyEntries } from './fs.mjs';
import { copyNtp } from './ntp.mjs';

const isJs = (name) => name.endsWith('.js');

/** @param {import('./config.mjs').BuildConfig} config */
export function copyStaticFiles({ browser, platform, ui, autofill, ntp, htmlExcludes = [], windowsDashboard, cpmSkipBlankFrames, out }) {
    copyEntries(`${BROWSERS_DIR}/${browser}`, out.root);

    // TEMPORARY: CPM experiment, don't inject content scripts into about:blank/srcdoc/data:/blob: frames at all
    if (cpmSkipBlankFrames) {
        const manifestPath = `${out.root}/manifest.json`;
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        for (const script of manifest.content_scripts) {
            delete script.match_origin_as_fallback;
            delete script.match_about_blank;
        }
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 4));
    }

    if (!ui) {
        return;
    }

    copy(`${BROWSERS_DIR}/chrome/_locales`, out.locales);
    copy('shared/html', out.html, (source) => !htmlExcludes.includes(path.basename(source)));
    copy('shared/img', out.img);
    copy('shared/data', out.data, (source) => path.basename(source) !== 'site-buckets.json');
    copyEntries(DASHBOARD_DIR, out.dashboard);
    copyEntries('shared/js/content-scripts', out.contentScripts, isJs);
    copyEntries(SURROGATES_DIR, out.surrogates);

    if (autofill) {
        copy(`${AUTOFILL_DIR}/autofill.css`, `${out.css}/autofill.css`);
        copy(`${AUTOFILL_DIR}/autofill-host-styles_${platform}.css`, `${out.css}/autofill-host-styles.css`);
        copyEntries(AUTOFILL_DIR, out.contentScripts, isJs);
    }

    if (windowsDashboard) {
        writeWindowsDashboard(out.dashboard);
    }

    if (ntp) {
        copyNtp(out.ntp);
    }
}

/** @param {string} dashboardDir */
function writeWindowsDashboard(dashboardDir) {
    // The dashboard uses environment--browser to select its extension bridge.
    // Give the embedded page the Windows CSS without changing that environment.
    const html = fs.readFileSync(`${dashboardDir}/html/browser.html`, 'utf8');
    fs.writeFileSync(
        `${dashboardDir}/html/chromium-embedded.html`,
        html.replace('class="environment--browser"', 'class="environment--browser appearance--windows"'),
    );

    for (const filename of ['base.css', 'popup.css']) {
        const stylesheet = `${dashboardDir}/public/css/${filename}`;
        const css = fs
            .readFileSync(stylesheet, 'utf8')
            .replace(/\.environment--browser\b/g, '.environment--browser:where(:not(.appearance--windows))')
            .replace(/\.environment--windows\b/g, ':is(.environment--windows, .appearance--windows)');
        fs.writeFileSync(stylesheet, css);
    }

    // Let the active screen size the popup. Keep the other screens out of
    // layout so they can slide horizontally without affecting its height.
    // The Windows dashboard does not show the extension search or email bars.
    fs.appendFileSync(
        `${dashboardDir}/public/css/popup.css`,
        `
body.appearance--windows { --height: auto; }
.appearance--windows #popup-container { position: relative; }
.appearance--windows #popup-container > [data-current="false"] { position: absolute; top: 0; }
.appearance--windows #popup-container > [data-current="true"] {
    position: relative;
    max-height: 600px;
    overflow-y: auto;
}
.appearance--windows .search,
.appearance--windows #email-alias-container { display: none; }
`,
    );
}
