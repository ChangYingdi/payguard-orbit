// Integer stroop handling. 1 XLM = 10^7 stroops. No floats anywhere near money.
export const STROOPS_PER_XLM = 10_000_000n;
// Stellar amounts are signed int64 stroops; anything above cannot be
// represented in a claimable balance and must fail here, not on-chain.
export const MAX_STROOPS = 9_223_372_036_854_775_807n;

export function parseXlmToStroops(input) {
  if (typeof input !== "string") throw new TypeError("amount must be a decimal string");
  const s = input.trim();
  // Longest legitimate amount is 20 chars ("922337203685.4775807"); reject
  // absurd digit strings before BigInt ever sees them.
  if (s.length > 32) throw new RangeError("invalid XLM amount (too long)");
  if (!/^\d+(\.\d{1,7})?$/.test(s)) {
    throw new RangeError(`invalid XLM amount (max 7 decimals, no sign/exponent): ${input}`);
  }
  const [whole, frac = ""] = s.split(".");
  const stroops = BigInt(whole) * STROOPS_PER_XLM + BigInt(frac.padEnd(7, "0"));
  if (stroops <= 0n) throw new RangeError("amount must be > 0");
  if (stroops > MAX_STROOPS) throw new RangeError("amount exceeds Stellar int64 stroop maximum");
  return stroops;
}

export function formatStroops(stroops) {
  if (typeof stroops !== "bigint") throw new TypeError("stroops must be BigInt");
  if (stroops < 0n) throw new RangeError("stroops must be >= 0");
  if (stroops > MAX_STROOPS) throw new RangeError("stroops exceeds Stellar int64 maximum");
  const whole = stroops / STROOPS_PER_XLM;
  const frac = (stroops % STROOPS_PER_XLM).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}
