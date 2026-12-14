const { ethers } = require("ethers");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { transactionJournal, verifyRecord, recoverTransaction } = require("./keeper-transaction-recovery");
require("dotenv").config({ quiet: true });

const FACTORY_ABI = [
  "function bundles(uint256) view returns (address owner,address vault,address manager,address rewards,address prize,address buyback,uint256 initialEpoch,uint256 initialFounderDay,bool initialized)"
];
const VAULT_ABI = [
  "function businessReady() view returns (bool)",
  "function projectToken() view returns (address)",
  "function manager() view returns (address)",
  "function rewardDistributor() view returns (address)",
  "function prizePool() view returns (address)",
  "function buybackExecutor() view returns (address)",
  "function settleGlobalDividendOrders(uint256) returns (uint256)",
  "function settleWorldEpochs(uint256) returns (uint256)",
  "function settleWorldEpochsWithBatch(uint256,uint256) returns (uint256)",
  "function settleWorldEpochsWithBatch(uint256,uint256,uint256) returns (uint256,uint256,uint256)"
];
const REWARDS_ABI = [
  "function nextFounderDayToSettle() view returns (uint256)",
  "function rewardRoundEntryCount() view returns (uint256)",
  "function nextGlobalDividendOrderIndex() view returns (uint256)",
  "function globalDividendQueueCaughtUpThrough(uint256) view returns (bool)",
  "function globalDividendOrderQueue(uint256) view returns (uint256)",
  "function globalDividendOrders(uint256) view returns (uint256 bnbSpent,uint256 tokenBought,uint256 userCountAtOrder,uint256 scanIndex,uint256 activeShareCount,uint256 distributionIndex,uint256 activeShareIndex,address matrixBeneficiary,uint256 matrixAmount,bool denominatorReady,bool recorded,bool noActiveSharesAtOrder,uint256 dividendIndexGeneration,bool usesIndexedDividendEntries)"
];
const POOL_ABI = [
  "function nextEpochToSettle() view returns (uint256)",
  "function nextTokenEpochToSettle() view returns (uint256)",
  "function tokenEpochPrepared(uint256) view returns (bool)",
  "function tokenEpochUserCursor(uint256) view returns (uint256)"
];
const BUYBACK_ABI = [
  "function pendingSwapRetryJobs() view returns (uint256)",
  "function nextPendingSwapJobIndex() view returns (uint256)",
  "function pendingSwapQueueHead() view returns (bool pending,bytes32 jobKey,uint8 kind,uint256 sourceId,uint256 epoch,uint256 bnbAmount,uint32 failedAttempts,uint64 firstFailedAt,bytes4 lastFailureSelector)",
  "function executePendingSwapJob(bytes32) returns (uint256)",
  "function retryPendingSwapJobs(uint256) returns (uint256)",
  "event SwapRetryCompleted(bytes32 indexed jobKey,uint8 indexed kind,uint256 indexed sourceId,uint256 epoch,uint256 bnbAmount,uint256 tokenAmount)",
  "event SwapRetryAttemptFailed(bytes32 indexed jobKey,uint8 indexed kind,uint256 indexed sourceId,bytes4 failureSelector)"
];
const BSC_MAX_TRANSACTION_GAS = 16777216n;
const ACCESS_LIST_SIMULATION_GAS = 30000000n;
const MAX_ACCESS_LIST_STORAGE_KEYS = 3500;
const MAX_ACCESS_LIST_ADDRESSES = 1000;
const MAX_ACCESS_LIST_TRANSACTION_BYTES = 128 * 1024;
const TIGHT_GAS_MARGIN_BPS = 200n;
const FAILED_TRANSACTION_COOLDOWN_MS = 30 * 60 * 1000;
const FAILED_TRANSACTION_COOLDOWN_COUNT = 3;
const WORLD_PERIOD_SECONDS = 43200n;
const BEIJING_OFFSET_SECONDS = 28800n;

function worldPeriodEnd(epoch) {
  return (epoch + 1n) * WORLD_PERIOD_SECONDS - BEIJING_OFFSET_SECONDS;
}

function beijingTime(timestamp) {
  return new Date(Number(BigInt(timestamp) + BEIJING_OFFSET_SECONDS) * 1000)
    .toISOString().slice(0, 19).replace("T", " ");
}

