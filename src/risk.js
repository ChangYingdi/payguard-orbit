// Payguard-style pre-payment risk gate.
//
// Every escrow lock is scored BEFORE any transaction is built. The score is
// deterministic and explainable: each point comes with a named reason, so a
// payer (or an auditor) can see exactly why a payment was allowed, held for
// review, or blocked. The decision also sets the escrow hold window: riskier
// payments stay refundable for longer before the payee can claim.
//
// This is a heuristic gate, not a fraud oracle: it uses only signals the
// payer's own client can know (amount, counterparty history, velocity).
import { parseXlmToStroops } from "./money.js";

export const DECISIONS = Object.freeze({ ALLOW: "allow", REVIEW: "review", BLOCK: "block" });

// Hold window (seconds between lock and payee-claimable) per decision.
export const HOLD_SECONDS = Object.freeze({ allow: 60, review: 3600, block: 0 });

const G_ADDRESS = /^G[A-Z2-7]{55}$/;

// Full StrKey validation, not just shape: base32-decode and verify the
// version byte (0x30 = ed25519 public key) and CRC16-XModem checksum, so a
// typo'd address with a bad checksum is scored invalid instead of passing
// the gate and failing later at transaction construction.
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function isValidGAddress(addr) {
  if (typeof addr !== "string" || !G_ADDRESS.test(addr)) return false;
  let bits = 0, value = 0; const bytes = [];
  for (const ch of addr) {
    value = (value << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  if (bytes.length !== 35 || bytes[0] !== 0x30) return false;
  let crc = 0;
  for (const b of bytes.slice(0, 33)) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc === (bytes[33] | (bytes[34] << 8));
}

function counter(v) {
  // Strings only in plain decimal form: "0x20"/"1e2" are not payment counts.
  const n = typeof v === "number" ? v
    : typeof v === "string" && /^\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : NaN;
  // Infinity is an extreme signal, not a missing one: never drop it to 0.
  if (n === Infinity) return Number.MAX_SAFE_INTEGER;
  // Counts are whole payments/refunds: floor fractions (19.9/hour is 19).
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

// Twice the true median (exact for even counts, where the median is the
// mean of the two middle values) so anomaly checks stay in BigInt stroops.
function medianTimesTwo(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] * 2n : sorted[mid - 1] + sorted[mid];
}

/**
 * @param {object} req
 * @param {string} req.payer   G... address
 * @param {string} req.payee   G... address
 * @param {string} req.amountXlm decimal string
 * @param {string} [req.memo]  what the payment is for
 * @param {object} [history]
 * @param {string[]} [history.knownPayees] payees this payer has paid before
 * @param {string[]} [history.priorAmountsXlm] prior payment amounts (decimal strings)
 * @param {number} [history.paymentsLastHour] velocity counter
 * @param {number} [history.refundsLast30d] refunds claimed by this payer recently
 */
export function assessPayment(req, history = {}) {
  if (!history || typeof history !== "object") history = {};
  const reasons = [];
  let score = 0;
  const add = (points, code, detail) => { score += points; reasons.push({ points, code, detail }); };

  if (!isValidGAddress(req?.payer)) add(100, "invalid-payer", "payer is not a valid Stellar G address");
  if (!isValidGAddress(req?.payee)) add(100, "invalid-payee", "payee is not a valid Stellar G address");
  if (req?.payer && req.payer === req.payee) add(100, "self-payment", "payer and payee are the same account");

  let stroops = null;
  try { stroops = parseXlmToStroops(req?.amountXlm); }
  catch { // Never echo the raw input unbounded: a malformed amount can be
    // arbitrarily long (or a non-string) and reasons end up in logs/snapshots.
    const shown = typeof req?.amountXlm === "string" ? req.amountXlm.slice(0, 64) : typeof req?.amountXlm;
    add(100, "invalid-amount", `amount is not a valid positive XLM decimal: ${shown}`); }

  if (stroops !== null) {
    // BigInt band edges, matching the ledger/UI exactly: no float anywhere
    // near money, so a band-edge amount can never score one band here and
    // be rejected as a different band by EscrowLedger.lock().
    if (stroops >= 10_000n * 10_000_000n) add(40, "very-large-amount", `${req.amountXlm} XLM is a very large single payment`);
    else if (stroops >= 1_000n * 10_000_000n) add(25, "large-amount", `${req.amountXlm} XLM is a large single payment`);
    else if (stroops >= 100n * 10_000_000n) add(10, "elevated-amount", `${req.amountXlm} XLM is above the small-payment band`);

    const prior = (Array.isArray(history.priorAmountsXlm) ? history.priorAmountsXlm : []).map((a) => { try { return parseXlmToStroops(a); } catch { return null; } }).filter(Boolean);
    const med2 = medianTimesTwo(prior);
    if (med2 !== null && med2 > 0n && stroops * 2n > med2 * 10n) {
      add(25, "amount-anomaly", "amount is more than 10x the payer's median prior payment");
    } else if (med2 !== null && med2 > 0n && stroops * 2n > med2 * 3n) {
      add(10, "amount-above-typical", "amount is more than 3x the payer's median prior payment");
    }
  }

  const known = new Set(Array.isArray(history.knownPayees) ? history.knownPayees : []);
  if (req?.payee && req.payee !== req.payer && isValidGAddress(req.payee) && !known.has(req.payee)) {
    add(20, "new-counterparty", "payee has never been paid by this payer before");
  }
  const velocity = counter(history.paymentsLastHour);
  if (velocity >= 20) add(30, "velocity-burst", `${velocity} payments in the last hour`);
  else if (velocity >= 10) add(15, "velocity-elevated", `${velocity} payments in the last hour`);
  const refunds = counter(history.refundsLast30d);
  if (refunds >= 5) add(15, "frequent-refunds", `${refunds} refunds claimed in the last 30 days`);
  if (typeof req?.memo !== "string" || req.memo.trim().length < 4) {
    add(5, "missing-memo", "no meaningful memo: disputes will have nothing to reference");
  }

  score = Math.min(score, 100);
  // BLOCK is reserved for hard signals (invalid/self-payment score 100) or an
  // extreme combination; a merely large first payment to a stranger is REVIEW
  // with a long hold, not a refusal -- escrow exists exactly for that case.
  const decision = score >= 85 ? DECISIONS.BLOCK : score >= 35 ? DECISIONS.REVIEW : DECISIONS.ALLOW;
  return {
    score, decision, reasons,
    holdSeconds: HOLD_SECONDS[decision],
    amountStroops: stroops === null ? null : stroops.toString(),
  };
}
