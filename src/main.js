import { createChart } from "lightweight-charts";
import bs58 from "bs58";
import { FRAMES, loadCandles } from "./candles.js";
import { DEFAULT_FILTERS, matches, readBound } from "./filters.js";
import { formatAge, formatMc, formatSol, shortWallet } from "./format.js";
import { eventsFromBytes, unwrapLogs, unwrapNotification } from "./parse.js";
import { loadMarket, loadMint, solPriceUsd, wsUrl, describePool } from "./rpc.js";

const KEY = "heliusApiKey";
const MAX_TRADES = 8000;
const MAX_ROWS = 300;

const apiKeyInput = document.querySelector("#apiKey");
const caInput = document.querySelector("#ca");
const watchButton = document.querySelector("#watch");
const stopButton = document.querySelector("#stop");
const statusEl = document.querySelector("#status");
const coinName = document.querySelector("#coinName");
const mcNow = document.querySelector("#mcNow");
const boards = document.querySelector("#boards");
const chartEl = document.querySelector("#chart");
const chartNote = document.querySelector("#chartNote");
const framesEl = document.querySelector("#frames");
const addColumnButton = document.querySelector("#addColumn");
const coinLink = document.querySelector("#coinLink");
const coinAddress = document.querySelector("#coinAddress");
const infoButton = document.querySelector("#info");
const infoPop = document.querySelector("#infoPop");
const toast = document.querySelector("#toast");

const chart = createChart(chartEl, {
  width: chartEl.clientWidth,
  height: 380,
  layout: { background: { color: "#13171d" }, textColor: "#8d98a6" },
  grid: { vertLines: { color: "#222833" }, horzLines: { color: "#222833" } },
  rightPriceScale: { borderColor: "#262d37" },
  timeScale: { borderColor: "#262d37", timeVisible: true, secondsVisible: true, barSpacing: 8, rightOffset: 3 },
  localization: { priceFormatter: (price) => formatMc(price) },
  crosshair: { mode: 0 },
});
const series = chart.addCandlestickSeries({
  upColor: "#3ddc97",
  downColor: "#ff5d73",
  borderUpColor: "#3ddc97",
  borderDownColor: "#ff5d73",
  wickUpColor: "#3ddc97",
  wickDownColor: "#ff5d73",
});
new ResizeObserver(() => {
  chart.applyOptions({ width: chartEl.clientWidth });
}).observe(chartEl);

const state = {
  watching: false,
  mint: "",
  decimals: 6,
  supply: 1_000_000_000,
  solUsd: 0,
  pools: new Map(),
  spot: null,
  trades: [],
  seen: new Set(),
  socket: null,
  reconnectTimer: 0,
  tickTimer: 0,
  priceTimer: 0,
  backoff: 1000,
  candle: null,
  lastTime: 0,
  frame: "1s",
  chartToken: 0,
  chartReady: false,
  candleCount: 0,
  curveComplete: false,
};

const WINDOWS = { "1s": 180, "1m": 180, "5m": 144, "1h": 72, "12h": 48, "1d": 60 };

const filters = DEFAULT_FILTERS.map((filter) => ({ ...filter }));

function setStatus(text) {
  statusEl.textContent = text;
}

function marketCap() {
  if (!state.spot || !state.supply) return null;
  if (state.spot.mode === "usd") return state.spot.priceQuote * state.supply;
  if (!state.solUsd) return null;
  return state.spot.priceQuote * state.supply * state.solUsd;
}

function showMc() {
  const mc = marketCap();
  mcNow.textContent = mc == null ? "—" : formatMc(mc);
  return mc;
}

function candleStamp(time) {
  const size = FRAMES.find((frame) => frame.id === state.frame)?.seconds || 1;
  return Math.floor(time / size) * size;
}

function pushCandle(time, price, fromTrade) {
  if (!state.chartReady || !Number.isFinite(price) || price <= 0) return;
  let stamp = candleStamp(time);
  if (stamp < state.lastTime) stamp = state.lastTime;
  if (!state.candle || state.candle.time !== stamp) {
    const open = state.candle ? state.candle.close : price;
    state.candle = {
      time: stamp,
      open,
      high: Math.max(open, price),
      low: Math.min(open, price),
      close: price,
    };
  } else if (fromTrade) {
    state.candle.high = Math.max(state.candle.high, price);
    state.candle.low = Math.min(state.candle.low, price);
    state.candle.close = price;
  } else {
    return;
  }
  state.lastTime = stamp;
  series.update(state.candle);
}

function resetChart() {
  state.chartReady = false;
  state.chartToken += 1;
  state.candle = null;
  state.lastTime = 0;
  state.candleCount = 0;
  series.setData([]);
  chartNote.textContent = "";
}

