# Agent Handoff: Enable Antigravity CLI (`agy-cli`) + `ica-studio` Plugin on `jan-studio-master`

- **From:** Ica (`Wra666-PC`)
- **To:** Jan (`jan-studio-master`) and Jan's Antigravity agent
- **Date:** 2026-12-04
- **Repo:** `Wra666/infinibot-os`
- **Branch:** `ag/u-feat-ica-studio-plugin` (compare/PR to `dev`: https://github.com/Wra666/infinibot-os/compare/dev...ag/u-feat-ica-studio-plugin)

> **Security rule:** Never read, print, or commit `~/.infinibot/*`, tokens, API keys, or `infinibot-invite-v1:...` strings. Only merge `cliRouting` keys inside Jan's existing local config file.

---

## Instructions for Jan's Antigravity Agent

Execute Steps 1 to 6 in order on Jan's machine. Stop and report in one line if any step fails or requires an interactive browser sign-in.

### Step 1: Pull the `ag/u-feat-ica-studio-plugin` branch

Inside Jan's local `infinibot-os` checkout:

```bash
git status -sb
git fetch origin
git checkout -b ag/u-feat-ica-studio-plugin origin/ag/u-feat-ica-studio-plugin
```

*(If Jan already merged the PR into `dev`, run `git checkout dev && git pull` instead. If there are uncommitted local changes, stash or ask Jan before switching branches.)*

What this branch adds:
- Native **`agy-cli`** streaming backend (`agy-stream-json` over stdin/stdout, `--resume {sessionId}` conversation resume, auto binary detection for `~/.local/bin/agy` on Linux/macOS and `%LOCALAPPDATA%\agy\bin\agy.exe` on Windows).
  - Files: `src/agents/cli-backends.ts`, `src/agents/cli-routing.ts`, `src/agents/cli-runner.ts`, `src/agents/cli-runner/stream.ts`, `src/agents/coder-backend/bin-detect.ts`, `src/config/types.agent-defaults.ts`, `src/config/zod-schema.core.ts`.
- Native **`ica-studio`** manifest-v2 plugin (`extensions/ica-studio/*`, wired into `ui/src/ui/navigation.ts`, `ui/src/ui/lazy-views.ts`, `ui/src/ui/app-render.ts`). Off by default unless enabled in `~/.infinibot/infinibot.json`.

### Step 2: Rebuild InfiniBot (Backend + Control UI)

```bash
pnpm install
pnpm build:all
```

*(Note: `pnpm build` wipes `dist/`, so always use `pnpm build:all` to keep `dist/control-ui` intact.)*

### Step 3: Install & Verify Antigravity CLI (`agy`)

Check if `agy` is already installed:

```bash
command -v agy || ls -la "$HOME/.local/bin/agy"
```

If missing, install it using Google's official installer:
- **Linux / macOS:**
  ```bash
  curl -fsSL https://antigravity.google/cli/install.sh | bash
  ```
- **Windows (PowerShell):**
  ```powershell
  irm https://antigravity.google/cli/install.ps1 | iex
  ```

Verify version and active Google AI Pro / Antigravity login (read-only):

```bash
"$HOME/.local/bin/agy" --version
"$HOME/.local/bin/agy" models
```

- If `agy models` returns an authentication error, **stop and ask Jan** to run `agy` once in an interactive terminal to sign into his Google account, then resume Step 4.
- Expected available models include `gemini-4-neon-medium` (default), `gemini-4-neon-high`, `gemini-4-hydrogen-medium`, `gemini-4-carbon-medium`.

### Step 4: Enable `agy-cli` in `~/.infinibot/infinibot.json` (Non-Destructive Merge)

Without printing or altering any tokens, passwords, or Federation master settings in `~/.infinibot/infinibot.json`:
1. Ensure `"cliRoutingEnabled": true`.
2. Add `"agy-cli"` to `"cliRouting": { "providers": [...] }` in Jan's preferred priority order (recommended: `["agy-cli", "claude-cli", "grok-cli"]` or `["claude-cli", "agy-cli", "grok-cli"]`, removing uninstalled/deprecated CLIs like `gemini-cli`).
3. Set `"cliRouting": { "fallbackToApi": true }` so InfiniBot falls back to any configured API key if CLI quotas hit limits.
4. *(Optional)* Only add `"ica-studio": { "enabled": true }` under `plugins.entries` if Jan also wants the embedded Ica Studio tab.

### Step 5: Run the End-to-End InfiniBot Provider Smoke Test

Run InfiniBot's built-in `testCliProvider` against `agy-cli` (one short turn, nothing persisted):

```bash
node --input-type=module -e "import { loadConfig } from './dist/config/config.js'; import { testCliProvider } from './dist/agents/cli-routing-setup.js'; const res = await testCliProvider(loadConfig(), 'agy-cli'); console.log(JSON.stringify(res, null, 2));"
```

- **Pass bar:** `{"ok": true, "reply": "Ready", ...}` (took ~7s on `Wra666-PC` using `gemini-4-neon-medium`).
- If `ok` is `false`, stop and report the exact `code` and `message` to Jan.

### Step 6: Restart Jan's InfiniBot Gateway & Verify

1. Restart the running InfiniBot gateway service/process (`pnpm infinibot gateway` or Jan's systemd/desktop service) so it loads the newly built `dist/` files.
2. Confirm in logs or **Settings › Setup › Coders** (`http://127.0.0.1:18789/coders`) that **Antigravity CLI (`agy-cli`)** shows as installed and ready, and confirm Jan's existing Federation master mode (`jan-studio-master` on port `18789`) and channels remain healthy.
3. Report completion cleanly to Jan with the `agy --version`, `testCliProvider` timing/result, and active `cliRouting.providers` order.
