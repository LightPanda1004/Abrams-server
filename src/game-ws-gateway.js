"use strict";

const http = require("node:http");
const https = require("node:https");
const fs = require("node:fs");
const {
    DEFAULT_BATTLE_MAP_ID,
    DEFAULT_VEHICLE_ID,
    MAX_MATCH_PLAYER_KILLS
} = require("./constants");
const { URL } = require("node:url");
const { WebSocketServer, WebSocket } = require("ws");
const { GameRoom, ROOM_CAPACITY } = require("./game-room");
const { constantTimeEqual } = require("./security");
const { isAllowedOrigin } = require("./http-utils");
const { validRewardAmount } = require("./validation");
const { createMatchFinalizer } = require("./match-finalization");

const TICK_RATE_MS = 50;
const ASSIGNMENT_POLL_MS = 3000;
const HEARTBEAT_MS = 5000;
const EMPTY_ROOM_GRACE_MS = 30_000;
const DEFAULT_RECONNECT_GRACE_MS = 30_000;
const MAX_MESSAGES_PER_SECOND = 30;

function requiredEnv(name) {
    const value = process.env[name];
    if (!value || value.length < 1) {
        throw new Error(`${name} is required.`);
    }
    return value;
}

function validServerId(value) {
    return typeof value === "string" &&
        /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

function isLoopbackHost(hostname) {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return host === "localhost" ||
        host === "::1" ||
        host.startsWith("127.");
}

function getConfig() {
    const apiUrl = new URL(requiredEnv("ABRAMS_ONLINE_API_URL"));
    const serverId = requiredEnv("ABRAMS_ONLINE_SERVER_ID");
    const publicWsUrl = new URL(requiredEnv("ABRAMS_ONLINE_WS_PUBLIC_URL"));
    const port = Number(process.env.ABRAMS_ONLINE_WS_PORT || 7777);
    const maxPlayers = Number(process.env.ABRAMS_ONLINE_MAX_PLAYERS || ROOM_CAPACITY);
    const reconnectGraceMs = Number(
        process.env.ABRAMS_ONLINE_RECONNECT_GRACE_MS ||
        DEFAULT_RECONNECT_GRACE_MS
    );
    const killRewardWei = process.env.ABRAMS_ONLINE_KILL_REWARD_WEI;
    const serverToken = requiredEnv("SERVER_API_TOKEN");
    if (!["http:", "https:"].includes(apiUrl.protocol) ||
        !validServerId(serverId) ||
        !["ws:", "wss:"].includes(publicWsUrl.protocol) ||
        !publicWsUrl.pathname.endsWith("/game") ||
        publicWsUrl.search || publicWsUrl.hash ||
        !Number.isInteger(port) || port < 1 || port > 65535 ||
        !Number.isInteger(maxPlayers) || maxPlayers < 2 ||
        maxPlayers > ROOM_CAPACITY ||
        !Number.isInteger(reconnectGraceMs) ||
        reconnectGraceMs < 0 || reconnectGraceMs > 300_000 ||
        (killRewardWei !== undefined &&
            (!validRewardAmount(killRewardWei) ||
                BigInt(killRewardWei) >
                    ((1n << 256n) - 1n) /
                        BigInt(MAX_MATCH_PLAYER_KILLS))) ||
        serverToken.length < 32) {
        throw new Error("Dedicated WebSocket server configuration is invalid.");
    }
    if (isLoopbackHost(publicWsUrl.hostname) &&
        process.env.ABRAMS_ONLINE_ALLOW_LOCAL_WS_URL !== "true") {
        throw new Error(
            "ABRAMS_ONLINE_WS_PUBLIC_URL points to localhost/loopback, " +
            "which players cannot reach unless the gateway runs on their " +
            "own computer. Set it to the VPS's public WebSocket address or " +
            "domain and restart the gateway. For local-only development, " +
            "explicitly set ABRAMS_ONLINE_ALLOW_LOCAL_WS_URL=true."
        );
    }
    if (process.env.NODE_ENV === "production" &&
        (apiUrl.protocol !== "https:" || publicWsUrl.protocol !== "wss:")) {
        throw new Error("Production game servers require HTTPS and WSS endpoints.");
    }
    return {
        apiUrl,
        serverId,
        mapId: DEFAULT_BATTLE_MAP_ID,
        vehicleId: DEFAULT_VEHICLE_ID,
        publicWsUrl: publicWsUrl.toString(),
        port,
        maxPlayers,
        reconnectGraceMs,
        killRewardWei,
        serverToken
    };
}

function sendJson(socket, value) {
    if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(value));
    }
}

