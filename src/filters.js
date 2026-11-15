export const DEFAULT_FILTERS = [
  { type: "all", min: "10", max: "" },
  { type: "all", min: "5", max: "10" },
  { type: "all", min: "1", max: "5" },
  { type: "buy", min: "", max: "1" },
];

export function readBound(value) {
  if (value == null || String(value).trim() === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return null;
  return number;
}

export function matches(trade, filter) {
  if (filter.type !== "all" && trade.side !== filter.type) return false;
  if (filter.min != null && trade.sol < filter.min) return false;
  if (filter.max != null && trade.sol >= filter.max) return false;
  return true;
}
