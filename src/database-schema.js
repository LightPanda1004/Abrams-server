"use strict";

const { ROOM_CAPACITY } = require("./constants");

module.exports = `
CREATE TABLE IF NOT EXISTS users (
    id BIGSERIAL PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    wallet_address TEXT,
    experience BIGINT NOT NULL DEFAULT 0 CHECK (experience >= 0),
    battles_played BIGINT NOT NULL DEFAULT 0 CHECK (battles_played >= 0),
    victories BIGINT NOT NULL DEFAULT 0 CHECK (victories >= 0),
    defeats BIGINT NOT NULL DEFAULT 0 CHECK (defeats >= 0),
    tanks_destroyed BIGINT NOT NULL DEFAULT 0 CHECK (tanks_destroyed >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS wallet_address TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS experience BIGINT NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS battles_played BIGINT NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS victories BIGINT NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS defeats BIGINT NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS tanks_destroyed BIGINT NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS users_wallet_address_unique_idx
    ON users (wallet_address) WHERE wallet_address IS NOT NULL;
CREATE TABLE IF NOT EXISTS wallet_challenges (
    nonce_hash TEXT PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    wallet_address TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS game_servers (
    id TEXT PRIMARY KEY,
    host TEXT NOT NULL,
    port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
    max_players INTEGER NOT NULL CHECK (max_players BETWEEN 2 AND ${ROOM_CAPACITY}),
    ws_url TEXT,
    status TEXT NOT NULL CHECK (status IN ('ready', 'busy', 'offline')),
    current_room_id BIGINT,
    heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE game_servers ADD COLUMN IF NOT EXISTS ws_url TEXT;
CREATE TABLE IF NOT EXISTS rooms (
    id BIGSERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    owner_user_id BIGINT NOT NULL REFERENCES users(id),
    server_id TEXT NOT NULL REFERENCES game_servers(id),
    status TEXT NOT NULL CHECK (status IN ('waiting', 'playing', 'complete')),
    max_players INTEGER NOT NULL CHECK (max_players BETWEEN 2 AND ${ROOM_CAPACITY}),
    closed_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS closed_reason TEXT;
CREATE TABLE IF NOT EXISTS battle_maps (
    map_id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    active BOOLEAN NOT NULL DEFAULT TRUE
);
INSERT INTO battle_maps (map_id, display_name)
VALUES ('online_arena', 'Online Arena')
ON CONFLICT (map_id) DO NOTHING;
CREATE TABLE IF NOT EXISTS vehicle_catalog (
    vehicle_id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    vehicle_class TEXT NOT NULL,
    available BOOLEAN NOT NULL DEFAULT TRUE
);
INSERT INTO vehicle_catalog (vehicle_id, display_name, vehicle_class)
VALUES ('standard_tank', 'Standard Tank', 'Main Battle Tank')
ON CONFLICT (vehicle_id) DO NOTHING;
CREATE TABLE IF NOT EXISTS equipment_catalog (
    equipment_id INTEGER PRIMARY KEY CHECK (equipment_id BETWEEN 1 AND 5),
    display_name TEXT NOT NULL,
    equipment_type SMALLINT NOT NULL CHECK (equipment_type BETWEEN 1 AND 3),
    bonus_attack SMALLINT NOT NULL,
    bonus_defense SMALLINT NOT NULL,
    bonus_hp SMALLINT NOT NULL,
    bonus_speed SMALLINT NOT NULL,
    price_wei NUMERIC(78, 0) NOT NULL CHECK (price_wei > 0),
    active BOOLEAN NOT NULL DEFAULT TRUE
);
INSERT INTO equipment_catalog
    (equipment_id, display_name, equipment_type, bonus_attack,
     bonus_defense, bonus_hp, bonus_speed, price_wei)
VALUES
    (1, 'Basic Cannon', 1, 15, 0, 0, 0, 100000000000000000000),
    (2, 'Steel Armor', 2, 0, 12, 30, 0, 120000000000000000000),
    (3, 'Turbo Engine', 3, 0, 0, 0, 10, 90000000000000000000),
    (4, 'Heavy Cannon', 1, 35, 0, 0, -5, 300000000000000000000),
    (5, 'Reactive Armor', 2, 0, 25, 50, -3, 350000000000000000000)
ON CONFLICT (equipment_id) DO NOTHING;
UPDATE game_servers SET max_players = ${ROOM_CAPACITY}
    WHERE max_players > ${ROOM_CAPACITY};
ALTER TABLE game_servers DROP CONSTRAINT IF EXISTS game_servers_max_players_check;
ALTER TABLE game_servers ADD CONSTRAINT game_servers_max_players_check
    CHECK (max_players BETWEEN 2 AND ${ROOM_CAPACITY});
UPDATE rooms SET max_players = ${ROOM_CAPACITY}
    WHERE max_players > ${ROOM_CAPACITY};
ALTER TABLE rooms DROP CONSTRAINT IF EXISTS rooms_max_players_check;
ALTER TABLE rooms ADD CONSTRAINT rooms_max_players_check
    CHECK (max_players BETWEEN 2 AND ${ROOM_CAPACITY});
CREATE TABLE IF NOT EXISTS room_members (
    room_id BIGINT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    user_id BIGINT NOT NULL REFERENCES users(id),
    team SMALLINT NOT NULL CHECK (team IN (1, 2)),
    player_name TEXT NOT NULL,
    joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    connected BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (room_id, user_id)
);
ALTER TABLE room_members
    ADD COLUMN IF NOT EXISTS connected BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS join_tickets (
    ticket_hash TEXT PRIMARY KEY,
    room_id BIGINT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    user_id BIGINT NOT NULL REFERENCES users(id),
    team SMALLINT NOT NULL CHECK (team IN (1, 2)),
    player_name TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS match_results (
    room_id BIGINT PRIMARY KEY REFERENCES rooms(id),
    server_id TEXT NOT NULL REFERENCES game_servers(id),
    map_id TEXT REFERENCES battle_maps(map_id),
    winning_team SMALLINT NOT NULL CHECK (winning_team IN (1, 2)),
    completed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS player_match_results (
    room_id BIGINT NOT NULL REFERENCES match_results(room_id) ON DELETE CASCADE,
    user_id BIGINT NOT NULL REFERENCES users(id),
    team SMALLINT NOT NULL CHECK (team IN (1, 2)),
    kills INTEGER NOT NULL CHECK (kills BETWEEN 0 AND 100),
    deaths INTEGER CHECK (deaths BETWEEN 0 AND 100),
    vehicle_id TEXT REFERENCES vehicle_catalog(vehicle_id),
    reward_amount_wei NUMERIC(78, 0) NOT NULL DEFAULT 0
        CHECK (reward_amount_wei >= 0),
    reward_status TEXT NOT NULL DEFAULT 'unknown'
        CHECK (reward_status IN (
            'unknown', 'not_eligible', 'pending', 'confirmed'
        )),
    reward_transaction_hash TEXT,
    victory BOOLEAN NOT NULL,
    PRIMARY KEY (room_id, user_id)
);
ALTER TABLE match_results
    ADD COLUMN IF NOT EXISTS map_id TEXT REFERENCES battle_maps(map_id);
ALTER TABLE player_match_results
    ADD COLUMN IF NOT EXISTS deaths INTEGER;
ALTER TABLE player_match_results
    ADD COLUMN IF NOT EXISTS vehicle_id TEXT
    REFERENCES vehicle_catalog(vehicle_id);
ALTER TABLE player_match_results
    ADD COLUMN IF NOT EXISTS reward_amount_wei NUMERIC(78, 0) NOT NULL DEFAULT 0;
ALTER TABLE player_match_results
    ADD COLUMN IF NOT EXISTS reward_status TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE player_match_results
    ADD COLUMN IF NOT EXISTS reward_transaction_hash TEXT;
CREATE INDEX IF NOT EXISTS rooms_status_created_idx
    ON rooms (status, created_at);
CREATE INDEX IF NOT EXISTS join_tickets_room_idx
    ON join_tickets (room_id, expires_at);
CREATE INDEX IF NOT EXISTS player_match_results_user_room_idx
    ON player_match_results (user_id, room_id DESC);
`;
