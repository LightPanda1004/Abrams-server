"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createRoomRoutes } = require("./room-routes");

function createHarness(overrides = {}) {
    const responses = [];
    const queries = [];
    const dependencies = {
        pool: {
            async query(sql) {
                queries.push(sql);
                return { rows: [{ id: "12", name: "Test room" }] };
            }
        },
        respond(_response, status, body) {
            responses.push({ status, body });
        },
        async readJson() {
            return {};
        },
        authenticatedUser() {
            return null;
        },
        async withTransaction(action) {
            return action({ query: async () => ({ rows: [] }) });
        },
        async issueTicket() {
            return "ticket";
        },
        ...overrides
    };

    return {
        handle: createRoomRoutes(dependencies),
        responses,
        queries
    };
}

test("room routes leave unrelated requests to the next router", async () => {
    const { handle } = createHarness();
    assert.equal(await handle({}, {}, "/api/profile", "GET"), false);
});

test("room routes require an authenticated player", async () => {
    const { handle, responses } = createHarness();
    assert.equal(await handle({}, {}, "/api/rooms", "GET"), true);
    assert.deepEqual(responses, [{
        status: 401,
        body: { error: "Sign in to use online rooms." }
    }]);
});

test("room list response keeps its room query and response shape", async () => {
    const { handle, responses, queries } = createHarness({
        authenticatedUser: () => ({ sub: "7", username: "tank" })
    });

    assert.equal(await handle({}, {}, "/api/rooms", "GET"), true);
    assert.equal(queries.length, 1);
    assert.match(queries[0], /heartbeat_at > NOW\(\) - INTERVAL '20 seconds'/);
    assert.deepEqual(responses, [{
        status: 200,
        body: { rooms: [{ id: "12", name: "Test room" }] }
    }]);
});

test("rejoining an existing room preserves its assigned team", async () => {
    let ticketTeam;
    let memberUpdate;
    const currentRoom = {
        id: "12",
        name: "Test room",
        status: "playing",
        maxPlayers: 16,
        host: "127.0.0.1",
        port: 7777,
        wsUrl: "ws://127.0.0.1:7777/game"
    };
    const { handle, responses } = createHarness({
        authenticatedUser: () => ({ sub: "7", username: "tank" }),
        async readJson() {
            return { team: "red", playerName: "Pilot" };
        },
        async withTransaction(action) {
            return action({
                async query(sql, values) {
                    if (sql.includes("SELECT r.id::TEXT AS id")) {
                        return { rows: [currentRoom] };
                    }
                    if (sql.includes("SELECT COUNT(*)")) {
                        return { rows: [{ count: 1 }] };
                    }
                    if (sql.includes("SELECT team")) {
                        return { rows: [{ team: 1 }], rowCount: 1 };
                    }
                    if (sql.includes("INSERT INTO room_members")) {
                        memberUpdate = { sql, values };
                    }
                    return { rows: [], rowCount: 1 };
                }
            });
        },
        async issueTicket(_client, _roomId, _userId, team) {
            ticketTeam = team;
            return "existing-member-ticket";
        }
    });

    assert.equal(
        await handle({}, {}, "/api/rooms/12/join", "POST"),
        true
    );
    assert.equal(ticketTeam, 1);
    assert.equal(memberUpdate.values[2], 1);
    assert.match(memberUpdate.sql, /DO UPDATE SET player_name/);
    assert.doesNotMatch(memberUpdate.sql, /DO UPDATE SET team/);
    assert.equal(responses[0].status, 200);
});