async function loadChart() {
  if (!state.mint) return;
  const token = ++state.chartToken;
  const frame = state.frame;
  const mint = state.mint;
  state.chartReady = false;
  chartNote.textContent = "Loading chart history…";
  try {
    const result = await loadCandles({
      apiKey: apiKeyInput.value.trim(),
      mint,
      frame,
      supply: state.supply,
      decimals: state.decimals,
      solUsd: state.solUsd,
      curveComplete: state.curveComplete,
    });
    if (token !== state.chartToken || mint !== state.mint || frame !== state.frame) return;
    series.setData(result.candles);
    state.candle = result.candles.at(-1) || null;
    state.lastTime = state.candle?.time || 0;
    state.candleCount = result.candles.length;
    state.chartReady = true;
    chart.applyOptions({ timeScale: { secondsVisible: frame === "1s" } });
    const count = result.candles.length;
    const windowSize = WINDOWS[frame] || 180;
    if (count > windowSize) {
      chart.timeScale().setVisibleRange({
        from: result.candles[count - windowSize].time,
        to: result.candles[count - 1].time,
      });
    } else if (count) {
      chart.timeScale().fitContent();
    }
    const mc = marketCap();
    if (mc != null) pushCandle(Math.floor(Date.now() / 1000), mc, true);
    chartNote.textContent = result.truncated
      ? `${count} candles, latest trades only. Use 1m or higher for the full life of the coin.`
      : count
        ? `${count} candles`
        : "No chart history yet";
  } catch (error) {
    if (token !== state.chartToken) return;
    state.chartReady = true;
    chartNote.textContent = error.message || "Chart history failed";
  }
}

function renderBoards() {
  for (const board of boards.querySelectorAll(".board")) {
    const index = Number(board.dataset.index);
    const filter = {
      type: filters[index].type,
      min: readBound(filters[index].min),
      max: readBound(filters[index].max),
    };
    const rows = state.trades.filter((trade) => matches(trade, filter)).slice(0, MAX_ROWS);
    const body = board.querySelector("tbody");
    const empty = board.querySelector(".empty");
    body.replaceChildren();
    empty.hidden = rows.length > 0;
    for (const trade of rows) {
      const tr = document.createElement("tr");
      const sideClass = trade.side === "buy" ? "buy" : "sell";
      tr.innerHTML = `
        <td>${formatAge(trade.time * 1000)}</td>
        <td class="${sideClass}">${trade.side === "buy" ? "Buy" : "Sell"}</td>
        <td>${formatMc(trade.mc)}</td>
        <td class="${sideClass}">${formatSol(trade.sol)}</td>`;
      const walletCell = document.createElement("td");
      const wallet = document.createElement("button");
      wallet.type = "button";
      wallet.className = "trader";
      wallet.textContent = shortWallet(trade.user);
      wallet.dataset.wallet = trade.user || "";
      walletCell.appendChild(wallet);
      tr.appendChild(walletCell);
      body.appendChild(tr);
    }
  }
}

function createBoard(index) {
  const filter = filters[index];
  const board = document.createElement("section");
  board.className = "board";
  board.dataset.index = String(index);
  board.innerHTML = `
    <header>
      <div class="filters">
        <select data-field="type">
          <option value="all">All</option>
          <option value="buy">Buy</option>
          <option value="sell">Sell</option>
        </select>
        <input data-field="min" inputmode="decimal" placeholder="Min SOL" />
        <input data-field="max" inputmode="decimal" placeholder="Max SOL" />
      </div>
    </header>
    <div class="rows">
      <table>
        <thead>
          <tr><th>Age</th><th>Type</th><th>MC</th><th>Total SOL</th><th>Trader</th></tr>
        </thead>
        <tbody></tbody>
      </table>
      <div class="empty">No trades in this range yet</div>
    </div>`;
  const type = board.querySelector('[data-field="type"]');
  const min = board.querySelector('[data-field="min"]');
  const max = board.querySelector('[data-field="max"]');
  type.value = filter.type;
  min.value = filter.min;
  max.value = filter.max;
  const sync = () => {
    filters[index].type = type.value;
    filters[index].min = min.value;
    filters[index].max = max.value;
    renderBoards();
  };
  type.addEventListener("change", sync);
  min.addEventListener("input", sync);
  max.addEventListener("input", sync);
  return board;
}

function buildBoards() {
  boards.replaceChildren();
  filters.forEach((_, index) => boards.appendChild(createBoard(index)));
  renderBoards();
}

let toastTimer = 0;

function showCopied() {
  toast.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast.hidden = true;
  }, 1600);
}

