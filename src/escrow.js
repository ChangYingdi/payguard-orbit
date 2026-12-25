// Escrow plan + lifecycle, built on Stellar claimable balances.
//
// A lock creates ONE claimable balance with two claimants:
//   - payee: claimable only inside [releaseAt, expiry)  -- the review window
//     has passed, but the refund deadline has not.
//   - payer: claimable from expiry onward -- the refund path. If the payee
//     never claims (non-delivery, dispute), the money comes back with no
//     counterparty cooperation and no custodian.
// Local predicate notation absAfter(t) means "ledger time >= t"; on-chain it
// is encoded as not(predicateBeforeAbsoluteTime(t)) -- see
// scripts/testnet-escrow.mjs and the Horizon read-back in evidence/.
//
// Whoever claims first consumes the balance; the ledger enforces the same
// single-settlement rule locally so a claim and a refund can never both be
// recorded against one escrow.
import { createHash } from "node:crypto";
import { assessPayment, DECISIONS, HOLD_SECONDS, isValidGAddress } from "./risk.js";
import { formatStroops, MAX_STROOPS } from "./money.js";

export const STATES = Object.freeze({
  LOCKED: "locked",           // before releaseAt: nobody can claim
  CLAIMABLE: "claimable",     // releaseAt <= now < expiry: payee may claim
  REFUNDABLE: "refundable",   // now >= expiry, unclaimed: payer may refund
  CLAIMED: "claimed",
  REFUNDED: "refunded",
});

// Bounds keep every timestamp exactly representable and encodable as a
// Stellar absolute-time predicate; an unbounded expiry would overflow into
// unsafe integers and a predicate the network cannot express.
export const MAX_EXPIRY_SECONDS = 366 * 24 * 3600;
const MAX_UNIX_SECONDS = 4_102_444_800; // 2100-01-01 UTC

function requireClock(nowSeconds) {
  if (!Number.isInteger(nowSeconds) || nowSeconds < 0 || nowSeconds > MAX_UNIX_SECONDS) {
    throw new RangeError("nowSeconds must be an integer unix time in [0, 4102444800]");
  }
}

