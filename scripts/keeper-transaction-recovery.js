const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ethers } = require("ethers");

const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

function transactionJournal(chainId, address, kind = "settlement") {
  const suffix = kind === "tax" ? ".tax.pending.json" : ".pending.json";
  const file = path.join(os.tmpdir(), `world-gift-keeper-${chainId}-${address.toLowerCase()}${suffix}`);
  return {
    load() {
      try {
        return JSON.parse(fs.readFileSync(file, "utf8"));
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw new Error("待确认交易记录无法读取，请先人工核对。");
      }
    },
    save(record) {
      const fd = fs.openSync(file, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(record));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    },
    clear: () => fs.unlinkSync(file)
  };
}

function verifyRecord(record, chainId, address) {
  const tx = ethers.Transaction.from(record.raw);
  if (!tx.isSigned() || tx.chainId !== chainId || !same(tx.from, address) ||
      !same(tx.hash, record.hash) || tx.value !== 0n || !tx.to ||
      ![0, 1].includes(tx.type) || tx.gasLimit <= 0n || tx.gasPrice == null || tx.gasPrice <= 0n ||
      !Number.isSafeInteger(record.startBlock) || record.startBlock < 0 ||
      !["world", "dividend", "swap"].includes(record.action) || typeof record.fingerprint !== "string") {
    throw new Error("待确认交易记录与 Keeper 配置不一致，请先人工核对。");
  }
  return tx;
}

async function findReplacement(provider, tx, startBlock, head) {
  let lo = startBlock;
  let hi = head.number;
  if (lo >= hi || await provider.getTransactionCount(tx.from, lo) > tx.nonce) return null;
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (await provider.getTransactionCount(tx.from, mid) > tx.nonce) hi = mid;
    else lo = mid;
  }
  const block = await provider.getBlock(hi, true);
  const candidate = block?.prefetchedTransactions.find(item => same(item.from, tx.from) && item.nonce === tx.nonce);
  if (!candidate) return null;
  const pinned = await provider.getBlock(head.number);
  return same(pinned?.hash, head.hash) ? candidate : null;
}

async function checkedReceipt(provider, receipt, tx) {
  if (!receipt || !same(receipt.hash, tx.hash) || !same(receipt.from, tx.from) ||
      ![0, 1].includes(receipt.status) || !Number.isSafeInteger(receipt.blockNumber) ||
      receipt.blockNumber < 0 || typeof receipt.gasUsed !== "bigint" || receipt.gasUsed <= 0n ||
      typeof receipt.gasPrice !== "bigint" || receipt.gasPrice <= 0n) return false;
  const block = await provider.getBlock(receipt.blockNumber);
  return same(block?.hash, receipt.blockHash);
}

const LOOKUP_UNAVAILABLE = Symbol("lookup unavailable");

async function lookupTransaction(provider, backup, method, hash, tx, head, log) {
  try {
    return await provider[method](hash);
  } catch {
    if (!backup) return LOOKUP_UNAVAILABLE;
  }
  try {
    const [network, block] = await Promise.all([backup.getNetwork(), backup.getBlock(head.number)]);
    if (network.chainId !== tx.chainId || !same(block?.hash, head.hash)) return LOOKUP_UNAVAILABLE;
    const result = await backup[method](hash);
    log("主 RPC 交易查询失败，已通过备用节点查询", { hash });
    return result;
  } catch {
    return LOOKUP_UNAVAILABLE;
  }
}

async function recoverTransaction(provider, record, tx, { pause, retry, canBroadcast, log, backup }) {
  let sends = 0;
  for (;;) {
    const result = await retry(async () => {
      const head = await provider.getBlock("latest");
      if (!head?.hash || head.number < record.startBlock) return { reason: "recovery_head_unverified" };
      const lookup = (method, hash) => lookupTransaction(provider, backup, method, hash, tx, head, log);
      const original = await lookup("getTransactionReceipt", tx.hash);
      if (original === LOOKUP_UNAVAILABLE) return { lookupUnavailable: true };
      if (original) return await checkedReceipt(provider, original, tx)
        ? { receipt: original, tx } : { reason: "original_receipt_unverified" };

      const confirmed = await provider.getTransactionCount(tx.from, head.number);
      if (confirmed > tx.nonce) {
        const replacement = await findReplacement(provider, tx, record.startBlock, head);
        if (!replacement) return { reason: "replacement_unverified" };
        const receipt = await lookup("getTransactionReceipt", replacement.hash);
        if (receipt === LOOKUP_UNAVAILABLE) return { lookupUnavailable: true };
        if (receipt && await checkedReceipt(provider, receipt, replacement)) {
          return { receipt, tx: replacement, replaced: !same(replacement.hash, tx.hash) };
        }
        return { reason: "replacement_receipt_unverified" };
      }
      const known = await lookup("getTransaction", tx.hash);
      if (known === LOOKUP_UNAVAILABLE) return { lookupUnavailable: true };
      const pending = await provider.getTransactionCount(tx.from, "pending");
      if (known || pending > tx.nonce) return { waiting: true };
      if (confirmed !== tx.nonce || pending !== tx.nonce) return { reason: "recovery_nonce_unverified" };
      if (sends >= 3) return { reason: "original_rebroadcast_limit" };
      if (!await canBroadcast()) return { reason: "recovery_preflight_changed" };
      const [latest, currentPending] = await Promise.all([
        provider.getTransactionCount(tx.from, "latest"),
        provider.getTransactionCount(tx.from, "pending")
      ]);
      if (latest !== tx.nonce || currentPending !== tx.nonce) return { waiting: true };
      return { broadcast: true };
    });
    if (result.lookupUnavailable) {
      log("交易查询暂不可用，等待后重试（未广播）", { hash: tx.hash, nonce: tx.nonce });
      await pause(false);
      continue;
    }
    if (!result.waiting && !result.broadcast) return result;
    let sent = false;
    if (result.broadcast) {
      sends++;
      try {
        const hash = await provider.send("eth_sendRawTransaction", [record.raw]);
        if (!same(hash, tx.hash)) return { reason: "broadcast_hash_mismatch" };
        log("原交易已广播", { hash: tx.hash, nonce: tx.nonce, attempt: sends });
        sent = true;
      } catch (error) {
        log("广播结果待核对", { hash: tx.hash, nonce: tx.nonce, attempt: sends, code: error.code || "unknown" });
      }
    } else {
      log("等待确认原交易或同 nonce 交易", { hash: tx.hash, nonce: tx.nonce });
    }
    await pause(sent);
  }
}

module.exports = { transactionJournal, verifyRecord, recoverTransaction };