async function copyWallet(address) {
  try {
    await navigator.clipboard.writeText(address);
  } catch {
    const area = document.createElement("textarea");
    area.value = address;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.left = "-9999px";
    document.body.appendChild(area);
    area.select();
    document.execCommand("copy");
    area.remove();
  }
  showCopied();
}

function addColumn() {
  filters.push({ type: "all", min: "", max: "" });
  boards.appendChild(createBoard(filters.length - 1));
  renderBoards();
}

function tradeTime(time) {
  if (!time || time < 1_000_000_000) return Math.floor(Date.now() / 1000);
  if (time > 10_000_000_000) return Math.floor(time / 1000);
  return Math.floor(time);
}

function addTrade(trade) {
  const key = `${trade.signature}:${trade.user}:${trade.side}:${trade.sol}`;
  if (state.seen.has(key)) return;
  state.seen.add(key);
  state.trades.unshift(trade);
  if (state.trades.length > MAX_TRADES) {
    const dropped = state.trades.pop();
    state.seen.delete(`${dropped.signature}:${dropped.user}:${dropped.side}:${dropped.sol}`);
  }
  showMc();
  if (state.chartReady) pushCandle(trade.time, trade.mc || marketCap(), true);
  renderBoards();
  if (state.watching) {
    const count = state.trades.length;
    setStatus(`Watching ${shortWallet(state.mint)} from now. ${count} trade${count === 1 ? "" : "s"}.`);
  }
}

function applySpot(spot) {
  state.spot = spot;
  const mc = showMc();
  if (mc != null) pushCandle(Math.floor(Date.now() / 1000), mc, true);
}

async function ensurePool(poolAddress) {
  if (state.pools.has(poolAddress)) return state.pools.get(poolAddress) || null;
  try {
    const pool = await describePool(apiKeyInput.value, poolAddress, state.mint, state.decimals);
    state.pools.set(poolAddress, pool || false);
    return pool;
  } catch {
    return null;
  }
}

function solFromEvent(event, pool) {
  if (event.kind === "curve") return event.sol;
  const decimals = pool?.quoteDecimals ?? 9;
  const quote = event.quoteRaw / 10 ** decimals;
  if (!pool || pool.mode === "sol") return quote;
  if (!state.solUsd) return null;
  return quote / state.solUsd;
}

function spotFromEvent(event, pool) {
  if (event.kind === "curve") {
    if (event.virtualToken <= 0) return null;
    return {
      mode: "sol",
      priceQuote: event.virtualSol / 1e9 / (event.virtualToken / 10 ** state.decimals),
    };
  }
  if (!pool || event.poolBase <= 0) return null;
  const baseDecimals = pool.baseDecimals || state.decimals;
  return {
    mode: pool.mode,
    priceQuote: (event.poolQuote / 10 ** pool.quoteDecimals) / (event.poolBase / 10 ** baseDecimals),
  };
}

async function onNotification(message) {
  if (message.id && message.error) {
    setStatus(message.error.message || "Helius rejected the subscription");
    return;
  }
  const parsed = unwrapLogs(message) || unwrapNotification(message);
  if (!parsed) return;
  for (const event of parsed.events) {
    if (event.kind === "curve" && event.mint !== state.mint) continue;
    let pool = null;
    if (event.kind === "amm") {
      pool = await ensurePool(event.pool);
      if (!pool) continue;
    }
    const sol = solFromEvent(event, pool);
    if (!Number.isFinite(sol) || sol < 0) continue;
    const spot = spotFromEvent(event, pool);
    if (spot) applySpot(spot);
    const mc = marketCap();
    addTrade({
      signature: parsed.signature,
      side: event.side,
      sol,
      user: event.user,
      time: tradeTime(event.time),
      mc: mc ?? 0,
    });
  }
}

function connect() {
  if (!state.watching) return;
  const socket = new WebSocket(wsUrl(apiKeyInput.value));
  state.socket = socket;
  socket.addEventListener("open", () => {
    state.backoff = 1000;
    setStatus(`Watching ${shortWallet(state.mint)} from now. Older trades are not loaded.`);
    socket.send(JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "logsSubscribe",
      params: [{ mentions: [state.mint] }, { commitment: "confirmed" }],
    }));
  });
  socket.addEventListener("message", (event) => {
    try {
      Promise.resolve(onNotification(JSON.parse(event.data))).catch((error) => {
        setStatus(error.message || "Could not read a trade");
      });
    } catch (error) {
      setStatus(error.message || "Could not read a trade");
    }
  });
  socket.addEventListener("close", () => {
    if (!state.watching || state.socket !== socket) return;
    setStatus("Connection dropped. Reconnecting.");
    state.reconnectTimer = window.setTimeout(connect, state.backoff);
    state.backoff = Math.min(state.backoff * 2, 10000);
  });
  socket.addEventListener("error", () => {
    setStatus("Helius connection failed. Check the key.");
  });
}

