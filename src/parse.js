import { sha256 } from "@noble/hashes/sha256";
import bs58 from "bs58";

const text = new TextEncoder();

function eventDisc(name) {
  return sha256(text.encode(`event:${name}`)).slice(0, 8);
}

// Anchor writes sha256("anchor:event")[..8] as a little-endian u64 on the wire.
const anchorHash = sha256(text.encode("anchor:event")).slice(0, 8);
const ANCHOR_EVENT = Uint8Array.from(anchorHash).reverse();
const TRADE = eventDisc("TradeEvent");
const BUY = eventDisc("BuyEvent");
const SELL = eventDisc("SellEvent");

function same(a, b) {
  if (a.length < b.length) return false;
  for (let i = 0; i < b.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function u64(bytes, offset) {
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 8);
  return view.getBigUint64(0, true);
}

function i64(bytes, offset) {
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 8);
  return view.getBigInt64(0, true);
}

function pubkey(bytes, offset) {
  return bs58.encode(bytes.slice(offset, offset + 32));
}

function bodies(bytes) {
  const found = [];
  const consider = (disc, body) => {
    if (same(body, disc)) found.push({ disc, body: body.slice(8) });
  };
  consider(TRADE, bytes);
  consider(BUY, bytes);
  consider(SELL, bytes);
  if (same(bytes, ANCHOR_EVENT) && bytes.length > 16) {
    const rest = bytes.slice(8);
    consider(TRADE, rest);
    consider(BUY, rest);
    consider(SELL, rest);
  }
  return found;
}

function decodeTrade(body) {
  if (body.length < 121) return null;
  const mint = pubkey(body, 0);
  const solLamports = u64(body, 32);
  const isBuy = body[48] === 1;
  const user = pubkey(body, 49);
  const timestamp = Number(i64(body, 81));
  const virtualSol = u64(body, 89);
  const virtualToken = u64(body, 97);
  return {
    kind: "curve",
    mint,
    side: isBuy ? "buy" : "sell",
    sol: Number(solLamports) / 1e9,
    user,
    time: timestamp,
    virtualSol: Number(virtualSol),
    virtualToken: Number(virtualToken),
  };
}

function decodeAmm(body, side) {
  if (body.length < 176) return null;
  return {
    kind: "amm",
    side,
    time: Number(i64(body, 0)),
    quoteRaw: Number(u64(body, 104)),
    poolBase: Number(u64(body, 40)),
    poolQuote: Number(u64(body, 48)),
    pool: pubkey(body, 112),
    user: pubkey(body, 144),
  };
}

export function fromBase64(value) {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

export function eventsFromBytes(bytes) {
  const events = [];
  for (const item of bodies(bytes)) {
    let event = null;
    if (same(item.disc, TRADE)) event = decodeTrade(item.body);
    else if (same(item.disc, BUY)) event = decodeAmm(item.body, "buy");
    else if (same(item.disc, SELL)) event = decodeAmm(item.body, "sell");
    if (event) events.push(event);
  }
  return events;
}

function instructionBytes(ix) {
  if (!ix || typeof ix.data !== "string" || ix.parsed) return null;
  try {
    return bs58.decode(ix.data);
  } catch {
    return null;
  }
}

export function eventsFromTransaction(tx) {
  const events = [];
  const meta = tx?.meta || tx?.transaction?.meta || {};
  const message = tx?.transaction?.message || tx?.message || {};
  for (const line of meta.logMessages || []) {
    if (!line.startsWith("Program data: ")) continue;
    try {
      events.push(...eventsFromBytes(fromBase64(line.slice("Program data: ".length).trim())));
    } catch {
      // Ignore a log line that is not base64.
    }
  }
  const groups = [{ instructions: message.instructions || [] }, ...(meta.innerInstructions || [])];
  for (const group of groups) {
    for (const ix of group.instructions || []) {
      const bytes = instructionBytes(ix);
      if (bytes) events.push(...eventsFromBytes(bytes));
    }
  }
  return events;
}

export function eventsFromLogs(logs) {
  const events = [];
  for (const line of logs || []) {
    if (!line.startsWith("Program data: ")) continue;
    try {
      events.push(...eventsFromBytes(fromBase64(line.slice("Program data: ".length).trim())));
    } catch {
      // A log line that is not an event.
    }
  }
  return events;
}

export function unwrapLogs(message) {
  const value = message?.params?.result?.value;
  if (!value?.signature || value.err) return null;
  const events = eventsFromLogs(value.logs);
  if (!events.length) return null;
  return { signature: value.signature, events };
}

export function unwrapNotification(message) {
  const result = message?.params?.result;
  if (!result?.signature) return null;
  const tx = result.transaction;
  if (tx?.meta?.err || tx?.transaction?.meta?.err) return null;
  return {
    signature: result.signature,
    events: eventsFromTransaction(tx?.meta ? tx : tx?.transaction || tx),
  };
}
