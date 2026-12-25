// Live Stellar TESTNET run (test money, no USD value):
// throwaway payer+payee -> Friendbot funding -> risk gate -> lock 5 test XLM
// in a claimable balance (payee window [releaseAt, expiry), payer refund
// from expiry) -> read the balance back from Horizon -> evidence file with
// PUBLIC data only. Secrets go to .env.local (mode 600, gitignored) and are
// never printed.
import { writeFileSync, chmodSync } from "node:fs";
import { Keypair, Horizon, TransactionBuilder, Networks, Operation, Asset, Claimant, BASE_FEE } from "@stellar/stellar-sdk";
import { planEscrow } from "../src/escrow.js";

const HORIZON = process.env.HORIZON_URL ?? "https://horizon-testnet.stellar.org";
// Evidence/secret filenames are basenames only: an env value like
// "../../x" must not write outside evidence/ or the project root.
const EVIDENCE_FILE = process.env.EVIDENCE_FILE ?? "testnet-evidence.json";
if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/.test(EVIDENCE_FILE)) throw new Error(`invalid EVIDENCE_FILE basename: ${EVIDENCE_FILE}`);
const server = new Horizon.Server(HORIZON);
const payer = Keypair.random();
const payee = Keypair.random();

async function friendbot(publicKey) {
  const res = await fetch(`https://friendbot.stellar.org?addr=${encodeURIComponent(publicKey)}`);
  if (!res.ok) throw new Error(`Friendbot failed for ${publicKey}: HTTP ${res.status}`);
  return res.json();
}

console.log("funding throwaway testnet accounts via Friendbot...");
await friendbot(payer.publicKey());
await friendbot(payee.publicKey());

const now = Math.floor(Date.now() / 1000);
const plan = planEscrow(
  { payer: payer.publicKey(), payee: payee.publicKey(), amountXlm: process.env.AMOUNT_XLM ?? "5", memo: "payguard orbit testnet escrow demo", nonce: `testnet-${now}`, expirySeconds: Number(process.env.EXPIRY_SECONDS ?? 3600) },
  { knownPayees: [payee.publicKey()] },
  now,
);
console.log(`risk gate: score=${plan.risk.score} decision=${plan.risk.decision} hold=${plan.risk.holdSeconds}s releaseAt=${plan.releaseAt} expiry=${plan.expiry}`);

// Predicate encoding: absAfter(t) == not(beforeAbsoluteTime(t)).
const payeePredicate = Claimant.predicateAnd(
  Claimant.predicateNot(Claimant.predicateBeforeAbsoluteTime(String(plan.releaseAt))),
  Claimant.predicateBeforeAbsoluteTime(String(plan.expiry)),
);
const refundPredicate = Claimant.predicateNot(Claimant.predicateBeforeAbsoluteTime(String(plan.expiry)));

const account = await server.loadAccount(payer.publicKey());
const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
  .addOperation(Operation.createClaimableBalance({
    asset: Asset.native(),
    amount: plan.amountXlm,
    claimants: [new Claimant(payee.publicKey(), payeePredicate), new Claimant(payer.publicKey(), refundPredicate)],
  }))
  .setTimeout(120)
  .build();
tx.sign(payer);
const result = await server.submitTransaction(tx);
console.log(`lock tx: ${result.hash} ledger=${result.ledger}`);

// Read back from Horizon: the claimable balance must exist with both claimants.
const balances = await server.claimableBalances().claimant(payee.publicKey()).call();
const found = balances.records.find((r) => r.amount === `${BigInt(plan.amountStroops) / 10_000_000n}.${(BigInt(plan.amountStroops) % 10_000_000n).toString().padStart(7, "0")}` && r.claimants.length === 2);
if (!found) throw new Error("claimable balance not found on Horizon read-back");
console.log(`claimable balance id: ${found.id} amount=${found.amount} asset=${found.asset}`);

writeFileSync(new URL(`../.env.${EVIDENCE_FILE}.local`, import.meta.url),
  `PAYER_SECRET=${payer.secret()}\nPAYEE_SECRET=${payee.secret()}\n`, { mode: 0o600 });
chmodSync(new URL(`../.env.${EVIDENCE_FILE}.local`, import.meta.url), 0o600);

const evidence = {
  network: "stellar:testnet", horizon: HORIZON,
  note: "test money only, no USD value; throwaway accounts",
  payer: payer.publicKey(), payee: payee.publicKey(),
  amountXlm: plan.amountXlm, risk: plan.risk,
  lockedAt: plan.lockedAt, releaseAt: plan.releaseAt, expiry: plan.expiry,
  lockTxHash: result.hash, ledger: result.ledger,
  claimableBalanceId: found.id,
  claimants: found.claimants,
  explorer: `https://stellar.expert/explorer/testnet/tx/${result.hash}`,
  verifiedAt: new Date().toISOString(),
};
writeFileSync(new URL(`../evidence/${EVIDENCE_FILE}`, import.meta.url), JSON.stringify(evidence, null, 2) + "\n");
console.log("evidence written (public data only)");
