import DebuggerConnection from '../../shared/js/background/components/debugger-connection';
import messageHandlers from '../../shared/js/background/message-registry';
import { getFromSessionStorage, removeFromSessionStorage } from '../../shared/js/background/wrapper';

const PAGE = 'http://192.168.1.5:3456/features/web-detection/configure.html';
const CONFIG = 'http://192.168.1.5:3456/features/web-detection/config/extension-chromemv3-config.json';
const topFrame = { url: PAGE, frameId: 0 };

class FakeSocket extends EventTarget {
    /** @type {FakeSocket[]} */
    static created = [];

    /** @param {string} url */
    constructor(url) {
        super();
        this.url = url;
        this.closed = false;
        FakeSocket.created.push(this);
    }

    send() {}

    close() {
        if (this.closed) return;
        this.closed = true;
        this.dispatchEvent(new Event('close'));
    }
}

const openSockets = () => FakeSocket.created.filter((socket) => !socket.closed);

/**
 * @param {object} options
 * @param {object} [sender]
 */
function send(options, sender = topFrame) {
    return messageHandlers.pageConfigOverride(options, sender);
}

describe('DebuggerConnection page config requests', () => {
    const RealWebSocket = globalThis.WebSocket;
    /** @type {jasmine.Spy} */
    let checkForUpdates;

    /**
     * @param {boolean} debugBuild
     */
    async function create(debugBuild) {
        // @ts-ignore - a stand-in for the parts of TDSStorage and Devtools it uses
        const connection = new DebuggerConnection({ tds: { remoteConfig: { checkForUpdates } }, devtools: {}, debugBuild });
        // Wait for the reads `init` starts with, and for each later `init`
        await connection.init();
        spyOn(connection, 'init').and.callThrough();
        return connection;
    }

    /**
     * @param {DebuggerConnection} connection
     */
    async function settled(connection) {
        const init = /** @type {jasmine.Spy} */ (connection.init);
        await Promise.all(init.calls.all().map((call) => call.returnValue));
    }

    beforeEach(async () => {
        await Promise.all([removeFromSessionStorage('configURLOverride'), removeFromSessionStorage('debuggerConnection')]);
        // @ts-ignore
        globalThis.WebSocket = FakeSocket;
        FakeSocket.created = [];
        checkForUpdates = jasmine.createSpy('checkForUpdates');
        jasmine.clock().install();
    });

    afterEach(() => {
        jasmine.clock().uninstall();
        globalThis.WebSocket = RealWebSocket;
    });

    describe('in a release build', () => {
        it('answers that it is not available and changes nothing', async () => {
            const connection = await create(false);

            expect(await send({ action: 'set', url: CONFIG })).toEqual({ available: false });
            await settled(connection);
            expect(await getFromSessionStorage('configURLOverride')).toBeUndefined();
            expect(checkForUpdates).not.toHaveBeenCalled();
            expect(FakeSocket.created).toEqual([]);
        });
    });

    describe('in a developer build', () => {
        /** @type {DebuggerConnection} */
        let connection;

        beforeEach(async () => {
            connection = await create(true);
        });

        it('loads the config from a URL on the page origin and connects to its server', async () => {
            expect(await send({ action: 'set', url: CONFIG })).toEqual({ available: true, configURL: CONFIG });
            await settled(connection);

            expect(await getFromSessionStorage('configURLOverride')).toBe(CONFIG);
            expect(await getFromSessionStorage('debuggerConnection')).toBe(true);
            expect(checkForUpdates).toHaveBeenCalledWith(true);
            expect(openSockets().map((socket) => new URL(socket.url).pathname)).toEqual([
                '/features/web-detection/config/debugger/extension',
            ]);
        });

        it('reloads the config without a new connection when the URL is unchanged', async () => {
            await send({ action: 'set', url: CONFIG });
            await settled(connection);
            checkForUpdates.calls.reset();

            await send({ action: 'set', url: CONFIG });
            await settled(connection);

            expect(checkForUpdates).toHaveBeenCalledOnceWith(true);
            expect(FakeSocket.created.length).toBe(1);
        });

        it('replaces the connection when the URL changes, without the old one reconnecting', async () => {
            await send({ action: 'set', url: CONFIG });
            await settled(connection);
            const [first] = FakeSocket.created;

            await send({ action: 'set', url: `${CONFIG}?profile=other` });
            await settled(connection);
            jasmine.clock().tick(5000);
            await settled(connection);

            expect(first.closed).toBe(true);
            expect(openSockets().length).toBe(1);
            expect(FakeSocket.created.length).toBe(2);
        });

        it('still reconnects when the current connection closes', async () => {
            await send({ action: 'set', url: CONFIG });
            await settled(connection);

            FakeSocket.created[0].close();
            jasmine.clock().tick(5000);
            await settled(connection);

            expect(openSockets().length).toBe(1);
            expect(FakeSocket.created.length).toBe(2);
        });

        it('refuses a URL on another origin', async () => {
            expect(await send({ action: 'set', url: 'https://example.com/config.json' })).toEqual({
                available: true,
                configURL: null,
                error: "The config URL must be http or https, on the page's origin",
            });
            expect(await getFromSessionStorage('configURLOverride')).toBeUndefined();
            expect(checkForUpdates).not.toHaveBeenCalled();
        });

        it('refuses a URL that is not http or https', async () => {
            const blankFrame = { url: 'about:blank', frameId: 0 };

            expect((await send({ action: 'set', url: 'data:application/json,{}' }, blankFrame)).error).toBeDefined();
            expect(await getFromSessionStorage('configURLOverride')).toBeUndefined();
        });

        it('ignores frames other than the top one', async () => {
            expect(await send({ action: 'set', url: CONFIG }, { url: PAGE, frameId: 3 })).toEqual({ available: false });
            expect(await getFromSessionStorage('configURLOverride')).toBeUndefined();
        });

        it('ignores unknown actions', async () => {
            expect(await send({ action: 'enable', url: CONFIG })).toEqual({ available: false });
        });

        it('does not tell a page about an override on another origin', async () => {
            await connection.enableDebugging('https://example.com/config.json', true);

            expect(await send({ action: 'get' })).toEqual({ available: true, configURL: null });
        });

        it('goes back to the default config when the override is on the page origin', async () => {
            await send({ action: 'set', url: CONFIG });
            await settled(connection);
            checkForUpdates.calls.reset();

            expect(await send({ action: 'clear' })).toEqual({ available: true, configURL: null });
            expect(await getFromSessionStorage('configURLOverride')).toBeUndefined();
            expect(checkForUpdates).toHaveBeenCalledOnceWith(true);
            expect(openSockets()).toEqual([]);
        });

        it('leaves an override on another origin in place', async () => {
            await connection.enableDebugging('https://example.com/config.json', true);

            await send({ action: 'clear' });

            expect(await getFromSessionStorage('configURLOverride')).toBe('https://example.com/config.json');
        });
    });
});
