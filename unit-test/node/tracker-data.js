import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

describe('Embedded tracker data', () => {
    let writeTrackerData;
    let generateFilesGni;
    let dir;

    beforeAll(async () => {
        const lib = path.resolve('scripts/build-tools/lib');
        ({ writeTrackerData } = await import(pathToFileURL(path.join(lib, 'trackerData.mjs')).href));
        ({ generateFilesGni } = await import(pathToFileURL(path.join(lib, 'filesGni.mjs')).href));
    });

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-data-'));
    });

    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('includes the original response and its validator in the file list', async () => {
        const body = '{"trackers":{"tracker.test":{"default":"block"}}, "entities":{"Example":{}}}\n';
        const etag = 'W/"example"';
        spyOn(globalThis, 'fetch').and.resolveTo(new Response(body, { headers: { etag } }));
        const bundled = path.join(dir, 'data', 'bundled');
        fs.mkdirSync(bundled, { recursive: true });
        await writeTrackerData(bundled);
        expect(fetch).toHaveBeenCalledWith('https://staticcdn.duckduckgo.com/trackerblocking/v6/current/extension-mv3-tds.json');
        expect(fs.readFileSync(path.join(bundled, 'extension-mv3-tds.json'), 'utf8')).toBe(body);
        expect(fs.readFileSync(path.join(bundled, 'extension-mv3-tds.etag'), 'utf8')).toBe(etag);
        const files = generateFilesGni(dir);
        expect(files).toContain('"data/bundled/extension-mv3-tds.json"');
        expect(files).toContain('"data/bundled/extension-mv3-tds.etag"');
    });

    it('fails the build on a failed fetch, incomplete list or missing validator', async () => {
        const request = spyOn(globalThis, 'fetch');
        for (const response of [
            new Response('', { status: 503 }),
            new Response('not JSON', { headers: { etag: '"test"' } }),
            new Response('{"trackers":[],"entities":{}}', { headers: { etag: '"test"' } }),
            new Response('{"trackers":"error","entities":{"Example":{}}}', { headers: { etag: '"test"' } }),
            new Response('{"trackers":{}}', { headers: { etag: '"test"' } }),
            new Response('{"trackers":{"tracker.test":{}}, "entities":{"Example":{}}}'),
        ]) {
            request.and.resolveTo(response);
            await expectAsync(writeTrackerData(dir)).toBeRejected();
            expect(fs.readdirSync(dir)).toEqual([]);
        }
    });
});
