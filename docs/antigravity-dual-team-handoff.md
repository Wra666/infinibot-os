# Studio OS × InfiniBot — Dual-team Antigravity handoff

**Audience:** Two Antigravity (Gemini) agents — one on Universe’s PC, one on janhavlas’s PC. Load this file as the operating instructions for both.  
**Humans:** Universe of Lust + janhavlas (sitting together; SSH between machines as available).  
**Shared code:** https://github.com/Wra666/infinibot-os  
**Upstream reference (read-only):** https://github.com/MrYungCEO/infinibot-os  
**Scaffold / Project notes (separate):** https://github.com/Wra666/studio-os  
**Written:** 2026-12-03 (Europe/Oslo) · Source pattern: Ica Studio GitHub method

---

## 0. Mission (results we need)

You are not chatting for fun. Every turn should move toward one of these outcomes:

1. **Safe shared source** — Both humans can change InfiniBot OS on the shared fork without stomping each other.
2. **Runnable local InfiniBot** — Each PC runs its own InfiniBot instance from a clean checkout of the shared fork (or a synced worktree).
3. **Change → verify → land** — Every code change ships as a focused PR into the integration branch, with tests + a build log, never direct commits to trunk.
4. **Doubled team** — The two Antigravity agents work as parallel teammates: one outcome per agent at a time, same rules, same repo, no secret sharing in chat.

If a request does not serve one of those results, ask once, then wait.

---

## 1. Who does what

| Role | Who | Does | Does not |
|---|---|---|---|
| Human A | Universe | Owns `Wra666` GitHub; merges `dev` → `main`/`master` when agreed; runs InfiniBot on PC A | Merge agent PRs without reading the build log |
| Human B | janhavlas | Collaborator with push on the shared fork; runs InfiniBot on PC B; accepts GitHub invite if still pending | Push to trunk; overwrite Human A’s live secrets |
| Antigravity A | Gemini on Universe’s machine | Implements assigned steps on PC A checkout; opens PRs to integration | Merge; invent secrets; touch the other PC’s live InfiniBot data |
| Antigravity B | Gemini on janhavlas’s machine | Same rules on PC B checkout | Same forbidden list |

**Default:** Prefer one agent as builder/tester for a step through LOG READY + PR; **REV** always owns review. The other Antigravity instance either takes a **different non-overlapping step**, or runs as REV on the open PR. Do not both edit the same files in parallel.

---

## 2. Repositories and folders

| Name | URL | Purpose |
|---|---|---|
| Shared fork | `https://github.com/Wra666/infinibot-os` | **Only place agents push InfiniBot source changes** |
| Upstream | `https://github.com/MrYungCEO/infinibot-os` | Compare / pull upstream fixes; never push here |
| Studio OS scaffold | `https://github.com/Wra666/studio-os` | Project notes / agent kit; **not** a dump of InfiniBot source |

**Local checkouts (Windows):** under Antigravity projects, e.g. `C:\antigravity projects\…`. Keep InfiniBot **outside OneDrive** (OneDrive corrupts `node_modules`).

**Remotes on an InfiniBot working clone (recommended):**

```text
origin    → https://github.com/Wra666/infinibot-os.git     (push)
upstream  → https://github.com/MrYungCEO/infinibot-os.git  (fetch only)
```

If the local folder still points `origin` at MrYungCEO, fix remotes before any push:

```powershell
cd "C:\antigravity projects\<infinibot-checkout>"
git remote -v
# if needed:
git remote rename origin upstream
git remote add origin https://github.com/Wra666/infinibot-os.git
git fetch origin
git fetch upstream
```

---

## 3. Branch topology (source of truth)

```
feature branch  →  PR  →  integration (dev)  →  protected trunk (main)
```

| Role | Branch | Rule |
|---|---|---|
| Trunk | `main` | Humans only merge here. Agents **never** open PRs to `main`. |
| Integration | `dev` | **Every agent PR targets `dev`.** |
| Feature | `ag/<who>-<short-topic>` | One outcome per branch. Created from **fresh** `dev`. |

`<who>` = `u` (Universe / Antigravity A) or `j` (janhavlas / Antigravity B), e.g. `ag/u-fix-ui-build-windows`, `ag/j-docs-onboard`.

