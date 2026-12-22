import { DeviceId, OlmMachine, RequestType, StoreType, UserId } from "@ixo/matrix-sdk-crypto-nodejs";
import * as tmp from "tmp";

import { LogService, MatrixClient } from "../../src";
import { RustEngine, SYNC_LOCK_NAME } from "../../src/e2ee/RustEngine";

const BOT = "@bot:example.org";
const BOB = "@bob:example.org";
const KEYS_UPLOAD = "/_matrix/client/v3/keys/upload";
const KEYS_QUERY = "/_matrix/client/v3/keys/query";
const KEYS_CLAIM = "/_matrix/client/v3/keys/claim";

// The bindings wait 5s for a pending key query. Anything clearly below that proves we did not wait.
const NO_WAIT_MS = 2500;

type Handler = (body: any) => any;

// Like Synapse, name every queried user in the response, also those without devices: the
// OlmMachine only considers the key query of a user answered when the response names them.
function queryResponse(body: any, devices: Record<string, any> = {}) {
    const users = Object.keys(body.device_keys);
    return { device_keys: Object.fromEntries(users.map(u => [u, devices[u] ?? {}])), failures: {} };
}

function simulateFailure(): never {
    throw new Error("Simulated failure");
}

// Uses the real OlmMachine, because the wait under test happens inside of it.
async function createEngine(overrides: Record<string, Handler> = {}) {
    const requests: { path: string, body: any }[] = [];
    const handlers: Record<string, Handler> = {
        [KEYS_UPLOAD]: () => ({ one_time_key_counts: { signed_curve25519: 1000 } }),
        [KEYS_QUERY]: body => queryResponse(body),
        [KEYS_CLAIM]: () => ({ one_time_keys: {}, failures: {} }),
    };
    const client = {
        doRequest: async (_method: string, path: string, _qs: any, body: any) => {
            requests.push({ path, body });
            return handlers[path](body);
        },
        getJoinedRoomMembers: async () => [BOT, BOB],
    } as unknown as MatrixClient;
    const machine = await OlmMachine.initialize(
        new UserId(BOT), new DeviceId("BOT_DEVICE"), tmp.dirSync().name, "", StoreType.Sqlite,
    );
    const engine = new RustEngine(machine, client);
    await engine.run(); // as CryptoClient.prepare() does
    requests.length = 0;
    Object.assign(handlers, overrides);
    return { engine, machine, requests };
}

// The published device keys and a claimable one-time key of a second, real device.
async function createDevice(userId: string, deviceId: string) {
    const machine = await OlmMachine.initialize(
        new UserId(userId), new DeviceId(deviceId), tmp.dirSync().name, "", StoreType.Sqlite,
    );
    const upload = (await machine.outgoingRequests()).find(r => r.type === RequestType.KeysUpload);
    const body = JSON.parse(upload.body);
    const [keyId, key] = Object.entries(body.one_time_keys)[0];
    return {
        query: (req: any) => queryResponse(req, { [userId]: { [deviceId]: body.device_keys } }),
        claim: () => ({ one_time_keys: { [userId]: { [deviceId]: { [keyId]: key } } }, failures: {} }),
    };
}

async function timed(fn: () => Promise<unknown>): Promise<number> {
    const start = Date.now();
    await fn();
    return Date.now() - start;
}

