/**
 * Package the MV3 tracker data for first launch without a network connection.
 * The domain lookup used by Content Scope Scripts has no request rules.
 */
import fs from 'node:fs';
import path from 'node:path';

const LIST = 'extension-mv3-tds.json';
const TRACKER_DATA_URL = 'https://staticcdn.duckduckgo.com/trackerblocking/v6/current/' + LIST;

/** @param {string} directory Output directory for bundled data. */
export async function writeTrackerData(directory) {
    const response = await fetch(TRACKER_DATA_URL);
    if (!response.ok) {
        throw new Error('Tracker data download failed: HTTP ' + response.status);
    }
    const etag = response.headers.get('etag');
    const bytes = Buffer.from(await response.arrayBuffer());
    const data = JSON.parse(bytes.toString('utf8'));
    const complete = [data?.trackers, data?.entities].every(
        (entries) => entries && typeof entries === 'object' && !Array.isArray(entries) && Object.keys(entries).length,
    );
    if (!etag || !complete) {
        throw new Error('Missing tracker data or ETag');
    }
    // Keep the validator with the original response bytes for conditional updates.
    fs.writeFileSync(path.join(directory, LIST), bytes);
    fs.writeFileSync(path.join(directory, 'extension-mv3-tds.etag'), etag);
}
