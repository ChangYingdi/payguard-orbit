// Settle a testnet escrow created by testnet-escrow.mjs.
// Usage: node scripts/testnet-settle.mjs claim|refund [evidence-file]
// claim: payee claims inside [releaseAt, expiry). refund: payer reclaims
// from expiry. Waits until the window opens (max ~6 min), submits a real
// claimClaimableBalance transaction, and appends the settlement to evidence.
import { readFileSync, writeFileSync } from "node:fs";
import { Keypair, Horizon, TransactionBuilder, Networks, Operation, BASE_FEE } from "@stellar/stellar-sdk";

const kind = process.argv[2];
if (!["claim", "refund"].includes(kind)) { console.error("usage: testnet-settle.mjs claim|refund [evidence-file]"); process.exit(2); }
const file = process.argv[3] ?? "testnet-evidence.json";
if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/.test(file)) { console.error(`invalid evidence basename: ${file}`); process.exit(2); }
const evPath = new URL(`../evidence/${file}`, import.meta.url);
const ev = JSON.parse(readFileSync(evPath, "utf8"));
const env = Object.fromEntries(readFileSync(new URL(`../.env.${file}.local`, import.meta.url), "utf8")
  .trim().split("\n").map((l) => l.split("=")));
const signer = Keypair.fromSecret(kind === "claim" ? env.PAYEE_SECRET : env.PAYER_SECRET);

if (!Number.isInteger(ev.releaseAt) || !Number.isInteger(ev.expiry) || !ev.claimableBalanceId) {
  console.error("evidence is missing releaseAt/expiry/claimableBalanceId"); process.exit(1);
}
if (ev.settlement) { console.error(`already settled (${ev.settlement.kind} ${ev.settlement.txHash})`); process.exit(1); }
if (kind === "claim" && Math.floor(Date.now() / 1000) >= ev.expiry) {
  console.error("claim window has expired; only the payer refund path is open"); process.exit(1);
}
const opensAt = kind === "claim" ? ev.releaseAt : ev.expiry;
const waitMs = opensAt * 1000 - Date.now() + 3000;
if (waitMs > 360_000) { console.error(`window opens in ${Math.round(waitMs / 1000)}s, too long to wait`); process.exit(1); }
if (waitMs > 0) { console.log(`waiting ${Math.ceil(waitMs / 1000)}s for ${kind} window...`); await new Promise((r) => setTimeout(r, waitMs)); }

const server = new Horizon.Server(ev.horizon);
const account = await server.loadAccount(signer.publicKey());
const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
  .addOperation(Operation.claimClaimableBalance({ balanceId: ev.claimableBalanceId }))
  .setTimeout(120).build();
tx.sign(signer);
const result = await server.submitTransaction(tx);
console.log(`${kind} tx: ${result.hash} ledger=${result.ledger}`);
ev.settlement = { kind, txHash: result.hash, ledger: result.ledger, at: new Date().toISOString(),
  explorer: `https://stellar.expert/explorer/testnet/tx/${result.hash}` };
writeFileSync(evPath, JSON.stringify(ev, null, 2) + "\n");
console.log(`settlement appended to evidence/${file}`);
