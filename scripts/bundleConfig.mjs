import fs from 'fs';
import config from '../shared/data/constants.js';

import { writeEtags } from './utils.mjs';

const bundlePath = './shared/data/bundled/';
const configProps = config.tdsLists.find((c) => c.name === 'config');

async function getConfig(name, url) {
    const etags = {};
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`Failed to load tds list ${name}: ${url}`);
    }
    etags[`${name}-etag`] = response.headers.get('etag');
    const fileText = await response.text();
    // Will throw if invalid JSON
    JSON.parse(fileText);
    const urlObject = new URL(url);
    const fileName = urlObject.pathname.split('/').pop();
    fs.writeFileSync(`${bundlePath}/${fileName}`, fileText);
    return etags;
}

async function fetchConfigs() {
    // constants.js picks the config by BUILD_TARGET, which is undefined in node,
    // so this is the browser extension config. The chromium-embedded build
    // bundles the Windows config from the same directory instead.
    const windowsConfigUrl = new URL('windows-config.json', configProps.url).href;
    const etags = {
        ...(await getConfig('config', configProps.url)),
        ...(await getConfig('windows-config', windowsConfigUrl)),
    };
    writeEtags(etags);
    console.log('Config imported successfully');
}

fetchConfigs();
