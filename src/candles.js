import { eventsFromTransaction } from "./parse.js";
import { bondingCurveAddress } from "./pda.js";
import { rpc } from "./rpc.js";

export const FRAMES = [
  { id: "1s", label: "1s", seconds: 1 },
  { id: "1m", label: "1m", seconds: 60, gecko: ["minute", 1] },
  { id: "5m", label: "5m", seconds: 300, gecko: ["minute", 5] },
  { id: "1h", label: "1h", seconds: 3600, gecko: ["hour", 1] },
  { id: "12h", label: "12h", seconds: 43200, gecko: ["hour", 12] },
  { id: "1d", label: "1d", seconds: 86400, gecko: ["day", 1] },
];

const FRAME_BY_ID = new Map(FRAMES.map((frame) => [frame.id, frame]));
const MAX_PAGES = 20;

export function frameById(id) {
  return FRAME_BY_ID.get(id) || FRAMES[0];
}

function mergeRows(rows, supply) {
  const map = new Map();
  for (const row of rows) {
    const time = Number(row[0]);
    const open = Number(row[1]) * supply;
    const high = Number(row[2]) * supply;
    const low = Number(row[3]) * supply;
    const close = Number(row[4]) * supply;
    if (![time, open, high, low, close].every((value) => Number.isFinite(value) && value > 0)) continue;
    const previous = map.get(time);
    if (!previous) {
      map.set(time, { time, open, high, low, close });
    } else {
      previous.high = Math.max(previous.high, high);
      previous.low = Math.min(previous.low, low);
      previous.close = close;
    }
  }
  return [...map.values()].sort((a, b) => a.time - b.time);
}

async function geckoPool(mint) {
  const response = await fetch(
    `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${mint}/pools?page=1`,
    { headers: { accept: "application/json" } },
  );
  if (!response.ok) return null;
  const json = await response.json();
  const pool = json.data?.[0];
  if (!pool) return null;
  return pool.attributes?.address || String(pool.id || "").replace(/^solana_/, "");
}

async function geckoCandles(pool, timeframe, aggregate, supply) {
  const rows = [];
  let before = null;
  for (let page = 0; page < 6; page += 1) {
    const url = new URL(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool}/ohlcv/${timeframe}`);
    url.searchParams.set("aggregate", String(aggregate));
    url.searchParams.set("limit", "1000");
    url.searchParams.set("currency", "usd");
    if (before) url.searchParams.set("before_timestamp", String(before));
    const response = await fetch(url, { headers: { accept: "application/json" } });
    if (response.status === 429) break;
    if (!response.ok) throw new Error("Chart history is unavailable for this timeframe");
    const json = await response.json();
    const list = json.data?.attributes?.ohlcv_list || [];
    if (!list.length) break;
    rows.push(...list);
    if (list.length < 1000) break;
    before = Math.min(...list.map((row) => Number(row[0])));
  }
  return mergeRows(rows, supply);
}

function marketCapOf(event, supply, decimals, solUsd) {
  if (event.kind === "curve") {
    if (!event.virtualToken || !solUsd) return null;
    const priceSol = event.virtualSol / 1e9 / (event.virtualToken / 10 ** decimals);
    return priceSol * supply * solUsd;
  }
  if (!event.poolBase || !solUsd) return null;
  const priceSol = event.poolQuote / 1e9 / (event.poolBase / 10 ** decimals);
  return priceSol * supply * solUsd;
}

async function chainCandles(apiKey, address, mint, supply, decimals, solUsd, seconds) {
  const events = [];
  let paginationToken = null;
  let pages = 0;
  let truncated = false;
  while (pages < MAX_PAGES) {
    const options = {
      transactionDetails: "full",
      limit: 100,
      sortOrder: "desc",
      commitment: "confirmed",
      encoding: "jsonParsed",
      maxSupportedTransactionVersion: 1,
    };
    if (paginationToken) options.paginationToken = paginationToken;
    const result = await rpc(apiKey, "getTransactionsForAddress", [address, options]);
    const data = result?.data || [];
    if (!data.length) break;
    for (const tx of data) {
      if (tx.meta?.err) continue;
      for (const event of eventsFromTransaction({ meta: tx.meta, transaction: tx.transaction })) {
        if (event.kind === "curve" && event.mint !== mint) continue;
        const mc = marketCapOf(event, supply, decimals, solUsd);
        const time = Number(event.time);
        if (!mc || time < 1_000_000_000) continue;
        events.push({ time, mc });
      }
    }
    pages += 1;
    paginationToken = result.paginationToken || null;
    if (!paginationToken || data.length < 100) break;
    if (pages >= MAX_PAGES) truncated = true;
  }
  events.sort((a, b) => a.time - b.time);
  const map = new Map();
  for (const event of events) {
    const time = Math.floor(event.time / seconds) * seconds;
    const candle = map.get(time);
    if (!candle) {
      map.set(time, { time, open: event.mc, high: event.mc, low: event.mc, close: event.mc });
    } else {
      candle.high = Math.max(candle.high, event.mc);
      candle.low = Math.min(candle.low, event.mc);
      candle.close = event.mc;
    }
  }
  return {
    candles: [...map.values()].sort((a, b) => a.time - b.time),
    truncated,
  };
}

export async function loadCandles({ apiKey, mint, frame, supply, decimals, solUsd, curveComplete }) {
  const spec = frameById(frame);
  if (spec.gecko) {
    try {
      const pool = await geckoPool(mint);
      if (pool) {
        const candles = await geckoCandles(pool, spec.gecko[0], spec.gecko[1], supply);
        if (candles.length) return { candles, truncated: false, source: "gecko" };
      }
    } catch (error) {
      if (!apiKey) throw error;
    }
  }
  const address = curveComplete ? mint : bondingCurveAddress(mint);
  const built = await chainCandles(apiKey, address, mint, supply, decimals, solUsd, spec.seconds);
  return { ...built, source: "chain" };
}
