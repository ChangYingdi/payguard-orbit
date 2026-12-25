# Payguard Orbit — risk-gated escrow and refunds on Stellar

Built for **Stellar Hacks: Full Orbit** (DoraHacks, submission deadline
2026-12-29 20:00 UTC / 2026-12-30 04:00 CST). Angle: payment risk control
plus escrow refunds — a payer who does not yet trust a payee gets a
pre-payment risk decision and a refund path that needs no custodian and no
counterparty cooperation.

## The problem

Sending XLM is instant and final. That is exactly wrong for a first payment
to a new freelancer, seller, or agent: pay first and non-delivery is
unrecoverable; refuse to pay first and the other side will not start.
Custodial escrow solves it by adding a trusted third party who can freeze,
lose, or skim the funds.

## How it works

1. **Risk gate first (`src/risk.js`).** Every payment is scored before any
   transaction is built, from signals the payer's own client knows: amount
   band, amount vs the payer's median prior payment, new counterparty,
   payment velocity, recent refund frequency, missing memo, self-payment
   and malformed addresses. The score is deterministic and every point
   carries a named reason. Decision: `allow` / `review` / `block`.
   Blocked payments never reach transaction construction.
2. **Risk sets the hold.** `allow` holds 60 seconds; `review` holds
   1 hour. Riskier payments stay refundable longer.
3. **Escrow is a Stellar claimable balance (`src/escrow.js`).** One balance,
   two claimants, enforced by the network itself:
   - payee may claim only inside `[releaseAt, expiry)` —
     predicate `and(not(absBefore(releaseAt)), absBefore(expiry))`;
   - payer may reclaim from `expiry` onward —
     predicate `not(absBefore(expiry))`.
   Whoever claims first consumes the balance. If the payee never claims,
   the payer reclaims by submitting one transaction with only their own
   signature — no dispute desk, no custodian, and no counterparty
   cooperation. (It is not an automatic transfer: the payer must act.)
4. **Single-settlement ledger.** A local ledger mirrors the lifecycle
   (`locked → claimable → refundable → claimed|refunded`), rejects
   duplicate escrow ids (nonce replay), bad tx hashes, wrong actors, and
   any second settlement (claim after refund or refund after claim).

Amounts are integer stroops end to end (`src/money.js`): decimal strings
parsed exactly, excess precision rejected rather than rounded, no floats.

## How to run

Requires Node.js >= 20. No API keys. The offline path needs no network;
the testnet path uses Friendbot test money only (no USD value).

```bash
npm install
npm test        # 37 tests: money, risk decisions, lifecycle, replay refusal, persistence
npm run demo    # offline: risk gate -> escrow plan -> refund lifecycle
npm run review-evidence  # offline review/long-hold evidence (asserted, deterministic)
# ui/index.html  -- offline single-page demo (open in a browser, no server)
```

Live Stellar testnet (throwaway accounts, Friendbot-funded, 5 test XLM):

```bash
npm run testnet                                  # risk gate -> lock escrow -> Horizon read-back
node scripts/testnet-settle.mjs claim            # payee claims after the hold window
npm run verify                                   # independently re-check evidence on Horizon
```

Refund path (3 test XLM, 5-minute expiry, then payer reclaims):

```bash
AMOUNT_XLM=3 EXPIRY_SECONDS=300 EVIDENCE_FILE=testnet-refund-evidence.json npm run testnet
node scripts/testnet-settle.mjs refund testnet-refund-evidence.json
node scripts/verify-escrow.mjs evidence/testnet-refund-evidence.json
```

Environment variables: `HORIZON_URL` (default
`https://horizon-testnet.stellar.org`), `AMOUNT_XLM`, `EXPIRY_SECONDS`,
`EVIDENCE_FILE`. Throwaway secrets are written to `.env.<evidence>.local`
(mode 600, gitignored) and never printed; evidence JSON contains public
data only.

## On-chain evidence (Stellar testnet, test money, no USD value)

Run 2026-12-24 CST; full records in `evidence/`:

