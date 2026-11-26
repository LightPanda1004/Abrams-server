"use strict";

const crypto = require("node:crypto");
const {
    DEFAULT_BATTLE_MAP_ID,
    DEFAULT_VEHICLE_ID,
    MAX_MATCH_PLAYER_KILLS
} = require("./constants");
const { validPlayerAddress } = require("./validation");

const MAX_UINT256 = (1n << 256n) - 1n;

function rewardBattleId(roomId, userId) {
    const digest = crypto.createHash("sha256")
        .update(`abrams-match-reward:${roomId}:${userId}`)
        .digest("hex");
    return `0x${digest}`;
}

function createMatchFinalizer({
    apiRequest,
    serverId,
    mapId = DEFAULT_BATTLE_MAP_ID,
    killRewardWei,
    retryDelayMs = 1000
}) {
    const perKillReward = killRewardWei == null
        ? 0n
        : BigInt(killRewardWei);

    return async function finalizeMatch(roomRuntime) {
        if (!roomRuntime.gameRoom.matchEnded ||
            roomRuntime.finalized ||
            Date.now() < roomRuntime.finalizationRetryAt) {
            return;
        }
        if (roomRuntime.finalizationPromise) {
            return roomRuntime.finalizationPromise;
        }

        roomRuntime.finalizationPromise = (async () => {
            const winningTeam = roomRuntime.gameRoom.winningTeam;
            if (winningTeam !== 1 && winningTeam !== 2) {
                roomRuntime.finalized = true;
                console.warn(JSON.stringify({
                    event: "match_finalization_skipped",
                    roomId: roomRuntime.id,
                    reason: "draw_not_supported_by_results_api",
                    serverId
                }));
                return;
            }

            const players = [...roomRuntime.matchPlayers.values()].map(
                player => {
                    const kills = Math.min(
                        player.kills,
                        MAX_MATCH_PLAYER_KILLS
                    );
                    const rewardEligible = perKillReward > 0n &&
                        kills > 0 &&
                        validPlayerAddress(player.playerAddress);
                    return {
                        userId: player.userId,
                        team: player.team,
                        kills,
                        deaths: Math.min(
                            player.deaths || 0,
                            MAX_MATCH_PLAYER_KILLS
                        ),
                        vehicleId: player.vehicleId || DEFAULT_VEHICLE_ID,
                        rewardAmountWei: rewardEligible
                            ? (perKillReward * BigInt(kills)).toString()
                            : "0",
                        rewardEligible
                    };
                }
            );
            await apiRequest(
                `/api/server/rooms/${encodeURIComponent(roomRuntime.id)}/results`,
                {
                    serverId,
                    winningTeam,
                    mapId: roomRuntime.mapId || mapId,
                    players
                }
            );

            if (perKillReward > 0n) {
                for (const player of roomRuntime.matchPlayers.values()) {
                    const kills = Math.min(
                        player.kills,
                        MAX_MATCH_PLAYER_KILLS
                    );
                    if (kills === 0 || !validPlayerAddress(player.playerAddress))
                        continue;

                    const amountWei = perKillReward * BigInt(kills);
                    if (amountWei > MAX_UINT256) {
                        throw new Error(
                            "The match reward exceeds the supported amount."
                        );
                    }
                    await apiRequest("/api/server/rewards", {
                        playerAddress: player.playerAddress,
                        amountWei: amountWei.toString(),
                        reason: "destroyed_enemy_tanks",
                        battleId: rewardBattleId(roomRuntime.id, player.userId),
                        roomId: roomRuntime.id,
                        userId: player.userId
                    });
                }
            }
            roomRuntime.finalized = true;
        })().catch(error => {
            roomRuntime.finalizationRetryAt = Date.now() + retryDelayMs;
            throw error;
        }).finally(() => {
            roomRuntime.finalizationPromise = null;
        });

        return roomRuntime.finalizationPromise;
    };
}

module.exports = {
    createMatchFinalizer,
    rewardBattleId
};
