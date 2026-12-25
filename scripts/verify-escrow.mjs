// Independently re-verify the testnet evidence against Horizon.
// Usage: node scripts/verify-escrow.mjs [evidence/testnet-evidence.json]
// Checks more than "tx exists": the lock operation's amount, asset, both
// claimants and both time predicates must match the evidence, and a recorded
// settlement must be a successful claim of the same balance by the right
// actor. Any mismatch exits non-zero.
import { readFileSync } from "node:fs";
import { Horizon } from "@stellar/stellar-sdk";
import { parseXlmToStroops } from "../src/money.js";

const path = process.argv[2] ?? new URL("../evidence/testnet-evidence.json", import.meta.url);
const ev = JSON.parse(readFileSync(path, "utf8"));
const server = new Horizon.Server(ev.horizon ?? "https://horizon-testnet.stellar.org");
const fail = (msg) => { console.error(`FAIL: ${msg}`); process.exit(1); };

// Horizon renders amounts with exactly 7 decimals; derive that string from
// integer stroops, never from a float.
const stroops = parseXlmToStroops(ev.amountXlm);
const expectedAmount = `${stroops / 10_000_000n}.${(stroops % 10_000_000n).toString().padStart(7, "0")}`;

const tx = await server.transactions().transaction(ev.lockTxHash).call();
console.log(`lock tx ${ev.lockTxHash}: successful=${tx.successful} created=${tx.created_at} source=${tx.source_account}`);
if (!tx.successful) fail("lock transaction not successful");
if (tx.source_account !== ev.payer) fail("payer mismatch");

const lockOps = (await server.operations().forTransaction(ev.lockTxHash).call()).records;
const create = lockOps.find((o) => o.type === "create_claimable_balance");
if (!create) fail("no create_claimable_balance operation in lock tx");
if (create.amount !== expectedAmount) fail(`amount mismatch: chain ${create.amount} vs evidence ${expectedAmount}`);
if (create.asset !== "native") fail(`asset mismatch: ${create.asset}`);
const byDest = new Map((create.claimants ?? []).map((c) => [c.destination, c.predicate]));
if (byDest.size !== 2 || !byDest.has(ev.payee) || !byDest.has(ev.payer)) fail("claimants are not exactly {payee, payer}");
const payeePred = byDest.get(ev.payee);
const releaseEpoch = payeePred?.and?.[0]?.not?.abs_before_epoch;
const expiryEpoch = payeePred?.and?.[1]?.abs_before_epoch;
if (releaseEpoch !== String(ev.releaseAt)) fail(`payee release predicate ${releaseEpoch} != releaseAt ${ev.releaseAt}`);
if (expiryEpoch !== String(ev.expiry)) fail(`payee expiry predicate ${expiryEpoch} != expiry ${ev.expiry}`);
const refundEpoch = byDest.get(ev.payer)?.not?.abs_before_epoch;
if (refundEpoch !== String(ev.expiry)) fail(`payer refund predicate ${refundEpoch} != expiry ${ev.expiry}`);
console.log(`lock operation verified: ${expectedAmount} XLM, payee window [${ev.releaseAt}, ${ev.expiry}), payer refund from ${ev.expiry}`);

if (ev.settlement) {
  const { kind, txHash } = ev.settlement;
  const actor = kind === "claim" ? ev.payee : kind === "refund" ? ev.payer : null;
  if (!actor) fail(`unknown settlement kind ${kind}`);
  const stx = await server.transactions().transaction(txHash).call();
  if (!stx.successful) fail("settlement transaction not successful");
  if (stx.source_account !== actor) fail(`settlement source ${stx.source_account} != expected ${kind} actor ${actor}`);
  const settleOps = (await server.operations().forTransaction(txHash).call()).records;
  const claim = settleOps.find((o) => o.type === "claim_claimable_balance");
  if (!claim) fail("no claim_claimable_balance operation in settlement tx");
  if (claim.balance_id !== ev.claimableBalanceId) fail("settlement claimed a different balance id");
  if (claim.claimant !== actor) fail("settlement claimant mismatch");
  console.log(`settlement verified: ${kind} by ${actor} tx ${txHash}`);
} else {
  const balances = await server.claimableBalances().claimant(ev.payee).call();
  const found = balances.records.find((r) => r.id === ev.claimableBalanceId);
  console.log(found ? `claimable balance still open: ${found.id} amount=${found.amount}` : "claimable balance not open and no settlement recorded");
}
console.log("OK: evidence verified against Horizon testnet (lock terms + settlement)");
