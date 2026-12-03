# InfiniBot Satellite Join Instructions (`Wra666-PC` → `jan-studio-master`)

- **From:** Jan (`janhavlas`)
- **To:** Universe (`Wra666`)
- **Date:** 2026-12-03
- **Master node:** `jan-studio-master` (`192.168.87.26:18789` on local Wi-Fi/LAN)

> **Security rule:** Never commit `infinibot-invite-v1:...` strings, `gateway.auth.token`, or `~/.infinibot/*` secrets to this repository. Use the private invite code Jan sent you out-of-band.

---

## 1. Prerequisites

- Both PCs are on the same local Wi-Fi/LAN (`192.168.87.x`) so `Wra666-PC` can reach `192.168.87.26:18789`.
- You have the private `infinibot-invite-v1:...` invite string from Jan.

## 2. Install & Launch InfiniBot on `Wra666-PC`

Choose one:

- **Option A (Easiest — Desktop App):** Install **InfiniBot Desktop `v2026.11.35`** (Windows `.exe`) from:
  https://github.com/MrYungCEO/infinibot-desktop-releases/releases/tag/v2026.11.35
  *(The Desktop app runs the gateway automatically.)*
- **Option B (From this shared fork `Wra666/infinibot-os`):**
  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts/satellite-setup.ps1
  ```

## 3. Join as a Satellite Using the Private Invite Code

Pick either UI or CLI:

- **In the InfiniBot UI:**
  1. On first run, choose **Satellite** and paste the `infinibot-invite-v1:...` string from Jan (or if already past setup, open **Settings → Network / Federation → Join** and paste it).
  2. Keep **Share compute** toggled **ON** so heavy GPU image generation can route to `Wra666-PC`.
- **Or via PowerShell / CLI:**
  ```powershell
  infinibot federation join "<paste-private-invite-code-here>"
  ```
  *(If running from this source checkout: `pnpm infinibot federation join "<paste-private-invite-code-here>"` and then run `pnpm infinibot gateway`.)*

## 4. Verify Connection

- Open **Settings → Network / Federation** on either PC — `Wra666-PC` should appear as **online** under `jan-studio-master`.
- If you hit a connection timeout, ping Jan so we can verify Linux firewall rules for TCP port `18789` on `192.168.87.26`.

## 5. Next (GPU Image-Gen Offloading)

- Install and run **ComfyUI** on `Wra666-PC`. InfiniBot auto-detects GPU VRAM and local ComfyUI.
- If ComfyUI is installed in a non-standard directory, advertise it in your local `%USERPROFILE%\.infinibot\infinibot.json` (never commit that file):
  ```json
  {
    "federation": {
      "capabilities": {
        "hasComfyUI": true,
        "comfyUIPath": "C:/path/to/ComfyUI"
      }
    }
  }
  ```
