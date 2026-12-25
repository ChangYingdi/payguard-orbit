import { test } from "node:test";
import assert from "node:assert/strict";
import { parseXlmToStroops, formatStroops } from "../src/money.js";
import { assessPayment, isValidGAddress } from "../src/risk.js";
import { planEscrow, EscrowLedger, stateAt, settlementRight, escrowId, STATES } from "../src/escrow.js";

const PAYER = "GBUULIQXFJEOQFPPU756HWXBQWN72QJU7GJGMBFXW3EV3A7G5NXDTPAT";
const PAYEE = "GCXJCEHN7F6WJPVNW5VAVZQR6IDSCIRC3LSDMYXN65CD7DQ6QAJL7JXG";
const NOW = 1_800_000_000;
const base = { payer: PAYER, payee: PAYEE, amountXlm: "25", memo: "invoice 42, design work", nonce: "n-1" };
const known = { knownPayees: [PAYEE], priorAmountsXlm: ["20", "30", "25"] };

test("money: exact stroop parsing, no float rounding", () => {
  assert.equal(parseXlmToStroops("1"), 10_000_000n);
  assert.equal(parseXlmToStroops("0.0000001"), 1n);
  assert.equal(parseXlmToStroops("123.4567890"), 1_234_567_890n);
  assert.equal(formatStroops(1_234_567_890n), "123.456789");
  assert.equal(formatStroops(10_000_000n), "1");
});

test("money: rejects excess precision, signs, exponents, zero", () => {
  for (const bad of ["1.00000001", "-5", "1e3", "0", "0.0", "", "abc", "1,000", ".5"]) {
    assert.throws(() => parseXlmToStroops(bad), undefined, bad);
  }
  assert.throws(() => parseXlmToStroops(5), TypeError);
});

test("risk: small payment to known payee is allowed with short hold", () => {
  const r = assessPayment(base, known);
  assert.equal(r.decision, "allow");
  assert.equal(r.holdSeconds, 60);
  assert.ok(r.score < 35);
});

test("risk: large first payment to stranger is review with long hold", () => {
  const r = assessPayment({ ...base, amountXlm: "2500", memo: "" }, { priorAmountsXlm: ["20", "30"] });
  assert.equal(r.decision, "review");
  assert.equal(r.holdSeconds, 3600);
  const codes = r.reasons.map((x) => x.code);
  assert.ok(codes.includes("new-counterparty") && codes.includes("amount-anomaly"));
});

test("risk: self-payment, invalid address and invalid amount block", () => {
  assert.equal(assessPayment({ ...base, payee: PAYER }, known).decision, "block");
  assert.equal(assessPayment({ ...base, payee: "not-an-address" }, known).decision, "block");
  assert.equal(assessPayment({ ...base, amountXlm: "-1" }, known).decision, "block");
});

test("risk: velocity burst and frequent refunds add named reasons", () => {
  const r = assessPayment(base, { ...known, paymentsLastHour: 25, refundsLast30d: 9 });
  const codes = r.reasons.map((x) => x.code);
  assert.ok(codes.includes("velocity-burst") && codes.includes("frequent-refunds"));
});

test("escrow: plan windows and predicates encode claim window + refund path", () => {
  const plan = planEscrow({ ...base, expirySeconds: 7200 }, known, NOW);
  assert.equal(plan.releaseAt, NOW + 60);
  assert.equal(plan.expiry, NOW + 7200);
  assert.deepEqual(plan.predicates.payerRefund, { absAfter: NOW + 7200 });
  assert.equal(plan.amountXlm, "25");
});

test("escrow: blocked payment never reaches a plan", () => {
  assert.throws(() => planEscrow({ ...base, payee: PAYER }, known, NOW), /blocked by risk gate/);
});

test("escrow: nonce required, expiry floor enforced, id is deterministic", () => {
  assert.throws(() => planEscrow({ ...base, nonce: "" }, known, NOW), /nonce/);
  assert.throws(() => planEscrow({ ...base, expirySeconds: 60 }, known, NOW), /expirySeconds/);
  const a = planEscrow(base, known, NOW);
  const b = planEscrow(base, known, NOW + 999);
  assert.equal(a.id, b.id, "same nonce+terms = same id regardless of lock time");
  assert.notEqual(a.id, planEscrow({ ...base, nonce: "n-2" }, known, NOW).id);
});

