# Agent instructions (InfiniBot OS — shared fork)

**Dual-team Antigravity** follows [`docs/antigravity-dual-team-handoff.md`](docs/antigravity-dual-team-handoff.md).

| Rule | Value |
|---|---|
| Integration | `dev` |
| Trunk | `main` |
| PR base | **only** `dev` (never `main`) |
| Chain | builder → tester → light-reviewer → LOG READY |
| Branch prefix | `ag/u-` (Universe) or `ag/j-` (janhavlas) |

Before any step: `git fetch origin` → checkout/pull fresh `dev` → branch `ag/<who>-<topic>`. Dirty tree = stop. Humans merge; agents do not merge to trunk.