### Stand up `dev` once (humans or first agent with permission)

If `dev` does not exist yet on the shared fork:

```powershell
git fetch origin
git checkout main
git pull origin main
git checkout -b dev
git push -u origin dev
```

Then set GitHub default PR base to `dev` when possible. Protect `main` so agents cannot push/merge it.

Until `dev` exists: **stop and create it** — do not open agent PRs straight to `main`.

---

## 4. Start-of-step git ritual (mandatory)

Before any work on a step:

```powershell
git fetch origin
git checkout dev
git pull origin dev
# if working tree is not clean → STOP and report; do not stash over unknown work
git checkout -b ag/<who>-<topic>
```

- Always branch from **updated** `dev`, never from a stale local branch or from `main`.
- Dirty tree = hard stop.
- One focused outcome per branch / PR.

---

## 5. Agent chain per step (results-shaped)

```
builder → tester → LOG READY → open PR → REV (locked) → human merge
```

REV is the **standard default agent for review** on this project. Do not use a random chat agent for review.

### builder
- Smallest diff that completes the assigned step.
- Runs the start-of-step ritual.
- Stops if work would touch live secrets, production data dirs, or the other person’s InfiniBot state.

### tester
- Adds/runs tests for the step.
- Reports **exact commands** and **pass/fail counts**.
- Tests use temp dirs / fixtures only — never live `~/.infinibot` config or real API keys.

### REV / light-reviewer (readonly) — **default locked role**
- **Every step that hits review is owned by REV**, not by the builder. Same locked role on both Antigravity instances.
- Trigger: PR open + `LOG READY`, or task status For Review.
- Reviews **only** `git diff origin/dev...HEAD`.
- Checklist (yes/no + `file:line`):
  1. Required tests ran and **counts are in the build log**
  2. No writes into the other PC’s checkout, live InfiniBot data, or production ports that aren’t the local gateway
  3. Nothing reads/writes live secrets outside a temp folder
  4. No changes outside the step’s scope
  5. New behaviour has a test (or an explicit documented skip)
  6. OS-specific tests are skip-gated off Windows/Linux as needed
- Output exactly: `LIGHT REVIEW: PASS` or `LIGHT REVIEW: FIX` (max 8 fix items) into the build log.
- On **FIX**: send the list back to the builder; rebuild → retest → REV again. Do not skip REV to merge.
- On **PASS**: leave for human merge to `dev` (never merge as REV).
- **Never edits code.** Never merges.

### LOG READY
- Write `docs/build-log/step-NN.md` (goal, files, tests + counts, light-review line, open issues).
- Print exactly: `LOG READY`
- A log without test counts is not LOG READY.
- Fixes to the same step append a **Fixes** section to the same file (do not invent a new step number for a patch).

### PR
1. Base = `dev` (never `main`).
2. Title: short, outcome-shaped (`fix(…): …`, `docs: …`).
3. Body: what changed, how verified (commands + counts), open issues, link to build log path.
4. Wait for CI green when CI exists.
5. **Do not merge.** Humans merge after reading the build log.

---

## 6. Doubled-team coordination rules

1. **Claim a step** — Before starting, leave a one-line claim in the PR description draft, Discord/chat, or a shared `docs/build-log/QUEUE.md` entry: who, step title, branch name. If the other agent already claimed overlapping files, pick another step.
2. **No parallel edits on the same paths** — Prefer sequential PRs that stack on `dev`.
3. **Pull before branch** — Always re-fetch `dev` after the other human merges.
4. **SSH between PCs** — Use SSH for sharing run status, logs, or demos; **never** copy `.env`, gateway passwords, or API keys over SSH chat logs into git.
5. **Two InfiniBots** — Each PC keeps its own InfiniBot data (`~/.infinibot` or configured data dir). Do not point both agents at one shared live data directory unless humans explicitly ask.
6. **Same handoff** — Both Antigravity instances must follow this document. Local preferences that contradict it should be overridden by this file until humans update it.

---

## 7. Run InfiniBot from source (each PC)

Needs **Node.js 22.12+** and **pnpm**.

```powershell
cd "C:\antigravity projects\<infinibot-checkout>"
pnpm install
pnpm build:all
# If ui:build fails on Windows because Node lives under "Program Files",
# build UI via Vite under ui/ (known issue in scripts/ui.js with shell:true path quoting),
# then ensure dist/control-ui/ exists.
pnpm infinibot onboard
pnpm infinibot gateway
```