test("lifecycle: locked -> claimable -> refundable boundaries", () => {
  const plan = planEscrow({ ...base, expirySeconds: 7200 }, known, NOW);
  assert.equal(stateAt(plan, NOW), STATES.LOCKED);
  assert.equal(stateAt(plan, plan.releaseAt - 1), STATES.LOCKED);
  assert.equal(stateAt(plan, plan.releaseAt), STATES.CLAIMABLE);
  assert.equal(stateAt(plan, plan.expiry - 1), STATES.CLAIMABLE);
  assert.equal(stateAt(plan, plan.expiry), STATES.REFUNDABLE);
});

test("settlement rights: only payee in window, only payer after expiry", () => {
  const plan = planEscrow({ ...base, expirySeconds: 7200 }, known, NOW);
  assert.equal(settlementRight(plan, PAYEE, NOW).allowed, false);
  assert.equal(settlementRight(plan, PAYEE, plan.releaseAt).kind, "claim");
  assert.equal(settlementRight(plan, PAYER, plan.releaseAt).allowed, false);
  assert.equal(settlementRight(plan, PAYER, plan.expiry).kind, "refund");
  assert.equal(settlementRight(plan, PAYEE, plan.expiry).allowed, false);
  assert.equal(settlementRight(plan, "G" + "Z".repeat(55), plan.releaseAt).allowed, false);
});

test("ledger: claim settles once; refund after claim is refused (replay)", () => {
  const ledger = new EscrowLedger();
  const plan = ledger.lock(planEscrow({ ...base, expirySeconds: 7200 }, known, NOW));
  ledger.settle(plan.id, PAYEE, "a".repeat(64), plan.releaseAt);
  assert.equal(stateAt(ledger.get(plan.id), plan.expiry + 1), STATES.CLAIMED);
  assert.throws(() => ledger.settle(plan.id, PAYER, "b".repeat(64), plan.expiry + 1), /already claimed/);
  assert.equal(ledger.events().length, 2);
});

test("ledger: refund path settles once; duplicate lock and bad hash refused", () => {
  const ledger = new EscrowLedger();
  const plan = ledger.lock(planEscrow({ ...base, expirySeconds: 7200 }, known, NOW));
  assert.throws(() => ledger.lock(plan), /duplicate escrow id/);
  assert.throws(() => ledger.settle(plan.id, PAYER, "xyz", plan.expiry), /txHash/);
  ledger.settle(plan.id, PAYER, "c".repeat(64), plan.expiry);
  assert.equal(ledger.summary(plan.expiry)[STATES.REFUNDED], 1);
});

// --- adversarial regressions (idle-check 2026-12-24 06:20 CST) ---
test("risk: bad-checksum G address is invalid, real one passes", () => {
  assert.equal(isValidGAddress(PAYER), true);
  assert.equal(isValidGAddress("G" + "A".repeat(55)), false);
  assert.equal(assessPayment({ ...base, payee: "G" + "B".repeat(55) }, known).decision, "block");
});

test("risk: malformed history never crashes or silently drops signals", () => {
  assert.equal(assessPayment(base, null).decision, "allow");
  assert.equal(assessPayment(base, { priorAmountsXlm: "5", knownPayees: PAYEE }).score >= 20, true);
  assert.equal(assessPayment(base, { ...known, paymentsLastHour: "999" }).reasons.some((r) => r.code === "velocity-burst"), true);
  assert.equal(assessPayment(base, { ...known, paymentsLastHour: NaN }).decision, "allow");
});

test("escrow: id field-split injection cannot collide", () => {
  const a = escrowId({ payer: PAYER, payee: PAYEE, amountStroops: "1", memo: "a|b", nonce: "c" });
  const b = escrowId({ payer: PAYER, payee: PAYEE, amountStroops: "1", memo: "a", nonce: "b|c" });
  assert.notEqual(a, b);
});

test("escrow: NaN/fractional clock and non-string nonce refused", () => {
  assert.throws(() => planEscrow(base, known, NaN), /nowSeconds/);
  assert.throws(() => planEscrow(base, known, NOW + 0.5), /nowSeconds/);
  assert.throws(() => planEscrow({ ...base, nonce: 7 }, known, NOW), /nonce/);
});

