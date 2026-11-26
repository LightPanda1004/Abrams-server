"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createMatchFinalizer } = require("./match-finalization");

function endedRoom() {
    return {
        id: "42",
        gameRoom: { matchEnded: true, winningTeam: 2 },
        matchPlayers: new Map([
            ["123", {
                userId: "123",
                team: 1,
                kills: 150,
                playerAddress: "0x00000000000000000000000000000000000000a1"
            }],
            ["456", {
                userId: "456",
                team: 2,
                kills: 2,
                playerAddress: ""
            }]
        ]),
        finalized: false,
        finalizationRetryAt: 0,
        finalizationPromise: null
    };
}

test("finalization settles only capped authoritative room results", async () => {
    const calls = [];
    const finalize = createMatchFinalizer({
        serverId: "game-1",
        killRewardWei: "25",
        async apiRequest(path, body) {
            calls.push({ path, body });
            return { status: "recorded" };
        }
    });
    const room = endedRoom();

    await finalize(room);

    assert.deepEqual(calls.map(call => call.path), [
        "/api/server/rooms/42/results",
        "/api/server/rewards"
    ]);
    assert.deepEqual(calls[0].body, {
        serverId: "game-1",
        winningTeam: 2,
        mapId: "online_arena",
        players: [
            {
                userId: "123",
                team: 1,
                kills: 100,
                deaths: 0,
                vehicleId: "standard_tank",
                rewardAmountWei: "2500",
                rewardEligible: true
            },
            {
                userId: "456",
                team: 2,
                kills: 2,
                deaths: 0,
                vehicleId: "standard_tank",
                rewardAmountWei: "0",
                rewardEligible: false
            }
        ]
    });
    assert.equal(calls[1].body.playerAddress,
        "0x00000000000000000000000000000000000000a1");
    assert.equal(calls[1].body.amountWei, "2500");
    assert.equal(calls[1].body.reason, "destroyed_enemy_tanks");
    assert.match(calls[1].body.battleId, /^0x[0-9a-f]{64}$/);
    assert.equal(room.finalized, true);
});

test("failed reward retries results and reuses an idempotent battle id", async () => {
    const calls = [];
    let rewardAttempts = 0;
    const finalize = createMatchFinalizer({
        serverId: "game-1",
        killRewardWei: "25",
        retryDelayMs: 0,
        async apiRequest(path, body) {
            calls.push({ path, body });
            if (path === "/api/server/rewards" && ++rewardAttempts === 1)
                throw new Error("temporary settlement failure");
            return { status: "recorded" };
        }
    });
    const room = endedRoom();

    await assert.rejects(finalize(room), /temporary settlement failure/);
    assert.equal(room.finalized, false);
    await finalize(room);
    await finalize(room);

    const resultsCalls = calls.filter(call =>
        call.path.endsWith("/results")
    );
    const rewardCalls = calls.filter(call =>
        call.path === "/api/server/rewards"
    );
    assert.equal(resultsCalls.length, 2);
    assert.equal(rewardCalls.length, 2);
    assert.equal(
        rewardCalls[0].body.battleId,
        rewardCalls[1].body.battleId
    );
    assert.equal(room.finalized, true);
});

test("draws do not call the win-only result or reward endpoints", async () => {
    const calls = [];
    const finalize = createMatchFinalizer({
        serverId: "game-1",
        killRewardWei: "25",
        async apiRequest(path, body) {
            calls.push({ path, body });
        }
    });
    const room = endedRoom();
    room.gameRoom.winningTeam = 0;

    await finalize(room);

    assert.deepEqual(calls, []);
    assert.equal(room.finalized, true);
});
