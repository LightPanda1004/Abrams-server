"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createAccountRoutes } = require("./account-routes");

function createHarness(overrides = {}) {
    const responses = [];
    const queries = [];
    const dependencies = {
        pool: {
            async query(sql, values) {
                queries.push({ sql, values });
                if (sql.includes("FROM users WHERE id")) {
                    return {
                        rows: [{
                            player_id: "7",
                            username: "tank",
                            wallet_address: null,
                            experience: "2500",
                            battles_played: "3",
                            victories: "2",
                            defeats: "1",
                            tanks_destroyed: "4"
                        }]
                    };
                }
                return {
                    rows: [{
                        id: "7",
                        username: "tank",
                        wallet_address: null
                    }]
                };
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
        allowAuthRequest() {
            return true;
        },
        async withTransaction(action) {
            return action({ query: async () => ({ rows: [] }) });
        },
        accessToken() {
            return "access-token";
        },
        hashWalletNonce() {
            return "hashed-nonce";
        },
        async hashPassword() {
            return "password-hash";
        },
        async verifyPassword() {
            return true;
        },
        ...overrides
    };

    return {
        handle: createAccountRoutes(dependencies),
        responses,
        queries
    };
}

test("account routes leave unrelated requests to the next router", async () => {
    const { handle } = createHarness();
    assert.equal(
        await handle({}, {}, "/api/rooms", "GET"),
        false
    );
});

test("wallet routes require an authenticated account", async () => {
    const { handle, responses } = createHarness();
    assert.equal(
        await handle({}, {}, "/api/wallet/challenge", "POST"),
        true
    );
    assert.deepEqual(responses, [{
        status: 401,
        body: { error: "Sign in to access wallet features." }
    }]);
});

test("recipient wallet lookup requires authentication", async () => {
    const { handle, responses, queries } = createHarness();
    assert.equal(
        await handle({}, {}, "/api/wallet/recipient/alice", "GET"),
        true
    );
    assert.deepEqual(responses, [{
        status: 401,
        body: { error: "Sign in to access wallet features." }
    }]);
    assert.equal(queries.length, 0);
});

test("recipient wallet lookup validates and normalizes usernames", async () => {
    const { handle, responses, queries } = createHarness({
        authenticatedUser: () => ({ sub: "7" })
    });

    assert.equal(
        await handle({}, {}, "/api/wallet/recipient/%20A!%20", "GET"),
        true
    );
    assert.equal(responses[0].status, 400);
    assert.equal(queries.length, 0);
});

test("recipient wallet lookup returns only the target's linked username and address", async () => {
    const { handle, responses, queries } = createHarness({
        authenticatedUser: () => ({ sub: "7" }),
        pool: {
            async query(sql, values) {
                queries.push({ sql, values });
                return {
                    rows: [{
                        username: "alice",
                        wallet_address: "0x1111111111111111111111111111111111111111"
                    }]
                };
            }
        }
    });
    assert.equal(
        await handle({}, {}, "/api/wallet/recipient/%20Alice%20", "GET"),
        true
    );
    assert.deepEqual(queries[0].values, ["alice"]);
    assert.match(queries[0].sql, /WHERE username = \$1/);
    assert.deepEqual(responses, [{
        status: 200,
        body: {
            username: "alice",
            walletAddress: "0x1111111111111111111111111111111111111111"
        }
    }]);
});

test("recipient wallet lookup distinguishes missing players and unlinked wallets", async () => {
    const makeLookup = walletAddress => createHarness({
        authenticatedUser: () => ({ sub: "7" }),
        pool: {
            async query() {
                return {
                    rows: walletAddress === null
                        ? []
                        : [{ username: "alice", wallet_address: walletAddress }]
                };
            }
        }
    });

    const missing = makeLookup(null);
    await missing.handle({}, {}, "/api/wallet/recipient/alice", "GET");
    assert.deepEqual(missing.responses, [{
        status: 404,
        body: { error: "No player was found with that username." }
    }]);

    const unlinked = makeLookup("");
    await unlinked.handle({}, {}, "/api/wallet/recipient/alice", "GET");
    assert.deepEqual(unlinked.responses, [{
        status: 409,
        body: { error: "That player has not linked a wallet." }
    }]);
});

test("profile route formats the existing account profile response", async () => {
    const { handle, responses, queries } = createHarness({
        authenticatedUser: () => ({ sub: "7" })
    });

    assert.equal(await handle({}, {}, "/api/profile", "GET"), true);
    assert.equal(queries.length, 1);
    assert.deepEqual(responses, [{
        status: 200,
        body: {
            playerId: "7",
            username: "tank",
            walletAddress: "",
            level: 3,
            experience: "2500",
            battlesPlayed: "3",
            victories: "2",
            defeats: "1",
            tanksDestroyed: "4"
        }
    }]);
});

test("battle history requires authentication and returns real persisted rows", async () => {
    const completedAt = new Date("2026-11-27T00:00:00.000Z");
    const authenticated = createHarness({
        authenticatedUser: () => ({ sub: "7" }),
        pool: {
            async query(sql, values) {
                assert.match(sql, /player_match_results/);
                assert.deepEqual(values, ["7", 10, 0]);
                return {
                    rows: [{
                        match_id: "42",
                        completed_at: completedAt,
                        map_name: "Online Arena",
                        vehicle_name: "Standard Tank",
                        team: 1,
                        victory: true,
                        kills: 3,
                        deaths: 1,
                        deaths_known: true,
                        reward_amount_wei: "2500000000000000000",
                        reward_status: "confirmed",
                        reward_transaction_hash: "0xabc"
                    }, {
                        match_id: "41",
                        completed_at: completedAt,
                        map_name: null,
                        vehicle_name: null,
                        team: 2,
                        victory: false,
                        kills: 0,
                        deaths: null,
                        deaths_known: false,
                        reward_amount_wei: "0",
                        reward_status: "unknown",
                        reward_transaction_hash: null
                    }]
                };
            }
        }
    });

    assert.equal(
        await authenticated.handle(
            { url: "/api/profile/matches?limit=10&offset=0" },
            {},
            "/api/profile/matches",
            "GET"
        ),
        true
    );
    assert.deepEqual(authenticated.responses, [{
        status: 200,
        body: {
            records: [{
                matchId: "42",
                completedAt: completedAt.toISOString(),
                map: "Online Arena",
                vehicle: "Standard Tank",
                team: 1,
                result: "victory",
                kills: 3,
                deaths: 1,
                deathsKnown: true,
                rewardWei: "2500000000000000000",
                rewardStatus: "confirmed",
                rewardTransactionHash: "0xabc"
            }, {
                matchId: "41",
                completedAt: completedAt.toISOString(),
                map: "Unknown",
                vehicle: "Unknown",
                team: 2,
                result: "defeat",
                kills: 0,
                deaths: 0,
                deathsKnown: false,
                rewardWei: "0",
                rewardStatus: "unknown",
                rewardTransactionHash: ""
            }],
            limit: 10,
            offset: 0
        }
    }]);

    const anonymous = createHarness();
    assert.equal(
        await anonymous.handle(
            {},
            {},
            "/api/profile/matches",
            "GET"
        ),
        true
    );
    assert.equal(anonymous.responses[0].status, 401);
});

test("battle history rejects invalid pagination before querying", async () => {
    const { handle, responses, queries } = createHarness({
        authenticatedUser: () => ({ sub: "7" })
    });
    await handle(
        { url: "/api/profile/matches?limit=1000&offset=0" },
        {},
        "/api/profile/matches",
        "GET"
    );
    assert.equal(responses[0].status, 400);
    assert.equal(queries.length, 0);
});

test("catalog route returns the configured maps, vehicle, and equipment", async () => {
    const { handle, responses } = createHarness({
        pool: {
            async query(sql) {
                if (sql.includes("FROM battle_maps")) {
                    return {
                        rows: [{
                            map_id: "online_arena",
                            display_name: "Online Arena"
                        }]
                    };
                }
                if (sql.includes("FROM vehicle_catalog")) {
                    return {
                        rows: [{
                            vehicle_id: "standard_tank",
                            display_name: "Standard Tank",
                            vehicle_class: "Main Battle Tank",
                            available: true
                        }]
                    };
                }
                return {
                    rows: [{
                        equipment_id: 1,
                        display_name: "Basic Cannon",
                        equipment_type: 1,
                        bonus_attack: 15,
                        bonus_defense: 0,
                        bonus_hp: 0,
                        bonus_speed: 0,
                        price_wei: "100000000000000000000"
                    }]
                };
            }
        }
    });

    assert.equal(await handle({}, {}, "/api/catalog", "GET"), true);
    assert.deepEqual(responses, [{
        status: 200,
        body: {
            maps: [{ id: "online_arena", name: "Online Arena" }],
            vehicles: [{
                id: "standard_tank",
                name: "Standard Tank",
                vehicleClass: "Main Battle Tank",
                available: true
            }],
            equipment: [{
                id: 1,
                name: "Basic Cannon",
                type: 1,
                bonusAttack: 15,
                bonusDefense: 0,
                bonusHp: 0,
                bonusSpeed: 0,
                priceWei: "100000000000000000000"
            }]
        }
    }]);
});
