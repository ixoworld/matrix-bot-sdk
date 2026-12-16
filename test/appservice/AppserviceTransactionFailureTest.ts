import * as getPort from "get-port";
import * as requestPromise from "request-promise";

import { Appservice, Intent } from "../../src";

// A homeserver replays every transaction it could not deliver, oldest first, and resends a
// transaction until it gets a 2xx. So a transaction must always be answered: 200 once processed,
// 500 when processing failed (the homeserver resends it and it is processed again), and a resend of
// a transaction that is processing or done must not process it a second time.

const HS_TOKEN = "s3cret_token";
const USER = "@_prefix_test:example.org";

async function startAppservice() {
    const port = await getPort();
    const appservice = new Appservice({
        port,
        bindAddress: '',
        homeserverName: 'example.org',
        homeserverUrl: 'https://localhost',
        registration: {
            as_token: "",
            hs_token: HS_TOKEN,
            sender_localpart: "_bot_",
            namespaces: { users: [{ exclusive: true, regex: "@_prefix_.*:.+" }], rooms: [], aliases: [] },
        },
    });
    appservice.botIntent.ensureRegistered = () => null;
    await appservice.begin();
    const put = (txnId: string, body: any) => requestPromise({
        uri: `http://localhost:${port}/_matrix/app/v1/transactions/${txnId}`,
        method: "PUT",
        qs: { access_token: HS_TOKEN },
        json: body,
        simple: false,
        resolveWithFullResponse: true,
    });
    return { appservice, put };
}

const invite = (roomId: string) => ({
    type: "m.room.member",
    room_id: roomId,
    sender: "@alice:example.org",
    content: { membership: "invite" },
    state_key: USER,
});

function captureUnhandledRejections() {
    const seen: any[] = [];
    const listener = (reason: any) => seen.push(reason);
    process.on("unhandledRejection", listener);
    return { seen, stop: () => process.removeListener("unhandledRejection", listener) };
}

describe('Appservice transactions that fail or are resent', () => {
    it('answers 500 when processing throws, leaves no unhandled rejection, and processes the resend again', async () => {
        const { appservice, put } = await startAppservice();
        const rejections = captureUnhandledRejections();
        try {
            const intent = appservice.getIntentForUserId(USER);
            let calls = 0;
            // The first membership refresh fails (e.g. the homeserver is unreachable), later ones work.
            intent.refreshJoinedRooms = () => (++calls === 1 ? Promise.reject(new Error("EHOSTUNREACH")) : Promise.resolve([]));
            const invites: string[] = [];
            appservice.on("room.invite", (roomId: string) => invites.push(roomId));

            const body = { events: [invite("!a:example.org"), invite("!b:example.org")] };
            const first = await put("7", body);
            expect(first.statusCode).toBe(500);
            expect(Object.keys((appservice as any).pendingTransactions)).toEqual([]);

            const resend = await put("7", body);
            expect(resend.statusCode).toBe(200);
            // Nothing dropped: both invites are delivered on the resend.
            expect(invites).toEqual(["!a:example.org", "!b:example.org"]);

            await new Promise(r => setImmediate(r));
            expect(rejections.seen).toEqual([]);
        } finally {
            rejections.stop();
            appservice.stop();
        }
    });

    it('answers a resend that arrives while the transaction is still processing without processing it twice', async () => {
        const { appservice, put } = await startAppservice();
        try {
            const intent = appservice.getIntentForUserId(USER);
            let release: () => void;
            const gate = new Promise<void>(r => { release = r; });
            let refreshes = 0;
            intent.refreshJoinedRooms = async () => { refreshes++; await gate; return []; };
            const invites: string[] = [];
            appservice.on("room.invite", (roomId: string) => invites.push(roomId));

            const body = { events: [invite("!slow:example.org")] };
            // The homeserver gave up waiting (its request timeout) and resends while the bot works.
            const first = put("8", body);
            await new Promise(r => setTimeout(r, 50));
            const second = put("8", body);
            await new Promise(r => setTimeout(r, 50));
            release();
            expect((await first).statusCode).toBe(200);
            expect((await second).statusCode).toBe(200);
            expect(refreshes).toBe(1);
            expect(invites).toEqual(["!slow:example.org"]);
        } finally {
            appservice.stop();
        }
    });

    it('keeps no entry for settled transactions and answers a resend of a completed one without processing it', async () => {
        const { appservice, put } = await startAppservice();
        try {
            const intent = appservice.getIntentForUserId(USER);
            intent.refreshJoinedRooms = () => Promise.resolve([]);
            const invites: string[] = [];
            appservice.on("room.invite", (roomId: string) => invites.push(roomId));

            for (let i = 1; i <= 30; i++) {
                expect((await put(String(i), { events: [invite(`!r${i}:example.org`)] })).statusCode).toBe(200);
            }
            expect(Object.keys((appservice as any).pendingTransactions)).toEqual([]);
            expect(invites.length).toBe(30);

            // The 200 for the last transaction was lost on the way; the homeserver resends it.
            expect((await put("30", { events: [invite("!r30:example.org")] })).statusCode).toBe(200);
            expect(invites.length).toBe(30);
        } finally {
            appservice.stop();
        }
    });
});

describe('Intent.trackRoomEventForCrypto', () => {
    it('logs a failed encryption-tracking update instead of leaving an unhandled rejection', async () => {
        const rejections = captureUnhandledRejections();
        try {
            const intent = new Intent({
                homeserverUrl: "https://localhost",
                registration: { as_token: "", hs_token: "", sender_localpart: "bot", namespaces: { users: [], rooms: [], aliases: [] } },
            } as any, "@bot:example.org", { botUserId: "@bot:example.org" } as any);
            (intent as any).knownJoinedRooms = ["!enc:example.org"];
            let called = 0;
            (intent.underlyingClient as any).crypto = {
                onRoomEvent: () => { called++; return Promise.reject(new Error("getRoomMembers failed")); },
            };
            intent.trackRoomEventForCrypto("!enc:example.org", { type: "m.room.encryption", state_key: "" });
            intent.trackRoomEventForCrypto("!not-joined:example.org", { type: "m.room.encryption", state_key: "" });
            await new Promise(r => setTimeout(r, 20));
            expect(called).toBe(1);
            expect(rejections.seen).toEqual([]);
        } finally {
            rejections.stop();
        }
    });
});