describe('RustEngine', () => {
    // Longer than the wait under test, so that a regression fails on its assertion
    jest.setTimeout(30000);

    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('addTrackedUsers', () => {
        it('should not hold the sync lock waiting for a key query only it can send', async () => {
            const { engine, requests } = await createEngine();

            const tracking = engine.addTrackedUsers([BOB]);
            // Queued behind the tracking, like the crypto step of the next appservice transaction
            const lockWait = await timed(() => engine.lock.acquire(SYNC_LOCK_NAME, async () => {}));
            await tracking;

            expect(lockWait).toBeLessThan(NO_WAIT_MS);
            expect(requests.map(r => r.path)).toEqual([KEYS_QUERY]);
            expect(Object.keys(requests[0].body.device_keys)).toContain(BOB);
        });

        it('should claim sessions for the devices of a newly tracked user', async () => {
            const device = await createDevice(BOB, "BOB_DEVICE");
            const { engine, machine, requests } = await createEngine({
                [KEYS_QUERY]: device.query,
                [KEYS_CLAIM]: device.claim,
            });

            await engine.addTrackedUsers([BOB]);

            expect(requests.map(r => r.path)).toEqual([KEYS_QUERY, KEYS_CLAIM]);
            expect(requests[1].body.one_time_keys).toEqual({ [BOB]: { BOB_DEVICE: "signed_curve25519" } });
            expect(await machine.getMissingSessions([new UserId(BOB)])).toBeFalsy();
        });

        it('should not send anything for a user which is already tracked', async () => {
            const { engine, requests } = await createEngine();
            await engine.addTrackedUsers([BOB]);
            requests.length = 0;

            const duration = await timed(() => engine.addTrackedUsers([BOB]));

            expect(duration).toBeLessThan(NO_WAIT_MS);
            expect(requests).toEqual([]);
        });

        it('should keep the key query pending when it fails', async () => {
            const warn = jest.spyOn(LogService, "warn").mockImplementation(() => {});
            let fail = true;
            const { engine, requests } = await createEngine({
                [KEYS_QUERY]: body => fail ? simulateFailure() : queryResponse(body),
            });

            const duration = await timed(() => engine.addTrackedUsers([BOB])); // does not reject
            expect(duration).toBeLessThan(NO_WAIT_MS);
            expect(warn).toHaveBeenCalledTimes(1);

            fail = false;
            requests.length = 0;
            await engine.lock.acquire(SYNC_LOCK_NAME, () => engine.run());
            expect(requests.map(r => r.path)).toEqual([KEYS_QUERY]);
            expect(Object.keys(requests[0].body.device_keys)).toContain(BOB);
        });

        it('should not reject when claiming sessions fails, and claim again later', async () => {
            const warn = jest.spyOn(LogService, "warn").mockImplementation(() => {});
            const device = await createDevice(BOB, "BOB_DEVICE");
            const { engine, machine } = await createEngine({
                [KEYS_QUERY]: device.query,
                [KEYS_CLAIM]: simulateFailure,
            });

            await engine.addTrackedUsers([BOB]);

            expect(warn).toHaveBeenCalledTimes(1);
            expect(await machine.getMissingSessions([new UserId(BOB)])).toBeTruthy();
        });
    });

    describe('addTrackedUsers logging', () => {
        it('should not log the HTTP response of a failed request', async () => {
            const warn = jest.spyOn(LogService, "warn").mockImplementation(() => {});
            // What doHttpRequest rejects with when the error has no Matrix error body
            const response = {
                statusCode: 502,
                headers: { "set-cookie": "s3cret" },
                request: { headers: { Authorization: "Bearer s3cret" } },
                body: "Bad Gateway",
            };
            const { engine } = await createEngine({ [KEYS_QUERY]: () => Promise.reject(response) });

            await engine.addTrackedUsers([BOB]);

            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn.mock.calls[0][2]).toEqual("Bad Gateway");
            expect(JSON.stringify(warn.mock.calls)).not.toContain("s3cret");
        });
    });

    describe('ensureSessionsForUsers', () => {
        it('should not wait for the pending key query of a new user without devices', async () => {
            const { engine, requests } = await createEngine();

            const duration = await timed(() => engine.ensureSessionsForUsers([BOB]));

            expect(duration).toBeLessThan(NO_WAIT_MS);
            // The forced query, then the pending one: only the latter settles the wait
            expect(requests.map(r => r.path)).toEqual([KEYS_QUERY, KEYS_QUERY]);
        });

        it('should reject when the keys cannot be queried', async () => {
            const { engine } = await createEngine({ [KEYS_QUERY]: simulateFailure });

            await expect(engine.ensureSessionsForUsers([BOB])).rejects.toThrow("Simulated failure");
        });
    });
});
