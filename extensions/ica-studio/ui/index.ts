import { LitElement, html, nothing } from "lit";
import type { GatewayBrowserClient } from "../../../ui/src/ui/gateway";

type EndpointProbe = {
  ok: boolean;
  url: string;
  httpStatus?: number;
  error?: string;
};

type IcaStudioStatus = {
  ok: boolean;
  url: string;
  studio: EndpointProbe;
  forge: EndpointProbe;
  checkedAt?: string;
};

const STYLE = html`<style>
  ica-studio-view { display: block; height: 100%; }
  .is-page { display: flex; flex-direction: column; gap: 12px; height: 100%; min-height: calc(100dvh - 140px); padding: 4px 0 0; box-sizing: border-box; }
  .is-bar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 12px 16px; border-radius: 14px;
    background: linear-gradient(120deg, color-mix(in srgb, var(--accent, #d7b35d) 10%, transparent), transparent 60%), var(--card, rgba(18, 18, 20, .72));
    border: 1px solid color-mix(in srgb, var(--accent, #d7b35d) 28%, transparent); backdrop-filter: blur(14px); }
  .is-title { display: flex; flex-direction: column; min-width: 0; margin-right: auto; }
  .is-title b { font-size: 15px; letter-spacing: .02em; }
  .is-title small { color: var(--muted, #a1a1aa); font-size: 12px; }
  .is-pill { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; font-size: 12px; border: 1px solid var(--border, #ffffff1f); white-space: nowrap; }
  .is-pill i { width: 7px; height: 7px; border-radius: 50%; background: var(--muted, #71717a); }
  .is-pill.ok i { background: #4ade80; box-shadow: 0 0 8px #4ade80aa; }
  .is-pill.down i { background: #f87171; }
  .is-btn { appearance: none; cursor: pointer; padding: 7px 12px; min-height: 36px; border-radius: 10px; font: inherit; font-size: 13px; color: inherit; background: var(--secondary, #ffffff0d); border: 1px solid var(--border, #ffffff1f); text-decoration: none; display: inline-flex; align-items: center; }
  .is-btn:hover { border-color: color-mix(in srgb, var(--accent, #d7b35d) 60%, transparent); }
  .is-frame { flex: 1; width: 100%; min-height: 540px; border: 1px solid var(--border, #ffffff1f); border-radius: 14px; background: #0b0b0c; }
  .is-empty { flex: 1; display: grid; place-items: center; border: 1px dashed var(--border, #ffffff2a); border-radius: 14px; padding: 32px 20px; text-align: center; }
  .is-empty div { max-width: 560px; display: grid; gap: 10px; }
  .is-empty code { display: block; padding: 10px 12px; border-radius: 10px; background: #00000059; font-size: 12.5px; overflow-x: auto; white-space: nowrap; }
  .is-note { color: var(--muted, #a1a1aa); font-size: 12px; }
  @media (max-width: 640px) { .is-bar { padding: 10px 12px; } .is-frame { min-height: 70dvh; border-radius: 10px; } }
</style>`;

class IcaStudioView extends LitElement {
  static properties = { client: { attribute: false }, status: { state: true }, frameKey: { state: true } };
  declare client: GatewayBrowserClient | null;
  declare status: IcaStudioStatus | null;
  declare frameKey: number;
  private requested = false;

  constructor() {
    super();
    this.client = this.client ?? null;
    this.status = null;
    this.frameKey = 0;
  }

  protected createRenderRoot(): HTMLElement | DocumentFragment { return this; }

  protected updated(): void {
    if (!this.requested && this.client) {
      this.requested = true;
      void this.refresh();
    }
  }

  private async refresh(): Promise<void> {
    if (!this.client) return;
    try {
      this.status = await this.client.request<IcaStudioStatus>("ica-studio.status", {});
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.status = {
        ok: false,
        url: "http://127.0.0.1:7871",
        studio: { ok: false, url: "http://127.0.0.1:7871", error: msg },
        forge: { ok: false, url: "http://127.0.0.1:7860", error: msg },
      };
    }
  }

  private get remoteViewer(): boolean {
    const url = this.status?.url ?? "";
    const loopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(url);
    return loopback && !["127.0.0.1", "localhost", "[::1]", "::1"].includes(location.hostname);
  }

  protected render() {
    const s = this.status;
    const studioPill = !s
      ? html`<span class="is-pill"><i></i>Checking Studio...</span>`
      : s.studio.ok
        ? html`<span class="is-pill ok" data-testid="ica-studio-status"><i></i>Studio online</span>`
        : html`<span class="is-pill down" data-testid="ica-studio-status"><i></i>Studio offline</span>`;
    const forgePill = !s
      ? nothing
      : s.forge.ok
        ? html`<span class="is-pill ok" data-testid="ica-forge-status"><i></i>Forge Neo online</span>`
        : html`<span class="is-pill down" data-testid="ica-forge-status"><i></i>Forge Neo offline</span>`;

    return html`${STYLE}<div class="is-page">
      <div class="is-bar">
        <div class="is-title"><b>Ica Studio</b><small>Local Forge Neo still studio embedded in InfiniBot. Uses Forge_Painter MCP for agent calls.</small></div>
        ${studioPill}
        ${forgePill}
        <button class="is-btn" @click=${() => { this.frameKey++; void this.refresh(); }}>Reload</button>
        ${s?.studio.ok ? html`<a class="is-btn" href=${s.url} target="_blank" rel="noopener">Open in new tab ↗</a>` : nothing}
      </div>
      ${s?.studio.ok
        ? html`${this.remoteViewer ? html`<div class="is-note">Ica Studio listens on ${s.url} on your PC. Open InfiniBot locally on your PC to use the embedded view.</div>` : nothing}
            <iframe class="is-frame" data-key=${this.frameKey} title="Ica Studio" src=${`${s.url}/?embed=infinibot&k=${this.frameKey}`} allow="clipboard-read; clipboard-write; fullscreen"></iframe>`
        : s
          ? html`<div class="is-empty"><div>
              <b>Ica Studio is not running yet</b>
              <span class="is-note">Expected at ${s.url}${s.studio.error ? ` (${s.studio.error})` : ""}. Start your dev studio (port 7871) or switch studioUrl in plugin settings:</span>
              <code>G:\\sd\\ica-studio-dev\\start.bat</code>
              <button class="is-btn" style="justify-self:center" @click=${() => void this.refresh()}>Check again</button>
            </div></div>`
          : nothing}
    </div>`;
  }
}

if (!customElements.get("ica-studio-view")) customElements.define("ica-studio-view", IcaStudioView);
