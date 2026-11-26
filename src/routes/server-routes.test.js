"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createServerRoutes } = require("./server-routes");

function createHarness(overrides = {}) {
    const responses = [];
    const queries = [];
    const dependencies = {
        pool: {
            async query(sql, values) {
                queries.push({ sql, values });
                return { rows: [{ id: "12", name: "Test room" }] };
            }
        },
        respond(_response, status, body) {
            responses.push({ status, body });
        },
        async readJson() {
            return {};
        },
        requireServer() {
            return true;
        },
        async withTransaction(action) {
            return action({ query: async () => ({ rows: [] }) });
        },
        ...overrides
    };

    return {
        handle: createServerRoutes(dependencies),
        responses,
        queries
    };
}

test("server routes leave unrelated requests to the next router", async () => {
    const { handle } = createHarness();
    assert.equal(
        await handle({}, {}, "/api/rooms", "GET", new URL("http://localhost/api/rooms")),
        false
    );
});

test("server routes require server authentication", async () => {
    const { handle, responses } = createHarness({
        requireServer(_request, response) {
            response.statusCode = 401;
            return false;
        }
    });
    const response = {};

    assert.equal(
        await handle(
            {},
            response,
            "/api/server/heartbeat",
            "POST",
            new URL("http://localhost/api/server/heartbeat")
        ),
        true
    );
    assert.equal(response.statusCode, 401);
    assert.deepEqual(responses, []);
});

test("server assignment keeps its query and response shape", async () => {
    const { handle, responses, queries } = createHarness();

    assert.equal(
        await handle(
            {},
            {},
            "/api/server/assignment",
            "GET",
            new URL("http://localhost/api/server/assignment?id=game-1")
        ),
        true
    );
    assert.deepEqual(queries[0].values, ["game-1"]);
    assert.deepEqual(responses, [{
        status: 200,
        body: {
            rooms: [{ id: "12", name: "Test room" }],
            room: { id: "12", name: "Test room" }
        }
    }]);
});

test("server ticket validation rejects malformed tickets before querying", async () => {
    const { handle, responses, queries } = createHarness({
        async readJson() {
            return { ticket: "short", serverId: "game-1" };
        }
    });

    assert.equal(
        await handle(
            {},
            {},
            "/api/server/tickets/validate",
            "POST",
            new URL("http://localhost/api/server/tickets/validate")
        ),
        true
    );
    assert.deepEqual(responses, [{
        status: 400,
        body: { error: "Invalid ticket." }
    }]);
    assert.deepEqual(queries, []);
});

test("server registration rejects capacities above 16", async () => {
    const { handle, responses, queries } = createHarness({
        async readJson() {
            return {
                id: "game-1",
                host: "127.0.0.1",
                port: 7777,
                maxPlayers: 17,
                wsUrl: "ws://127.0.0.1:7777/game"
            };
        }
    });

    assert.equal(
        await handle(
            {},
            {},
            "/api/server/register",
            "POST",
            new URL("http://localhost/api/server/register")
        ),
        true
    );
    assert.deepEqual(responses, [{
        status: 400,
        body: { error: "Invalid dedicated server configuration." }
    }]);
    assert.deepEqual(queries, []);
});

test("room heartbeat rejects more than 16 member ids", async () => {
    const { handle, responses, queries } = createHarness({
        async readJson() {
            return {
                serverId: "game-1",
                userIds: Array.from({ length: 17 }, (_, index) =>
                    String(index + 1)
                )
            };
        }
    });

    assert.equal(
        await handle(
            {},
            {},
            "/api/server/rooms/12/members/heartbeat",
            "POST",
            new URL("http://localhost/api/server/rooms/12/members/heartbeat")
        ),
        true
    );
    assert.deepEqual(responses, [{
        status: 400,
        body: { error: "Invalid online room member heartbeat." }
    }]);
    assert.deepEqual(queries, []);
});

test("match results persist map, vehicle, deaths, and pending reward details", async () => {
    const queries = [];
    const { handle, responses } = createHarness({
        async readJson() {
            return {
                serverId: "game-1",
                mapId: "online_arena",
                winningTeam: 1,
                players: [
                    {
                        userId: "1",
                        team: 1,
                        kills: 2,
                        deaths: 1,
                        vehicleId: "standard_tank",
                        rewardAmountWei: "2500000000000000000",
                        rewardEligible: true
                    },
                    {
                        userId: "2",
                        team: 2,
                        kills: 0,
                        deaths: 2,
                        vehicleId: "standard_tank",
                        rewardAmountWei: "0",
                        rewardEligible: false
                    }
                ]
            };
        },
        async withTransaction(action) {
            return action({
                async query(sql, values) {
                    queries.push({ sql, values });
                    if (sql.includes("FROM rooms")) {
                        return {
                            rows: [{ id: "12", status: "complete" }]
                        };
                    }
                    if (sql.includes("FROM match_results")) {
                        return { rowCount: 0, rows: [] };
                    }
                    if (sql.includes("FROM join_tickets")) {
                        return {
                            rows: [{ user_id: "1" }, { user_id: "2" }]
                        };
                    }
                    return { rowCount: 1, rows: [] };
                }
            });
        }
    });

    await handle(
        {},
        {},
        "/api/server/rooms/12/results",
        "POST",
        new URL("http://localhost/api/server/rooms/12/results")
    );

    assert.deepEqual(responses, [{
        status: 200,
        body: { status: "recorded" }
    }]);
    const matchInsert = queries.find(query =>
        query.sql.includes("INSERT INTO match_results")
    );
    assert.deepEqual(matchInsert.values, [
        "12",
        "game-1",
        "online_arena",
        1
    ]);
    const playerInsert = queries.find(query =>
        query.sql.includes("INSERT INTO player_match_results")
    );
    assert.deepEqual(playerInsert.values, [
        "12",
        "1",
        1,
        2,
        1,
        "standard_tank",
        "2500000000000000000",
        "pending",
        true
    ]);
});
