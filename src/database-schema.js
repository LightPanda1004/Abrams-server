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
    winning_team SMALLINT NOT NULL CHECK (winning_team IN (1, 2)),
    completed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS player_match_results (
    room_id BIGINT NOT NULL REFERENCES match_results(room_id) ON DELETE CASCADE,
    user_id BIGINT NOT NULL REFERENCES users(id),
    team SMALLINT NOT NULL CHECK (team IN (1, 2)),
    kills INTEGER NOT NULL CHECK (kills BETWEEN 0 AND 100),
    victory BOOLEAN NOT NULL,
    PRIMARY KEY (room_id, user_id)
);
CREATE TABLE IF NOT EXISTS tcoin_transfer_index_state (
    chain_id INTEGER NOT NULL CHECK (chain_id = 11155111),
    token_address TEXT NOT NULL,
    coverage_start_block BIGINT NOT NULL CHECK (coverage_start_block >= 0),
    last_scanned_block BIGINT NOT NULL CHECK (last_scanned_block >= -1),
    latest_finalized_block BIGINT NOT NULL CHECK (latest_finalized_block >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (chain_id, token_address)
);
CREATE TABLE IF NOT EXISTS tcoin_transfer_events (
    chain_id INTEGER NOT NULL CHECK (chain_id = 11155111),
    token_address TEXT NOT NULL,
    transaction_hash TEXT NOT NULL,
    log_index INTEGER NOT NULL CHECK (log_index >= 0),
    block_number BIGINT NOT NULL CHECK (block_number >= 0),
    block_timestamp TIMESTAMPTZ NOT NULL,
    from_address TEXT NOT NULL,
    to_address TEXT NOT NULL,
    amount NUMERIC(78, 0) NOT NULL CHECK (amount >= 0),
    transaction_type TEXT NOT NULL CHECK (
        transaction_type IN ('purchase', 'reward', 'transfer', 'mint', 'burn')
    ),
    PRIMARY KEY (
        chain_id,
        token_address,
        transaction_hash,
        log_index
    )
);
CREATE INDEX IF NOT EXISTS tcoin_transfer_recipient_history_idx
    ON tcoin_transfer_events
        (chain_id, token_address, to_address, block_number DESC, log_index DESC);
CREATE INDEX IF NOT EXISTS tcoin_transfer_sender_history_idx
    ON tcoin_transfer_events
        (chain_id, token_address, from_address, block_number DESC, log_index DESC);
CREATE INDEX IF NOT EXISTS rooms_status_created_idx
    ON rooms (status, created_at);
CREATE INDEX IF NOT EXISTS join_tickets_room_idx
    ON join_tickets (room_id, expires_at);
`;