test("ledger: external mutation cannot enable double settlement; txHash reuse refused", () => {
  const ledger = new EscrowLedger();
  const plan = planEscrow({ ...base, expirySeconds: 7200 }, known, NOW);
  ledger.lock(plan);
  ledger.settle(plan.id, PAYEE, "a".repeat(64), plan.releaseAt);
  plan.settlement = null; // caller-side tampering must not rewrite the ledger
  assert.throws(() => ledger.settle(plan.id, PAYER, "b".repeat(64), plan.expiry + 1), /already claimed/);
  const plan2 = planEscrow({ ...base, nonce: "n-9", expirySeconds: 7200 }, known, NOW);
  ledger.lock(plan2);
  assert.throws(() => ledger.settle(plan2.id, PAYEE, "a".repeat(64), plan2.releaseAt), /txHash already recorded/);
});

// --- adversarial regressions (blind-review polish 2026-12-24 12:48 CST) ---
test("money: amount above Stellar int64 stroop maximum is rejected", () => {
  assert.equal(parseXlmToStroops("922337203685.4775807"), 9_223_372_036_854_775_807n);
  assert.throws(() => parseXlmToStroops("922337203685.4775808"), /int64/);
  assert.equal(assessPayment({ ...base, amountXlm: "999999999999999999999" }, known).decision, "block");
});

test("risk: Infinity velocity/refunds are extreme signals, not dropped to zero", () => {
  const r = assessPayment(base, { ...known, paymentsLastHour: Infinity, refundsLast30d: Infinity });
  const codes = r.reasons.map((x) => x.code);
  assert.ok(codes.includes("velocity-burst") && codes.includes("frequent-refunds"));
});

test("risk: non-string memo never crashes the gate", () => {
  const r = assessPayment({ ...base, memo: { toString() { throw new Error("boom"); } } }, known);
  assert.ok(r.reasons.some((x) => x.code === "missing-memo"));
});

test("escrow: blank/oversized nonce, oversized memo, unbounded expiry refused", () => {
  assert.throws(() => planEscrow({ ...base, nonce: "   " }, known, NOW), /nonce/);
  assert.throws(() => planEscrow({ ...base, nonce: "n".repeat(129) }, known, NOW), /nonce/);
  assert.throws(() => planEscrow({ ...base, memo: "m".repeat(513) }, known, NOW), /memo/);
  assert.throws(() => planEscrow({ ...base, expirySeconds: Number.MAX_SAFE_INTEGER }, known, NOW), /expirySeconds/);
  assert.throws(() => stateAt(planEscrow(base, known, NOW), NaN), /nowSeconds/);
});

test("ledger: forged plans cannot enter; events are tamper-proof copies", () => {
  const ledger = new EscrowLedger();
  const plan = planEscrow({ ...base, expirySeconds: 7200 }, known, NOW);
  assert.throws(() => ledger.lock({ ...plan, payee: PAYER }), /planEscrow/);
  assert.throws(() => ledger.lock({ ...plan, expiry: plan.releaseAt }), /planEscrow/);
  assert.throws(() => ledger.lock({ ...plan, settlement: { kind: "claim", txHash: "a".repeat(64), at: NOW } }), /planEscrow/);
  assert.throws(() => ledger.lock({ ...plan, amountXlm: "999" }), /planEscrow/);
  assert.throws(() => ledger.lock({ ...plan, id: "0".repeat(32) }), /planEscrow/);
  ledger.lock(plan);
  ledger.events()[0].type = "tampered";
  assert.equal(ledger.events()[0].type, "locked");
});

// --- blind-review polish 2026-12-25 01:20 CST: persistence + review evidence ---
test("ledger: JSON snapshot round-trips through replay validation", () => {
  const ledger = new EscrowLedger();
  const a = ledger.lock(planEscrow({ ...base, expirySeconds: 7200 }, known, NOW));
  const b = ledger.lock(planEscrow({ ...base, nonce: "n-2", expirySeconds: 7200 }, known, NOW));
  ledger.settle(a.id, PAYEE, "a".repeat(64), a.releaseAt);
  const restored = EscrowLedger.fromJSON(JSON.parse(JSON.stringify(ledger.toJSON())));
  assert.equal(stateAt(restored.get(a.id), NOW + 99999), STATES.CLAIMED);
  assert.equal(stateAt(restored.get(b.id), b.expiry), STATES.REFUNDABLE);
  assert.deepEqual(restored.events().map(e=>JSON.stringify(e)).sort(), ledger.events().map(e=>JSON.stringify(e)).sort());
  // Restored ledger still enforces single settlement and tx-hash uniqueness.
  assert.throws(() => restored.settle(a.id, PAYER, "b".repeat(64), a.expiry + 1), /already claimed/);
  assert.throws(() => restored.settle(b.id, PAYER, "a".repeat(64), b.expiry), /txHash already recorded/);
});

