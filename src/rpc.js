import bs58 from "bs58";
import { fromBase64 } from "./parse.js";
import { USDC, WSOL, ammPoolAddress, bondingCurveAddress } from "./pda.js";

export function httpUrl(apiKey) {
  return `https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(apiKey.trim())}`;
}

export function wsUrl(apiKey) {
  return `wss://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(apiKey.trim())}`;
}

export async function rpc(apiKey, method, params) {
  let delay = 600;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const response = await fetch(httpUrl(apiKey), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (response.status === 429) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay *= 2;
      continue;
    }
    if (!response.ok) throw new Error(`Helius HTTP ${response.status}`);
    const json = await response.json();
    if (json.error) throw new Error(json.error.message || "Helius RPC error");
    return json.result;
  }
  throw new Error("Helius is rate limiting chart history. Try again in a moment.");
}

export async function rpcMany(apiKey, calls) {
  let delay = 400;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await fetch(httpUrl(apiKey), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        calls.map((call, id) => ({ jsonrpc: "2.0", id, method: call.method, params: call.params })),
      ),
    });
    if (response.status === 429) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay *= 2;
      continue;
    }
    if (!response.ok) throw new Error(`Helius HTTP ${response.status}`);
    const json = await response.json();
    if (!Array.isArray(json)) throw new Error(json.error?.message || "Helius batch failed");
    const byId = new Map(json.map((item) => [item.id, item]));
    return calls.map((_, id) => byId.get(id)?.result ?? null);
  }
  throw new Error("Helius is rate limiting chart history. Try again in a moment.");
}

async function accountBytes(apiKey, address) {
  const result = await rpc(apiKey, "getAccountInfo", [address, { encoding: "base64" }]);
  const data = result?.value?.data;
  if (!data) return null;
  return fromBase64(Array.isArray(data) ? data[0] : data);
}

function u64(bytes, offset) {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 8).getBigUint64(0, true);
}

function addressAt(bytes, offset) {
  return bs58.encode(bytes.slice(offset, offset + 32));
}

export async function solPriceUsd() {
  try {
    const response = await fetch("https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDT");
    if (response.ok) {
      const price = Number((await response.json()).price);
      if (price > 0) return price;
    }
  } catch {
    // Binance can be blocked. Coinbase is the fallback.
  }
  const response = await fetch("https://api.coinbase.com/v2/prices/SOL-USD/spot");
  if (!response.ok) throw new Error("SOL price unavailable");
  const price = Number((await response.json()).data?.amount);
  if (!price) throw new Error("SOL price unavailable");
  return price;
}

export async function loadMint(apiKey, mint) {
  const [info, asset] = await Promise.all([
    rpc(apiKey, "getAccountInfo", [mint, { encoding: "jsonParsed" }]).catch(() => null),
    rpc(apiKey, "getAsset", { id: mint }).catch(() => null),
  ]);
  const parsed = info?.value?.data?.parsed?.info;
  const decimals = Number(parsed?.decimals ?? 6);
  const supplyRaw = parsed?.supply != null ? Number(parsed.supply) : 1_000_000_000 * 10 ** decimals;
  const supply = supplyRaw / 10 ** decimals;
  const symbol =
    asset?.content?.metadata?.symbol ||
    asset?.token_info?.symbol ||
    `${mint.slice(0, 4)}...${mint.slice(-4)}`;
  return { decimals, supply, symbol };
}

function curveFromBytes(bytes) {
  if (!bytes || bytes.length < 49) return null;
  const first = Number(u64(bytes, 8));
  const second = Number(u64(bytes, 16));
  const virtualToken = Math.max(first, second);
  const virtualSol = Math.min(first, second);
  if (virtualToken <= 0 || virtualSol <= 0) return null;
  return {
    virtualToken,
    virtualSol,
    complete: bytes[48] === 1,
  };
}

function poolFromBytes(bytes, mint) {
  if (!bytes || bytes.length < 203) return null;
  const at43 = addressAt(bytes, 43);
  const at75 = addressAt(bytes, 75);
  let baseMint;
  let quoteMint;
  let baseVault;
  let quoteVault;
  if (at43 === mint) {
    baseMint = at43;
    quoteMint = at75;
    baseVault = addressAt(bytes, 139);
    quoteVault = addressAt(bytes, 171);
  } else if (at75 === mint) {
    baseMint = at75;
    quoteMint = at43;
    baseVault = addressAt(bytes, 171);
    quoteVault = addressAt(bytes, 139);
  } else {
    return null;
  }
  const mode = quoteMint === USDC ? "usd" : quoteMint === WSOL ? "sol" : null;
  if (!mode) return null;
  return { baseMint, quoteMint, baseVault, quoteVault, mode, quoteDecimals: mode === "usd" ? 6 : 9 };
}

async function vaultUi(apiKey, address) {
  const result = await rpc(apiKey, "getTokenAccountBalance", [address]);
  const value = result?.value;
  if (!value) return null;
  return {
    amount: Number(value.amount),
    decimals: Number(value.decimals),
    ui: Number(value.uiAmount),
  };
}

export async function loadMarket(apiKey, mint, decimals) {
  const curveAddress = bondingCurveAddress(mint);
  const solPool = ammPoolAddress(mint, WSOL);
  const usdcPool = ammPoolAddress(mint, USDC);
  const [curveBytes, solBytes, usdcBytes] = await Promise.all([
    accountBytes(apiKey, curveAddress).catch(() => null),
    accountBytes(apiKey, solPool).catch(() => null),
    accountBytes(apiKey, usdcPool).catch(() => null),
  ]);
  const curve = curveFromBytes(curveBytes);
  const pools = new Map();
  for (const [address, bytes] of [
    [solPool, solBytes],
    [usdcPool, usdcBytes],
  ]) {
    const pool = poolFromBytes(bytes, mint);
    if (pool) pools.set(address, pool);
  }

  let spot = null;
  if (curve && !curve.complete) {
    spot = {
      mode: "sol",
      priceQuote: curve.virtualSol / 1e9 / (curve.virtualToken / 10 ** decimals),
    };
  } else if (pools.size) {
    const pool = pools.values().next().value;
    const [base, quote] = await Promise.all([
      vaultUi(apiKey, pool.baseVault),
      vaultUi(apiKey, pool.quoteVault),
    ]);
    if (base?.ui > 0 && quote?.ui > 0) {
      spot = { mode: pool.mode, priceQuote: quote.ui / base.ui };
      pool.baseDecimals = base.decimals;
    }
  } else if (curve) {
    spot = {
      mode: "sol",
      priceQuote: curve.virtualSol / 1e9 / (curve.virtualToken / 10 ** decimals),
    };
  }
  return { curve, pools, spot };
}

export async function describePool(apiKey, poolAddress, mint, decimals) {
  const bytes = await accountBytes(apiKey, poolAddress);
  const pool = poolFromBytes(bytes, mint);
  if (!pool) return null;
  pool.baseDecimals = decimals;
  return pool;
}