export function escrowId({ payer, payee, amountStroops, memo, nonce }) {
  // JSON array encoding, not a separator join: a memo/nonce containing the
  // separator must not collide with a different field split.
  // Canonicalize the amount so "0250000000" and "250000000" are the same
  // escrow terms, not two ids for one nonce.
  const amount = /^\d+$/.test(String(amountStroops)) ? BigInt(amountStroops).toString() : String(amountStroops);
  const canonical = JSON.stringify([payer, payee, amount, memo ?? "", nonce]);
  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

/**
 * Build an escrow plan. Throws on a BLOCK decision: blocked payments never
 * reach transaction construction.
 * @param {object} req {payer, payee, amountXlm, memo, nonce, expirySeconds}
 * @param {object} history risk history, see risk.js
 * @param {number} nowSeconds unix seconds (injectable for tests)
 */
export function planEscrow(req, history = {}, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (typeof req?.nonce !== "string" || !req.nonce.trim() || req.nonce.length > 128) {
    throw new RangeError("nonce is required (non-blank string, <=128 chars; same nonce = same escrow id)");
  }
  if (req.memo !== undefined && (typeof req.memo !== "string" || req.memo.length > 512)) {
    throw new RangeError("memo must be a string of at most 512 characters");
  }
  requireClock(nowSeconds);
  const expirySeconds = req.expirySeconds ?? 7 * 24 * 3600;
  if (!Number.isInteger(expirySeconds) || expirySeconds < 300 || expirySeconds > MAX_EXPIRY_SECONDS) {
    throw new RangeError(`expirySeconds must be an integer in [300, ${MAX_EXPIRY_SECONDS}]`);
  }
  const risk = assessPayment(req, history);
  if (risk.decision === DECISIONS.BLOCK) {
    const err = new Error(`payment blocked by risk gate (score ${risk.score}): ${risk.reasons.map((r) => r.code).join(", ")}`);
    err.risk = risk;
    throw err;
  }
  const releaseAt = nowSeconds + risk.holdSeconds;
  const expiry = nowSeconds + expirySeconds;
  if (releaseAt >= expiry) throw new RangeError("hold window must end before expiry");
  // A plan the ledger/clock bounds would reject must not be produced.
  if (expiry > MAX_UNIX_SECONDS) throw new RangeError("expiry exceeds maximum encodable unix time (2100-01-01 UTC)");
  return {
    id: escrowId({ payer: req.payer, payee: req.payee, amountStroops: risk.amountStroops, memo: req.memo, nonce: req.nonce }),
    payer: req.payer, payee: req.payee,
    amountStroops: risk.amountStroops,
    amountXlm: formatStroops(BigInt(risk.amountStroops)),
    memo: req.memo ?? "", nonce: req.nonce,
    lockedAt: nowSeconds, releaseAt, expiry,
    risk: { score: risk.score, decision: risk.decision, reasons: risk.reasons, holdSeconds: risk.holdSeconds },
    predicates: {
      payee: { and: [{ absAfter: releaseAt }, { not: { absAfter: expiry } }] },
      payerRefund: { absAfter: expiry },
    },
    state: STATES.LOCKED,
    settlement: null, // {kind: "claim"|"refund", txHash, at}
  };
}

export function stateAt(plan, nowSeconds) {
  if (!plan || typeof plan !== "object") throw new TypeError("stateAt expects an escrow plan");
  requireClock(nowSeconds);
  if (plan.settlement) {
    if (plan.settlement.kind === "claim") return STATES.CLAIMED;
    if (plan.settlement.kind === "refund") return STATES.REFUNDED;
    throw new TypeError("plan settlement kind must be claim or refund");
  }
  if (nowSeconds >= plan.expiry) return STATES.REFUNDABLE;
  if (nowSeconds >= plan.releaseAt) return STATES.CLAIMABLE;
  return STATES.LOCKED;
}

/** Who may settle right now, and why not if nobody may. Pure; no mutation. */
export function settlementRight(plan, actor, nowSeconds) {
  const state = stateAt(plan, nowSeconds);
  if (plan.settlement) return { allowed: false, state, reason: `already ${state}` };
  if (actor === plan.payee) {
    return state === STATES.CLAIMABLE
      ? { allowed: true, state, kind: "claim" }
      : { allowed: false, state, reason: state === STATES.LOCKED ? "review window has not passed" : "claim window has expired; refund path is open" };
  }
  if (actor === plan.payer) {
    return state === STATES.REFUNDABLE
      ? { allowed: true, state, kind: "refund" }
      : { allowed: false, state, reason: "refund opens only at expiry if the payee has not claimed" };
  }
  return { allowed: false, state, reason: "actor is neither payer nor payee" };
}

export class EscrowLedger {
  #byId = new Map();
  #events = [];
  #txHashes = new Set();

  lock(plan) {
    // Re-derive every invariant instead of trusting the caller's object: a
    // forged plan (self-payment, inverted window, preset settlement, id that
    // does not match its terms) must not enter the ledger.
    const bad = (why) => { throw new TypeError(`lock expects a plan built by planEscrow (${why})`); };
    if (!plan || typeof plan !== "object") bad("not an object");
    if (!isValidGAddress(plan.payer) || !isValidGAddress(plan.payee)) bad("invalid payer/payee");
    if (plan.payer === plan.payee) bad("self-payment");
    if (typeof plan.amountStroops !== "string" || !/^\d+$/.test(plan.amountStroops)) bad("amountStroops");
    const stroops = BigInt(plan.amountStroops);
    if (stroops <= 0n || stroops > MAX_STROOPS) bad("amount out of range");
    if (plan.amountStroops !== stroops.toString()) bad("amountStroops not canonical (leading zeros)");
    if (plan.amountXlm !== formatStroops(stroops)) bad("amountXlm does not match amountStroops");
    if (typeof plan.memo !== "string" || plan.memo.length > 512) bad("memo");
    if (typeof plan.nonce !== "string" || !plan.nonce.trim() || plan.nonce.length > 128) bad("nonce");
    const PLAN_KEYS = ["id","payer","payee","amountStroops","amountXlm","memo","nonce","lockedAt","releaseAt","expiry","risk","predicates","state","settlement"];
    if (Object.keys(plan).some((k) => !PLAN_KEYS.includes(k))) bad("unknown plan fields");
    for (const t of [plan.lockedAt, plan.releaseAt, plan.expiry]) {
      if (!Number.isInteger(t) || t < 0 || t > MAX_UNIX_SECONDS) bad("timestamps");
    }
    if (!(plan.lockedAt <= plan.releaseAt && plan.releaseAt < plan.expiry)) bad("window order");
    if (plan.expiry - plan.lockedAt < 300 || plan.expiry - plan.lockedAt > MAX_EXPIRY_SECONDS) bad("expiry range");
    // Predicates are the on-chain terms: a plan whose predicates disagree
    // with its window (e.g. payee claimable from lock) must not enter.
    const wantPredicates = {
      payee: { and: [{ absAfter: plan.releaseAt }, { not: { absAfter: plan.expiry } }] },
      payerRefund: { absAfter: plan.expiry },
    };
    if (JSON.stringify(plan.predicates) !== JSON.stringify(wantPredicates)) bad("predicates do not match window");
    if (plan.settlement !== null || plan.state !== STATES.LOCKED) bad("plan is not freshly locked");
    if (!plan.risk || typeof plan.risk !== "object") bad("risk");
    const decision = plan.risk.decision;
    if (![DECISIONS.ALLOW, DECISIONS.REVIEW].includes(decision)) bad("risk decision");
    if (!Number.isInteger(plan.risk.score) || plan.risk.score < 0 || plan.risk.score >= 85) bad("risk score");
    if (decision === DECISIONS.ALLOW && plan.risk.score >= 35) bad("allow score in review band");
    if (decision === DECISIONS.REVIEW && plan.risk.score < 35) bad("review score in allow band");
    if (plan.risk.holdSeconds !== HOLD_SECONDS[decision]) bad("hold does not match decision");
    if (plan.releaseAt !== plan.lockedAt + plan.risk.holdSeconds) bad("releaseAt does not match hold");
    if (Object.keys(plan.risk).some((k) => !["score","decision","reasons","holdSeconds"].includes(k))) bad("unknown risk fields");
    if (!Array.isArray(plan.risk.reasons)) bad("risk reasons");
    // Reasons must be real gate signals at their real point values and
    // account for the score exactly (assessPayment sums named points,
    // capped at 100; ledger plans score <85 so no cap applies). The
    // 100-point hard signals never appear here: they block before a plan.
    const REASON_POINTS = { "very-large-amount": 40, "large-amount": 25,
      "elevated-amount": 10, "amount-anomaly": 25, "amount-above-typical": 10,
      "new-counterparty": 20, "velocity-burst": 30, "velocity-elevated": 15,
      "frequent-refunds": 15, "missing-memo": 5 };
    let reasonPoints = 0;
    const seenCodes = new Set();
    for (const r of plan.risk.reasons) {
      if (!r || REASON_POINTS[r.code] !== r.points || seenCodes.has(r.code) ||
          typeof r.detail !== "string" || !r.detail || r.detail.length > 256 ||
          Object.keys(r).some((k) => !["points","code","detail"].includes(k))) bad("risk reason shape");
      seenCodes.add(r.code);
      reasonPoints += r.points;
    }
    if (reasonPoints !== plan.risk.score) bad("risk reasons do not sum to score");
    // Reasons must also be a set assessPayment could emit for THIS plan:
    // amount band matches the amount, mutually exclusive signal groups
    // appear at most once, missing-memo agrees with the memo itself.
    const band = stroops >= 10_000n * 10_000_000n ? "very-large-amount"
      : stroops >= 1_000n * 10_000_000n ? "large-amount"
      : stroops >= 100n * 10_000_000n ? "elevated-amount" : null;
    for (const group of [["very-large-amount", "large-amount", "elevated-amount"],
        ["velocity-burst", "velocity-elevated"],
        ["amount-anomaly", "amount-above-typical"]]) {
      if (group.filter((c) => seenCodes.has(c)).length > 1) bad("mutually exclusive risk reasons");
    }
    if (band === null ? [...seenCodes].some((c) => c.endsWith("-amount") && c !== "amount-anomaly" && c !== "amount-above-typical")
        : !seenCodes.has(band)) bad("amount-band reason does not match amount");
    if (seenCodes.has("missing-memo") !== (plan.memo.trim().length < 4)) bad("missing-memo reason does not match memo");
    if (plan.id !== escrowId(plan)) bad("id does not match escrow terms");
    if (this.#byId.has(plan.id)) throw new Error(`duplicate escrow id ${plan.id} (same nonce replayed?)`);
    // Store a copy: callers mutating their plan object (e.g. clearing
    // settlement) must not rewrite ledger state or enable double settlement.
    const stored = structuredClone(plan);
    this.#byId.set(stored.id, stored);
    this.#events.push({ type: "locked", id: stored.id, at: stored.lockedAt, amountXlm: stored.amountXlm, riskScore: stored.risk.score });
    return structuredClone(stored);
  }

  settle(id, actor, txHash, nowSeconds) {
    const plan = this.#byId.get(id);
    if (!plan) throw new Error(`unknown escrow ${id}`);
    if (typeof txHash !== "string" || !/^[0-9a-f]{64}$/i.test(txHash)) throw new RangeError("txHash must be a 64-char hex transaction hash");
    if (this.#txHashes.has(txHash.toLowerCase())) throw new Error("txHash already recorded for another settlement");
    requireClock(nowSeconds);
    const right = settlementRight(plan, actor, nowSeconds);
    if (!right.allowed) throw new Error(`settlement refused: ${right.reason} (state=${right.state})`);
    plan.settlement = { kind: right.kind, txHash: txHash.toLowerCase(), at: nowSeconds, actor };
    plan.state = stateAt(plan, nowSeconds);
    this.#txHashes.add(plan.settlement.txHash);
    this.#events.push({ type: right.kind, id, at: nowSeconds, txHash: plan.settlement.txHash });
    return structuredClone(plan);
  }

  /** Serialize for JSON persistence (the claimable balance stays the
   *  on-chain source of truth; this is the local mirror's snapshot). */
  toJSON() {
    return {
      version: 1,
      escrows: [...this.#byId.values()].map((p) => structuredClone(p)),
      events: structuredClone(this.#events),
    };
  }

  /** Restore a toJSON() snapshot by replaying it through lock()/settle(),
   *  so a tampered snapshot (forged terms, impossible settlement, reused
   *  tx hash, doctored event log) is rejected instead of trusted. */
  static fromJSON(data) {
    if (!data || data.version !== 1 || !Array.isArray(data.escrows) || !Array.isArray(data.events) ||
        Object.keys(data).some((k) => !["version","escrows","events"].includes(k))) {
      throw new TypeError("fromJSON expects a version-1 ledger snapshot");
    }
    const ledger = new EscrowLedger();
    for (const saved of data.escrows) {
      const { settlement, ...fresh } = saved ?? {};
      ledger.lock({ ...fresh, state: STATES.LOCKED, settlement: null });
      if (settlement !== null) {
        if (!settlement || typeof settlement !== "object" ||
            Object.keys(settlement).some((k) => !["kind","txHash","at","actor"].includes(k))) {
          throw new TypeError("bad settlement in snapshot");
        }
        ledger.settle(saved.id, settlement.actor, settlement.txHash, settlement.at);
        const restored = ledger.get(saved.id).settlement;
        if (restored.kind !== settlement.kind) throw new TypeError("settlement kind mismatch in snapshot");
      }
      // The saved state field is part of the snapshot: replay must reproduce
      // it exactly, not silently overwrite a tampered value.
      if (ledger.get(saved.id).state !== saved.state) {
        throw new TypeError("escrow state does not match replayed settlement");
      }
    }
    // Replay order (lock+settle per escrow) may differ from live interleaving;
    // compare as multisets so any added/removed/altered event still fails.
    const canon = (evts) => evts.map((e) => JSON.stringify(e)).sort().join("\n");
    if (canon(ledger.events()) !== canon(data.events)) {
      throw new TypeError("event log does not match replayed escrows");
    }
    return ledger;
  }

  get(id) { const p = this.#byId.get(id); return p ? structuredClone(p) : null; }
  events() { return structuredClone(this.#events); }
  summary(nowSeconds) {
    requireClock(nowSeconds);
    const counts = {};
    for (const plan of this.#byId.values()) {
      const s = stateAt(plan, nowSeconds);
      counts[s] = (counts[s] ?? 0) + 1;
    }
    return counts;
  }
}
