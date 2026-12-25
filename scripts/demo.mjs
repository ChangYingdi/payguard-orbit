// Offline demo: risk gate -> escrow plan -> lifecycle. No chain, no keys.
import { planEscrow, EscrowLedger, stateAt, settlementRight } from "../src/escrow.js";
import { assessPayment } from "../src/risk.js";

const PAYER = "GBUULIQXFJEOQFPPU756HWXBQWN72QJU7GJGMBFXW3EV3A7G5NXDTPAT";
const KNOWN = "GCXJCEHN7F6WJPVNW5VAVZQR6IDSCIRC3LSDMYXN65CD7DQ6QAJL7JXG";
const STRANGER = "GAWLW4F3N45AUNFT326FXDESEDOQD4UY4VXXIJ4IKRJJAUBBHLAD5BYJ";
const now = 1_800_000_000;

console.log("1) Small payment to a known payee:");
console.log("  ", assessPayment({ payer: PAYER, payee: KNOWN, amountXlm: "25", memo: "logo design, final files" }, { knownPayees: [KNOWN], priorAmountsXlm: ["20", "30"] }));

console.log("2) Large first payment to a stranger, no memo (expect review + long hold):");
const req = { payer: PAYER, payee: STRANGER, amountXlm: "2500", memo: "", nonce: "demo-1", expirySeconds: 7 * 24 * 3600 };
console.log("  ", assessPayment(req, { priorAmountsXlm: ["20", "30", "25"] }));

console.log("3) Self-payment (expect block):");
console.log("  ", assessPayment({ payer: PAYER, payee: PAYER, amountXlm: "10", memo: "loop" }));

const plan = planEscrow(req, { priorAmountsXlm: ["20", "30", "25"] }, now);
const ledger = new EscrowLedger();
ledger.lock(plan);
console.log("4) Escrow locked:", { id: plan.id, amountXlm: plan.amountXlm, releaseAt: plan.releaseAt, expiry: plan.expiry, predicates: plan.predicates });
for (const [label, t] of [["at lock", now], ["after hold", plan.releaseAt], ["at expiry", plan.expiry]]) {
  console.log(`   ${label}: state=${stateAt(plan, t)} payee=${JSON.stringify(settlementRight(plan, STRANGER, t))} payer=${JSON.stringify(settlementRight(plan, PAYER, t))}`);
}
ledger.settle(plan.id, PAYER, "a".repeat(64), plan.expiry);
console.log("5) Payee never claimed -> payer refund recorded:", ledger.events());
try { ledger.settle(plan.id, STRANGER, "b".repeat(64), plan.expiry + 10); }
catch (e) { console.log("6) Double-settlement correctly refused:", e.message); }
