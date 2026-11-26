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

test("wallet history requires a linked wallet and returns verified event coverage", async () => {
    const queries = [];
    const { handle, responses } = createHarness({
        authenticatedUser: () => ({ sub: "7" }),
        pool: {
            async query(sql, values) {
                queries.push({ sql, values });
                if (sql.includes("SELECT wallet_address FROM users")) {
                    return {
                        rows: [{
                            wallet_address:
                                "0x1111111111111111111111111111111111111111"
                        }]
                    };
                }
                if (sql.includes("FROM tcoin_transfer_index_state")) {
                    return {
                        rows: [{
                            coverage_start_block: "90",
                            last_scanned_block: "100",
                            latest_finalized_block: "100",
                            updated_at: new Date("2026-01-02T03:04:05Z")
                        }]
                    };
                }
                if (sql.includes("FROM tcoin_transfer_events")) {
                    return {
                        rows: [{
                            transaction_hash: "0x" + "ab".repeat(32),
                            transaction_type: "purchase",
                            from_address:
                                "0x0000000000000000000000000000000000000000",
                            to_address:
                                "0x1111111111111111111111111111111111111111",
                            amount: "1000000000000000000",
                            block_number: "95",
                            log_index: 3,
                            block_timestamp: new Date("2026-01-02T03:04:05Z")
                        }]
                    };
                }
                throw new Error(`Unexpected SQL in route test: ${sql}`);
            }
        }
    });

    assert.equal(
        await handle(
            { url: "/api/wallet/history?limit=1&type=purchase" },
            {},
            "/api/wallet/history",
            "GET"
        ),
        true
    );
    assert.equal(queries.length, 3);
    assert.match(queries[2].sql, /transaction_type = 'purchase'/);
    assert.deepEqual(responses, [{
        status: 200,
        body: {
            records: [{
                transactionHash: "0x" + "ab".repeat(32),
                transactionType: "purchase",
                fromAddress:
                    "0x0000000000000000000000000000000000000000",
                toAddress:
                    "0x1111111111111111111111111111111111111111",
                amount: "1.0",
                blockNumber: "95",
                logIndex: 3,
                timestamp: "2026-01-02T03:04:05.000Z"
            }],
            hasMore: false,
            indexerAvailable: true,
            coverageStartBlock: "90",
            indexedThroughBlock: "100",
            latestFinalizedBlock: "100",
            indexerUpdatedAt: "2026-01-02T03:04:05.000Z",
            nextBeforeBlock: "",
            nextBeforeLogIndex: 0
        }
    }]);
});

test("wallet history rejects invalid pagination before querying the database", async () => {
    const { handle, responses, queries } = createHarness({
        authenticatedUser: () => ({ sub: "7" })
    });
    await handle(
        { url: "/api/wallet/history?limit=500" },
        {},
        "/api/wallet/history",
        "GET"
    );
    assert.equal(responses[0].status, 400);
    assert.equal(queries.length, 0);
});

test("wallet history returns an exclusive next-page cursor", async () => {
    const queries = [];
    const rows = [
        {
            transaction_hash: "0x" + "aa".repeat(32),
            transaction_type: "transfer",
            from_address: "0x1111111111111111111111111111111111111111",
            to_address: "0x2222222222222222222222222222222222222222",
            amount: "2500000000000000000",
            block_number: "120",
            log_index: 9,
            block_timestamp: new Date("2026-01-03T00:00:00Z")
        },
        {
            transaction_hash: "0x" + "bb".repeat(32),
            transaction_type: "purchase",
            from_address: "0x0000000000000000000000000000000000000000",
            to_address: "0x1111111111111111111111111111111111111111",
            amount: "1000000000000000000",
            block_number: "119",
            log_index: 4,
            block_timestamp: new Date("2026-01-02T00:00:00Z")
        }
    ];
    const { handle, responses } = createHarness({
        authenticatedUser: () => ({ sub: "7" }),
        pool: {
            async query(sql, values) {
                queries.push({ sql, values });
                if (sql.includes("SELECT wallet_address FROM users")) {
                    return {
                        rows: [{
                            wallet_address:
                                "0x1111111111111111111111111111111111111111"
                        }]
                    };
                }
                if (sql.includes("FROM tcoin_transfer_index_state")) {
                    return {
                        rows: [{
                            coverage_start_block: "90",
                            last_scanned_block: "120",
                            latest_finalized_block: "120",
                            updated_at: new Date("2026-01-03T00:00:00Z")
                        }]
                    };
                }
                if (sql.includes("FROM tcoin_transfer_events")) {
                    return { rows };
                }
                throw new Error(`Unexpected SQL in route test: ${sql}`);
            }
        }
    });

    await handle(
        { url: "/api/wallet/history?limit=1&type=all" },
        {},
        "/api/wallet/history",
        "GET"
    );

    assert.match(queries[2].sql, /LIMIT \$\d+/);
    assert.deepEqual(responses[0].body, {
        records: [{
            transactionHash: "0x" + "aa".repeat(32),
            transactionType: "transfer",
            fromAddress: "0x1111111111111111111111111111111111111111",
            toAddress: "0x2222222222222222222222222222222222222222",
            amount: "2.5",
            blockNumber: "120",
            logIndex: 9,
            timestamp: "2026-01-03T00:00:00.000Z"
        }],
        hasMore: true,
        indexerAvailable: true,
        coverageStartBlock: "90",
        indexedThroughBlock: "120",
        latestFinalizedBlock: "120",
        indexerUpdatedAt: "2026-01-03T00:00:00.000Z",
        nextBeforeBlock: "120",
        nextBeforeLogIndex: 9
    });
});

test("battle history requires an authenticated account", async () => {
    const { handle, responses } = createHarness();
    assert.equal(
        await handle({}, {}, "/api/matches/history", "GET"),
        true
    );
    assert.deepEqual(responses, [{
        status: 401,
        body: { error: "Sign in to view battle history." }
    }]);
});

test("battle history returns only persisted authoritative match fields", async () => {
    const { handle, responses, queries } = createHarness({
        authenticatedUser: () => ({ sub: "7" }),
        pool: {
            async query(sql, values) {
                queries.push({ sql, values });
                return {
                    rows: [{
                        room_id: "19",
                        completed_at: new Date("2026-01-04T05:06:07Z"),
                        team: 1,
                        winning_team: 1,
                        kills: 2,
                        victory: true
                    }]
                };
            }
        }
    });
    await handle(
        { url: "/api/matches/history?limit=20" },
        {},
        "/api/matches/history",
        "GET"
    );
    assert.deepEqual(queries[0].values, ["7", 20]);
    assert.deepEqual(responses, [{
        status: 200,
        body: {
            records: [{
                roomId: "19",
                completedAt: "2026-01-04T05:06:07.000Z",
                team: 1,
                winningTeam: 1,
                kills: 2,
                victory: true
            }]
        }
    }]);
});
