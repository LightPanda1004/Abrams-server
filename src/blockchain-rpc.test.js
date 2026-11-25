"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
    createSepoliaProvider,
    getSepoliaRpcUrls
} = require("./blockchain-rpc");

test("Sepolia RPC URLs include unique configured fallbacks", () => {
    assert.deepEqual(
        getSepoliaRpcUrls({
            BLOCKCHAIN_RPC_URL: "https://rpc.example",
            BLOCKCHAIN_RPC_FALLBACK_URLS:
                "https://backup.example, https://rpc.example"
        }),
        ["https://rpc.example", "https://backup.example"]
    );
});

test("server template defaults to its primary Sepolia RPC only", () => {
    const example = fs.readFileSync(
        path.join(__dirname, "..", ".env.example"),
        "utf8"
    );
    const rpcSettings = Object.fromEntries(
        example.split(/\r?\n/)
            .filter(line => /^BLOCKCHAIN_RPC_(URL|FALLBACK_URLS)=/.test(line))
            .map(line => {
                const separator = line.indexOf("=");
                return [
                    line.slice(0, separator),
                    line.slice(separator + 1)
                ];
            })
    );

    assert.deepEqual(rpcSettings, {
        BLOCKCHAIN_RPC_URL:
            "https://ethereum-sepolia-rpc.publicnode.com"
    });
    assert.deepEqual(getSepoliaRpcUrls(rpcSettings), [
        "https://ethereum-sepolia-rpc.publicnode.com"
    ]);
});

test("Sepolia provider skips unavailable and wrong-chain endpoints", async () => {
    const endpoints = [];
    const provider = await createSepoliaProvider({
        env: {
            BLOCKCHAIN_RPC_URL: "https://wrong-chain.example",
            BLOCKCHAIN_RPC_FALLBACK_URLS:
                "https://unavailable.example,https://sepolia.example"
        },
        createProvider(url) {
            endpoints.push(url);
            return {
                async getNetwork() {
                    if (url.includes("unavailable")) {
                        throw new Error("offline");
                    }
                    return {
                        chainId: url.includes("sepolia") ? 11155111n : 1n
                    };
                }
            };
        }
    });

    assert.deepEqual(endpoints, [
        "https://wrong-chain.example",
        "https://unavailable.example",
        "https://sepolia.example"
    ]);
    assert.equal(typeof provider.getNetwork, "function");
});

test("primary RPC configuration fails closed when it does not return Sepolia", async () => {
    const attemptedEndpoints = [];
    await assert.rejects(
        createSepoliaProvider({
            env: { BLOCKCHAIN_RPC_URL: "https://mainnet.example" },
            createProvider(url) {
                attemptedEndpoints.push(url);
                return {
                    async getNetwork() {
                        return { chainId: 1n };
                    }
                };
            }
        }),
        {
            status: 503,
            message: /chain ID 11155111/
        }
    );
    assert.deepEqual(attemptedEndpoints, ["https://mainnet.example"]);
});