- Claim path: lock tx
  `56e6fc7fbb5cafba2935040b00de11bc4deb8b657d2f3b386992e66aad410675`
  (ledger 6408046, 5 test XLM, claimable balance
  `000000004138b75887d6f19e619da2a1e62ae3a833d2e85edae5e9b1bde8bc9b275ba833`),
  payee claim tx
  `44c3dd6681be6ffc7f53302f4c2fddddcea54bba88026dd396cf3b28d17a49ba`
  (ledger 6408059) after the 60-second hold. Horizon read-back of both
  claimants and predicates is in `evidence/testnet-evidence.json`;
  `npm run verify` re-checks it live.
- Refund path: lock tx
  `e3929f0f78f378a46576143194b2806e53920d19c97abdc26c12fd27ee87db5f`
  (ledger 6408052, 3 test XLM, 300-second expiry), payer refund tx
  `05184574f76f668b9d0d666b045a2bd5cb03b43ce84f9d5c8481940c553bc32c`
  (ledger 6408112) after expiry. Full record in
  `evidence/testnet-refund-evidence.json`.

The review (long-hold) path has deterministic local evidence:
`evidence/review-hold-local-evidence.json` records a 2,500 XLM first payment
to a stranger scoring 75/review with a 3,600-second hold, the exact
claimable-balance predicates, and settlement rights at every boundary;
`npm run verify:local` re-derives it and fails on any drift. It is offline
evidence, honestly labelled — the on-chain runs above exercised the allow
path, and a review-path testnet lock is the first thing to add with a
funded throwaway account.

## Why these thresholds

The gate is tuned for instant-delivery payments (agents, sellers, first
freelance milestones), where a minutes-to-an-hour review window is a real
chance to stop a mistake, not for multi-day delivery contracts. Bands are
deliberately coarse and additive so every point is explainable: amount
(100/1,000/10,000 XLM → +10/+25/+40) catches size, median anomaly
(>3x/>10x → +10/+25) catches "unusual for this payer" at any size, new
counterparty (+20) is the classic first-payment risk, velocity
(10/20 per hour → +15/+30) and refund frequency (+15) catch bursts, and a
missing memo (+5) only nudges. Review starts at 35 — roughly two medium
signals — because escrow exists exactly for "probably fine, but check";
block at 85 is reserved for hard-invalid payments (score 100) or extreme
combinations. False positives cost a longer hold, not a refused payment,
so the gate errs toward review.

## Honest limits

- The risk gate is an explainable heuristic over payer-side signals, not a
  fraud oracle and not a credit score. Thresholds are constants in
  `src/risk.js`, meant to be tuned per product.
- Claimable balances are native-asset or issued-asset escrow with time
  predicates only: there is no on-chain "delivery proof" condition. The
  review window plus refund deadline is the protection; a payee who claims
  inside the window without delivering is a dispute the payer must catch
  before `releaseAt` — which is why riskier payments get a longer hold.
- The local ledger snapshots to JSON (`toJSON`/`EscrowLedger.fromJSON`,
  replay-validated so tampered snapshots are rejected), but there is no
  database or multi-process locking. On-chain, the claimable balance itself
  is the source of truth.
- Testnet only. Nothing here has touched mainnet or real funds.

## Layout

- `src/money.js` — exact stroop parsing/formatting
- `src/risk.js` — Payguard-style risk scoring and hold policy
- `src/escrow.js` — escrow plan, predicates, lifecycle, settlement ledger
- `scripts/demo.mjs` — offline end-to-end demo
- `scripts/testnet-escrow.mjs` — live testnet lock + evidence
- `scripts/testnet-settle.mjs` — live testnet claim/refund
- `scripts/verify-escrow.mjs` — Horizon re-verification of evidence
- `scripts/review-evidence.mjs` — deterministic review-path evidence
- `ui/index.html` — offline single-page demo of the risk gate + timeline
- `docs/architecture.svg` — architecture/timeline diagram
- `test/core.test.js` — 37 tests
- `evidence/` — public testnet evidence JSON
- `MEDIA-CHECKLIST.md` — screenshot list + 90-second video script
- `LICENSE` — MIT

AI tools were used to write and review this code; the submitter is
responsible for it. This is a new, standalone codebase built inside the
submission window, with a different mechanism (risk gate + claimable-balance
escrow/refund) from any other entry by the submitter.

## License

MIT — see `LICENSE`.
