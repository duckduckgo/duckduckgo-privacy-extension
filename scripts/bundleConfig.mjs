import fs from 'fs';
import config from '../shared/data/constants.js';

import { writeEtags } from './utils.mjs';

const bundlePath = './shared/data/bundled/';
const configProps = config.tdsLists.find((c) => c.name === 'config');

/**
 * Saves the config at `url` in shared/data/bundled under its own file name,
 * and returns its etag, keyed by that name: extension-config.json's etag is
 * `extension-config-etag`.
 * @param {string} url
 */
async function getConfig(url) {
    const fileName = new URL(url).pathname.split('/').pop();
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`Failed to load config ${fileName}: ${url}`);
    }
    const fileText = await response.text();
    // Will throw if invalid JSON
    JSON.parse(fileText);
    fs.writeFileSync(`${bundlePath}/${fileName}`, fileText);
    return { [`${fileName.replace(/\.json$/, '')}-etag`]: response.headers.get('etag') };
}

async function fetchConfigs() {
    // Bundle both the extension config and the Windows config (for the
    // chromium-embedded build), which share a directory.
    const urls = [configProps.url, new URL('windows-config.json', configProps.url).href];
    const etags = Object.assign({}, ...(await Promise.all(urls.map(getConfig))));
    writeEtags(etags);
    console.log('Config imported successfully');
}

fetchConfigs();
