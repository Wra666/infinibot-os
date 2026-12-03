# Build log

Numbered step logs for dual-team Antigravity live in this folder.

## Naming

- `step-00.md`, `step-01.md`, … — one file per claimed step outcome
- Patch the same step by appending a **Fixes** section; do not invent a new number for a retry of the same step

## Required contents (LOG READY)

Each `step-NN.md` must include:

1. Goal
2. Files changed
3. Tests run + **pass/fail counts**
4. Light-review line (`LIGHT REVIEW: PASS` or `LIGHT REVIEW: FIX`)
5. Open issues (if any)

A log without test counts is not LOG READY. See [`docs/antigravity-dual-team-handoff.md`](../antigravity-dual-team-handoff.md) for the full chain and PR rules.
