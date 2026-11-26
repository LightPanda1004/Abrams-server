"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
    Interface,
    ZeroAddress
} = require("ethers");
const {
    classifyTransfer,
    createTcoinTransferIndexer,
    receiptContainsTransfer
} = require("./tcoin-transfer-indexer");

const tokenAddress =
    "0x42520c67d12Db1548A4Cc331d860187a1582E986";
const gameAddress =
    "0x787CC49584cF3cBB268a9aba393089bD63A0b89f";
const playerAddress =
    "0x1111111111111111111111111111111111111111";
const transferInterface = new Interface([
    "event Transfer(address indexed from, address indexed to, uint256 value)"
]);

test("classifies only recognizable TankGame purchases and rewards", () => {
    assert.equal(
        classifyTransfer(
            ZeroAddress,
            playerAddress,
            { to: gameAddress, data: "0x8ee8af4f" },
            gameAddress
        ),
        "purchase"
    );
    assert.equal(
        classifyTransfer(
            ZeroAddress,
            playerAddress,
            {
                to: gameAddress,
                data: "0x" +
                    require("ethers")
                        .id("rewardDestroyEnemy(address,uint256,string,bytes32)")
                        .slice(2, 10)
            },
            gameAddress
        ),
        "reward"
    );
    assert.equal(
        classifyTransfer(
            playerAddress,
            gameAddress,
            { to: tokenAddress, data: "0xa9059cbb" },
            gameAddress
        ),
        "transfer"
    );
});

test("receipt verification requires a successful matching Transfer log", () => {
    const encoded = transferInterface.encodeEventLog(
        transferInterface.getEvent("Transfer"),
        [ZeroAddress, playerAddress, 7n]
    );
    const log = {
        transactionHash: "0x" + "cd".repeat(32),
        blockNumber: 101,
        index: 4,
        address: tokenAddress,
        topics: encoded.topics,
        data: encoded.data
    };
    const receipt = {
        hash: log.transactionHash,
        blockNumber: log.blockNumber,
        status: 1,
        logs: [{
            address: tokenAddress,
            index: log.index,
            topics: encoded.topics,
            data: encoded.data
        }]
    };

    assert.equal(receiptContainsTransfer(log, receipt, tokenAddress), true);
    assert.equal(receiptContainsTransfer(
        log,
        { ...receipt, status: 0 },
        tokenAddress
    ), false);
    assert.equal(receiptContainsTransfer(
        log,
        { ...receipt, logs: [] },
        tokenAddress
    ), false);
});

test("indexes only confirmed Transfer logs and persists coverage", async () => {
    const encoded = transferInterface.encodeEventLog(
        transferInterface.getEvent("Transfer"),
        [ZeroAddress, playerAddress, 1_000_000_000_000_000_000n]
    );
    const log = {
        address: tokenAddress,
        topics: encoded.topics,
        data: encoded.data,
        transactionHash: "0x" + "ab".repeat(32),
        blockNumber: 95,
        index: 3
    };
    const inserted = [];
    let indexedState = null;
    const pool = {
        async query(sql, values) {
            if (sql.includes("SELECT coverage_start_block")) {
                return {
                    rows: indexedState ? [{
                        coverage_start_block:
                            indexedState.coverageStartBlock,
                        last_scanned_block: indexedState.lastScannedBlock
                    }] : []
                };
            }
            if (sql.includes("INSERT INTO tcoin_transfer_index_state")) {
                indexedState = {
                    coverageStartBlock: values[2],
                    lastScannedBlock: values[3]
                };
                return { rows: [] };
            }
            if (sql.includes("INSERT INTO tcoin_transfer_events")) {
                inserted.push(values);
                return { rows: [] };
            }
            if (sql.includes("UPDATE tcoin_transfer_index_state")) {
                indexedState.lastScannedBlock = values[0];
                indexedState.latestFinalizedBlock = values[1];
                return { rows: [] };
            }
            throw new Error(`Unexpected SQL in indexer test: ${sql}`);
        }
    };
    const provider = {
        async getBlockNumber() {
            return 110;
        },
        async getLogs(filter) {
            assert.equal(filter.address, tokenAddress);
            return filter.fromBlock <= log.blockNumber &&
                filter.toBlock >= log.blockNumber
                ? [log]
                : [];
        },
        async getTransaction() {
            return { to: gameAddress, data: "0x8ee8af4f" };
        },
        async getTransactionReceipt() {
            return {
                hash: log.transactionHash,
                blockNumber: log.blockNumber,
                status: 1,
                logs: [{
                    address: tokenAddress,
                    index: log.index,
                    topics: log.topics,
                    data: log.data
                }]
            };
        },
        async getBlock(blockNumber) {
            assert.equal(blockNumber, 95);
            return { timestamp: 1_700_000_000 };
        }
    };
    const indexer = createTcoinTransferIndexer({
        pool,
        env: {
            TANK_COIN_CONTRACT_ADDRESS: tokenAddress,
            TANK_GAME_CONTRACT_ADDRESS: gameAddress,
            TCOIN_INDEX_START_BLOCK: "90",
            TCOIN_INDEX_CONFIRMATIONS: "12"
        },
        providerFactory: async () => provider,
        logger: { error() {} }
    });

    const result = await indexer.syncOnce();

    assert.deepEqual(result, {
        coverageStartBlock: 90,
        indexedThroughBlock: 98,
        latestFinalizedBlock: 98,
        batches: 1
    });
    assert.equal(inserted.length, 1);
    assert.equal(inserted[0][3], 3);
    assert.equal(inserted[0][4], 95);
    assert.equal(inserted[0][8], "1000000000000000000");
    assert.equal(inserted[0][9], "purchase");
    assert.equal(indexedState.lastScannedBlock, 98);
});