function stop({ keepRows = true } = {}) {
  state.watching = false;
  window.clearTimeout(state.reconnectTimer);
  window.clearInterval(state.tickTimer);
  window.clearInterval(state.priceTimer);
  if (state.socket) {
    state.socket.close();
    state.socket = null;
  }
  if (!keepRows) {
    state.trades = [];
    state.seen.clear();
    state.spot = null;
    state.pools = new Map();
    resetChart();
    showMc();
    renderBoards();
  }
}

async function refreshSol() {
  try {
    state.solUsd = await solPriceUsd();
    showMc();
    const mc = marketCap();
    if (mc != null && state.watching) pushCandle(Math.floor(Date.now() / 1000), mc, false);
  } catch {
    // The next trade still arrives. Market cap waits for a SOL price.
  }
}

function validMint(value) {
  try {
    const bytes = bs58.decode(value.trim());
    return bytes.length === 32;
  } catch {
    return false;
  }
}

async function watch() {
  const apiKey = apiKeyInput.value.trim();
  const mint = caInput.value.trim();
  if (!apiKey) {
    setStatus("Enter a Helius key first.");
    return;
  }
  if (!validMint(mint)) {
    setStatus("That coin address is not a Solana address.");
    return;
  }
  localStorage.setItem(KEY, apiKey);
  if (mint !== state.mint && filters.length > DEFAULT_FILTERS.length) {
    filters.length = DEFAULT_FILTERS.length;
    buildBoards();
  }
  stop({ keepRows: false });
  state.watching = true;
  state.mint = mint;
  setStatus("Reading the current market cap, then listening for new trades.");
  try {
    await refreshSol();
    if (!state.watching) return;
    const mintInfo = await loadMint(apiKey, mint);
    if (!state.watching) return;
    state.decimals = mintInfo.decimals;
    state.supply = mintInfo.supply;
    coinName.textContent = mintInfo.symbol;
    const market = await loadMarket(apiKey, mint, mintInfo.decimals);
    if (!state.watching) return;
    state.pools = market.pools;
    state.curveComplete = Boolean(market.curve?.complete);
    if (market.spot) state.spot = market.spot;
    showMc();
  } catch (error) {
    if (!state.watching) return;
    setStatus(`${error.message}. Still listening for new trades.`);
  }
  if (!state.watching) return;
  state.tickTimer = window.setInterval(() => {
    const mc = marketCap();
    if (mc != null) pushCandle(Math.floor(Date.now() / 1000), mc, false);
  }, 1000);
  state.priceTimer = window.setInterval(refreshSol, 30000);
  loadChart();
  connect();
}

apiKeyInput.value = localStorage.getItem(KEY) || "";
apiKeyInput.addEventListener("input", () => {
  localStorage.setItem(KEY, apiKeyInput.value.trim());
});
watchButton.addEventListener("click", () => {
  watch();
});
stopButton.addEventListener("click", () => {
  stop({ keepRows: true });
  setStatus("Stopped. Trades already on screen stay here until you watch again.");
});
caInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") watch();
});
apiKeyInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") watch();
});

for (const frame of FRAMES) {
  const button = document.createElement("button");
  button.type = "button";
  button.dataset.frame = frame.id;
  button.textContent = frame.label;
  if (frame.id === state.frame) button.classList.add("active");
  button.addEventListener("click", () => {
    state.frame = frame.id;
    for (const item of framesEl.querySelectorAll("button")) {
      item.classList.toggle("active", item === button);
    }
    chart.applyOptions({ timeScale: { secondsVisible: frame.id === "1s" } });
    if (state.mint) loadChart();
  });
  framesEl.appendChild(button);
}

coinLink.href = `https://pump.fun/coin/${coinAddress.textContent.trim()}`;
addColumnButton.addEventListener("click", addColumn);
infoButton.addEventListener("click", (event) => {
  event.stopPropagation();
  infoPop.hidden = !infoPop.hidden;
});
document.addEventListener("click", (event) => {
  if (infoPop.hidden || infoPop.contains(event.target)) return;
  infoPop.hidden = true;
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") infoPop.hidden = true;
});
boards.addEventListener("click", (event) => {
  const button = event.target.closest("button.trader");
  if (!button) return;
  const address = button.dataset.wallet;
  if (!address) return;
  copyWallet(address);
});
buildBoards();

if (import.meta.env.DEV) {
  window.__tape = {
    state,
    filters,
    matches,
    addTrade,
    eventsFromBytes,
    renderBoards,
    formatMc,
    shortWallet,
  };
}
