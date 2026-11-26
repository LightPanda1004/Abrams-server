"use strict";

const {
    Interface,
    ZeroAddress,
    getAddress,
    id
} = require("ethers");
const { createSepoliaProvider } = require("./blockchain-rpc");

const TRANSFER_ABI = [
    "event Transfer(address indexed from, address indexed to, uint256 value)"
];
const transferInterface = new Interface(TRANSFER_ABI);
const transferTopic = transferInterface.getEvent("Transfer").topicHash;
const purchaseSelector = "0x8ee8af4f";
const legacyPurchaseSelector = "0x6426a642";
const rewardSelector = id(
    "rewardDestroyEnemy(address,uint256,string,bytes32)"
).slice(0, 10);
const DEFAULT_TOKEN_ADDRESS =
    "0x42520c67d12Db1548A4Cc331d860187a1582E986";
const DEFAULT_GAME_ADDRESS =
    "0x787CC49584cF3cBB268a9aba393089bD63A0b89f";
const CHAIN_ID = 11155111;
const DEFAULT_BATCH_SIZE = 500;
const DEFAULT_CONFIRMATIONS = 12;
const DEFAULT_MAX_BATCHES_PER_SYNC = 20;

function envInteger(env, name, fallback, minimum, maximum) {
    const raw = env[name];
    if (raw === undefined || raw === "") {
        return fallback;
    }
    if (!/^\d+$/.test(raw)) {
        throw new Error(`${name} must be a non-negative integer.`);
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
        throw new Error(`${name} is outside the supported range.`);
    }
    return value;
}

function classifyTransfer(fromAddress, toAddress, transaction, gameAddress) {
    if (fromAddress !== ZeroAddress) {
        return toAddress === ZeroAddress ? "burn" : "transfer";
    }
    const recipient = transaction && transaction.to
        ? transaction.to.toLowerCase()
        : "";
    const method = transaction && transaction.data
        ? transaction.data.slice(0, 10).toLowerCase()
        : "";
    if (recipient === gameAddress.toLowerCase() &&
        (method === purchaseSelector ||
            method === legacyPurchaseSelector)) {
        return "purchase";
    }
    if (recipient === gameAddress.toLowerCase() &&
        method === rewardSelector.toLowerCase()) {
        return "reward";
    }
    return "mint";
}

function receiptContainsTransfer(log, receipt, tokenAddress) {
    if (!receipt ||
        Number(receipt.status) !== 1 ||
        receipt.blockNumber !== log.blockNumber ||
        typeof receipt.hash !== "string" ||
        receipt.hash.toLowerCase() !==
            log.transactionHash.toLowerCase() ||
        !Array.isArray(receipt.logs)) {
        return false;
    }
    return receipt.logs.some(receiptLog =>
        receiptLog &&
        typeof receiptLog.address === "string" &&
        typeof receiptLog.data === "string" &&
        Array.isArray(receiptLog.topics) &&
        receiptLog.address.toLowerCase() === tokenAddress.toLowerCase() &&
        receiptLog.index === log.index &&
        receiptLog.data.toLowerCase() === log.data.toLowerCase() &&
        receiptLog.topics.length === log.topics.length &&
        receiptLog.topics.every((topic, index) =>
            topic.toLowerCase() === log.topics[index].toLowerCase()
        )
    );
}

