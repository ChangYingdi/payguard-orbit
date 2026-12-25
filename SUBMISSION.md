# DoraHacks submission draft — Stellar Hacks: Full Orbit (#939)

Status: DRAFT, not submitted, public repo not pushed (awaiting release
token). Official deadline 2026-12-29 20:00 UTC (2026-12-30 04:00 CST)
per the detail page; the rules text reportedly implies ~2026-12-30
01:00 CST -- unresolved, scheduling assumes the earlier time, internal
deadline 2026-12-28 01:00 CST. Prize pool $10,000.00 USD paid in
XLM, top 10. Field names/limits to be checked against the live DoraHacks
form at submission time.

## Project name
Payguard Orbit

## Tagline
Short (form-safe): Risk-gated escrow on Stellar — score first, hold longer
when riskier, reclaim if unclaimed.
Long: Risk-gated escrow and refunds on Stellar: score the payment before
you send it, lock it in a claimable balance the payee can only claim after
a review window, and reclaim it yourself if they never claim.

中文对照：Stellar 上的风控托管退款——付款前先打分，资金锁进 claimable
balance，收款方只能在复核窗后领取，逾期未领付款方凭自己签名领回退款。

## Description
Sending XLM is instant and final, which is wrong for a first payment to a
new freelancer, seller, or agent: pay first and non-delivery is
unrecoverable, while custodial escrow adds a third party who can freeze or
lose the funds.

Payguard Orbit closes that gap in two layers. First, a Payguard-style risk
gate scores every payment before any transaction is built — amount band,
amount versus the payer's median prior payment, new counterparty, payment
velocity, refund frequency, missing memo, self-payment — deterministically,
with a named reason for every point, deciding allow / review / block.
Blocked payments never reach transaction construction, and riskier
payments get a longer hold. Second, the escrow itself is a Stellar
claimable balance with two claimants enforced by the network: the payee may
claim only inside [releaseAt, expiry), and the payer may reclaim from
expiry onward. Whoever claims first consumes the balance, so if the payee
never claims, the payer can reclaim with only their own signature — no
custodian and no counterparty cooperation (the reclaim is a transaction
the payer submits, not an automatic transfer).
A local single-settlement ledger mirrors the lifecycle and rejects nonce
replays, wrong actors, and any second settlement. Amounts are integer
stroops end to end, parsed exactly with excess precision rejected.

Honest limits: the risk gate is an explainable heuristic over payer-side
signals, not a fraud oracle; claimable-balance predicates are time-based,
so protection is the review window plus refund deadline, not an on-chain
delivery proof; the ledger snapshots to replay-validated JSON while the
claimable balance is the on-chain source of truth. Testnet only, test money with no USD value.

中文对照：XLM 转账即时且不可逆，对新收款方的首笔付款风险最高。Payguard
Orbit 两层堵漏：先风控打分（金额档、与历史中位数偏离、新对手、速度、
退款频次、缺memo、自付）决定放行/复核/拦截，风险越高托管越久；再用
Stellar claimable balance 托管——收款方只能在 [releaseAt, expiry) 领取，
付款方到期后可凭自己签名领回，先领者得；收款方不领取才有退款、无需托管方。限制明说：
风控是可解释启发式非反欺诈神谕，谓词只有时间条件，本地账本以 JSON 快照持久化且恢复时回放校验，链上 claimable balance 为准。

## Links
- Repository: (public repo URL after release-token push — owed)
- Demo: `npm run demo` (offline) or open `ui/index.html`; review-path
  evidence: `npm run review-evidence`; live testnet: `npm run testnet`
  then `node scripts/testnet-settle.mjs claim`; verify: `npm run verify`
  (refund: `node scripts/verify-escrow.mjs evidence/testnet-refund-evidence.json`)
- Video: optional; shot list + 90s script in `MEDIA-CHECKLIST.md`,
  diagram in `docs/architecture.svg` (recording pending)

## Stellar usage
Stellar testnet claimable balances (createClaimableBalance /
claimClaimableBalance) with and/not/absBefore predicates; Horizon for
read-back verification; Friendbot-funded throwaway accounts. Evidence
(test money, no USD value): lock tx
56e6fc7fbb5cafba2935040b00de11bc4deb8b657d2f3b386992e66aad410675,
payee claim tx
44c3dd6681be6ffc7f53302f4c2fddddcea54bba88026dd396cf3b28d17a49ba,
claimable balance
000000004138b75887d6f19e619da2a1e62ae3a833d2e85edae5e9b1bde8bc9b275ba833;
refund path lock tx e3929f0f78f378a46576143194b2806e53920d19c97abdc26c12fd27ee87db5f, payer refund tx 05184574f76f668b9d0d666b045a2bd5cb03b43ce84f9d5c8481940c553bc32c, claimable balance 000000004627776e0a22e5f8f4940cd1b7be838cd9ebb148796088a1fa0b52516083f8c4 (evidence/testnet-refund-evidence.json).

## Disclosure
New standalone codebase built inside the submission window (2026-12-24);
no code reused from the submitter's other Stellar work, and a different
mechanism (risk gate + claimable-balance escrow/refund). AI tools were
used to write and review the code; the submitter is responsible for it.
