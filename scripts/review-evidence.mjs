// Local, deterministic evidence for the REVIEW (long-hold) path.
//
// Why this exists: both testnet runs in evidence/ scored allow/60s, so the
// core claim "riskier payment -> longer hold" had no reproducible artifact.
// This script builds that exact scenario offline -- a large first payment to
// a stranger with no memo -- and records the risk decision, the 1-hour hold,
// the claimable-balance predicates that WOULD be submitted, and the full
// settlement-rights timeline, with assertions at every boundary. It does
// NOT touch the network, keys, or funds: it is local evidence, honestly
// labelled, complementing (not replacing) the on-chain allow-path evidence.
//
// Usage:
//   node scripts/review-evidence.mjs           # regenerate + assert
//   node scripts/review-evidence.mjs --check   # verify committed file matches
import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { planEscrow, EscrowLedger, stateAt, settlementRight } from "../src/escrow.js";

const PAYER = "GBUULIQXFJEOQFPPU756HWXBQWN72QJU7GJGMBFXW3EV3A7G5NXDTPAT";
const STRANGER = "GAWLW4F3N45AUNFT326FXDESEDOQD4UY4VXXIJ4IKRJJAUBBHLAD5BYJ";
const LOCKED_AT = 1_800_000_000; // fixed clock: byte-identical output every run

export function buildReviewEvidence() {
  const req = {
    payer: PAYER, payee: STRANGER, amountXlm: "2500", memo: "",
    nonce: "review-evidence-1", expirySeconds: 7 * 24 * 3600,
  };
  const history = { priorAmountsXlm: ["20", "30", "25"] }; // payee unknown
  const plan = planEscrow(req, history, LOCKED_AT);

  assert.equal(plan.risk.decision, "review");
  assert.equal(plan.risk.holdSeconds, 3600);
  assert.equal(plan.releaseAt - plan.lockedAt, 3600);
  const codes = plan.risk.reasons.map((r) => r.code);
  for (const c of ["large-amount", "amount-anomaly", "new-counterparty", "missing-memo"]) {
    assert.ok(codes.includes(c), `expected reason ${c}`);
  }

  const checkpoints = [
    ["at lock", plan.lockedAt],
    ["one second before release", plan.releaseAt - 1],
    ["at release (hold over)", plan.releaseAt],
    ["one second before expiry", plan.expiry - 1],
    ["at expiry (refund opens)", plan.expiry],
  ].map(([label, t]) => ({
    label, at: t, state: stateAt(plan, t),
    payee: settlementRight(plan, STRANGER, t),
    payer: settlementRight(plan, PAYER, t),
  }));
  assert.equal(checkpoints[0].payee.allowed, false);
  assert.equal(checkpoints[1].payee.allowed, false);
  assert.deepEqual(
    [checkpoints[2].payee.allowed, checkpoints[2].payee.kind], [true, "claim"]);
  assert.equal(checkpoints[2].payer.allowed, false);
  assert.deepEqual(
    [checkpoints[4].payer.allowed, checkpoints[4].payer.kind], [true, "refund"]);
  assert.equal(checkpoints[4].payee.allowed, false);

  // Both settlement branches on separate ledger copies of the same plan terms.
  const claimLedger = new EscrowLedger();
  claimLedger.lock(plan);
  claimLedger.settle(plan.id, STRANGER, "c".repeat(64), plan.releaseAt);
  assert.throws(
    () => claimLedger.settle(plan.id, PAYER, "d".repeat(64), plan.expiry),
    /already claimed/);
  const refundLedger = new EscrowLedger();
  refundLedger.lock(plan);
  refundLedger.settle(plan.id, PAYER, "e".repeat(64), plan.expiry);
  assert.throws(
    () => refundLedger.settle(plan.id, STRANGER, "f".repeat(64), plan.expiry + 1),
    /already refunded/);

  return {
    kind: "local-review-hold-evidence",
    note: "Offline deterministic evidence for the review/long-hold path. " +
      "No network, keys, or funds; predicates below are exactly what " +
      "scripts/testnet-escrow.mjs would encode on-chain. On-chain evidence " +
      "for the allow path is in evidence/testnet-evidence.json.",
    scenario: { request: req, history },
    risk: plan.risk,
    escrow: {
      id: plan.id, payer: plan.payer, payee: plan.payee,
      amountXlm: plan.amountXlm, amountStroops: plan.amountStroops,
      lockedAt: plan.lockedAt, releaseAt: plan.releaseAt, expiry: plan.expiry,
      holdSeconds: plan.releaseAt - plan.lockedAt,
      predicates: plan.predicates,
      onChainEncoding: {
        payee: "and(not(absBefore(releaseAt)), absBefore(expiry))",
        payerRefund: "not(absBefore(expiry))",
      },
    },
    timeline: checkpoints,
    branches: {
      claimAfterHold: claimLedger.events(),
      refundAtExpiry: refundLedger.events(),
      doubleSettlement: "refused in both branches (asserted)",
    },
  };
}

const outPath = new URL("../evidence/review-hold-local-evidence.json", import.meta.url);
const evidence = buildReviewEvidence();
const rendered = JSON.stringify(evidence, null, 2) + "\n";
if (process.argv.includes("--check")) {
  assert.equal(readFileSync(outPath, "utf8"), rendered,
    "committed review evidence does not match re-derivation");
  console.log("OK: review-hold local evidence matches re-derivation " +
    `(score ${evidence.risk.score}, review, hold ${evidence.escrow.holdSeconds}s)`);
} else {
  writeFileSync(outPath, rendered);
  console.log(`review path: score=${evidence.risk.score} decision=review ` +
    `hold=${evidence.escrow.holdSeconds}s reasons=` +
    evidence.risk.reasons.map((r) => `${r.code}+${r.points}`).join(","));
  console.log(`wrote evidence/review-hold-local-evidence.json (escrow ${evidence.escrow.id})`);
}
