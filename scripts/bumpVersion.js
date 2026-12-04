const fs = require('fs');

/**
 * Usage: node scripts/bumpVersion.js [version] [browser]
 *
 * Sets the manifest version for chrome, firefox and embedded, or only for the
 * named browser (e.g. chromium-embedded). The version defaults to today's date
 * as YYYY.M.D.
 *
 * Components are written without leading zeros (2026.12.04 becomes 2026.12.4):
 * the Chrome Web Store rejects them, and a padded and an unpadded version that
 * compare equal would look like different releases.
 */

const allBrowsers = ['chrome', 'firefox', 'embedded'];

function todayVersion() {
    const now = new Date();
    return `${now.getFullYear()}.${now.getMonth() + 1}.${now.getDate()}`;
}

/**
 * @param {string} version
 * @returns {string}
 */
function normalizeVersion(version) {
    const parts = version.split('.');
    if (parts.length < 1 || parts.length > 4 || !parts.every((p) => /^\d+$/.test(p))) {
        throw new Error(`Invalid version "${version}": expected 1-4 dot-separated integers`);
    }
    const numbers = parts.map(Number);
    if (numbers.some((n) => n > 65535)) {
        throw new Error(`Invalid version "${version}": each component must be at most 65535`);
    }
    return numbers.join('.');
}

const requested = process.argv[2] || todayVersion();
const browserFilter = process.argv[3];
const newVersion = normalizeVersion(requested);
if (newVersion !== requested) {
    console.warn(`Removed leading zeros: ${requested} -> ${newVersion}`);
}

const browsers = browserFilter ? [browserFilter] : allBrowsers;

for (const browser of browsers) {
    const manifest = fs.readFileSync(`browsers/${browser}/manifest.json`, 'utf8');
    const manifestData = JSON.parse(manifest);
    manifestData.version = newVersion;
    fs.writeFileSync(`browsers/${browser}/manifest.json`, JSON.stringify(manifestData, null, 4));
}

// The workflows and scripts read the version they set from here.
console.log(newVersion);