function log(event, details = {}) {
  const actions = { dividend: "羊群分红", world: "三羊礼池／联创结算", swap: "回购队列重试", idle: "暂无任务" };
  const reasons = {
    blocked_swap: "存在回购重试任务，请先人工检查",
    blocked_cursors: "礼池结算游标不一致，请人工检查",
    blocked_future: "结算周期异常，请人工检查",
    run_transaction_limit: "达到本次运行的交易笔数上限",
    run_limit: "达到本次运行的交易笔数或费用上限",
    gas_price_limit: "Gas 单价超过上限",
    tx_gas_limit: "单笔 Gas 超过上限",
    run_budget_limit: "本次运行预算不足",
    balance_limit: "钱包余额不足或低于最低保留余额",
    invalid_gas_estimate: "RPC 返回无效的 Gas 估算，未发送交易",
    simulation_zero_progress: "模拟显示没有推进，未发送交易",
    simulation_failed: "交易模拟失败",
    pending_nonce: "钱包有待确认交易，请先核对",
    confirmation_uncertain: "交易确认状态不明，请先核对交易哈希，不要重复发送",
    submission_uncertain: "交易提交状态不明，请先检查钱包交易记录和 nonce，不要重复发送",
    transaction_failed_or_cost_unknown: "交易失败或费用未知，请核对交易哈希",
    progress_not_observable: "无法观察到推进，请人工检查",
    finalization_not_observed: "订单收尾后未观察到队列序号推进，请人工检查",
    access_list_preflight_failed: "访问列表生成、模拟或估算失败，未发送交易",
    access_list_invalid: "访问列表数据无效或交易过大，未发送交易",
    access_list_tight_gas_not_authorized: "访问列表仍无法满足 20% Gas 余量，未授权使用较小余量",
    access_list_headroom_insufficient: "访问列表 Gas 余量不足 2%，未发送交易",
    access_list_no_progress: "访问列表交易确认后未观察到推进，请人工检查",
    access_list_nonce_changed: "访问列表预检期间钱包 nonce 已变化，请人工检查",
    swap_head_invalid: "回购队首状态异常，未发送交易",
    swap_head_simulation_failed: "回购队首模拟失败，未发送交易",
    swap_no_progress: "回购重试后未核验到队列进度，请人工检查"
  };
  const line = (label, value) => `${label}：${value}`;
  let lines;
  switch (event) {
    case "启动":
      lines = [line("网络", details.network === "mainnet" ? "BSC 主网" : details.network),
        line("模式", details.mode === "execute" ? "正式执行（消耗 BNB）" : "只读模拟"),
        line("金库", details.vault), ...(details.keeper ? [line("Keeper 钱包", details.keeper)] : []),
        line("羊群单笔最多处理记录", details.batch), line("本次最多交易笔数", details.maxTransactionsPerRun === 0 ? "不限" : details.maxTransactionsPerRun),
        line("礼池接口", isAdjustableWorld(details.worldMode)
          ? `可调批次（最多 ${details.worldBatch} 条，联创最多 ${details.founderDays} 天）`
          : "旧接口（批次由链上金库固定）"),
        line("回购队列自动处理", details.retrySwapQueue ? `开启（每笔最多 ${details.swapBatch} 条）` : "关闭"),
        line("空闲检查间隔", `${details.idleIntervalSeconds} 秒`),
        line("交易确认后间隔", `${details.intervalSeconds} 秒`),
        ...(details.maxTotalBNBPerRun !== null ? [line("本次费用上限", details.maxTotalBNBPerRun === "不限" ? "不限" : `${details.maxTotalBNBPerRun} BNB`)] : [])];
      break;
    case "链上状态":
      lines = [line("区块", details.block), line("当前任务", actions[details.action] || details.action),
        line("羊群队列已完成", `${details.dividendIndex} 笔`),
        line("当前周期羊群队列", details.dividendCaughtUp ? "已追平" : "未追平"),
        line("回购待重试", `${details.pendingSwapJobs} 笔`)];
      if (details.order) lines.push(line("当前订单", `#${details.order.id}；扫描 ${details.order.scan}/${details.order.positions}，分配 ${details.order.distribution}/${details.order.positions}（按位置游标显示）`));
      lines.push(line("礼池周期", `${details.tokenEpoch}（当前 ${details.currentEpoch}）`),
        line("联创日", `${details.founderDay}（当前 ${details.currentFounderDay}）`));
      if (details.blockTimestamp != null) {
        lines.push(line("链上北京时间", beijingTime(details.blockTimestamp)));
        if (details.tokenEpoch < details.currentEpoch) {
          lines.push(line("礼池待结算", `${details.tokenEpoch} 期；已扫描 ${details.poolCursor} 条`));
        } else if (details.tokenEpoch === details.currentEpoch && details.bnbEpoch === details.currentEpoch) {
          lines.push(line("礼池已追平", `本期开放中，下次切期 ${beijingTime(worldPeriodEnd(details.currentEpoch))}（北京时间）`));
        }
      }
      break;
    case "准备提交":
      lines = [line("任务", actions[details.action] || details.action),
        line(details.action === "dividend" ? "本笔最多处理记录" : details.action === "swap" ? "本笔最多重试任务"
          : isAdjustableWorld(details.worldMode) ? "本笔最多处理礼池记录" : "本笔最多处理周期", details.batch),
        ...(details.action === "world" && isAdjustableWorld(details.worldMode)
          ? [line("本笔最多处理联创日", details.founderDays)] : []),
        line("预估 Gas", details.estimatedGas), line("Gas 上限", details.gasLimit),
        line("Gas 单价", `${details.gasPriceGwei} Gwei`), line("本笔最大费用", `${details.maximumCostBNB} BNB`)];
      break;
    case "交易已提交":
      lines = [line("交易哈希", details.hash), line("Nonce", details.nonce), "正在等待链上确认，请勿重复提交。"]; break;
    case "交易已确认":
      lines = [line("交易哈希", details.hash), line("实际 Gas", details.gasUsed),
        line("本笔费用", `${details.costBNB} BNB`), line("本次累计费用", `${details.spentBNB} BNB`),
        line("进度变化", details.progressed ? "已观察到推进" : "暂未观察到推进"),
        line("羊群队列已完成", `${details.after.dividendIndex} 笔`)]; break;
    case "交易已确认失败，等待后重新检查":
      lines = [line("交易哈希", details.hash), line("本笔费用", `${details.costBNB} BNB`),
        line("本次累计费用", `${details.spentBNB} BNB`), line("连续失败", `${details.consecutiveFailures} 次`),
        line("等待时间", `${details.waitSeconds} 秒`), details.note]; break;
    case "回购队列处理":
      lines = [line("成功处理", `${details.completed} 笔`), line("失败", `${details.failed} 笔`),
        line("当前待处理", `${details.pending} 笔`), details.note]; break;
    case "只读模拟":
      lines = [line("任务", actions[details.action] || details.action),
        line(details.action === "dividend" ? "最多处理记录" : details.action === "swap" ? "最多重试任务"
          : isAdjustableWorld(details.worldMode) ? "最多处理礼池记录" : "最多处理周期", details.batch),
        ...(details.action === "world" && isAdjustableWorld(details.worldMode)
          ? [line("最多处理联创日", details.founderDays)] : []),
        line(details.action === "dividend" ? "模拟处理记录" : details.action === "swap" ? "模拟尝试数量（不代表成功）"
          : details.worldMode === "batch" ? "模拟完成周期／礼池记录／联创日" : "模拟完成周期（可能有部分进度）", details.simulated),
        line("预估 Gas", details.estimatedGas), details.note]; break;
    case "订单收尾":
      lines = ["模拟处理记录为 0，但当前订单分配已结束，将提交一次收尾交易并检查队列序号。"]; break;
    case "礼池访问列表":
      lines = [line("地址数", details.addresses), line("存储槽数", details.storageKeys),
        line("预估 Gas", details.estimate), line("Gas 上限", details.gasLimit),
        line("交易大小", `${details.transactionBytes} 字节`),
        details.tightGas ? "注意：此交易使用已明确授权的较小 Gas 余量。" : "使用标准 20% Gas 余量。"]; break;
    case "停止":
    case "安全暂停，需人工核对":
    case "预检未通过，稍后重新检查":
    case "暂停并等待重新检查":
      lines = [line("原因", reasons[details.reason] || (String(details.reason).startsWith("simulation_or_estimate_") ? `模拟或估算失败（${details.reason}）` : details.reason)),
        ...(details.preflightStage ? [line("失败阶段", {
          create: "生成访问列表", simulate: "访问列表交易模拟", estimate: "访问列表 Gas 估算",
          validate: "访问列表校验"
        }[details.preflightStage] || "访问列表预检")] : []),
        ...(details.preflightCode ? [line("错误代码", details.preflightCode)] : []),
        ...(details.preflightKind ? [line("错误类型", {
          out_of_gas: "节点报告 Gas 不足", unsupported: "节点不支持该方法",
          revert: "模拟交易回退，原因可能包括 Gas 不足", timeout: "节点超时",
          other: "节点或合约返回错误"
        }[details.preflightKind] || "节点或合约返回错误")] : []),
        ...(details.accessListGasUsed != null ? [line("访问列表报告 Gas 用量", details.accessListGasUsed)] : []),
        ...(details.hash ? [line("交易哈希", details.hash)] : []),
        ...(details.code ? [line("错误代码", details.code)] : []),
        ...(details.waitSeconds != null ? [line("下次检查", `${details.waitSeconds} 秒后`)] : []),
        ...(details.submitted != null ? [line("本次已提交", `${details.submitted} 笔`)] : []),
        ...(details.spentBNB != null ? [line("本次累计费用", `${details.spentBNB} BNB`)] : []),
        ...(details.note ? [details.note] : [])]; break;
    case "执行失败":
      lines = [line("原因", details.message), line("错误代码", details.code)]; break;
    default:
      lines = Object.entries(details).map(([key, value]) => line(key, typeof value === "object" && value !== null
        ? JSON.stringify(value, (_, v) => typeof v === "bigint" ? v.toString() : v) : value));
  }
  console.log(`[${new Date().toISOString()}] ${event}${lines.length ? `\n${lines.map((item) => `  ${item}`).join("\n")}` : ""}`);
}

function safeError(error) {
  if (error.code === "INVALID_ARGUMENT") return "参数无效，详情已隐藏以保护密钥";
  return String(error.shortMessage || error.message || "unknown")
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[RPC URL hidden]")
    .replace(/0x[0-9a-fA-F]{64}/g, "[hex redacted]");
}

function preflightErrorDetails(stage, error) {
  const text = [error?.shortMessage, error?.message, error?.info?.error?.message, error?.error?.message]
    .filter((value) => typeof value === "string").join(" ");
  const preflightKind = /out of gas|gas required exceeds|intrinsic gas too low/i.test(text) ? "out_of_gas"
    : /method not found|not supported|unsupported method/i.test(text) ? "unsupported"
    : /execution reverted|revert/i.test(text) ? "revert"
    : /timeout|timed out/i.test(text) ? "timeout" : "other";
  const preflightCode = String(error?.code || "").match(/^[A-Z0-9_-]{1,40}$/i)?.[0] || "";
  return { preflightStage: stage, preflightCode, preflightKind };
}

// #region debug-point A:preflight-telemetry
function debugWorldPreflight(stage, error) {
  if (process.env.WG_KEEPER_DEBUG_PREFLIGHT !== "1") return;
  try {
    const env = fs.readFileSync("C:\\Users\\Administrator\\AppData\\Local\\Temp\\world-gift-world-preflight\\world-preflight.env", "utf8");
    const url = env.match(/^DEBUG_SERVER_URL=(.+)$/m)?.[1]?.trim();
    if (!url) return;
    const text = [error?.shortMessage, error?.message, error?.info?.error?.message, error?.error?.message].filter(Boolean).join(" ");
    const category = /out of gas|gas required exceeds|intrinsic gas too low/i.test(text) ? "out_of_gas" :
      /method not found|not supported|unsupported method/i.test(text) ? "unsupported_method" :
      /execution reverted|revert/i.test(text) ? "revert" :
      /timeout|timed out/i.test(text) ? "timeout" : error ? "other" : "none";
    const code = String(error?.code || "").match(/^[A-Z0-9_-]{1,40}$/i)?.[0] || "";
    const revertData = typeof error?.data === "string" && /^0x[0-9a-f]{8}/i.test(error.data) ? error.data.slice(0, 10) : "";
    fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
      sessionId: "world-preflight", runId: process.env.WG_KEEPER_DEBUG_RUN || "pre-fix",
      hypothesisId: stage.startsWith("create") ? "A" : stage.startsWith("simulate") ? "B-C" : "D",
      location: "smart-settlement-keeper:access-list", msg: "[DEBUG] preflight stage", data: { stage, code, category, revertData }
    }), signal: AbortSignal.timeout(2000) }).catch(() => {});
  } catch {}
}
// #endregion

