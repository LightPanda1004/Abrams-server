"use strict";

const crypto = require("node:crypto");
const { formatUnits, getAddress, verifyMessage } = require("ethers");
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

        if (path.startsWith("/api/wallet/")) {
            const user = authenticatedUser(request);
            if (!user) {
                respond(response, 401, {
                    error: "Sign in to access wallet features."
                });
                return true;
            }

            if (method === "GET" && path === "/api/wallet/history") {
                const url = new URL(request.url, "http://localhost");
                const limitValue = url.searchParams.get("limit") || "5";
                const type = url.searchParams.get("type") || "all";
                const beforeBlock = url.searchParams.get("beforeBlock");
                const beforeLogIndex = url.searchParams.get("beforeLogIndex");
                const limit = Number(limitValue);
                if (!/^\d+$/.test(limitValue) ||
                    !Number.isInteger(limit) || limit < 1 || limit > 20) {
                    respond(response, 400, {
                        error: "History limit must be an integer from 1 to 20."
                    });
                    return true;
                }
                if (!["all", "sent", "received", "purchase"].includes(type)) {
                    respond(response, 400, {
                        error: "History type must be all, sent, received, or purchase."
                    });
                    return true;
                }

                let cursorBlock = null;
                let cursorLogIndex = null;
                if (beforeBlock !== null || beforeLogIndex !== null) {
                    if (beforeBlock === null || beforeLogIndex === null ||
                        !/^\d{1,20}$/.test(beforeBlock) ||
                        !/^\d+$/.test(beforeLogIndex) ||
                        !Number.isSafeInteger(Number(beforeBlock)) ||
                        !Number.isSafeInteger(Number(beforeLogIndex)) ||
                        Number(beforeLogIndex) < 0) {
                        respond(response, 400, {
                            error: "The history cursor is invalid."
                        });
                        return true;
                    }
                    cursorBlock = Number(beforeBlock);
                    cursorLogIndex = Number(beforeLogIndex);
                }

                const walletResult = await pool.query(
                    "SELECT wallet_address FROM users WHERE id = $1",
                    [user.sub]
                );
                const walletAddress =
                    walletResult.rows[0]?.wallet_address;
                if (!walletAddress) {
                    respond(response, 409, {
                        error: "Link a wallet to this account to view its TCOIN history."
                    });
                    return true;
                }

                const tokenAddress = getAddress(
                    process.env.TANK_COIN_CONTRACT_ADDRESS ||
                    "0x42520c67d12Db1548A4Cc331d860187a1582E986"
                ).toLowerCase();
                const stateResult = await pool.query(
                    `SELECT coverage_start_block::TEXT,
                            last_scanned_block::TEXT,
                            latest_finalized_block::TEXT,
                            updated_at
                     FROM tcoin_transfer_index_state
                     WHERE chain_id = 11155111 AND token_address = $1`,
                    [tokenAddress]
                );
                const state = stateResult.rows[0];
                if (!state) {
                    respond(response, 200, {
                        records: [],
                        hasMore: false,
                        indexerAvailable: false,
                        coverageStartBlock: "",
                        indexedThroughBlock: "",
                        latestFinalizedBlock: "",
                        indexerUpdatedAt: "",
                        nextBeforeBlock: "",
                        nextBeforeLogIndex: 0
                    });
                    return true;
                }

                const filters = [
                    "chain_id = 11155111",
                    "token_address = $1",
                    "(from_address = $2 OR to_address = $2)"
                ];
                const values = [tokenAddress, walletAddress.toLowerCase()];
                if (type === "sent") {
                    filters.push("from_address = $2");
                } else if (type === "received") {
                    filters.push("to_address = $2");
                } else if (type === "purchase") {
                    filters.push("transaction_type = 'purchase'");
                    filters.push("to_address = $2");
                }
                if (cursorBlock !== null) {
                    values.push(cursorBlock, cursorLogIndex);
                    filters.push(
                        `(block_number, log_index) < ($${values.length - 1}, $${values.length})`
                    );
                }
                values.push(limit + 1);
                const historyResult = await pool.query(
                    `SELECT transaction_hash, transaction_type,
                            from_address, to_address, amount::TEXT,
                            block_number::TEXT, log_index, block_timestamp
                     FROM tcoin_transfer_events
                     WHERE ${filters.join(" AND ")}
                     ORDER BY block_number DESC, log_index DESC
                     LIMIT $${values.length}`,
                    values
                );
                const hasMore = historyResult.rows.length > limit;
                const rows = historyResult.rows.slice(0, limit);
                const last = rows[rows.length - 1];
                respond(response, 200, {
                    records: rows.map(row => ({
                        transactionHash: row.transaction_hash,
                        transactionType: row.transaction_type,
                        fromAddress: row.from_address,
                        toAddress: row.to_address,
                        amount: formatUnits(BigInt(row.amount), 18),
                        blockNumber: row.block_number,
                        logIndex: row.log_index,
                        timestamp: row.block_timestamp instanceof Date
                            ? row.block_timestamp.toISOString()
                            : new Date(row.block_timestamp).toISOString()
                    })),
                    hasMore,
                    indexerAvailable: true,
                    coverageStartBlock: state.coverage_start_block,
                    indexedThroughBlock: state.last_scanned_block,
                    latestFinalizedBlock: state.latest_finalized_block,
                    indexerUpdatedAt:
                        state.updated_at instanceof Date
                            ? state.updated_at.toISOString()
                            : new Date(state.updated_at).toISOString(),
                    nextBeforeBlock: hasMore && last
                        ? last.block_number
                        : "",
                    nextBeforeLogIndex: hasMore && last
                        ? last.log_index
                        : 0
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

        if (method === "GET" && path === "/api/matches/history") {
            const user = authenticatedUser(request);
            if (!user) {
                respond(response, 401, {
                    error: "Sign in to view battle history."
                });
                return true;
            }
            const url = new URL(request.url, "http://localhost");
            const limitValue = url.searchParams.get("limit") || "20";
            const limit = Number(limitValue);
            if (!/^\d+$/.test(limitValue) ||
                !Number.isInteger(limit) || limit < 1 || limit > 50) {
                respond(response, 400, {
                    error: "Battle history limit must be an integer from 1 to 50."
                });
                return true;
            }
            const result = await pool.query(
                `SELECT pm.room_id::TEXT AS room_id,
                        mr.completed_at,
                        pm.team,
                        mr.winning_team,
                        pm.kills,
                        pm.victory
                 FROM player_match_results pm
                 JOIN match_results mr ON mr.room_id = pm.room_id
                 WHERE pm.user_id = $1
                 ORDER BY mr.completed_at DESC, pm.room_id DESC
                 LIMIT $2`,
                [user.sub, limit]
            );
            respond(response, 200, {
                records: result.rows.map(row => ({
                    roomId: row.room_id,
                    completedAt: row.completed_at instanceof Date
                        ? row.completed_at.toISOString()
                        : new Date(row.completed_at).toISOString(),
                    team: row.team,
                    winningTeam: row.winning_team,
                    kills: row.kills,
                    victory: row.victory
                }))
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
