# Media checklist — Payguard Orbit (local assets ready, recording pending)

Status 2026-12-25: static UI, architecture diagram and demo transcript are
generated locally; screenshots/video still need a browser recording pass
(external step, not faked here).

## Ready locally
- `ui/index.html` — offline single-page demo (open in any browser; defaults
  to the review scenario: 2500 XLM, new counterparty, no memo → review, 1h).
- `docs/architecture.svg` — architecture + timeline diagram for README/slides.
- `assets/demo-transcript.txt` — captured `npm run demo` +
  `node scripts/review-evidence.mjs` output for narration/subtitles.
- `evidence/review-hold-local-evidence.json` — deterministic review-path
  evidence (score 75, hold 3600s), `--check` re-derives it.

## Screenshots to capture (browser pass)
1. UI default state: review badge, score 75, four named reasons, timeline bar.
2. UI allow state: 25 XLM, known payee, memo filled → allow, 60s hold.
3. UI block state: keep defaults (median 25, memo empty), set velocity 25
   (amount 2500 + new counterparty stay) → block, score capped at 100.
4. Terminal: `npm test` 37/37 and `npm run verify` Horizon OK line.

## 90-second video script
1. (0–15s) Problem: XLM is instant and final; first payment to a stranger.
2. (15–40s) UI: enter 2500 XLM to a new payee → review, score 75, reasons
   read out; hold stretches from 60s to 1 hour.
3. (40–65s) Architecture diagram: claimable balance, payee window
   [releaseAt, expiry), payer refund from expiry, first claim wins.
4. (65–85s) Evidence: testnet lock/claim + refund tx hashes, `npm run verify`
   re-checks predicates on Horizon; review-path local evidence file.
5. (85–90s) Honest limits line: heuristic gate, time predicates only.