Dashboard: http://127.0.0.1:18789  

Windows helper (when present):  
`powershell -ExecutionPolicy Bypass -File scripts/satellite-setup.ps1`

**Onboard** is interactive (gateway password / provider). Agents must not invent passwords or commit secrets. If onboard is not done, report the exact commands for the human and stop.

---

## 8. What agents may commit

| Allowed | Forbidden |
|---|---|
| Source, tests, docs, build logs for the step | Live secrets, local config with secrets, session/cache/media |
| One focused PR per step | Drive-by refactors outside the step |
| Branching / pushing to `origin` on the shared fork | Push to upstream MrYungCEO; merge to `main`; force-push `dev`/`main` without human OK |

---

## 9. Minimal file kit (stand up in the shared fork)

Create if missing (same names as Ica method):

```text
.cursor/agents/builder.md
.cursor/agents/tester.md
.cursor/agents/rev.md          # locked default reviewer (light-reviewer)
.cursor/skills/log-ready/SKILL.md
.cursor/skills/safe-test/SKILL.md
AGENTS.md                 # points at this handoff + ritual + PR base = dev
docs/build-log/           # step-00 placeholder OK
docs/review/lessons.md    # growing “never again” list
```

Paste a short pointer in `AGENTS.md`:

> Dual-team Antigravity: follow `docs/antigravity-dual-team-handoff.md`. Integration = `dev`. Trunk = `main`. PR only to `dev`. Chain = builder → tester → LOG READY → **REV** → human merge. REV is the locked default reviewer.

---

## 10. First checklist (do in order)

- [ ] janhavlas accepted the invite on https://github.com/Wra666/infinibot-os/invitations
- [ ] Both PCs clone or retarget remotes to `Wra666/infinibot-os`
- [ ] `dev` branch exists on the shared fork; agents PR only to `dev`
- [ ] `main` protected (no agent push/merge)
- [ ] Each PC: install + build + onboard + gateway once
- [ ] Agent kit + `docs/build-log/` + `.cursor/agents/rev.md` present in the fork
- [ ] Both Antigravity instances load REV as the default reviewer for For Review work
- [ ] First real step claimed by only one Antigravity instance
- [ ] SSH between PCs works for humans (optional for agents)

---

## 11. When stuck

| Symptom | Action |
|---|---|
| Dirty tree / unknown files | Stop; show `git status`; ask the human |
| No push access | Confirm invite accepted; check `gh auth status` / remotes |
| `pnpm build:all` UI fail on Windows | Use Vite under `ui/` workaround; file a step to fix `scripts/ui.js` quoting |
| Both agents want the same files | Second agent waits or takes a different step |
| Need secrets / API keys | Ask human; never invent or commit them |
| Conflict with this handoff | Prefer this file; propose an edit via PR |

---

## 12. One-page playbook (paste into Antigravity system/context)

1. Shared push repo = `Wra666/infinibot-os`. Upstream = read-only.
2. Integration = `dev`. Trunk = `main`. Agents PR only to `dev`. Never merge.
3. Every task: fetch → checkout/pull `dev` → branch `ag/<who>-<topic>` → builder → tester → `docs/build-log/step-NN.md` → `LOG READY` → open PR to `dev` → **REV** (`origin/dev...HEAD`) → PASS or FIX.
4. Doubled team: claim steps; no overlapping file edits; two InfiniBot installs stay separate; REV is locked as the default reviewer on both machines.
5. Humans merge after REV PASS + CI. Only humans merge `dev` → `main`.
6. Secrets and live InfiniBot data dirs are off-limits to agents.

---

## 13. Explicitly out of scope for this handoff

- Ica Studio product / Forge / Notion / Drive layouts  
- Replacing contents of `Wra666/studio-os` with InfiniBot source (scaffold stays separate unless humans say otherwise)  
- Commercial licensing decisions for InfiniBot (FSL-1.1-ALv2) — read upstream `LICENSE` / `LICENSING.md` before redistributing as a hosted product  

---

**End of handoff.** Both Antigravity instances should treat this document as binding until humans merge an update to it on the shared fork.
