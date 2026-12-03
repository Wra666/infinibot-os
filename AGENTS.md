# Agent instructions (InfiniBot OS — shared fork)

**Dual-team Antigravity** follows [`docs/antigravity-dual-team-handoff.md`](docs/antigravity-dual-team-handoff.md).

| Rule | Value |
|---|---|
| Integration | `dev` |
| Trunk | `main` |
| PR base | **only** `dev` (never `main`) |
| Default reviewer | **REV** ([`.cursor/agents/rev.md`](.cursor/agents/rev.md)) — locked |
| Chain | builder → tester → LOG READY → **REV** → human merge |
| On FIX | send list back to builder → rebuild → retest → REV again |
| Branch prefix | `ag/u-` (Universe) or `ag/j-` (janhavlas) |

Before any step: `git fetch origin` → checkout/pull fresh `dev` → branch `ag/<who>-<topic>`. Dirty tree = stop. Humans merge after REV PASS; agents do not merge to trunk. Do not use a random chat agent for review.