test("ledger: tampered snapshot is rejected, not trusted", () => {
  const ledger = new EscrowLedger();
  const plan = ledger.lock(planEscrow({ ...base, expirySeconds: 7200 }, known, NOW));
  ledger.settle(plan.id, PAYEE, "a".repeat(64), plan.releaseAt);
  const snap = () => JSON.parse(JSON.stringify(ledger.toJSON()));
  const forgedAmount = snap(); forgedAmount.escrows[0].amountXlm = "999";
  assert.throws(() => EscrowLedger.fromJSON(forgedAmount), /planEscrow/);
  const earlyClaim = snap(); earlyClaim.escrows[0].settlement.at = NOW; // inside hold
  assert.throws(() => EscrowLedger.fromJSON(earlyClaim), /settlement refused/);
  const doctoredLog = snap(); doctoredLog.events[0].type = "refunded";
  assert.throws(() => EscrowLedger.fromJSON(doctoredLog), /event log/);
  assert.throws(() => EscrowLedger.fromJSON({ version: 2, escrows: [], events: [] }), /version-1/);
});

test("review path: stranger + large + no memo scores review with 1-hour hold", () => {
  const plan = planEscrow(
    { payer: PAYER, payee: "GAWLW4F3N45AUNFT326FXDESEDOQD4UY4VXXIJ4IKRJJAUBBHLAD5BYJ",
      amountXlm: "2500", memo: "", nonce: "review-evidence-1", expirySeconds: 7 * 24 * 3600 },
    { priorAmountsXlm: ["20", "30", "25"] }, NOW);
  assert.equal(plan.risk.decision, "review");
  assert.equal(plan.releaseAt - plan.lockedAt, 3600);
  assert.equal(settlementRight(plan, plan.payee, plan.releaseAt - 1).allowed, false);
  assert.equal(settlementRight(plan, plan.payee, plan.releaseAt).kind, "claim");
});

// --- public-repo readiness audit 2026-12-25 05:20 CST: lock() invariant gaps ---
test("ledger: forged predicates / risk band / expiry range cannot enter", () => {
  const plan = planEscrow({ ...base, expirySeconds: 7200 }, known, NOW);
  const inverted = structuredClone(plan);
  inverted.predicates = { payee: { absAfter: NOW }, payerRefund: { absAfter: NOW } };
  assert.throws(() => new EscrowLedger().lock(inverted), /predicates/);
  const noPred = structuredClone(plan); delete noPred.predicates;
  assert.throws(() => new EscrowLedger().lock(noPred), /predicates|unknown/);
  const fakeRisk = structuredClone(plan);
  fakeRisk.risk = { score: 0, decision: "allow", holdSeconds: 60, reasons: [{ points: 999, code: "x", detail: "y" }] };
  assert.throws(() => new EscrowLedger().lock(fakeRisk), /risk reason shape/);
  const wrongBand = structuredClone(plan);
  wrongBand.risk = { score: 10, decision: "review", holdSeconds: 3600,
    reasons: [{ points: 10, code: "elevated-amount", detail: "x" }] };
  wrongBand.releaseAt = NOW + 3600;
  wrongBand.predicates.payee.and[0] = { absAfter: NOW + 3600 };
  assert.throws(() => new EscrowLedger().lock(wrongBand), /review score/);
  const longExpiry = structuredClone(plan);
  longExpiry.expiry = NOW + 10 * 365 * 86400;
  longExpiry.predicates = { payee: { and: [{ absAfter: plan.releaseAt }, { not: { absAfter: longExpiry.expiry } }] },
    payerRefund: { absAfter: longExpiry.expiry } };
  assert.throws(() => new EscrowLedger().lock(longExpiry), /expiry range/);
  const extra = structuredClone(plan); extra.backdoor = "x";
  assert.throws(() => new EscrowLedger().lock(extra), /unknown plan fields/);
});

