import { sha256 } from "@noble/hashes/sha256";
import { ed25519 } from "@noble/curves/ed25519";
import bs58 from "bs58";

const PDA_MARK = new TextEncoder().encode("ProgramDerivedAddress");

export const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
export const PUMP_AMM = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
export const WSOL = "So11111111111111111111111111111111111111112";
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function concat(parts) {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function isOnCurve(bytes) {
  try {
    ed25519.ExtendedPoint.fromHex(bytes);
    return true;
  } catch {
    return false;
  }
}

export function findPda(seeds, programId) {
  const program = bs58.decode(programId);
  for (let bump = 255; bump >= 0; bump -= 1) {
    const hash = sha256(concat([...seeds, Uint8Array.of(bump), program, PDA_MARK]));
    if (!isOnCurve(hash)) return bs58.encode(hash);
  }
  throw new Error("Could not derive a program address");
}

export function bondingCurveAddress(mint) {
  return findPda(
    [new TextEncoder().encode("bonding-curve"), bs58.decode(mint)],
    PUMP_PROGRAM,
  );
}

export function poolAuthority(mint) {
  return findPda(
    [new TextEncoder().encode("pool-authority"), bs58.decode(mint)],
    PUMP_PROGRAM,
  );
}

export function ammPoolAddress(mint, quoteMint) {
  const index = new Uint8Array(2);
  return findPda(
    [
      new TextEncoder().encode("pool"),
      index,
      bs58.decode(poolAuthority(mint)),
      bs58.decode(mint),
      bs58.decode(quoteMint),
    ],
    PUMP_AMM,
  );
}
