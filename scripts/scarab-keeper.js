"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ethers } = require("ethers");
const { acquireLock } = require("./smart-settlement-keeper");

const VAULT_ABI = [
  "function coin() view returns (address)",
  "function pools() view returns (uint256,uint256,uint256,uint256,uint256,uint256,uint256)",
  "function readiness() view returns (bool,bool,uint256,uint256)",
  "function halted() view returns (bool)",
  "function roll() returns (uint8,uint256,uint256)",
  "event Push(uint8 indexed kind,uint256 bnb,uint256 coins)",
  "event Slip(uint8 indexed kind,uint256 bnb,uint256 coins)",
  "event Skipped(uint8 kind)",
  "event Retired(uint256 dungToBurn,uint256 coinsBurned)",
  "event Reward(address indexed caller,uint256 amount)",
];
const TOKEN_ABI = [
  "function buyTaxRate() view returns (uint16)",
  "function sellTaxRate() view returns (uint16)",
];
const FALLBACK_CALLER = "0x1111111111111111111111111111111111111111";
const MAX_GAS_LIMIT = 10_000_000n;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

function positiveInteger(value, name, min, max) {
  if (!/^\d+$/.test(value || "")) throw new Error(`${name} must be an integer`);
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${name} must be between ${min} and ${max}`);
  return n;
}

function amount(value, name, unit, allowZero = false) {
  if (!/^\d+(\.\d+)?$/.test(value || "")) throw new Error(`${name} must be a decimal amount`);
  let result;
  try { result = ethers.parseUnits(value, unit); } catch { throw new Error(`${name} has invalid precision`); }
  if (result < 0n || (!allowZero && result === 0n)) throw new Error(`${name} must be positive`);
  return result;
}

function readConfig(env) {
  const network = (env.SCARAB_KEEPER_NETWORK || "testnet").toLowerCase();
  if (!["testnet", "mainnet"].includes(network)) throw new Error("SCARAB_KEEPER_NETWORK must be testnet or mainnet");
  if (env.SCARAB_KEEPER_EXECUTE && !["0", "1"].includes(env.SCARAB_KEEPER_EXECUTE)) throw new Error("SCARAB_KEEPER_EXECUTE must be 0 or 1");
  const execute = env.SCARAB_KEEPER_EXECUTE === "1";
  const vault = (env.SCARAB_KEEPER_VAULT || "").trim();
  if (!ethers.isAddress(vault) || same(vault, ethers.ZeroAddress)) throw new Error("Set SCARAB_KEEPER_VAULT to the deployed vault address");
  const rpc = (env.SCARAB_KEEPER_RPC || (network === "mainnet" ? env.RPC_URL : env.RPC_URL_TESTNET) || "").trim();
  const backupValues = [env.SCARAB_KEEPER_RPC_BACKUP, env.SCARAB_KEEPER_RPC_BACKUPS]
    .filter(Boolean).flatMap((value) => value.split(",").map((item) => item.trim()).filter(Boolean));
  const rpcs = [...new Set([rpc, ...backupValues])];
  if (rpcs.length > 5) throw new Error("At most four backup RPC URLs are supported");
  for (const value of rpcs) {
    let url;
    try { url = new URL(value); } catch { throw new Error("Set valid HTTP(S) RPC URLs"); }
    if (!["http:", "https:"].includes(url.protocol)) throw new Error("RPC URLs must use HTTP(S)");
  }
  const key = (env.SCARAB_KEEPER_PRIVATE_KEY || "").trim();
  if (execute && !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("Live execution requires SCARAB_KEEPER_PRIVATE_KEY with 0x prefix");
  if (execute && network === "mainnet" && env.SCARAB_KEEPER_ALLOW_MAINNET !== "1") {
    throw new Error("Live mainnet execution also requires SCARAB_KEEPER_ALLOW_MAINNET=1");
  }
  let caller = (env.SCARAB_KEEPER_ADDRESS || "").trim() || FALLBACK_CALLER;
  if (key) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("SCARAB_KEEPER_PRIVATE_KEY has invalid format");
    caller = new ethers.Wallet(key).address;
  }
  if (!ethers.isAddress(caller) || same(caller, ethers.ZeroAddress)) throw new Error("SCARAB_KEEPER_ADDRESS is invalid");
  const intervalSeconds = positiveInteger(env.SCARAB_KEEPER_INTERVAL_SECONDS || "60", "SCARAB_KEEPER_INTERVAL_SECONDS", 2, 86400);
  return {
    network, chainId: network === "mainnet" ? 56n : 97n, vault: ethers.getAddress(vault),
    rpc, rpcs, execute, key, caller: ethers.getAddress(caller), intervalSeconds,
    rpcRetrySeconds: positiveInteger(env.SCARAB_KEEPER_RPC_RETRY_SECONDS || "15", "SCARAB_KEEPER_RPC_RETRY_SECONDS", 5, 3600),
    maxBlockAge: positiveInteger(env.SCARAB_KEEPER_MAX_BLOCK_AGE_SECONDS || "120", "SCARAB_KEEPER_MAX_BLOCK_AGE_SECONDS", 10, 3600),
    confirmations: positiveInteger(env.SCARAB_KEEPER_CONFIRMATIONS || "3", "SCARAB_KEEPER_CONFIRMATIONS", 1, 100),
    ...(execute ? {
      maxDailyTxs: positiveInteger(env.SCARAB_KEEPER_MAX_DAILY_TXS, "SCARAB_KEEPER_MAX_DAILY_TXS", 1, 1000000),
      maxDailyGas: amount(env.SCARAB_KEEPER_MAX_DAILY_GAS_BNB, "SCARAB_KEEPER_MAX_DAILY_GAS_BNB", 18),
      maxGasPrice: amount(env.SCARAB_KEEPER_MAX_GAS_GWEI, "SCARAB_KEEPER_MAX_GAS_GWEI", "gwei"),
      minBalance: amount(env.SCARAB_KEEPER_MIN_WALLET_BNB, "SCARAB_KEEPER_MIN_WALLET_BNB", 18, true),
      minPool: amount(env.SCARAB_KEEPER_MIN_TRADING_POOL_BNB, "SCARAB_KEEPER_MIN_TRADING_POOL_BNB", 18, true),
    } : {}),
  };
}

function safeError(error) {
  return String(error?.shortMessage || error?.message || "unknown")
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[RPC URL hidden]")
    .replace(/0x[0-9a-fA-F]{64,}/g, "[hex hidden]");
}

function log(message, fields = {}) {
  console.log(JSON.stringify({ time: new Date().toISOString(), message, ...fields }));
}

function rpcError(message) {
  const error = new Error(message);
  error.code = "SCARAB_RPC_UNAVAILABLE";
  return error;
}

function isRpcError(error) {
  if (error?.code === "CALL_EXCEPTION" &&
      ((typeof error.data === "string" && error.data !== "0x") ||
       /execution reverted/i.test(`${error.shortMessage || ""} ${error.message || ""}`))) return false;
  const seen = new Set();
  const queue = [error];
  let messages = "";
  while (queue.length) {
    const item = queue.pop();
    if (!item || typeof item !== "object" || seen.has(item)) continue;
    seen.add(item);
    if (["SCARAB_RPC_UNAVAILABLE", "NETWORK_ERROR", "SERVER_ERROR", "TIMEOUT",
      "ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"].includes(item.code)) return true;
    for (const value of [item.message, item.shortMessage, item.reason]) {
      if (typeof value === "string") messages += ` ${value}`;
    }
    queue.push(item.cause, item.error, item.info?.error);
  }
  return /failed to fetch|fetch failed|network error|connection (?:closed|reset|refused)|socket hang up|timed? ?out|missing trie node|header not found|rate limit|too many requests|http (?:429|502|503|504)/i.test(messages);
}

function createRpcPool(config, makeProvider = (url) => {
  const request = new ethers.FetchRequest(url);
  request.timeout = 15000;
  return new ethers.JsonRpcProvider(request, config.chainId, { staticNetwork: true });
}) {
  return { entries: config.rpcs.map((url) => makeProvider(url)), active: 0, anchor: null };
}

async function probeRpc(provider, config, anchor) {
  const rawChainId = await provider.send("eth_chainId", []);
  let chainId;
  try { chainId = BigInt(rawChainId); } catch { throw rpcError("RPC returned an invalid chain ID"); }
  if (chainId !== config.chainId) throw rpcError("RPC chain ID does not match configuration");
  const head = await provider.getBlock("latest");
  if (!head?.hash || !Number.isSafeInteger(head.number) || !Number.isSafeInteger(head.timestamp) ||
      Math.abs(Math.floor(Date.now() / 1000) - head.timestamp) > config.maxBlockAge) {
    throw rpcError("RPC latest block is unavailable or stale");
  }
  if (anchor) {
    if (head.number < anchor.number) throw rpcError("RPC is behind the last verified block");
    const shared = head.number === anchor.number ? head : await provider.getBlock(anchor.number);
    if (!shared?.hash || !same(shared.hash, anchor.hash)) {
      throw rpcError("RPC cannot verify the last observed block");
    }
  }
  return { number: head.number, hash: head.hash };
}

async function withRpcFailover(pool, config, operation) {
  let lastError;
  const start = pool.active;
  for (let offset = 0; offset < pool.entries.length; offset++) {
    const index = (start + offset) % pool.entries.length;
    try {
      const provider = pool.entries[index];
      const anchor = await probeRpc(provider, config, pool.anchor);
      pool.anchor = anchor;
      if (pool.active !== index) {
        log("rpc_switched", { from: pool.active + 1, to: index + 1 });
        pool.active = index;
      }
      return await operation(provider);
    } catch (error) {
      if (!isRpcError(error)) throw error;
      lastError = error;
      log("rpc_unavailable", { node: index + 1, detail: safeError(error) });
    }
  }
  const error = rpcError("All configured RPC nodes are unavailable or inconsistent");
  error.cause = lastError;
  throw error;
}

async function connectWithRetry(pool, config, options, operation, pause = sleep) {
  for (;;) {
    try {
      return await withRpcFailover(pool, config, operation);
    } catch (error) {
      if (!isRpcError(error) || options.once) throw error;
      log("startup_rpc_retry", { waitSeconds: config.rpcRetrySeconds });
      await pause(config.rpcRetrySeconds * 1000);
    }
  }
}

function stateFile(chainId, caller) {
  return path.join(os.homedir(), ".scarab-keeper", `${chainId}-${caller.toLowerCase()}.json`);
}

function loadState(file, chainId, caller) {
  let state;
  try { state = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return { version: 1, chainId: String(chainId), caller, day: "", count: 0, reservedGas: "0", pending: null };
    throw new Error("Keeper state cannot be read; do not start another sender until it is checked");
  }
  if (state.version !== 1 || state.chainId !== String(chainId) || !same(state.caller, caller) ||
      !/^(?:|\d{4}-\d{2}-\d{2})$/.test(state.day) || !Number.isSafeInteger(state.count) ||
      state.count < 0 || !/^\d+$/.test(state.reservedGas) ||
      (state.pending !== null && (typeof state.pending !== "object" || typeof state.pending.raw !== "string"))) {
    throw new Error("Keeper state is invalid; manual inspection is required");
  }
  return state;
}

function saveState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(temporary, "w", 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(state)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temporary, file);
}

function rotateDay(state, day) {
  if (state.day && day < state.day) throw new Error("Chain date moved backwards; waiting for a consistent RPC");
  if (state.day !== day) {
    state.day = day;
    state.count = 0;
    state.reservedGas = "0";
  }
}

function classifySimulation(result) {
  const [kind, bnb, coins] = result;
  return Number(kind) >= 1 && Number(kind) <= 4 && bnb > 0n && coins > 0n;
}

function receiptOutcome(receipt, vault, caller) {
  if (receipt.status === 0) return { outcome: "reverted", reward: "0" };
  if (receipt.status !== 1) return { outcome: "unknown", reward: "0" };
  const iface = new ethers.Interface(VAULT_ABI);
  let outcome = "unknown";
  let reward = 0n;
  for (const entry of receipt.logs || []) {
    if (!same(entry.address, vault)) continue;
    let event;
    try { event = iface.parseLog(entry); } catch { continue; }
    if (event?.name === "Push" || event?.name === "Slip" || event?.name === "Skipped" || event?.name === "Retired") {
      const next = event.name === "Push" || event.name === "Slip" ? "trade" : event.name.toLowerCase();
      if (outcome !== "unknown") return { outcome: "ambiguous", reward: "0" };
      outcome = next;
    }
    if (event?.name === "Reward" && same(event.args.caller, caller)) reward += event.args.amount;
  }
  return { outcome, reward: ethers.formatEther(reward) };
}

async function inspect(provider, config, vault, tokenAddress) {
  const network = await provider.getNetwork();
  if (network.chainId !== config.chainId) throw new Error("RPC chain ID does not match configuration");
  const block = await provider.getBlock("latest");
  if (!block || !block.hash || Math.abs(Math.floor(Date.now() / 1000) - block.timestamp) > config.maxBlockAge) {
    throw new Error("RPC latest block is unavailable or stale");
  }
  const tag = { blockTag: block.number };
  const token = new ethers.Contract(tokenAddress, TOKEN_ABI, provider);
  const [coin, pools, readiness, halted, buyTax, sellTax] = await Promise.all([
    vault.coin(tag), vault.pools(tag), vault.readiness(tag), vault.halted(tag),
    token.buyTaxRate(tag), token.sellTaxRate(tag),
  ]);
  if (!same(coin, tokenAddress)) throw new Error("Vault token changed; review the vault before resuming");
  return { block, pools, readiness, halted, taxable: buyTax > 0n && sellTax > 0n };
}

function validatePending(state, config) {
  if (!state.pending) return null;
  const tx = ethers.Transaction.from(state.pending.raw);
  const iface = new ethers.Interface(VAULT_ABI);
  if (!tx.isSigned() || tx.chainId !== config.chainId || !same(tx.from, config.caller) ||
      !same(tx.to, config.vault) || tx.value !== 0n || tx.data !== iface.encodeFunctionData("roll") ||
      tx.type !== 0 || tx.gasLimit <= 0n || tx.gasLimit > MAX_GAS_LIMIT || !tx.gasPrice || tx.gasPrice <= 0n) {
    throw new Error("Stored pending transaction does not match the configured keeper; manual review required");
  }
  return tx;
}

async function recoverPending(provider, config, state, file) {
  const tx = validatePending(state, config);
  if (!tx) return false;
  const receipt = await provider.getTransactionReceipt(tx.hash);
  if (receipt) {
    const [block, head] = await Promise.all([provider.getBlock(receipt.blockNumber), provider.getBlockNumber()]);
    if (!block || !same(block.hash, receipt.blockHash) || head - receipt.blockNumber + 1 < config.confirmations) {
      log("pending_confirmation", { hash: tx.hash });
      return true;
    }
    const details = receiptOutcome(receipt, config.vault, config.caller);
    log("confirmed", { hash: tx.hash, ...details, gasPaidBNB: ethers.formatEther(receipt.gasUsed * receipt.gasPrice) });
    if (details.outcome === "unknown" || details.outcome === "ambiguous") {
      log("manual_review_required", { hash: tx.hash });
      return true;
    }
    const next = { ...state, pending: null };
    saveState(file, next);
    Object.assign(state, next);
    return false;
  }
  const [known, latestNonce, pendingNonce] = await Promise.all([
    provider.getTransaction(tx.hash), provider.getTransactionCount(config.caller, "latest"),
    provider.getTransactionCount(config.caller, "pending"),
  ]);
  log("pending_review", { hash: tx.hash, nonce: tx.nonce, known: !!known, latestNonce, pendingNonce });
  return true;
}

async function submitPrepared({ wallet, provider, config, vault, nonce, gasLimit, gasPrice, state, file, persist = saveState }) {
  const maxCost = gasLimit * gasPrice;
  const raw = await wallet.signTransaction({
    to: config.vault, data: vault.interface.encodeFunctionData("roll"), value: 0n,
    chainId: config.chainId, nonce, type: 0, gasLimit, gasPrice,
  });
  const next = {
    ...state,
    count: state.count + 1,
    reservedGas: (BigInt(state.reservedGas) + maxCost).toString(),
    pending: { raw },
  };
  const signed = validatePending(next, config);
  persist(file, next);
  Object.assign(state, next);
  try {
    const submitted = await provider.broadcastTransaction(raw);
    if (!same(submitted.hash, signed.hash)) throw new Error("RPC returned an unexpected transaction hash");
    log("submitted", { hash: signed.hash, nonce: signed.nonce });
  } catch (error) {
    log("broadcast_unconfirmed", { hash: signed.hash, detail: safeError(error) });
  }
}

async function run(config, options = {}) {
  const pool = createRpcPool(config);
  const wallet = config.execute ? new ethers.Wallet(config.key) : null;
  const release = wallet ? acquireLock(config.chainId, config.caller) : null;
  const file = stateFile(config.chainId, config.caller);
  try {
    const state = config.execute ? loadState(file, config.chainId, config.caller) : null;
    if (state?.pending) validatePending(state, config);
    const coin = await connectWithRetry(pool, config, options, async (provider) => {
      if (await provider.getCode(config.vault) === "0x") throw new Error("Configured vault has no contract code");
      const vault = new ethers.Contract(config.vault, VAULT_ABI, provider);
      const token = await vault.coin();
      if (!ethers.isAddress(token) || same(token, ethers.ZeroAddress) || await provider.getCode(token) === "0x") {
        throw new Error("Vault token is invalid or has no code");
      }
      return token;
    });
    log("started", { network: config.network, mode: config.execute ? "live" : "simulation", vault: config.vault, token: coin, caller: config.caller, intervalSeconds: config.intervalSeconds });
    do {
      try {
        await withRpcFailover(pool, config, async (provider) => {
        if (state?.pending) return recoverPending(provider, config, state, file);
        const vault = new ethers.Contract(config.vault, VAULT_ABI, provider);
        const current = await inspect(provider, config, vault, coin);
        const day = new Date(current.block.timestamp * 1000).toISOString().slice(0, 10);
        if (state) rotateDay(state, day);
        log("status", { block: current.block.number, taxable: current.taxable, halted: current.halted, ready: current.readiness[0], tradingPoolBNB: ethers.formatEther(current.pools[0]), opsPoolBNB: ethers.formatEther(current.pools[2]) });
        if (current.halted || !current.taxable || !current.readiness[0]) {
          log(!current.taxable ? "tax_free_manual_retirement_required" : "not_ready");
        } else if (state && current.pools[0] < config.minPool) {
          log("trading_pool_below_configured_minimum");
        } else if (state && state.count >= config.maxDailyTxs) {
          log("daily_transaction_limit_reached");
        } else {
          const overrides = { from: config.caller };
          const result = await vault.roll.staticCall(overrides);
          if (!classifySimulation(result)) {
            log("simulation_no_trade_not_submitted");
          } else if (!wallet) {
            log("simulation_trade", { kind: Number(result[0]), bnb: ethers.formatEther(result[1]), tokenUnits: result[2].toString() });
          } else {
            const [fee, balance, latestNonce, pendingNonce] = await Promise.all([
              provider.getFeeData(), provider.getBalance(config.caller),
              provider.getTransactionCount(config.caller, "latest"), provider.getTransactionCount(config.caller, "pending"),
            ]);
            if (pendingNonce !== latestNonce) throw new Error("Wallet has another pending transaction; waiting");
            if (!fee.gasPrice || fee.gasPrice > config.maxGasPrice) throw new Error("Gas price exceeds configured limit");
            const estimate = await vault.roll.estimateGas({ ...overrides, gasPrice: fee.gasPrice });
            const gasLimit = (estimate * 120n + 99n) / 100n;
            const maxCost = gasLimit * fee.gasPrice;
            if (gasLimit > MAX_GAS_LIMIT || BigInt(state.reservedGas) + maxCost > config.maxDailyGas ||
                balance < maxCost + config.minBalance) throw new Error("Gas limit, daily budget, or wallet reserve prevents submission");
            const fresh = await inspect(provider, config, vault, coin);
            if (fresh.halted || !fresh.taxable || !fresh.readiness[0] || fresh.pools[0] < config.minPool ||
                new Date(fresh.block.timestamp * 1000).toISOString().slice(0, 10) !== day) {
              throw new Error("Vault state changed before submission; waiting");
            }
            const finalSimulation = await vault.roll.staticCall({ ...overrides, gasPrice: fee.gasPrice });
            if (!classifySimulation(finalSimulation)) {
              throw new Error("Latest simulation no longer produces a trade");
            }
            if ((Number(finalSimulation[0]) === 1 || Number(finalSimulation[0]) === 2) &&
                (finalSimulation[1] > fresh.pools[0] || fresh.pools[0] - finalSimulation[1] < config.minPool)) {
              throw new Error("Simulated purchase would cross the configured pool minimum");
            }
            pool.anchor = await probeRpc(provider, config, pool.anchor);
            await submitPrepared({ wallet, provider, config, vault, nonce: latestNonce, gasLimit, gasPrice: fee.gasPrice, state, file });
          }
        }
        });
      } catch (error) {
        log("waiting_after_error", { detail: safeError(error) });
        if (options.once) throw error;
      }
      if (!options.once) await sleep(config.intervalSeconds * 1000);
    } while (!options.once);
  } finally {
    if (release) release();
    for (const provider of pool.entries) provider.destroy();
  }
}

if (require.main === module) {
  require("dotenv").config({ path: path.join(__dirname, "..", ".env"), quiet: true });
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--once") || args.filter((arg) => arg === "--once").length > 1) {
    console.error("Usage: node scripts/scarab-keeper.js [--once]");
    process.exitCode = 1;
  } else {
    Promise.resolve().then(() => run(readConfig(process.env), { once: args.includes("--once") })).catch((error) => {
      log("startup_failed", { detail: safeError(error) });
      process.exitCode = 1;
    });
  }
}

module.exports = { readConfig, classifySimulation, receiptOutcome, loadState, saveState, rotateDay, validatePending, inspect, recoverPending, submitPrepared, probeRpc, isRpcError, withRpcFailover, connectWithRetry, createRpcPool, run };