test("ledger: snapshot with tampered predicates is rejected on restore", () => {
  const ledger = new EscrowLedger();
  const plan = ledger.lock(planEscrow({ ...base, expirySeconds: 7200 }, known, NOW));
  const snap = JSON.parse(JSON.stringify(ledger.toJSON()));
  snap.escrows[0].predicates.payee = { absAfter: NOW }; // claimable from lock
  assert.throws(() => EscrowLedger.fromJSON(snap), /predicates/);
  assert.equal(ledger.get(plan.id).predicates.payee.and[0].absAfter, plan.releaseAt);
});

// --- form-pack audit 2026-12-25 07:50 CST: new-angle probes ---
test("escrow: expiry beyond encodable clock refused at plan time", () => {
  assert.throws(() => planEscrow({ ...base, expirySeconds: 366 * 24 * 3600 },
    known, 4_102_444_800), /expiry exceeds/);
});

test("risk: even-count median is the mean of the middle two; counters floor", () => {
  // Prior [10, 100]: true median 55, so 200 is >3x median (+10 anomaly);
  // an upper-median (100) would miss it.
  const r = assessPayment({ ...base, amountXlm: "200" },
    { knownPayees: [PAYEE], priorAmountsXlm: ["10", "100"] });
  assert.ok(r.reasons.some((x) => x.code === "amount-above-typical"));
  const v = assessPayment(base, { ...known, paymentsLastHour: 19.9 });
  assert.ok(v.reasons.some((x) => x.code === "velocity-elevated" &&
    x.detail.startsWith("19 ")));
});

test("ledger: forged reason codes, extra fields, non-string txHash refused", () => {
  const plan = planEscrow({ ...base, expirySeconds: 7200 }, known, NOW);
  const forged = structuredClone(plan);
  forged.risk = { score: 5, decision: "allow", holdSeconds: 60,
    reasons: [{ points: 5, code: "made-up", detail: "x" }] };
  assert.throws(() => new EscrowLedger().lock(forged), /risk reason shape/);
  const dup = structuredClone(plan);
  dup.risk = { score: 10, decision: "allow", holdSeconds: 60, reasons: [
    { points: 5, code: "missing-memo", detail: "x" },
    { points: 5, code: "missing-memo", detail: "y" }] };
  assert.throws(() => new EscrowLedger().lock(dup), /risk reason shape/);
  const ledger = new EscrowLedger(); ledger.lock(plan);
  assert.throws(() => ledger.settle(plan.id, PAYEE,
    { toString: () => "a".repeat(64) }, NOW + 60), RangeError);
  ledger.settle(plan.id, PAYEE, "b".repeat(64), NOW + 60);
  const snap = JSON.parse(JSON.stringify(ledger.toJSON()));
  snap.extra = "x";
  assert.throws(() => EscrowLedger.fromJSON(snap), /version-1/);
  const snap2 = JSON.parse(JSON.stringify(ledger.toJSON()));
  snap2.escrows[0].settlement.extra = "y";
  assert.throws(() => EscrowLedger.fromJSON(snap2), /bad settlement/);
});

// --- idle audit 2026-12-25 13:50 CST: canonical terms / reason consistency ---
test("ledger: leading-zero amountStroops cannot duplicate a nonce", () => {
  const ledger = new EscrowLedger();
  const plan = ledger.lock(planEscrow({ ...base, expirySeconds: 7200 }, known, NOW));
  const forged = structuredClone(plan);
  forged.amountStroops = "0" + plan.amountStroops;
  forged.id = escrowId(forged);
  assert.equal(forged.id, plan.id, "same terms+nonce canonicalize to one id");
  assert.throws(() => ledger.lock(forged), /duplicate escrow id|not canonical/);
  assert.equal(ledger.events().length, 1);
});

