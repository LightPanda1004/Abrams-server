"use strict";

const crypto = require("node:crypto");
const { getAddress, verifyMessage } = require("ethers");
const { hashPassword, verifyPassword } = require("../security");
const {
    validPassword,
    validPlayerAddress,
    validUsername,
    walletChallengeMessage
} = require("../validation");

function createAccountRoutes({
    pool,
    respond,
    readJson,
    authenticatedUser,
    allowAuthRequest,
    withTransaction,
    accessToken,
    hashWalletNonce
}) {
    return async function handleAccountRoute(request, response, path, method) {
        if (method === "POST" && path === "/api/auth/register") {
            if (!allowAuthRequest(request, response)) {
                return true;
            }
            const body = await readJson(request);
            const username = typeof body.username === "string"
                ? body.username.trim().toLowerCase()
                : "";
            if (!validUsername(username) || !validPassword(body.password)) {
                respond(response, 400, {
                    error: "Username must be 3-24 letters, numbers, or underscores. Password must be 10-128 characters and include a letter and a number."
                });
                return true;
            }
            const computedHash = await hashPassword(body.password);
            let result;
            try {
                result = await pool.query(
                    "INSERT INTO users (username, password_hash) VALUES ($1, $2) RETURNING id, username, wallet_address",
                    [username, computedHash]
                );
            } catch (error) {
                if (error.code === "23505") {
                    respond(response, 409, {
                        error: "That username is already registered."
                    });
                    return true;
                }
                throw error;
            }
            const user = result.rows[0];
            respond(response, 201, {
                token: accessToken(user),
                user: {
                    id: String(user.id),
                    username: user.username,
                    walletAddress: user.wallet_address || ""
                }
            });
            return true;
        }

        if (method === "POST" && path === "/api/auth/login") {
            if (!allowAuthRequest(request, response)) {
                return true;
            }
            const body = await readJson(request);
            if (typeof body.username !== "string" ||
                typeof body.password !== "string") {
                respond(response, 400, {
                    error: "Username and password are required."
                });
                return true;
            }
            const result = await pool.query(
                "SELECT id, username, password_hash, wallet_address FROM users WHERE username = $1",
                [body.username.trim().toLowerCase()]
            );
            const user = result.rows[0];
            const valid = user &&
                await verifyPassword(body.password, user.password_hash);
            if (!valid) {
                respond(response, 401, {
                    error: "Invalid username or password."
                });
                return true;
            }
            respond(response, 200, {
                token: accessToken(user),
                user: {
                    id: String(user.id),
                    username: user.username,
                    walletAddress: user.wallet_address || ""
                }
            });
            return true;
        }

        if (method === "GET" && path === "/api/catalog") {
            const [mapsResult, vehiclesResult, equipmentResult] =
                await Promise.all([
                    pool.query(
                        `SELECT map_id, display_name
                         FROM battle_maps WHERE active = TRUE
                         ORDER BY map_id`
                    ),
                    pool.query(
                        `SELECT vehicle_id, display_name, vehicle_class,
                                available
                         FROM vehicle_catalog
                         ORDER BY vehicle_id`
                    ),
                    pool.query(
                        `SELECT equipment_id, display_name, equipment_type,
                                bonus_attack, bonus_defense, bonus_hp,
                                bonus_speed, price_wei::TEXT
                         FROM equipment_catalog
                         WHERE active = TRUE
                         ORDER BY equipment_id`
                    )
                ]);
            respond(response, 200, {
                maps: mapsResult.rows.map(row => ({
                    id: row.map_id,
                    name: row.display_name
                })),
                vehicles: vehiclesResult.rows.map(row => ({
                    id: row.vehicle_id,
                    name: row.display_name,
                    vehicleClass: row.vehicle_class,
                    available: row.available
                })),
                equipment: equipmentResult.rows.map(row => ({
                    id: row.equipment_id,
                    name: row.display_name,
                    type: row.equipment_type,
                    bonusAttack: row.bonus_attack,
                    bonusDefense: row.bonus_defense,
                    bonusHp: row.bonus_hp,
                    bonusSpeed: row.bonus_speed,
                    priceWei: row.price_wei
                }))
            });
            return true;
        }

        if (path.startsWith("/api/wallet/")) {
            const user = authenticatedUser(request);
            if (!user) {
                respond(response, 401, {
                    error: "Sign in to access wallet features."
                });
                return true;
            }

            const recipientMatch =
                /^\/api\/wallet\/recipient\/([^/]+)$/.exec(path);
            if (method === "GET" && recipientMatch) {
                let username;
                try {
                    username = decodeURIComponent(recipientMatch[1])
                        .trim()
                        .toLowerCase();
                } catch {
                    respond(response, 400, {
                        error: "Enter a valid recipient username."
                    });
                    return true;
                }
                if (!validUsername(username)) {
                    respond(response, 400, {
                        error: "Username must be 3-24 letters, numbers, or underscores."
                    });
                    return true;
                }

                const result = await pool.query(
                    `SELECT username, wallet_address
                     FROM users WHERE username = $1`,
                    [username]
                );
                const recipient = result.rows[0];
                if (!recipient) {
                    respond(response, 404, {
                        error: "No player was found with that username."
                    });
                    return true;
                }
                if (!recipient.wallet_address) {
                    respond(response, 409, {
                        error: "That player has not linked a wallet."
                    });
                    return true;
                }
                respond(response, 200, {
                    username: recipient.username,
                    walletAddress: recipient.wallet_address
                });
                return true;
            }

            if (method === "POST" && path === "/api/wallet/challenge") {
                const body = await readJson(request);
                if (!validPlayerAddress(body.address)) {
                    respond(response, 400, {
                        error: "A valid wallet address is required."
                    });
                    return true;
                }

                const walletAddress = getAddress(body.address);
                const userResult = await pool.query(
                    "SELECT wallet_address FROM users WHERE id = $1",
                    [user.sub]
                );
                const linkedAddress = userResult.rows[0]?.wallet_address;
                if (linkedAddress && linkedAddress !== walletAddress) {
                    respond(response, 409, {
                        error: "This account already has a different wallet linked."
                    });
                    return true;
                }

                const nonce = crypto.randomBytes(32).toString("hex");
                const message = walletChallengeMessage(
                    user.sub,
                    walletAddress,
                    nonce
                );
                await withTransaction(async client => {
                    await client.query(
                        "DELETE FROM wallet_challenges WHERE user_id = $1 AND consumed_at IS NULL",
                        [user.sub]
                    );
                    await client.query(
                        `INSERT INTO wallet_challenges
                            (nonce_hash, user_id, wallet_address, expires_at)
                         VALUES ($1, $2, $3, NOW() + INTERVAL '5 minutes')`,
                        [hashWalletNonce(nonce), user.sub, walletAddress]
                    );
                });
                respond(response, 200, { nonce, message });
                return true;
            }

            if (method === "POST" && path === "/api/wallet/verify") {
                const body = await readJson(request);
                if (!validPlayerAddress(body.address) ||
                    typeof body.nonce !== "string" ||
                    !/^[0-9a-f]{64}$/.test(body.nonce) ||
                    typeof body.signature !== "string" ||
                    !/^0x[0-9a-fA-F]{130}$/.test(body.signature)) {
                    respond(response, 400, {
                        error: "A valid wallet address, challenge nonce, and 65-byte signature are required."
                    });
                    return true;
                }

                const walletAddress = getAddress(body.address);
                let result;
                try {
                    result = await withTransaction(async client => {
                        const challengeResult = await client.query(
                            `SELECT wc.wallet_address, u.wallet_address AS linked_address
                             FROM wallet_challenges wc
                             JOIN users u ON u.id = wc.user_id
                             WHERE wc.nonce_hash = $1 AND wc.user_id = $2
                               AND wc.expires_at > NOW() AND wc.consumed_at IS NULL
                             FOR UPDATE OF wc, u`,
                            [hashWalletNonce(body.nonce), user.sub]
                        );
                        const challenge = challengeResult.rows[0];
                        if (!challenge ||
                            challenge.wallet_address !== walletAddress) {
                            return {
                                error: "Wallet challenge is invalid or expired."
                            };
                        }

                        await client.query(
                            "UPDATE wallet_challenges SET consumed_at = NOW() WHERE nonce_hash = $1",
                            [hashWalletNonce(body.nonce)]
                        );

                        let recoveredAddress;
                        try {
                            recoveredAddress = getAddress(verifyMessage(
                                walletChallengeMessage(
                                    user.sub,
                                    challenge.wallet_address,
                                    body.nonce
                                ),
                                body.signature
                            ));
                        } catch {
                            return { error: "Wallet signature is invalid." };
                        }
                        if (recoveredAddress !== challenge.wallet_address) {
                            return { error: "Wallet signature is invalid." };
                        }
                        if (challenge.linked_address &&
                            challenge.linked_address !==
                                challenge.wallet_address) {
                            return {
                                error: "This account already has a different wallet linked."
                            };
                        }

                        const update = await client.query(
                            `UPDATE users SET wallet_address = $1
                             WHERE id = $2 AND (wallet_address IS NULL OR wallet_address = $1)
                             RETURNING wallet_address`,
                            [challenge.wallet_address, user.sub]
                        );
                        if (update.rowCount !== 1) {
                            return {
                                error: "This account already has a different wallet linked."
                            };
                        }
                        return {
                            walletAddress: update.rows[0].wallet_address
                        };
                    });
                } catch (error) {
                    if (error.code === "23505") {
                        respond(response, 409, {
                            error: "That wallet is already linked to another account."
                        });
                        return true;
                    }
                    throw error;
                }

                if (result.error) {
                    respond(response, 401, { error: result.error });
                    return true;
                }
                respond(response, 200, {
                    walletAddress: result.walletAddress
                });
                return true;
            }
            return false;
        }

        if (method === "GET" && path === "/api/profile/matches") {
            const user = authenticatedUser(request);
            if (!user) {
                respond(response, 401, {
                    error: "Sign in to view battle history."
                });
                return true;
            }

            const url = new URL(
                request.url || path,
                "http://localhost"
            );
            const limitValue = url.searchParams.get("limit") || "10";
            const offsetValue = url.searchParams.get("offset") || "0";
            if (!/^\d{1,2}$/.test(limitValue) ||
                !/^\d{1,7}$/.test(offsetValue)) {
                respond(response, 400, {
                    error: "Battle history pagination is invalid."
                });
                return true;
            }
            const limit = Number(limitValue);
            const offset = Number(offsetValue);
            if (limit < 1 || limit > 50 || offset > 1_000_000) {
                respond(response, 400, {
                    error: "Battle history pagination is outside the supported range."
                });
                return true;
            }

            const result = await pool.query(
                `SELECT mr.room_id::TEXT AS match_id,
                        mr.completed_at,
                        bm.display_name AS map_name,
                        vm.display_name AS vehicle_name,
                       pm.deaths IS NOT NULL AS deaths_known,
                       pm.team, pm.victory, pm.kills, pm.deaths,
                        pm.reward_amount_wei::TEXT AS reward_amount_wei,
                        pm.reward_status, pm.reward_transaction_hash
                 FROM player_match_results pm
                 JOIN match_results mr ON mr.room_id = pm.room_id
                 LEFT JOIN battle_maps bm ON bm.map_id = mr.map_id
                 LEFT JOIN vehicle_catalog vm
                     ON vm.vehicle_id = pm.vehicle_id
                 WHERE pm.user_id = $1
                 ORDER BY mr.completed_at DESC, mr.room_id DESC
                 LIMIT $2 OFFSET $3`,
                [user.sub, limit, offset]
            );
            respond(response, 200, {
                records: result.rows.map(row => ({
                    matchId: row.match_id,
                    completedAt: row.completed_at instanceof Date
                        ? row.completed_at.toISOString()
                        : new Date(row.completed_at).toISOString(),
                    map: row.map_name || "Unknown",
                    vehicle: row.vehicle_name || "Unknown",
                    team: row.team,
                    result: row.victory ? "victory" : "defeat",
                    kills: row.kills,
                    deaths: row.deaths || 0,
                    deathsKnown: row.deaths_known,
                    rewardWei: row.reward_amount_wei,
                    rewardStatus: row.reward_status,
                    rewardTransactionHash:
                        row.reward_transaction_hash || ""
                })),
                limit,
                offset
            });
            return true;
        }

        if (method === "GET" && path === "/api/profile") {
            const user = authenticatedUser(request);
            if (!user) {
                respond(response, 401, {
                    error: "Sign in to view your player profile."
                });
                return true;
            }

            const result = await pool.query(
                `SELECT id::TEXT AS player_id, username, wallet_address,
                        experience::TEXT, battles_played::TEXT,
                        victories::TEXT, defeats::TEXT, tanks_destroyed::TEXT
                 FROM users WHERE id = $1`,
                [user.sub]
            );
            const profile = result.rows[0];
            if (!profile) {
                respond(response, 404, {
                    error: "Player profile was not found."
                });
                return true;
            }
            const experience = BigInt(profile.experience);
            respond(response, 200, {
                playerId: profile.player_id,
                username: profile.username,
                walletAddress: profile.wallet_address || "",
                level: Number(experience / 1000n) + 1,
                experience: profile.experience,
                battlesPlayed: profile.battles_played,
                victories: profile.victories,
                defeats: profile.defeats,
                tanksDestroyed: profile.tanks_destroyed
            });
            return true;
        }

        return false;
    };
}

module.exports = { createAccountRoutes };