function isTransientRpcError(error) {
  const codes = new Set(["ECONNRESET", "ETIMEDOUT", "TIMEOUT", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);
  const seen = new Set();
  const pending = [error];
  while (pending.length) {
    const item = pending.pop();
    if (!item || typeof item !== "object" || seen.has(item)) continue;
    seen.add(item);
    if (codes.has(item.code)) return true;
    pending.push(item.cause, item.error, item.info?.error);
  }
  return false;
}

async function retryRpcRead(operation, pause, unlimited = false) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!isTransientRpcError(error) || (!unlimited && attempt >= 10)) throw error;
      const seconds = Math.min(5 * 2 ** Math.min(attempt, 4), 60);
      log("RPC 连接中断，等待后重试", { attempt: attempt + 1, waitSeconds: seconds, code: error.code || "network" });
      await pause(seconds * 1000);
    }
  }
}

function positiveInteger(value, name, min, max) {
  if (!/^\d+$/.test(String(value))) throw new Error(`${name} 必须是整数`);
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`${name} 必须在 ${min} 到 ${max} 之间`);
  }
  return number;
}

function positiveUnits(value, name, unit) {
  try {
    if (!value || !/^\d+(\.\d+)?$/.test(value)) throw new Error();
    const amount = ethers.parseUnits(value, unit);
    if (amount <= 0n) throw new Error();
    return amount;
  } catch {
    throw new Error(`${name} 必须是大于零的有效数值`);
  }
}