function createTcoinTransferIndexer({
    pool,
    env = process.env,
    providerFactory = () => createSepoliaProvider({ env }),
    logger = console
}) {
    if (!pool || typeof pool.query !== "function") {
        throw new Error("A PostgreSQL pool is required.");
    }

    const tokenAddress = getAddress(
        env.TANK_COIN_CONTRACT_ADDRESS || DEFAULT_TOKEN_ADDRESS
    );
    const gameAddress = getAddress(
        env.TANK_GAME_CONTRACT_ADDRESS || DEFAULT_GAME_ADDRESS
    );
    const startBlock = envInteger(
        env,
        "TCOIN_INDEX_START_BLOCK",
        0,
        0,
        Number.MAX_SAFE_INTEGER
    );
    const batchSize = envInteger(
        env,
        "TCOIN_INDEX_BATCH_SIZE",
        DEFAULT_BATCH_SIZE,
        1,
        5000
    );
    const confirmations = envInteger(
        env,
        "TCOIN_INDEX_CONFIRMATIONS",
        DEFAULT_CONFIRMATIONS,
        0,
        1000
    );
    const maxBatchesPerSync = envInteger(
        env,
        "TCOIN_INDEX_MAX_BATCHES_PER_SYNC",
        DEFAULT_MAX_BATCHES_PER_SYNC,
        1,
        100
    );
    const intervalMs = envInteger(
        env,
        "TCOIN_INDEX_INTERVAL_MS",
        30_000,
        1000,
        3_600_000
    );

    let providerPromise;
    let timer;
    let syncing = false;

    async function getProvider() {
        if (!providerPromise) {
            providerPromise = Promise.resolve()
                .then(() => providerFactory())
                .catch(error => {
                    providerPromise = null;
                    throw error;
                });
        }
        return providerPromise;
    }

    async function syncOnce() {
        if (syncing) {
            return { skipped: true };
        }
        syncing = true;
        try {
            const provider = await getProvider();
            const latestBlock = await provider.getBlockNumber();
            const latestFinalizedBlock = Math.max(
                0,
                latestBlock - confirmations
            );
            const stateResult = await pool.query(
                `SELECT coverage_start_block, last_scanned_block
                 FROM tcoin_transfer_index_state
                 WHERE chain_id = $1 AND token_address = $2`,
                [CHAIN_ID, tokenAddress.toLowerCase()]
            );
            let cursor = stateResult.rows.length > 0
                ? Number(stateResult.rows[0].last_scanned_block)
                : startBlock - 1;
            const coverageStart = stateResult.rows.length > 0
                ? Number(stateResult.rows[0].coverage_start_block)
                : startBlock;

            await pool.query(
                `INSERT INTO tcoin_transfer_index_state
                    (chain_id, token_address, coverage_start_block,
                     last_scanned_block, latest_finalized_block)
                 VALUES ($1, $2, $3, $4, $5)
                 ON CONFLICT (chain_id, token_address) DO NOTHING`,
                [
                    CHAIN_ID,
                    tokenAddress.toLowerCase(),
                    coverageStart,
                    cursor,
                    latestFinalizedBlock
                ]
            );

            const blockTimestamps = new Map();
            const transactionTypes = new Map();
            const verifiedTransactions = new Map();
            let batches = 0;
            while (cursor < latestFinalizedBlock &&
                batches < maxBatchesPerSync) {
                const fromBlock = cursor + 1;
                const toBlock = Math.min(
                    latestFinalizedBlock,
                    fromBlock + batchSize - 1
                );
                const logs = await provider.getLogs({
                    address: tokenAddress,
                    fromBlock,
                    toBlock,
                    topics: [transferTopic]
                });

                for (const log of logs) {
                    if (!log ||
                        typeof log.address !== "string" ||
                        log.address.toLowerCase() !==
                            tokenAddress.toLowerCase() ||
                        !Array.isArray(log.topics) ||
                        log.topics[0]?.toLowerCase() !==
                            transferTopic.toLowerCase() ||
                        !Number.isSafeInteger(log.blockNumber) ||
                        !Number.isSafeInteger(log.index)) {
                        throw new Error(
                            "Sepolia returned a malformed or mismatched TCOIN Transfer log."
                        );
                    }
                    const parsed = transferInterface.parseLog({
                        topics: log.topics,
                        data: log.data
                    });
                    if (!parsed) {
                        throw new Error(
                            `Could not decode TCOIN Transfer log ${log.transactionHash}:${log.index}.`
                        );
                    }

                    const fromAddress = getAddress(parsed.args.from);
                    const toAddress = getAddress(parsed.args.to);
                    const transactionHash = log.transactionHash.toLowerCase();
                    let transactionType =
                        transactionTypes.get(transactionHash);
                    if (!transactionType) {
                        let verification =
                            verifiedTransactions.get(transactionHash);
                        if (!verification) {
                            verification = Promise.all([
                                provider.getTransaction(transactionHash),
                                provider.getTransactionReceipt(
                                    transactionHash
                                )
                            ]).then(([transaction, receipt]) => {
                                if (!transaction ||
                                    !receiptContainsTransfer(
                                        log,
                                        receipt,
                                        tokenAddress
                                    )) {
                                    throw new Error(
                                        `Sepolia transaction ${transactionHash} has no successful receipt containing the indexed TCOIN Transfer log.`
                                    );
                                }
                                return transaction;
                            });
                            verifiedTransactions.set(
                                transactionHash,
                                verification
                            );
                        }
                        const transaction = await verification;
                        transactionType = classifyTransfer(
                            fromAddress,
                            toAddress,
                            transaction,
                            gameAddress
                        );
                        transactionTypes.set(
                            transactionHash,
                            transactionType
                        );
                    }

                    let timestamp = blockTimestamps.get(log.blockNumber);
                    if (!timestamp) {
                        const block = await provider.getBlock(log.blockNumber);
                        if (!block || !Number.isSafeInteger(block.timestamp)) {
                            throw new Error(
                                `Sepolia returned no timestamp for block ${log.blockNumber}.`
                            );
                        }
                        timestamp = new Date(block.timestamp * 1000);
                        blockTimestamps.set(log.blockNumber, timestamp);
                    }

                    await pool.query(
                        `INSERT INTO tcoin_transfer_events
                            (chain_id, token_address, transaction_hash,
                             log_index, block_number, block_timestamp,
                             from_address, to_address, amount,
                             transaction_type)
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
                         ON CONFLICT
                            (chain_id, token_address, transaction_hash,
                             log_index)
                         DO NOTHING`,
                        [
                            CHAIN_ID,
                            tokenAddress.toLowerCase(),
                            transactionHash,
                            log.index,
                            log.blockNumber,
                            timestamp,
                            fromAddress.toLowerCase(),
                            toAddress.toLowerCase(),
                            parsed.args.value.toString(),
                            transactionType
                        ]
                    );
                }

                await pool.query(
                    `UPDATE tcoin_transfer_index_state
                     SET last_scanned_block = $1,
                         latest_finalized_block = $2,
                         updated_at = NOW()
                     WHERE chain_id = $3 AND token_address = $4`,
                    [
                        toBlock,
                        latestFinalizedBlock,
                        CHAIN_ID,
                        tokenAddress.toLowerCase()
                    ]
                );
                cursor = toBlock;
                batches++;
            }

            if (cursor >= latestFinalizedBlock) {
                await pool.query(
                    `UPDATE tcoin_transfer_index_state
                     SET latest_finalized_block = $1, updated_at = NOW()
                     WHERE chain_id = $2 AND token_address = $3`,
                    [
                        latestFinalizedBlock,
                        CHAIN_ID,
                        tokenAddress.toLowerCase()
                    ]
                );
            }

            return {
                coverageStartBlock: coverageStart,
                indexedThroughBlock: cursor,
                latestFinalizedBlock,
                batches
            };
        } finally {
            syncing = false;
        }
    }

    function start() {
        if (timer) {
            return;
        }
        const run = () => {
            syncOnce().catch(error => {
                logger.error(
                    "TCOIN transfer indexer sync failed:",
                    error.message
                );
            });
        };
        run();
        timer = setInterval(run, intervalMs);
        if (typeof timer.unref === "function") {
            timer.unref();
        }
    }

    function stop() {
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
    }

    return { start, stop, syncOnce };
}

module.exports = {
    CHAIN_ID,
    classifyTransfer,
    createTcoinTransferIndexer,
    receiptContainsTransfer
};