test("ledger: contradictory or amount-inconsistent risk reasons refused", () => {
  const plan = planEscrow({ ...base, expirySeconds: 7200 }, known, NOW);
  const mk = (reasons, score) => {
    const q = structuredClone(plan);
    q.risk = { score, decision: "review", holdSeconds: 3600, reasons };
    q.releaseAt = NOW + 3600;
    q.predicates.payee.and[0] = { absAfter: NOW + 3600 };
    return q;
  };
  // 25 XLM plan claiming all three amount bands at once.
  assert.throws(() => new EscrowLedger().lock(mk([
    { points: 40, code: "very-large-amount", detail: "x" },
    { points: 25, code: "large-amount", detail: "x" },
    { points: 10, code: "elevated-amount", detail: "x" }], 75)), /mutually exclusive|amount-band/);
  // Single band that does not match the 25 XLM amount.
  assert.throws(() => new EscrowLedger().lock(mk([
    { points: 25, code: "large-amount", detail: "x" },
    { points: 20, code: "new-counterparty", detail: "x" }], 45)), /amount-band/);
  // Both velocity tiers + missing-memo while a real memo is present.
  assert.throws(() => new EscrowLedger().lock(mk([
    { points: 30, code: "velocity-burst", detail: "x" },
    { points: 15, code: "velocity-elevated", detail: "x" },
    { points: 5, code: "missing-memo", detail: "x" }], 50)), /mutually exclusive|missing-memo/);
});

test("ledger: snapshot with tampered state field is rejected", () => {
  const ledger = new EscrowLedger();
  const plan = ledger.lock(planEscrow({ ...base, expirySeconds: 7200 }, known, NOW));
  const snap1 = JSON.parse(JSON.stringify(ledger.toJSON()));
  snap1.escrows[0].state = "claimed"; // no settlement behind it
  assert.throws(() => EscrowLedger.fromJSON(snap1), /state does not match/);
  ledger.settle(plan.id, PAYEE, "a".repeat(64), plan.releaseAt);
  const snap2 = JSON.parse(JSON.stringify(ledger.toJSON()));
  snap2.escrows[0].state = "locked"; // settlement present but state rewound
  assert.throws(() => EscrowLedger.fromJSON(snap2), /state does not match/);
});

test("input hygiene: absurd amounts, hex counters, null plan refused cleanly", () => {
  assert.throws(() => parseXlmToStroops("9".repeat(1000)), /too long/);
  assert.throws(() => formatStroops(9_223_372_036_854_775_808n), /int64/);
  const r = assessPayment(base, { ...known, paymentsLastHour: "0x20", refundsLast30d: "1e2" });
  assert.ok(!r.reasons.some((x) => x.code.startsWith("velocity") || x.code === "frequent-refunds"));
  assert.throws(() => stateAt(null, NOW), TypeError);
  assert.throws(() => settlementRight(null, PAYEE, NOW), TypeError);
});

// --- idle audit 2026-12-25 21:20 CST: unbounded echo / forged settlement ---
test("risk: malformed amount is not echoed unbounded; band edges exact", () => {
  const r = assessPayment({ ...base, amountXlm: "9".repeat(100_000) }, known);
  const d = r.reasons.find((x) => x.code === "invalid-amount").detail;
  assert.ok(d.length < 160, `detail bounded, got ${d.length}`);
  const r2 = assessPayment({ ...base, amountXlm: { toString: () => "x".repeat(100_000) } }, known);
  assert.ok(r2.reasons.find((x) => x.code === "invalid-amount").detail.length < 160);
  // 1 stroop below each band edge scores the lower band and locks cleanly.
  for (const [amt, code] of [["99.9999999", null], ["999.9999999", "elevated-amount"],
      ["9999.9999999", "large-amount"], ["10000", "very-large-amount"]]) {
    const a = assessPayment({ ...base, amountXlm: amt }, known);
    const bands = a.reasons.map((x) => x.code).filter((c) => c.endsWith("-amount") && !c.startsWith("amount-"));
    assert.deepEqual(bands, code ? [code] : [], amt);
    new EscrowLedger().lock(planEscrow({ ...base, amountXlm: amt, nonce: `edge-${amt}` }, known, NOW));
  }
});

test("escrow: forged settlement kind and oversized reason detail refused", () => {
  const plan = planEscrow({ ...base, expirySeconds: 7200 }, known, NOW);
  assert.throws(() => stateAt({ ...plan, settlement: { kind: "garbage" } }, NOW), TypeError);
  assert.equal(stateAt({ ...plan, settlement: { kind: "refund" } }, NOW), STATES.REFUNDED);
  const forged = structuredClone(plan);
  forged.risk = { score: 20, decision: "allow", holdSeconds: 60,
    reasons: [{ points: 20, code: "new-counterparty", detail: "x".repeat(100_000) }] };
  assert.throws(() => new EscrowLedger().lock(forged), /risk reason shape/);
});