function readConfig(env) {
  const network = (env.WG_KEEPER_NETWORK || "testnet").toLowerCase();
  if (network !== "mainnet" && network !== "testnet") {
    throw new Error("WG_KEEPER_NETWORK 必须是 mainnet 或 testnet");
  }
  const worldMode = (env.WG_KEEPER_WORLD_MODE || "legacy").toLowerCase();
  if (worldMode !== "legacy" && !isAdjustableWorld(worldMode)) {
    throw new Error("WG_KEEPER_WORLD_MODE 必须是 legacy、batch 或 batch-v2");
  }
  const suffix = network.toUpperCase();
  const execute = env.WG_KEEPER_EXECUTE === "1";
  if (execute && network === "mainnet" && env.WG_KEEPER_ALLOW_MAINNET !== "1") {
    throw new Error("主网执行需要显式设置 WG_KEEPER_ALLOW_MAINNET=1");
  }
  const factoryAddress = env[`WORLD_GIFT_BUSINESS_FACTORY_${suffix}`];
  const projectToken = env[`WORLD_GIFT_PROJECT_TOKEN_${suffix}`];
  const bundleId = env[`WORLD_GIFT_BUNDLE_ID_${suffix}`];
  if (!ethers.isAddress(factoryAddress || "") || factoryAddress === ethers.ZeroAddress) {
    throw new Error(`WORLD_GIFT_BUSINESS_FACTORY_${suffix} 无效`);
  }
  if (!ethers.isAddress(projectToken || "") || projectToken === ethers.ZeroAddress) {
    throw new Error(`WORLD_GIFT_PROJECT_TOKEN_${suffix} 无效`);
  }
  if (!bundleId || !/^\d+$/.test(bundleId) || BigInt(bundleId) === 0n) {
    throw new Error(`WORLD_GIFT_BUNDLE_ID_${suffix} 无效`);
  }
  const rpc = env[`WG_KEEPER_RPC_${suffix}`] ||
    (network === "mainnet" ? env.RPC_URL : env.RPC_URL_TESTNET);
  if (!rpc || !/^https?:\/\//i.test(rpc)) throw new Error("缺少对应网络的 HTTP RPC");
  const recoveryRpc = env[`WG_KEEPER_RECOVERY_RPC_${suffix}`]?.trim();
  if (recoveryRpc && !/^https?:\/\//i.test(recoveryRpc)) throw new Error("交易查询备用 RPC 必须是 HTTP URL");
  const privateKey = env[`WORLD_GIFT_KEEPER_PRIVATE_KEY_${suffix}`];
  if (execute && !privateKey) {
    throw new Error(`执行模式需要设置 WORLD_GIFT_KEEPER_PRIVATE_KEY_${suffix}`);
  }
  return {
    network, suffix, chainId: network === "mainnet" ? 56n : 97n,
    execute, factoryAddress, projectToken, bundleId: BigInt(bundleId), rpc, recoveryRpc, privateKey,
    batch: positiveInteger(env.WG_KEEPER_BATCH || "100", "WG_KEEPER_BATCH", 1, 500),
    worldMode,
    worldBatch: positiveInteger(env.WG_KEEPER_WORLD_BATCH || "50", "WG_KEEPER_WORLD_BATCH", 1, 100),
    founderDays: positiveInteger(env.WG_KEEPER_FOUNDER_DAYS || "1", "WG_KEEPER_FOUNDER_DAYS", 1,
      worldMode === "batch-v2" ? 1 : 31),
    maxTxs: positiveInteger(env.WG_KEEPER_MAX_TXS || "10", "WG_KEEPER_MAX_TXS", 0, 10000),
    maxTxGas: BigInt(positiveInteger(env.WG_KEEPER_MAX_TX_GAS || "12000000", "WG_KEEPER_MAX_TX_GAS", 21000, 80000000)),
    intervalMs: positiveInteger(env.WG_KEEPER_INTERVAL_SECONDS || "15", "WG_KEEPER_INTERVAL_SECONDS", 1, 3600) * 1000,
    idleIntervalMs: positiveInteger(env.WG_KEEPER_IDLE_INTERVAL_SECONDS || "10", "WG_KEEPER_IDLE_INTERVAL_SECONDS", 1, 3600) * 1000,
    confirmTimeoutMs: positiveInteger(env.WG_KEEPER_CONFIRM_TIMEOUT_SECONDS || "180", "WG_KEEPER_CONFIRM_TIMEOUT_SECONDS", 15, 3600) * 1000,
    maxBlockAgeSeconds: positiveInteger(env.WG_KEEPER_MAX_BLOCK_AGE_SECONDS || "120", "WG_KEEPER_MAX_BLOCK_AGE_SECONDS", 10, 3600),
    minBalance: positiveUnits(env.WG_KEEPER_MIN_BALANCE_BNB || "0.005", "WG_KEEPER_MIN_BALANCE_BNB", 18),
    maxTotal: execute && env.WG_KEEPER_UNLIMITED_BUDGET === "1"
      ? null : execute ? positiveUnits(env.WG_KEEPER_MAX_TOTAL_BNB, "WG_KEEPER_MAX_TOTAL_BNB", 18) : 0n,
    maxGasPrice: execute ? positiveUnits(env.WG_KEEPER_MAX_GAS_GWEI, "WG_KEEPER_MAX_GAS_GWEI", "gwei") : 0n,
    continuous: env.WG_KEEPER_CONTINUOUS === "1",
    autoRetry: env.WG_KEEPER_AUTO_RETRY === "1",
    observe: env.WG_KEEPER_OBSERVE === "1",
    worldAccessList: env.WG_KEEPER_WORLD_ACCESS_LIST === "1",
    allowTightGas: env.WG_KEEPER_ALLOW_TIGHT_GAS === "1",
    retrySwapQueue: env.WG_KEEPER_RETRY_SWAP_QUEUE === "1",
    swapBatch: positiveInteger(env.WG_KEEPER_SWAP_BATCH || "5", "WG_KEEPER_SWAP_BATCH", 1, 5)
  };
}

function chooseAction(state, config = {}) {
  if (state.pendingSwapJobs > 0n) return config.retrySwapQueue ? "swap" : "blocked_swap";
  if (state.bnbEpoch !== state.tokenEpoch) return "blocked_cursors";
  if (state.tokenEpoch > state.currentEpoch || state.founderDay > state.currentFounderDay) {
    return "blocked_future";
  }
  if (state.tokenEpoch === state.currentEpoch && state.founderDay < state.currentFounderDay) {
    return "world";
  }
  if (!state.dividendCaughtUp) return "dividend";
  if (state.tokenEpoch < state.currentEpoch) return "world";
  return "idle";
}

function batchCandidates(max, extra = []) {
  return [...new Set([max, 100, 75, 50, 25, 10, ...extra, 1].filter((n) => n <= max))]
    .sort((a, b) => b - a);
}

function isAdjustableWorld(mode) {
  return mode === "batch" || mode === "batch-v2";
}

function worldCall(config, batch = config.worldBatch ?? 50) {
  if (config.worldMode === "batch-v2") {
    return { name: "settleWorldEpochsWithBatch(uint256,uint256)", args: [1, batch] };
  }
  if (config.worldMode === "batch") {
    return { name: "settleWorldEpochsWithBatch(uint256,uint256,uint256)", args: [1, batch, config.founderDays ?? 1] };
  }
  return { name: "settleWorldEpochs", args: [1] };
}

function reserveGas(estimate, gasPrice, config, spent, balance) {
  if (typeof estimate !== "bigint" || estimate <= 0n) {
    return { ok: false, reason: "invalid_gas_estimate" };
  }
  const gasLimit = (estimate * 120n + 99n) / 100n;
  return reserveGasLimit(gasLimit, gasPrice, config, spent, balance);
}

function reserveGasLimit(gasLimit, gasPrice, config, spent, balance) {
  const maxCost = gasLimit * gasPrice;
  const maxTxGas = (config.chainId === 56n || config.chainId === 97n) &&
    config.maxTxGas > BSC_MAX_TRANSACTION_GAS ? BSC_MAX_TRANSACTION_GAS : config.maxTxGas;
  if (gasPrice <= 0n || gasPrice > config.maxGasPrice) return { ok: false, reason: "gas_price_limit" };
  if (gasLimit > maxTxGas) return { ok: false, reason: "tx_gas_limit" };
  if (config.maxTotal !== null && spent + maxCost > config.maxTotal) return { ok: false, reason: "run_budget_limit" };
  if (balance < maxCost + config.minBalance) return { ok: false, reason: "balance_limit" };
  return { ok: true, gasLimit, maxCost };
}

function sameAddress(a, b) {
  return a.toLowerCase() === b.toLowerCase();
}

async function requireCode(provider, address, name) {
  if (!ethers.isAddress(address) || address === ethers.ZeroAddress ||
      await provider.getCode(address) === "0x") {
    throw new Error(`${name} 不是有效合约`);
  }
}

async function connectContracts(provider, config) {
  const network = await provider.getNetwork();
  if (network.chainId !== config.chainId) throw new Error("RPC 网络与配置不一致");
  await requireCode(provider, config.factoryAddress, "业务工厂");
  const factory = new ethers.Contract(config.factoryAddress, FACTORY_ABI, provider);
  const bundle = await factory.bundles(config.bundleId);
  if (!bundle.initialized) throw new Error("Bundle 尚未初始化");
  const names = ["vault", "manager", "rewards", "prize", "buyback"];
  await Promise.all(names.map((name) => requireCode(provider, bundle[name], name)));
  await requireCode(provider, config.projectToken, "项目代币");
  const vault = new ethers.Contract(bundle.vault, VAULT_ABI, provider);
  const [ready, token, manager, rewards, prize, buyback] = await Promise.all([
    vault.businessReady(), vault.projectToken(), vault.manager(),
    vault.rewardDistributor(), vault.prizePool(), vault.buybackExecutor()
  ]);
  if (!ready || !sameAddress(token, config.projectToken) ||
      !sameAddress(manager, bundle.manager) || !sameAddress(rewards, bundle.rewards) ||
      !sameAddress(prize, bundle.prize) || !sameAddress(buyback, bundle.buyback)) {
    throw new Error("Bundle、Vault 或项目代币配置不一致，停止执行");
  }
  return {
    vault, bundle,
    rewards: new ethers.Contract(rewards, REWARDS_ABI, provider),
    pool: new ethers.Contract(prize, POOL_ABI, provider),
    buyback: new ethers.Contract(buyback, BUYBACK_ABI, provider)
  };
}

async function readState(provider, contracts, config, confirmedBlockNumber, confirmedBlockHash) {
  const block = await provider.getBlock(confirmedBlockNumber ?? "latest");
  if (!block) throw new Error("无法读取最新区块");
  if (confirmedBlockHash && block.hash?.toLowerCase() !== confirmedBlockHash.toLowerCase()) {
    throw new Error("交易确认区块发生变化，请核对交易后再启动");
  }
  if (Math.floor(Date.now() / 1000) - block.timestamp > config.maxBlockAgeSeconds) {
    throw new Error("RPC 返回的区块过旧，停止执行");
  }
  const opts = { blockTag: block.number };
  const [bnbEpoch, tokenEpoch, founderDay, pendingSwapJobs, dividendIndex] = await Promise.all([
    contracts.pool.nextEpochToSettle(opts), contracts.pool.nextTokenEpochToSettle(opts),
    contracts.rewards.nextFounderDayToSettle(opts), contracts.buyback.pendingSwapRetryJobs(opts),
    contracts.rewards.nextGlobalDividendOrderIndex(opts)
  ]);
  const boundary = worldPeriodEnd(tokenEpoch);
  const [dividendCaughtUp, poolPrepared, poolCursor] = await Promise.all([
    contracts.rewards.globalDividendQueueCaughtUpThrough(boundary, opts),
    contracts.pool.tokenEpochPrepared(tokenEpoch, opts),
    contracts.pool.tokenEpochUserCursor(tokenEpoch, opts)
  ]);
  const state = {
    block: block.number, blockTimestamp: block.timestamp, bnbEpoch, tokenEpoch, founderDay, pendingSwapJobs,
    dividendIndex, dividendCaughtUp, poolPrepared, poolCursor,
    currentEpoch: (BigInt(block.timestamp) + BEIJING_OFFSET_SECONDS) / WORLD_PERIOD_SECONDS,
    currentFounderDay: BigInt(Math.floor(block.timestamp / 86400))
  };
  if (config.retrySwapQueue) {
    state.swapIndex = await contracts.buyback.nextPendingSwapJobIndex(opts);
    if (pendingSwapJobs > 0n) {
      const head = await contracts.buyback.pendingSwapQueueHead(opts);
      state.swapHead = {
        pending: head.pending, jobKey: head.jobKey, kind: head.kind, sourceId: head.sourceId,
        epoch: head.epoch, bnbAmount: head.bnbAmount, failedAttempts: head.failedAttempts,
        firstFailedAt: head.firstFailedAt, lastFailureSelector: head.lastFailureSelector
      };
    }
  }
  if (config.worldAccessList && tokenEpoch < state.currentEpoch) {
    state.rewardRoundCount = await contracts.rewards.rewardRoundEntryCount(opts);
  }
  if (!dividendCaughtUp) {
    const id = await contracts.rewards.globalDividendOrderQueue(dividendIndex, opts);
    const order = await contracts.rewards.globalDividendOrders(id, opts);
    state.order = {
      id, positions: order.userCountAtOrder, scan: order.scanIndex,
      distribution: order.distributionIndex, activeShares: order.activeShareCount,
      activeShareIndex: order.activeShareIndex, denominatorReady: order.denominatorReady
    };
  }
  return state;
}

function progressFingerprint(state) {
  return JSON.stringify({
    index: String(state.dividendIndex), order: state.order
      ? Object.fromEntries(Object.entries(state.order).map(([key, value]) => [key, String(value)]))
      : null,
    bnbEpoch: String(state.bnbEpoch), tokenEpoch: String(state.tokenEpoch),
    founderDay: String(state.founderDay), poolPrepared: state.poolPrepared,
    poolCursor: String(state.poolCursor), pendingSwapJobs: String(state.pendingSwapJobs),
    swapIndex: state.swapIndex == null ? null : String(state.swapIndex),
    swapHead: state.swapHead
      ? Object.fromEntries(Object.entries(state.swapHead).map(([key, value]) => [key, String(value)]))
      : null,
    rewardRoundCount: state.rewardRoundCount == null ? null : String(state.rewardRoundCount)
  });
}

function hasWorldSettlementProgress(before, after) {
  if (after.tokenEpoch > before.tokenEpoch || after.bnbEpoch > before.bnbEpoch ||
      after.founderDay > before.founderDay) return true;
  return after.tokenEpoch === before.tokenEpoch &&
    (after.poolCursor > before.poolCursor || (!before.poolPrepared && after.poolPrepared));
}

function isDividendFinalizationPending(state) {
  const order = state?.order;
  return state?.dividendCaughtUp === false && state.pendingSwapJobs === 0n &&
    typeof order?.id === "bigint" && order.id > 0n &&
    typeof order.positions === "bigint" && order.positions > 0n &&
    typeof order.activeShares === "bigint" && order.activeShares > 0n &&
    order.denominatorReady === true &&
    order.scan === order.positions && order.distribution === order.positions;
}

async function prepareTransaction(vault, action, config, spent, balance, gasPrice, state) {
  const adjustableWorld = action === "world" && isAdjustableWorld(config.worldMode);
  const candidates = action === "dividend" ? batchCandidates(config.batch)
    : adjustableWorld ? batchCandidates(config.worldBatch ?? 50, config.worldMode === "batch-v2" ? [5] : [])
      : [1];
  let lastReason = "simulation_failed";
  for (const batch of candidates) {
    const call = action === "dividend"
      ? { name: "settleGlobalDividendOrders", args: [batch] } : worldCall(config, batch);
    const method = vault[call.name];
    try {
      const simulated = await method.staticCall(...call.args);
      const finalizing = action === "dividend" && simulated === 0n &&
        isDividendFinalizationPending(state);
      if (action === "dividend" && simulated === 0n && !finalizing) {
        return { ok: false, reason: "simulation_zero_progress" };
      }
      const estimate = await method.estimateGas(...call.args, { gasPrice });
      const reservation = reserveGas(estimate, gasPrice, config, spent, balance);
      if (reservation.ok) return { ok: true, batch, simulated, estimate, finalizing, call, ...reservation };
      lastReason = reservation.reason;
      if ((action !== "dividend" && !adjustableWorld) ||
          !["tx_gas_limit", "run_budget_limit", "balance_limit"].includes(lastReason)) break;
    } catch (error) {
      if (isTransientRpcError(error)) throw error;
      lastReason = `simulation_or_estimate_${error.code || "failed"}`;
      if (action !== "dividend" && !adjustableWorld) break;
    }
  }
  return { ok: false, reason: lastReason };
}

async function prepareSwapTransaction(buyback, signer, state, config, spent, balance, gasPrice) {
  const head = state.swapHead;
  if (!head?.pending || !ethers.isHexString(head.jobKey, 32) ||
      typeof head.bnbAmount !== "bigint" || head.bnbAmount <= 0n ||
      typeof state.swapIndex !== "bigint" || !Number.isSafeInteger(state.block)) {
    return { ok: false, reason: "swap_head_invalid" };
  }
  try {
    const target = await buyback.getAddress();
    await buyback.executePendingSwapJob.staticCall(head.jobKey, {
      from: target, blockTag: state.block
    });
  } catch (error) {
    if (isTransientRpcError(error)) throw error;
    return { ok: false, reason: "swap_head_simulation_failed" };
  }
  const method = buyback.connect(signer).retryPendingSwapJobs;
  const maximum = Math.min(config.swapBatch || 5, Number(state.pendingSwapJobs > 5n ? 5n : state.pendingSwapJobs));
  const candidates = [...new Set([maximum, 3, 2, 1].filter((n) => n > 0 && n <= maximum))];
  let lastReason = "simulation_failed";
  for (const batch of candidates) {
    try {
      const simulated = await method.staticCall(batch);
      if (simulated === 0n) return { ok: false, reason: "simulation_zero_progress" };
      const estimate = await method.estimateGas(batch, { gasPrice });
      const reservation = reserveGas(estimate, gasPrice, config, spent, balance);
      if (reservation.ok) return { ok: true, batch, simulated, estimate, ...reservation };
      lastReason = reservation.reason;
      if (!["tx_gas_limit", "run_budget_limit", "balance_limit"].includes(lastReason)) break;
    } catch (error) {
      if (isTransientRpcError(error)) throw error;
      lastReason = `simulation_or_estimate_${error.code || "failed"}`;
    }
  }
  return { ok: false, reason: lastReason };
}

function swapReceiptEvents(receipt, buybackAddress) {
  if (!Array.isArray(receipt.logs)) return null;
  const iface = new ethers.Interface(BUYBACK_ABI);
  const events = { completed: 0, failed: 0 };
  for (const entry of receipt.logs) {
    if (entry.address?.toLowerCase() !== buybackAddress.toLowerCase()) continue;
    try {
      const parsed = iface.parseLog(entry);
      if (parsed?.name === "SwapRetryCompleted") events.completed++;
      if (parsed?.name === "SwapRetryAttemptFailed") events.failed++;
    } catch {}
  }
  return events;
}

function accessListTransactionSize(config, nonce, target, data, accessList, gasPrice, gasLimit) {
  const signatureWord = `0x${"11".repeat(32)}`;
  const transaction = ethers.Transaction.from({
    type: 1, chainId: config.chainId, nonce, to: target, data, value: 0n,
    gasPrice, gasLimit, accessList,
    signature: { r: signatureWord, s: signatureWord, yParity: 0 }
  });
  return (transaction.serialized.length - 2) / 2;
}

function reserveAccessListGas(estimate, gasPrice, config, spent, balance) {
  const cap = config.maxTxGas < BSC_MAX_TRANSACTION_GAS ? config.maxTxGas : BSC_MAX_TRANSACTION_GAS;
  const boundedConfig = { ...config, maxTxGas: cap };
  const standard = reserveGas(estimate, gasPrice, boundedConfig, spent, balance);
  if (standard.ok) return { ...standard, tightGas: false };
  if (standard.reason !== "tx_gas_limit") return standard;
  if (!config.allowTightGas) return { ok: false, reason: "access_list_tight_gas_not_authorized" };
  const minimum = (estimate * (10000n + TIGHT_GAS_MARGIN_BPS) + 9999n) / 10000n;
  if (minimum > cap) return { ok: false, reason: "access_list_headroom_insufficient" };
  const maxCost = cap * gasPrice;
  if (config.maxTotal !== null && spent + maxCost > config.maxTotal) return { ok: false, reason: "run_budget_limit" };
  if (balance < maxCost + config.minBalance) return { ok: false, reason: "balance_limit" };
  return { ok: true, gasLimit: cap, maxCost, tightGas: true };
}

async function evaluateWorldAccessList(vault, config, spent, balance, gasPrice, accessList, nonce, call = worldCall(config)) {
  let stage = "simulate";
  try {
    const cap = config.maxTxGas < BSC_MAX_TRANSACTION_GAS ? config.maxTxGas : BSC_MAX_TRANSACTION_GAS;
    const overrides = { type: 1, gasLimit: cap, gasPrice, accessList };
    const method = vault[call.name];
    // #region debug-point B-C:simulate
    debugWorldPreflight("simulate_start");
    // #endregion
    const simulated = await method.staticCall(...call.args, overrides);
    // #region debug-point B-C:simulate-result
    debugWorldPreflight("simulate_ok");
    // #endregion
    // #region debug-point D:estimate
    debugWorldPreflight("estimate_start");
    // #endregion
    stage = "estimate";
    const estimate = await method.estimateGas(...call.args, overrides);
    // #region debug-point D:estimate-result
    debugWorldPreflight("estimate_ok");
    // #endregion
    const reservation = reserveAccessListGas(estimate, gasPrice, config, spent, balance);
    if (!reservation.ok) return reservation;
    stage = "validate";
    const target = await vault.getAddress();
    const data = vault.interface.encodeFunctionData(call.name, call.args);
    const transactionBytes = accessListTransactionSize(
      config, nonce, target, data, accessList, gasPrice, reservation.gasLimit
    );
    if (transactionBytes > MAX_ACCESS_LIST_TRANSACTION_BYTES) {
      return { ok: false, reason: "access_list_invalid" };
    }
    return {
      ok: true, batch: isAdjustableWorld(config.worldMode) ? call.args[1] : 1,
      call, simulated, estimate, accessList, transactionBytes,
      storageKeys: accessList.reduce((sum, item) => sum + item.storageKeys.length, 0),
      ...reservation
    };
  } catch (error) {
    // #region debug-point B-C-D:evaluate-error
    debugWorldPreflight("evaluate_error", error);
    // #endregion
    if (isTransientRpcError(error)) throw error;
    return { ok: false, reason: "access_list_preflight_failed", ...preflightErrorDetails(stage, error) };
  }
}

async function prepareWorldAccessList(provider, vault, signer, state, config, spent, balance, gasPrice, nonce) {
  if (!config.worldAccessList) return { ok: false, reason: "access_list_preflight_failed" };
  try {
    if (!Number.isSafeInteger(state.block) || state.block < 0 ||
        !Number.isSafeInteger(nonce) || nonce < 0) {
      return { ok: false, reason: "access_list_invalid" };
    }
    const target = await vault.getAddress();
    const call = worldCall(config, config.worldMode === "batch-v2" ? 1 : undefined);
    const data = vault.interface.encodeFunctionData(call.name, call.args);
    // #region debug-point A:create
    debugWorldPreflight("create_start");
    // #endregion
    const result = await provider.send("eth_createAccessList", [{
      from: signer.address, to: target, data,
      gas: ethers.toQuantity(ACCESS_LIST_SIMULATION_GAS), gasPrice: ethers.toQuantity(gasPrice)
    }, ethers.toQuantity(state.block)]);
    // #region debug-point A:create-result
    debugWorldPreflight("create_ok");
    // #endregion
    if (!result || result.error || !Array.isArray(result.accessList)) {
      return { ok: false, reason: "access_list_invalid" };
    }
    const accessList = ethers.accessListify(result.accessList);
    const storageKeys = accessList.reduce((sum, item) => sum + item.storageKeys.length, 0);
    if (accessList.length > MAX_ACCESS_LIST_ADDRESSES || storageKeys > MAX_ACCESS_LIST_STORAGE_KEYS) {
      return { ok: false, reason: "access_list_invalid" };
    }
    const evaluated = await evaluateWorldAccessList(vault, config, spent, balance, gasPrice, accessList, nonce, call);
    if (!evaluated.ok && typeof result.gasUsed === "string" &&
        /^(0x[0-9a-f]+|\d+)$/i.test(result.gasUsed)) {
      evaluated.accessListGasUsed = BigInt(result.gasUsed).toString();
    }
    return evaluated;
  } catch (error) {
    // #region debug-point A:create-error
    debugWorldPreflight("create_error", error);
    // #endregion
    if (isTransientRpcError(error)) throw error;
    return { ok: false, reason: "access_list_preflight_failed", ...preflightErrorDetails("create", error) };
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function acquireLock(chainId, address) {
  const lockPath = path.join(os.tmpdir(), `world-gift-keeper-${chainId}-${address.toLowerCase()}.lock`);
  let fd;
  try {
    fd = fs.openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if (error.code === "EEXIST") {
      throw new Error(`同一钱包已有 Keeper 锁文件：${lockPath}；确认无进程运行及无待确认交易后再处理`);
    }
    throw error;
  }
  try {
    fs.writeFileSync(fd, `pid=${process.pid}\n`);
  } catch (error) {
    fs.closeSync(fd);
    fs.unlinkSync(lockPath);
    throw error;
  }
  fs.closeSync(fd);
  return () => fs.unlinkSync(lockPath);
}

async function run(config, dependencies = {}) {
  const provider = dependencies.provider || new ethers.JsonRpcProvider(config.rpc);
  const signer = config.execute
    ? dependencies.signer || new ethers.Wallet(config.privateKey, provider)
    : null;
  const release = signer
    ? (dependencies.acquireLock || acquireLock)(config.chainId, signer.address)
    : null;
  let ownedRecoveryProvider;
  try {
    if (!dependencies.recoveryProvider && signer && config.continuous && config.autoRetry &&
        config.recoveryRpc && config.recoveryRpc !== config.rpc) {
      const request = new ethers.FetchRequest(config.recoveryRpc);
      request.timeout = 8000;
      ownedRecoveryProvider = new ethers.JsonRpcProvider(request, config.chainId, { batchMaxCount: 1 });
    }
    return await runLoop(config, provider, signer, dependencies, dependencies.recoveryProvider || ownedRecoveryProvider);
  } finally {
    ownedRecoveryProvider?.destroy();
    if (release) release();
  }
}

async function runLoop(config, provider, signer, dependencies, recoveryProvider) {
  const pause = dependencies.wait || wait;
  const idleIntervalMs = config.idleIntervalMs ?? config.intervalMs;
  const autoRetry = config.execute && config.continuous && config.autoRetry;
  const retryDelay = Math.max(config.intervalMs, 30000);
  const retry = (operation) => retryRpcRead(operation, pause, autoRetry);
  const halt = async (reason, details = {}) => {
    if (!autoRetry) {
      log("停止", { reason, ...details });
      process.exitCode = 2;
      return;
    }
    for (;;) {
      log("安全暂停，需人工核对", { reason, ...details, note: "不会发送新交易，请核对后手动重启。" });
      await pause(Math.max(retryDelay, 300000));
    }
  };
  const contracts = await retry(() => (dependencies.connectContracts || connectContracts)(provider, config));
  const stateReader = dependencies.readState || readState;
  const connectedVault = signer ? contracts.vault.connect(signer) : contracts.vault;
  const connectedBuyback = signer && contracts.buyback ? contracts.buyback.connect(signer) : contracts.buyback;
  const journal = dependencies.transactionJournal || (signer instanceof ethers.Wallet
    ? transactionJournal(config.chainId, signer.address) : null);
  const getState = () => stateReader(provider, contracts, config);
  const recover = (record, original, spent) => recoverTransaction(provider, record, original, {
    backup: recoveryProvider,
    pause: sent => pause(sent ? Math.min(config.intervalMs, retryDelay) : retryDelay), retry, log,
    canBroadcast: async () => {
      const target = record.action === "swap" ? contracts.buyback : contracts.vault;
      if (!target || original.to.toLowerCase() !== (await target.getAddress()).toLowerCase()) return false;
      const state = await getState();
      const balance = await provider.getBalance(signer.address);
      return (original.type !== 1 || config.worldAccessList) &&
        chooseAction(state, config) === record.action && progressFingerprint(state) === record.fingerprint &&
        reserveGasLimit(original.gasLimit, original.gasPrice, config, spent, balance).ok;
    }
  });
  const sameCall = (a, b) => a.to?.toLowerCase() === b.to?.toLowerCase() && a.data === b.data && a.value === b.value;
  let spent = 0n;
  let submitted = 0;
  let unobservedProgress = 0;
  let consecutiveFailedTransactions = 0;
  log("启动", {
    network: config.network, chainId: config.chainId, mode: config.execute ? "execute" : "dry-run",
    vault: contracts.bundle.vault, bundleId: config.bundleId,
    keeper: signer ? signer.address : null, batch: config.batch,
    worldMode: config.worldMode, worldBatch: config.worldBatch, founderDays: config.founderDays,
    maxTransactionsPerRun: config.maxTxs,
    retrySwapQueue: config.retrySwapQueue, swapBatch: config.swapBatch,
    idleIntervalSeconds: idleIntervalMs / 1000, intervalSeconds: config.intervalMs / 1000,
    maxTotalBNBPerRun: config.execute ? (config.maxTotal === null ? "不限" : ethers.formatEther(config.maxTotal)) : null
  });
  const pending = journal?.load();
  if (pending) {
    if (!autoRetry) {
      await halt("pending_recovery_requires_auto_retry");
      return;
    }
    const original = verifyRecord(pending, config.chainId, signer.address);
    const result = await recover(pending, original, spent);
    if (!result.receipt) {
      await halt(result.reason, { hash: original.hash });
      return;
    }
    const { tx, receipt } = result;
    const after = await retry(() => stateReader(provider, contracts, config, receipt.blockNumber, receipt.blockHash));
    let swapFailed = false;
    if (receipt.status === 1 && sameCall(tx, original)) {
      const prior = JSON.parse(pending.fingerprint);
      if (pending.action === "swap") {
        const events = swapReceiptEvents(receipt, original.to);
        const priorSwapIndex = prior.swapIndex;
        if (!events || (!events.completed && !events.failed) ||
            (events.completed && (priorSwapIndex == null || typeof after.swapIndex !== "bigint" ||
              after.swapIndex < BigInt(priorSwapIndex) + BigInt(events.completed)))) {
          await halt("swap_no_progress", { hash: tx.hash });
          return;
        }
        swapFailed = events.failed > 0;
      } else if (pending.finalizing && after.dividendIndex <= BigInt(prior.index)) {
        await halt("finalization_not_observed", { hash: tx.hash });
        return;
      } else if (original.type === 1 && !hasWorldSettlementProgress({
        bnbEpoch: BigInt(prior.bnbEpoch), tokenEpoch: BigInt(prior.tokenEpoch),
        founderDay: BigInt(prior.founderDay), poolCursor: BigInt(prior.poolCursor), poolPrepared: prior.poolPrepared
      }, after)) {
        await halt("access_list_no_progress", { hash: tx.hash });
        return;
      } else if (progressFingerprint(after) === pending.fingerprint) {
        await halt("progress_not_observable", { hash: tx.hash });
        return;
      }
    }
    spent += receipt.gasUsed * receipt.gasPrice;
    submitted++;
    journal.clear();
    log("已核对上次待确认交易", { hash: tx.hash, originalHash: original.hash, replaced: !!result.replaced,
      status: receipt.status, spentBNB: ethers.formatEther(spent) });
    if ((config.maxTxs !== 0 && submitted >= config.maxTxs) ||
        (config.maxTotal !== null && spent >= config.maxTotal)) return;
    if (swapFailed || receipt.status === 0) await pause(swapFailed ? FAILED_TRANSACTION_COOLDOWN_MS : retryDelay);
  }
  while (true) {
    const before = await retry(() => stateReader(provider, contracts, config));
    const action = chooseAction(before, config);
    log("链上状态", { ...before, action });
    if (action.startsWith("blocked_")) {
      if (autoRetry) {
        log("暂停并等待重新检查", { reason: action, waitSeconds: retryDelay / 1000, note: "不发送交易。" });
        await pause(retryDelay);
        continue;
      }
      log("停止", { reason: action, note: "请先人工检查，不自动反复重试回购或异常游标。" });
      process.exitCode = 2;
      return;
    }
    if (action === "idle") {
      if (!config.continuous || !config.execute) {
        log("当前无待结算任务");
        return;
      }
      await pause(idleIntervalMs);
      continue;
    }
    if (!config.execute) {
      if (config.observe) {
        log("只读检查结束", { note: "未模拟、未发送交易" });
        return;
      }
      const call = action === "world" ? worldCall(config)
        : { name: action === "dividend" ? "settleGlobalDividendOrders" : "retryPendingSwapJobs",
          args: [action === "dividend" ? config.batch : config.swapBatch] };
      const method = action === "swap" ? connectedBuyback[call.name] : connectedVault[call.name];
      const simulated = await retry(() => method.staticCall(...call.args));
      const estimate = await retry(() => method.estimateGas(...call.args));
      log("只读模拟", { action, batch: action === "world" && isAdjustableWorld(config.worldMode) ? call.args[1] : call.args[0],
        simulated: action === "world" && config.worldMode === "batch" ? simulated.join(" / ") : simulated,
        worldMode: config.worldMode, founderDays: config.founderDays, estimatedGas: estimate,
        note: action === "swap" ? "尝试数不代表成功；未发送交易。" : "未发送交易" });
      return;
    }
    if (config.maxTxs !== 0 && submitted >= config.maxTxs) {
      log("停止", { reason: "run_transaction_limit", submitted, spentBNB: ethers.formatEther(spent) });
      return;
    }
    const [latestNonce, pendingNonce, balance, fees] = await retry(() => Promise.all([
      provider.getTransactionCount(signer.address, "latest"),
      provider.getTransactionCount(signer.address, "pending"),
      provider.getBalance(signer.address), provider.getFeeData()
    ]));
    if (pendingNonce !== latestNonce) {
      if (autoRetry) {
        log("等待待确认交易", { latestNonce, pendingNonce, waitSeconds: retryDelay / 1000 });
        await pause(retryDelay);
        continue;
      }
      log("停止", { reason: "pending_nonce", latestNonce, pendingNonce });
      process.exitCode = 2;
      return;
    }
    if (fees.gasPrice == null) throw new Error("RPC 未返回可用 Gas 单价");
    let plan = action === "swap"
      ? await retry(() => prepareSwapTransaction(
        contracts.buyback, signer, before, config, spent, balance, fees.gasPrice
      ))
      : await retry(() => prepareTransaction(
        connectedVault, action, config, spent, balance, fees.gasPrice, before
      ));
    if (!plan.ok && action === "world" && config.worldAccessList &&
        (plan.reason === "tx_gas_limit" || plan.reason.startsWith("simulation_or_estimate_"))) {
      plan = await retry(() => prepareWorldAccessList(
        provider, connectedVault, signer, before, config, spent, balance, fees.gasPrice, latestNonce
      ));
    }
    if (!plan.ok) {
      if (autoRetry && plan.reason !== "run_budget_limit") {
        log("预检未通过，稍后重新检查", { ...plan, reason: plan.reason, waitSeconds: retryDelay / 1000, note: "未发送交易。" });
        await pause(retryDelay);
        continue;
      }
      log("停止", { ...plan, reason: plan.reason, action, submitted, spentBNB: ethers.formatEther(spent) });
      process.exitCode = 2;
      return;
    }
    const latest = await retry(() => stateReader(provider, contracts, config));
    if (chooseAction(latest, config) !== action || progressFingerprint(latest) !== progressFingerprint(before)) {
      log("状态已变化，重新检查");
      await pause(config.intervalMs);
      continue;
    }
    if (plan.accessList) {
      plan = await retry(() => evaluateWorldAccessList(
        connectedVault, config, spent, balance, fees.gasPrice, plan.accessList, latestNonce
      ));
      if (!plan.ok) {
        if (autoRetry && plan.reason !== "run_budget_limit") {
          log("预检未通过，稍后重新检查", { ...plan, reason: plan.reason, waitSeconds: retryDelay / 1000, note: "未发送交易。" });
          await pause(retryDelay);
          continue;
        }
        log("停止", { ...plan, reason: plan.reason, submitted, spentBNB: ethers.formatEther(spent) });
        process.exitCode = 2;
        return;
      }
      const [confirmedNonce, currentPendingNonce] = await retry(() => Promise.all([
        provider.getTransactionCount(signer.address, "latest"),
        provider.getTransactionCount(signer.address, "pending")
      ]));
      if (confirmedNonce !== latestNonce || currentPendingNonce !== latestNonce) {
        if (autoRetry) {
          log("暂停并等待重新检查", { reason: "access_list_nonce_changed", waitSeconds: retryDelay / 1000, note: "未发送交易。" });
          await pause(retryDelay);
          continue;
        }
        log("停止", { reason: "access_list_nonce_changed", submitted, spentBNB: ethers.formatEther(spent) });
        process.exitCode = 2;
        return;
      }
      log("礼池访问列表", {
        addresses: plan.accessList.length, storageKeys: plan.storageKeys,
        estimate: plan.estimate, gasLimit: plan.gasLimit, transactionBytes: plan.transactionBytes,
        tightGas: plan.tightGas
      });
    }
    if (action === "swap") {
      const [confirmedNonce, currentPendingNonce] = await retry(() => Promise.all([
        provider.getTransactionCount(signer.address, "latest"),
        provider.getTransactionCount(signer.address, "pending")
      ]));
      if (confirmedNonce !== latestNonce || currentPendingNonce !== latestNonce) {
        await halt("pending_nonce");
        return;
      }
    }
    if (plan.finalizing) log("订单收尾");
    log("准备提交", {
      action, batch: plan.batch, estimatedGas: plan.estimate, gasLimit: plan.gasLimit,
      worldMode: config.worldMode, founderDays: config.founderDays,
      gasPriceGwei: ethers.formatUnits(fees.gasPrice, "gwei"),
      maximumCostBNB: ethers.formatEther(plan.maxCost)
    });
    const call = action === "world" ? (plan.call || worldCall(config))
      : { name: action === "dividend" ? "settleGlobalDividendOrders" : "retryPendingSwapJobs", args: [plan.batch] };
    const method = action === "swap" ? connectedBuyback[call.name] : connectedVault[call.name];
    let tx;
    let receipt;
    const durable = autoRetry && journal;
    if (durable) {
      const startBlock = Math.max(0, (await retry(() => provider.getBlockNumber())) - 1);
      const request = await method.populateTransaction(...call.args);
      const raw = await signer.signTransaction({
        to: request.to, data: request.data, value: 0n, chainId: config.chainId, nonce: latestNonce,
        gasLimit: plan.gasLimit, gasPrice: fees.gasPrice, type: plan.accessList ? 1 : 0,
        ...(plan.accessList ? { accessList: plan.accessList } : {})
      });
      const record = { raw, hash: ethers.keccak256(raw), startBlock, action, finalizing: !!plan.finalizing,
        fingerprint: progressFingerprint(before) };
      const original = verifyRecord(record, config.chainId, signer.address);
      journal.save(record);
      const result = await recover(record, original, spent);
      if (!result.receipt) {
        await halt(result.reason, { hash: original.hash });
        return;
      }
      ({ tx, receipt } = result);
      if (result.replaced && !sameCall(tx, original)) {
        spent += receipt.gasUsed * receipt.gasPrice;
        submitted++;
        journal.clear();
        log("已核对同 nonce 替换交易，将重新预检", { hash: tx.hash, originalHash: original.hash,
          status: receipt.status, spentBNB: ethers.formatEther(spent) });
        if ((config.maxTxs !== 0 && submitted >= config.maxTxs) ||
            (config.maxTotal !== null && spent >= config.maxTotal)) return;
        await pause(receipt.status === 0 ? retryDelay : config.intervalMs);
        continue;
      }
    } else {
      try {
        const overrides = { gasLimit: plan.gasLimit, gasPrice: fees.gasPrice };
        if (plan.accessList) {
          overrides.type = 1;
          overrides.accessList = plan.accessList;
          overrides.nonce = latestNonce;
        }
        if (action === "swap") overrides.nonce = latestNonce;
        tx = await method(...call.args, overrides);
      } catch (error) {
        await halt("submission_uncertain", { code: error.code || "unknown" });
        return;
      }
    }
    submitted++;
    if (!receipt) log("交易已提交", { hash: tx.hash, nonce: tx.nonce });
    while (!receipt) {
      try {
        receipt = await tx.wait(1, config.confirmTimeoutMs);
        break;
      } catch (error) {
        if (autoRetry && error.code !== "TRANSACTION_REPLACED" && error.receipt?.status === 0) {
          receipt = error.receipt;
          break;
        }
        if (!autoRetry || error.receipt || error.code === "TRANSACTION_REPLACED") {
          await halt("confirmation_uncertain", { hash: tx.hash, code: error.code || "unknown" });
          return;
        }
        log("等待交易确认", { hash: tx.hash, code: error.code || "unknown", waitSeconds: retryDelay / 1000, note: "只查询原交易，不重复发送。" });
        await pause(retryDelay);
      }
    }
    if (autoRetry && receipt?.status === 0) {
      let verified;
      try {
        const chainReceipt = await retry(() => provider.getTransactionReceipt(tx.hash));
        const block = chainReceipt && await retry(() => provider.getBlock(chainReceipt.blockNumber));
        const latestNonce = await retry(() => provider.getTransactionCount(signer.address, "latest"));
        if (chainReceipt?.status === 0 && ethers.isHexString(tx.hash, 32) &&
            chainReceipt.hash?.toLowerCase() === tx.hash.toLowerCase() &&
            chainReceipt.from?.toLowerCase() === signer.address.toLowerCase() &&
            Number.isSafeInteger(chainReceipt.blockNumber) && chainReceipt.blockNumber >= 0 &&
            ethers.isHexString(chainReceipt.blockHash, 32) &&
            block?.hash?.toLowerCase() === chainReceipt.blockHash.toLowerCase() &&
            Number.isSafeInteger(tx.nonce) && latestNonce > tx.nonce &&
            typeof chainReceipt.gasUsed === "bigint" && chainReceipt.gasUsed > 0n &&
            typeof chainReceipt.gasPrice === "bigint" && chainReceipt.gasPrice > 0n) {
          verified = chainReceipt;
        }
      } catch (error) {
        log("失败回执核验异常", { hash: tx.hash, code: error.code || "unknown" });
      }
      if (!verified) {
        await halt("transaction_failed_or_cost_unknown", { hash: tx.hash });
        return;
      }
      if (durable) journal.clear();
      spent += verified.gasUsed * verified.gasPrice;
      consecutiveFailedTransactions++;
      unobservedProgress = 0;
      const cooldown = consecutiveFailedTransactions >= FAILED_TRANSACTION_COOLDOWN_COUNT;
      log("交易已确认失败，等待后重新检查", {
        hash: tx.hash, costBNB: ethers.formatEther(verified.gasUsed * verified.gasPrice),
        spentBNB: ethers.formatEther(spent), consecutiveFailures: consecutiveFailedTransactions,
        waitSeconds: (cooldown ? FAILED_TRANSACTION_COOLDOWN_MS : retryDelay) / 1000,
        note: "将重新读取链上状态并预检，不重复发送原交易。"
      });
      if ((config.maxTxs !== 0 && submitted >= config.maxTxs) ||
          (config.maxTotal !== null && spent >= config.maxTotal)) {
        log("停止", { reason: "run_limit", submitted, spentBNB: ethers.formatEther(spent) });
        return;
      }
      await pause(cooldown ? FAILED_TRANSACTION_COOLDOWN_MS : retryDelay);
      if (cooldown) consecutiveFailedTransactions = 0;
      continue;
    }
    if (!receipt || receipt.status !== 1 || receipt.gasPrice == null ||
        !Number.isSafeInteger(receipt.blockNumber) || receipt.blockNumber < 0) {
      await halt("transaction_failed_or_cost_unknown", { hash: tx.hash });
      return;
    }
    const cost = receipt.gasUsed * receipt.gasPrice;
    spent += cost;
    consecutiveFailedTransactions = 0;
    const after = await retry(() => stateReader(
      provider, contracts, config, receipt.blockNumber, receipt.blockHash
    ));
    let swapEvents;
    if (action === "swap") {
      swapEvents = swapReceiptEvents(receipt, await contracts.buyback.getAddress());
      if (!swapEvents || (swapEvents.completed === 0 && swapEvents.failed === 0) ||
          typeof after.swapIndex !== "bigint" ||
          (swapEvents.completed > 0 && after.swapIndex < before.swapIndex + BigInt(swapEvents.completed))) {
        await halt("swap_no_progress", { hash: tx.hash });
        return;
      }
    }
    const progressed = action === "swap" ? swapEvents.completed > 0
      : plan.accessList ? hasWorldSettlementProgress(before, after)
        : progressFingerprint(after) !== progressFingerprint(before);
    unobservedProgress = progressed ? 0 : unobservedProgress + 1;
    log("交易已确认", {
      hash: tx.hash, gasUsed: receipt.gasUsed, costBNB: ethers.formatEther(cost),
      spentBNB: ethers.formatEther(spent), progressed, after
    });
    if (action === "swap") {
      log("回购队列处理", {
        completed: swapEvents.completed, failed: swapEvents.failed,
        pending: String(after.pendingSwapJobs),
        note: swapEvents.failed ? "队首仍失败，将等待 30 分钟后重新检查，不立即反复交易。" : "已按回执事件核对。"
      });
      unobservedProgress = 0;
      if (swapEvents.failed) {
        if (!autoRetry) {
          await halt("swap_no_progress", { hash: tx.hash });
          return;
        }
        if (durable) journal.clear();
        if ((config.maxTxs !== 0 && submitted >= config.maxTxs) ||
            (config.maxTotal !== null && spent >= config.maxTotal)) {
          log("停止", { reason: "run_limit", submitted, spentBNB: ethers.formatEther(spent) });
          return;
        }
        await pause(FAILED_TRANSACTION_COOLDOWN_MS);
        continue;
      }
    }
    if (plan.finalizing && after.dividendIndex <= before.dividendIndex) {
      await halt("finalization_not_observed", { hash: tx.hash, submitted, spentBNB: ethers.formatEther(spent) });
      return;
    }
    if (plan.accessList && !progressed) {
      await halt("access_list_no_progress", { hash: tx.hash, submitted, spentBNB: ethers.formatEther(spent) });
      return;
    }
    if (unobservedProgress >= 2) {
      await halt("progress_not_observable", { note: "部分复投轮次游标不可见，请人工检查后再启动。" });
      return;
    }
    if (durable) journal.clear();
    if ((config.maxTxs !== 0 && submitted >= config.maxTxs) ||
        (config.maxTotal !== null && spent >= config.maxTotal)) {
      log("停止", { reason: "run_limit", submitted, spentBNB: ethers.formatEther(spent) });
      return;
    }
    await pause(config.intervalMs);
  }
}

if (require.main === module) {
  Promise.resolve().then(() => run(readConfig(process.env))).catch((error) => {
    log("执行失败", { code: error.code || "error", message: safeError(error) });
    process.exitCode = 1;
  });
}

module.exports = {
  readConfig, chooseAction, batchCandidates, reserveGas, progressFingerprint,
  hasWorldSettlementProgress, isDividendFinalizationPending, prepareTransaction, prepareWorldAccessList, evaluateWorldAccessList,
  reserveAccessListGas, accessListTransactionSize, acquireLock, safeError, isTransientRpcError, retryRpcRead,
  prepareSwapTransaction, swapReceiptEvents, run
};