function createGateway(config) {
    const app = config.server || http.createServer();
    const webSockets = new WebSocketServer({
        noServer: true,
        maxPayload: 4096,
        perMessageDeflate: false
    });
    const socketsByUserId = new Map();
    const roomsById = new Map();
    const finalizeMatch = createMatchFinalizer({
        apiRequest,
        serverId: config.serverId,
        mapId: config.mapId,
        killRewardWei: config.killRewardWei
    });
    let stopping = false;
    let assignmentPollPromise = null;
    let heartbeatPromise = null;

    function createRoomRuntime(roomId) {
        return {
            id: roomId,
            mapId: config.mapId,
            gameRoom: new GameRoom(roomId, config.maxPlayers),
            sockets: new Map(),
            disconnectedPlayers: new Map(),
            matchPlayers: new Map(),
            emptySince: 0,
            hadPlayers: false,
            started: false,
            starting: false,
            completionInProgress: false,
            completionRetryAt: 0,
            completionFailures: 0
        };
    }

    function syncMatchPlayers(roomRuntime) {
        for (const player of roomRuntime.gameRoom.players.values()) {
            const previous = roomRuntime.matchPlayers.get(player.userId);
            roomRuntime.matchPlayers.set(player.userId, {
                userId: player.userId,
                team: player.team,
                kills: player.kills,
                deaths: player.deaths,
                vehicleId: config.vehicleId,
                playerAddress: previous?.playerAddress || ""
            });
        }
    }

    function finalizeMatchSafely(roomRuntime) {
        finalizeMatch(roomRuntime).catch(error => {
            console.error(JSON.stringify({
                event: "match_finalization_failed",
                roomId: roomRuntime.id,
                error: error.message,
                serverId: config.serverId
            }));
        });
    }

    async function apiRequest(path, body) {
        const response = await fetch(new URL(path, config.apiUrl), {
            method: body === undefined ? "GET" : "POST",
            headers: {
                "X-Server-Token": config.serverToken,
                ...(body === undefined
                    ? {}
                    : { "Content-Type": "application/json" })
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            signal: AbortSignal.timeout(5000)
        });
        const text = await response.text();
        let result;
        try {
            result = text ? JSON.parse(text) : {};
        } catch {
            throw new Error(`API returned invalid JSON for ${path}.`);
        }
        if (!response.ok) {
            throw new Error(
                `API request ${path} failed (${response.status}): ` +
                (result.error || "request rejected")
            );
        }
        return result;
    }

    async function register() {
        const publicWsUrl = new URL(config.publicWsUrl);
        await apiRequest("/api/server/register", {
            id: config.serverId,
            host: publicWsUrl.hostname,
            port: Number(publicWsUrl.port || (
                publicWsUrl.protocol === "wss:" ? 443 : 80
            )),
            maxPlayers: config.maxPlayers,
            wsUrl: publicWsUrl.toString()
        });
    }

    function pollAssignment() {
        if (stopping) {
            return Promise.resolve();
        }
        if (!assignmentPollPromise) {
            assignmentPollPromise = (async () => {
                const result = await apiRequest(
                    `/api/server/assignment?id=${encodeURIComponent(config.serverId)}`
                );
                const assignedRooms = Array.isArray(result.rooms)
                    ? result.rooms
                    : result.room
                        ? [result.room]
                        : [];
                const assignedRoomIds = new Set();
                for (const assignedRoom of assignedRooms) {
                    if (!assignedRoom || assignedRoom.id == null)
                        continue;
                    const roomId = String(assignedRoom.id);
                    assignedRoomIds.add(roomId);
                    if (!roomsById.has(roomId)) {
                        roomsById.set(roomId, createRoomRuntime(roomId));
                        console.log(`Dedicated game room ${roomId} is ready.`);
                    }
                }
                for (const [roomId, roomRuntime] of roomsById) {
                    if (!assignedRoomIds.has(roomId) &&
                        roomRuntime.gameRoom.players.size === 0 &&
                        (!roomRuntime.gameRoom.matchEnded ||
                            roomRuntime.finalized) &&
                        !roomRuntime.completionInProgress) {
                        roomsById.delete(roomId);
                    }
                }
            })().finally(() => {
                assignmentPollPromise = null;
            });
        }
        return assignmentPollPromise;
    }

    async function validateTicket(ticket) {
        return apiRequest("/api/server/tickets/validate", {
            ticket,
            serverId: config.serverId
        });
    }

    async function startRoomIfReady(roomRuntime) {
        if (roomRuntime.gameRoom.players.size < 2 ||
            roomRuntime.started || roomRuntime.starting) {
            return;
        }
        roomRuntime.starting = true;
        try {
            await apiRequest(
                `/api/server/rooms/${encodeURIComponent(roomRuntime.id)}/start`,
                { serverId: config.serverId }
            );
            if (roomRuntime.gameRoom.players.size >= 2)
                roomRuntime.started = true;
        } finally {
            roomRuntime.starting = false;
        }
    }

    function broadcastState(roomRuntime, state) {
        for (const socket of roomRuntime.sockets.values()) {
            sendJson(socket, state);
        }
    }

    async function completeEmptyRoom(roomRuntime, reason) {
        if (roomRuntime.completionInProgress) {
            return;
        }
        roomRuntime.completionInProgress = true;
        try {
            if (roomRuntime.gameRoom.matchEnded && !roomRuntime.finalized) {
                await finalizeMatch(roomRuntime);
                if (!roomRuntime.finalized) {
                    throw new Error(
                        "Match settlement is waiting for its retry window."
                    );
                }
            }
            await apiRequest(
                `/api/server/rooms/${encodeURIComponent(roomRuntime.id)}/complete`,
                { serverId: config.serverId, reason }
            );
            if (roomRuntime.gameRoom.players.size === 0 &&
                roomsById.get(roomRuntime.id) === roomRuntime) {
                roomsById.delete(roomRuntime.id);
                console.info(JSON.stringify({
                    event: "room_closed",
                    roomId: roomRuntime.id,
                    reason,
                    previousState: roomRuntime.started
                        ? "IN_GAME"
                        : "WAITING",
                    connectedPlayers: roomRuntime.sockets.size,
                    serverId: config.serverId
                }));
            }
        } finally {
            roomRuntime.completionInProgress = false;
        }
    }

    function closeRoomWhenEmpty(roomRuntime, now, reasonOverride) {
        if (roomRuntime.gameRoom.players.size > 0) {
            roomRuntime.emptySince = 0;
            return Promise.resolve();
        }
        if (!roomRuntime.hadPlayers && !roomRuntime.emptySince) {
            roomRuntime.emptySince = now;
            return Promise.resolve();
        }
        if (!roomRuntime.hadPlayers &&
            now - roomRuntime.emptySince < EMPTY_ROOM_GRACE_MS) {
            return Promise.resolve();
        }
        if (roomRuntime.completionInProgress ||
            now < roomRuntime.completionRetryAt) {
            return Promise.resolve();
        }
        const reason = reasonOverride || (roomRuntime.hadPlayers
            ? "reconnect_grace_expired_empty"
            : "unclaimed_room_grace_expired");
        return completeEmptyRoom(roomRuntime, reason).catch(error => {
            roomRuntime.completionFailures++;
            roomRuntime.completionRetryAt = Date.now() + Math.min(
                30_000,
                1_000 * (2 ** Math.min(
                    roomRuntime.completionFailures - 1,
                    5
                ))
            );
            console.error(
                `Could not complete empty room ${roomRuntime.id}:`,
                error.message
            );
        });
    }

    function disconnectPlayer(socket, userId) {
        const connection = socketsByUserId.get(userId);
        if (!userId || !connection || connection.socket !== socket) {
            return;
        }
        socketsByUserId.delete(userId);
        const roomRuntime = roomsById.get(connection.roomId);
        if (roomRuntime) {
            roomRuntime.sockets.delete(userId);
            const disconnectedAt = Date.now();
            roomRuntime.disconnectedPlayers.set(
                userId,
                disconnectedAt + config.reconnectGraceMs
            );
            roomRuntime.gameRoom.setPlayerConnected(userId, false);
            apiRequest(
                `/api/server/rooms/${encodeURIComponent(roomRuntime.id)}/members/disconnect`,
                { serverId: config.serverId, userId }
            ).catch(error => {
                console.error(JSON.stringify({
                    event: "room_member_disconnect_failed",
                    roomId: roomRuntime.id,
                    userId,
                    error: error.message,
                    serverId: config.serverId
                }));
            });
            console.info(JSON.stringify({
                event: "player_disconnected",
                roomId: roomRuntime.id,
                userId,
                graceExpiresAt: disconnectedAt + config.reconnectGraceMs,
                serverId: config.serverId
            }));
            broadcastState(roomRuntime, roomRuntime.gameRoom.snapshot());
        }
        sendJson(socket, { type: "disconnected" });
    }

    async function leavePlayer(socket, userId, roomId) {
        const connection = socketsByUserId.get(userId);
        if (!connection || connection.socket !== socket ||
            connection.roomId !== roomId) {
            return;
        }

        const leavingUserId = userId;
        const leavingRoomId = roomId;
        socketsByUserId.delete(userId);
        const roomRuntime = roomsById.get(roomId);
        if (roomRuntime) {
            roomRuntime.sockets.delete(userId);
            roomRuntime.disconnectedPlayers.delete(userId);
            syncMatchPlayers(roomRuntime);
            roomRuntime.gameRoom.removePlayer(userId);
            finalizeMatchSafely(roomRuntime);
        }
        userId = "";
        roomId = "";

        await apiRequest(
            `/api/server/rooms/${encodeURIComponent(leavingRoomId)}/leave`,
            { serverId: config.serverId, userId: leavingUserId }
        );

        if (roomRuntime) {
            broadcastState(roomRuntime, roomRuntime.gameRoom.snapshot());
            if (roomRuntime.gameRoom.players.size === 0)
                await closeRoomWhenEmpty(
                    roomRuntime,
                    Date.now(),
                    "explicit_leave_empty"
                );
        }

        sendJson(socket, { type: "left" });
        socket.close(1000, "Left room.");
    }

    function expireDisconnectedPlayers(roomRuntime, now) {
        const expired = [];
        for (const [userId, expiresAt] of roomRuntime.disconnectedPlayers) {
            if (expiresAt > now)
                continue;
            roomRuntime.disconnectedPlayers.delete(userId);
            syncMatchPlayers(roomRuntime);
            if (roomRuntime.gameRoom.removePlayer(userId, false))
                expired.push(userId);
        }
        if (expired.length === 0)
            return;

        roomRuntime.gameRoom.checkForVictory();
        console.info(JSON.stringify({
            event: "reconnect_grace_expired",
            roomId: roomRuntime.id,
            userIds: expired,
            serverId: config.serverId
        }));
        for (const userId of expired) {
            apiRequest(
                `/api/server/rooms/${encodeURIComponent(roomRuntime.id)}/leave`,
                { serverId: config.serverId, userId }
            ).catch(error => {
                console.error(JSON.stringify({
                    event: "room_member_release_failed",
                    roomId: roomRuntime.id,
                    userId,
                    error: error.message,
                    serverId: config.serverId
                }));
            });
        }
    }

    function upgrade(request, socket, head) {
        const origin = request.headers.origin;
        let requestUrl;
        try {
            requestUrl = new URL(request.url, config.publicWsUrl);
        } catch {
            socket.destroy();
            return;
        }
        if (requestUrl.pathname !== "/game" ||
            requestUrl.search || requestUrl.hash ||
            typeof origin !== "string" ||
            !isAllowedOrigin(origin)) {
            socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
            socket.destroy();
            return;
        }
        webSockets.handleUpgrade(request, socket, head, client => {
            webSockets.emit("connection", client, request);
        });
    }

    function handleConnection(socket) {
        let userId = "";
        let roomId = "";
        let authenticating = false;
        let messageCount = 0;
        let messageWindowStart = Date.now();
        const authenticationTimer = setTimeout(() => {
            socket.close(4001, "Authentication required.");
        }, 5000);
        socket.on("pong", () => {
            socket.isAlive = true;
        });
        socket.isAlive = true;
        socket.on("message", async raw => {
            const now = Date.now();
            if (now - messageWindowStart >= 1000) {
                messageWindowStart = now;
                messageCount = 0;
            }
            messageCount++;
            if (messageCount > MAX_MESSAGES_PER_SECOND) {
                socket.close(4008, "Message rate exceeded.");
                return;
            }

            let message;
            try {
                message = JSON.parse(raw.toString("utf8"));
            } catch {
                socket.close(4002, "Invalid JSON.");
                return;
            }

            if (!userId) {
                if (authenticating) {
                    socket.close(4001, "Authentication is already in progress.");
                    return;
                }
                if (message.type !== "authenticate" ||
                    typeof message.ticket !== "string" ||
                    message.ticket.length < 32 ||
                    message.ticket.length > 256) {
                    socket.close(4001, "Authentication required.");
                    return;
                }
                authenticating = true;
                clearTimeout(authenticationTimer);
                try {
                    const ticket = await validateTicket(message.ticket);
                    await pollAssignment();
                    const ticketRoomId = String(ticket.roomId);
                    const roomRuntime = roomsById.get(ticketRoomId);
                    if (socket.readyState !== WebSocket.OPEN ||
                        !roomRuntime ||
                        roomRuntime.completionInProgress) {
                        await apiRequest(
                            `/api/server/rooms/${encodeURIComponent(ticketRoomId)}/leave`,
                            {
                                serverId: config.serverId,
                                userId: String(ticket.userId)
                            }
                        );
                        if (socket.readyState === WebSocket.OPEN) {
                            socket.close(
                                4003,
                                "This server is not accepting players for that room."
                            );
                        }
                        return;
                    }
                    const authenticatedUserId = String(ticket.userId);
                    const existingPlayer =
                        roomRuntime.gameRoom.players.get(authenticatedUserId);
                    const previous =
                        socketsByUserId.get(authenticatedUserId);
                    if (existingPlayer &&
                        existingPlayer.team !== ticket.team &&
                        previous?.roomId === ticketRoomId) {
                        throw new Error(
                            "The room ticket team does not match the player."
                        );
                    }
                    const authenticatedTeam = existingPlayer
                        ? existingPlayer.team
                        : ticket.team;
                    if (!existingPlayer) {
                        roomRuntime.gameRoom.addPlayer({
                            userId: authenticatedUserId,
                            playerName: ticket.playerName,
                            team: ticket.team
                        });
                    }
                    const authenticatedPlayer =
                        roomRuntime.gameRoom.players.get(
                            authenticatedUserId
                        );
                    const previousMatchPlayer =
                        roomRuntime.matchPlayers.get(authenticatedUserId);
                    roomRuntime.matchPlayers.set(authenticatedUserId, {
                        userId: authenticatedUserId,
                        team: authenticatedPlayer.team,
                        kills: authenticatedPlayer.kills,
                        deaths: authenticatedPlayer.deaths,
                        vehicleId: config.vehicleId,
                        playerAddress: ticket.playerAddress ||
                            previousMatchPlayer?.playerAddress ||
                            ""
                    });
                    if (previous) {
                        socketsByUserId.delete(authenticatedUserId);
                        const previousRoom = roomsById.get(previous.roomId);
                        previousRoom?.sockets.delete(
                            authenticatedUserId
                        );
                        if (previous.roomId !== ticketRoomId) {
                            previousRoom?.disconnectedPlayers.delete(
                                authenticatedUserId
                            );
                            if (previousRoom)
                                syncMatchPlayers(previousRoom);
                            previousRoom?.gameRoom.removePlayer(
                                authenticatedUserId
                            );
                        }
                        if (previousRoom &&
                            previous.roomId !== ticketRoomId) {
                            closeRoomWhenEmpty(previousRoom, Date.now());
                            broadcastState(
                                previousRoom,
                                previousRoom.gameRoom.snapshot()
                            );
                        }
                        previous.socket.close(
                            4004,
                            "This account connected elsewhere."
                        );
                        if (previous.roomId !== ticketRoomId) {
                            apiRequest(
                                `/api/server/rooms/${encodeURIComponent(previous.roomId)}/leave`,
                                {
                                    serverId: config.serverId,
                                    userId: authenticatedUserId
                                }
                            ).catch(error => {
                                console.error(
                                    "Could not release replaced room member:",
                                    error.message
                                );
                            });
                        }
                    }
                    roomRuntime.disconnectedPlayers.delete(authenticatedUserId);
                    roomRuntime.gameRoom.setPlayerConnected(
                        authenticatedUserId,
                        true
                    );
                    roomRuntime.hadPlayers = true;
                    roomRuntime.emptySince = 0;
                    userId = authenticatedUserId;
                    roomId = ticketRoomId;
                    roomRuntime.sockets.set(userId, socket);
                    socketsByUserId.set(userId, { socket, roomId });
                    sendJson(socket, {
                        type: "authenticated",
                        roomId,
                        userId,
                        playerName: ticket.playerName,
                        team: authenticatedTeam,
                        snapshot: roomRuntime.gameRoom.snapshot()
                    });
                    await startRoomIfReady(roomRuntime);
                    broadcastState(
                        roomRuntime,
                        roomRuntime.gameRoom.snapshot()
                    );
                } catch (error) {
                    if (socket.readyState === WebSocket.OPEN) {
                        socket.close(4003, error.message);
                    }
                }
                return;
            }

            if (message.type === "leave") {
                leavePlayer(socket, userId, roomId).catch(error => {
                    console.error(JSON.stringify({
                        event: "room_leave_failed",
                        roomId,
                        userId,
                        error: error.message,
                        serverId: config.serverId
                    }));
                    socket.close(1011, "Could not leave room.");
                });
                return;
            }

            const roomRuntime = roomsById.get(roomId);
            if (!roomRuntime || message.type !== "input" ||
                !roomRuntime.gameRoom.setInput(userId, message)) {
                socket.close(4002, "Invalid game input.");
            }
        });
        socket.on("close", () => {
            clearTimeout(authenticationTimer);
            disconnectPlayer(socket, userId);
        });
        socket.on("error", error => {
            console.warn("Game WebSocket error:", error.message);
        });
    }

    app.on("upgrade", upgrade);
    webSockets.on("connection", handleConnection);

    const tickTimer = setInterval(() => {
        const now = Date.now();
        for (const roomRuntime of roomsById.values()) {
            syncMatchPlayers(roomRuntime);
            expireDisconnectedPlayers(roomRuntime, now);
            const state = roomRuntime.gameRoom.tick(
                TICK_RATE_MS / 1000,
                now
            );
            syncMatchPlayers(roomRuntime);
            broadcastState(roomRuntime, state);
            finalizeMatchSafely(roomRuntime);
            closeRoomWhenEmpty(roomRuntime, now);
        }
    }, TICK_RATE_MS);
    const assignmentTimer = setInterval(() => {
        pollAssignment().catch(error => {
            console.error("Could not poll room assignment:", error.message);
        });
    }, ASSIGNMENT_POLL_MS);
    const heartbeatTimer = setInterval(() => {
        if (heartbeatPromise) {
            return;
        }
        const heartbeats = [
            apiRequest("/api/server/heartbeat", { id: config.serverId })
                .catch(error => {
                    console.error("Dedicated-server heartbeat failed:", error.message);
                })
        ];
        for (const roomRuntime of roomsById.values()) {
            if (roomRuntime.gameRoom.players.size === 0)
                continue;
            heartbeats.push(
                apiRequest(
                    `/api/server/rooms/${encodeURIComponent(roomRuntime.id)}/members/heartbeat`,
                    {
                        serverId: config.serverId,
                        userIds: [...roomRuntime.sockets.keys()]
                    }
                ).catch(error => {
                    console.error(
                        `Room ${roomRuntime.id} member heartbeat failed:`,
                        error.message
                    );
                })
            );
        }
        heartbeatPromise = Promise.all(heartbeats).finally(() => {
            heartbeatPromise = null;
        });
    }, HEARTBEAT_MS);

    return {
        server: app,
        async start() {
            await register();
            await pollAssignment();
            await new Promise((resolve, reject) => {
                app.once("error", reject);
                app.listen(config.port, "0.0.0.0", resolve);
            });
            const address = app.address();
            const listeningPort = address && typeof address === "object"
                ? address.port
                : config.port;
            console.log(
                `Dedicated WebSocket server ${config.serverId} listening ` +
                `on port ${listeningPort}, advertising ${config.publicWsUrl}`
            );
        },
        async stop() {
            stopping = true;
            clearInterval(tickTimer);
            clearInterval(assignmentTimer);
            clearInterval(heartbeatTimer);
            for (const connection of socketsByUserId.values()) {
                connection.socket.close(
                    1001,
                    "Dedicated server shutting down."
                );
            }
            await new Promise(resolve => {
                webSockets.close(() => app.close(resolve));
            });
        }
    };
}

async function main() {
    const hasTlsCert = Boolean(process.env.TLS_CERT_FILE);
    const hasTlsKey = Boolean(process.env.TLS_KEY_FILE);
    if (hasTlsCert !== hasTlsKey) {
        throw new Error(
            "TLS_CERT_FILE and TLS_KEY_FILE must be configured together."
        );
    }
    const config = getConfig();
    if (hasTlsCert) {
        config.server = https.createServer({
            cert: fs.readFileSync(process.env.TLS_CERT_FILE),
            key: fs.readFileSync(process.env.TLS_KEY_FILE)
        });
    } else {
        config.server = http.createServer();
    }
    const gateway = createGateway(config);
    const shutdown = async () => {
        await gateway.stop();
        process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    try {
        await gateway.start();
    } catch (error) {
        await gateway.stop().catch(() => {});
        throw error;
    }
}

if (require.main === module) {
    main().catch(error => {
        console.error("Could not start dedicated WebSocket server:", error.message);
        process.exitCode = 1;
    });
}

module.exports = {
    getConfig,
    createGateway,
    validServerId,
    isLoopbackHost
};
