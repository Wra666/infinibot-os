/**
 * Native Lit 3 Elana Command Center (<elana-studio-view>).
 *
 * Served directly through InfiniBot gateway (:18789) so desktop AND remote
 * tablet sessions over Tailscale get full Production Queue, Visual Gallery
 * (stills, 4:5 carousels, Range-streamed 480p/upscaled MP4s), 6-Gate "Needs You"
 * approvals, and read-only IG Analytics in one place.
 */
import { LitElement, html, nothing } from "lit";
import type { GatewayBrowserClient } from "../../../ui/src/ui/gateway";

type ElanaMediaAsset = {
  name: string;
  fullPath: string;
  url: string;
  kind: "still" | "carousel" | "video_480p" | "video_upscaled" | "video_other" | "caption";
  sizeBytes: number;
  mtimeMs: number;
  captionText?: string;
};

type UnifiedQueueItem = {
  elqId: string;
  pageId: string | null;
  title: string;
  character: string;
  mediaType: "REEL" | "STILL" | "CAROUSEL" | "UNKNOWN";
  stage: string;
  owner: string;
  slot: string;
  plannedDate: string | null;
  creditsSpent: number;
  hold: boolean;
  holdReason: string;
  pickedTake: string;
  caption: string;
  motion: string;
  defects: string;
  driveFolder: string | null;
  assets: ElanaMediaAsset[];
  previewThumbUrl: string | null;
  video480p: ElanaMediaAsset | null;
  videoUpscaled: ElanaMediaAsset | null;
  source: string;
};

type NeedsYouCard = {
  id: string;
  elqId: string;
  pageId: string | null;
  gate: string;
  gateLabel: string;
  title: string;
  character: string;
  stage: string;
  plannedDate: string | null;
  summary: string;
  details: string;
  estimatedCredits: number | null;
  previewThumbUrl: string | null;
  previewThumbPath: string | null;
  video480pUrl: string | null;
  video480pPath: string | null;
  videoUpscaledUrl: string | null;
  stills: ElanaMediaAsset[];
  caption: string;
};

type IgPostMetric = {
  postId: string;
  timestamp: string;
  mediaProductType: string;
  permalink: string;
  views: number;
  reach: number;
  saved: number;
  shares: number;
  avgWatchMs: number;
  savesPer100: number;
  sharesPer100: number;
  caption: string;
  isBreakout12h: boolean;
  breakoutReason: string | null;
};

type OverviewResponse = {
  ok: boolean;
  generatedAt: string;
  stages: string[];
  health: {
    driveQueueOk: boolean;
    forgeOutputOk: boolean;
    notionConfigured: boolean;
    notionOk: boolean;
    notionError: string | null;
    higgsfieldOk: boolean;
  };
  higgsfield: {
    ok: boolean;
    accountStatus: string;
    liveBalance: number | null;
    lastKnownBalance: number | null;
    paused: boolean;
    pauseReason: string | null;
    pausedAt: string | null;
    isoWeek: string;
    weeklyBudget: number;
    weeklySpent: number;
    weeklyRemaining: number;
    defaultTopazFps: 60 | 120;
  };
  reserve: {
    readyReels: number;
    notionReadyCount: number;
    targetReels: number;
    sameDayRuleActive: boolean;
    inSync: boolean;
    status: "healthy" | "low" | "mismatch";
    unmatchedFiles: string[];
    missingFiles: string[];
    files: string[];
  };
  batchGo?: {
    items: Array<{
      elqId: string;
      title: string;
      character: string;
      plannedDate: string | null;
      firstPassCredits: number;
      fullPresetBCredits: number;
    }>;
    count: number;
    perReel480pCredits: number;
    perReelTopazCredits: number;
    perReelFullCredits: number;
    total480pCredits: number;
    totalFullPresetBCredits: number;
    weeklyBudget: number;
    weeklySpent: number;
    weeklyRemaining: number;
    withinWeeklyBudget480p: boolean;
    withinWeeklyBudgetFull: boolean;
    paused: boolean;
    pauseReason: string | null;
    canRunNow: boolean;
  };
  items: UnifiedQueueItem[];
  needsYou: NeedsYouCard[];
  recentDecisions: Array<{
    id: string;
    timestamp: string;
    elqId: string;
    gate: string;
    action: string;
    choice?: string;
    approvalId?: string;
  }>;
  analytics: {
    available: boolean;
    latestSnapshotDate: string | null;
    followers: number | null;
    followerDelta7d: number | null;
    mediaCount: number | null;
    topReels: IgPostMetric[];
    breakouts: IgPostMetric[];
    recentPosts: IgPostMetric[];
  };
};

type ClipQcResult = {
  summary: string;
  frozenBody: boolean;
  lastSecondFreeze: boolean;
  cadenceStutterLikely: boolean;
  uniqueFramesAt03: number;
  frameCount: number;
  alternatingPairs: number;
  overallMeanDiff: number;
  perSecondMeanDiff: number[];
};

const STYLE = html`<style>
  elana-studio-view { display: block; height: 100%; }
  .es-root { display: flex; flex-direction: column; gap: 14px; padding: 6px 2px 28px; box-sizing: border-box; color: var(--text, #f4f4f5); }
  .es-bar {
    display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 14px 16px; border-radius: 16px;
    background: linear-gradient(125deg, color-mix(in srgb, var(--accent, #d7b35d) 12%, transparent), transparent 62%), var(--card, rgba(18, 18, 22, 0.78));
    border: 1px solid color-mix(in srgb, var(--accent, #d7b35d) 28%, transparent); backdrop-filter: blur(14px);
  }
  .es-title { display: flex; flex-direction: column; margin-right: auto; min-width: 180px; }
  .es-title b { font-size: 16px; letter-spacing: 0.02em; }
  .es-title small { color: var(--muted, #a1a1aa); font-size: 12px; }
  .es-pill { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; font-size: 12px; border: 1px solid var(--border, #ffffff1f); background: rgba(255,255,255,0.03); white-space: nowrap; }
  .es-pill i { width: 7px; height: 7px; border-radius: 50%; background: #71717a; display: inline-block; }
  .es-pill.ok i { background: #4ade80; box-shadow: 0 0 8px #4ade80aa; }
  .es-pill.warn i { background: #facc15; }
  .es-pill.down i { background: #f87171; }
  .es-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 10px; }
  .es-kpi { padding: 12px 14px; border-radius: 14px; background: var(--card, rgba(18, 18, 22, 0.72)); border: 1px solid var(--border, #ffffff18); display: flex; flex-direction: column; gap: 4px; }
  .es-kpi small { color: var(--muted, #a1a1aa); font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; }
  .es-kpi b { font-size: 19px; color: var(--text, #fafafa); }
  .es-kpi span { font-size: 12px; color: var(--muted, #a1a1aa); }
  .es-meter { height: 6px; border-radius: 999px; background: rgba(255,255,255,0.08); overflow: hidden; margin-top: 4px; }
  .es-meter > div { height: 100%; background: linear-gradient(90deg, #d7b35d, #f5d67b); border-radius: 999px; }
  .es-tabs { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .es-tab {
    appearance: none; cursor: pointer; padding: 8px 14px; border-radius: 11px; font: inherit; font-size: 13px; font-weight: 500;
    color: var(--muted, #a1a1aa); background: rgba(255,255,255,0.03); border: 1px solid var(--border, #ffffff1a); display: inline-flex; align-items: center; gap: 7px; text-decoration: none;
  }
  .es-tab:hover { color: var(--text, #fff); border-color: color-mix(in srgb, var(--accent, #d7b35d) 45%, transparent); }
  .es-tab.active { color: #0b0b0d; background: linear-gradient(135deg, #e3c16c, #c89d3c); border-color: transparent; font-weight: 600; }
  .es-badge { padding: 1px 7px; border-radius: 999px; font-size: 11px; font-weight: 700; background: #ef4444; color: #fff; }
  .es-tab.active .es-badge { background: #0b0b0d; color: #f5d67b; }
  .es-btn {
    appearance: none; cursor: pointer; padding: 7px 12px; min-height: 34px; border-radius: 10px; font: inherit; font-size: 12.5px;
    color: inherit; background: rgba(255,255,255,0.06); border: 1px solid var(--border, #ffffff1f); display: inline-flex; align-items: center; gap: 6px; text-decoration: none;
  }
  .es-btn:hover { border-color: color-mix(in srgb, var(--accent, #d7b35d) 65%, transparent); }
  .es-btn.primary { background: linear-gradient(135deg, #e3c16c, #c89d3c); color: #09090b; border-color: transparent; font-weight: 600; }
  .es-btn.danger { background: rgba(239,68,68,0.14); border-color: rgba(239,68,68,0.4); color: #fca5a5; }
  .es-controls { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .es-input {
    padding: 7px 11px; border-radius: 10px; border: 1px solid var(--border, #ffffff22); background: rgba(0,0,0,0.32);
    color: inherit; font: inherit; font-size: 13px; min-width: 190px;
  }
  .es-chip {
    appearance: none; cursor: pointer; padding: 5px 10px; border-radius: 999px; font: inherit; font-size: 12px;
    color: var(--muted, #a1a1aa); background: rgba(255,255,255,0.04); border: 1px solid var(--border, #ffffff18);
  }
  .es-chip.active { color: #f5d67b; border-color: #d7b35d88; background: #d7b35d1a; }
  .es-table-wrap { overflow-x: auto; border-radius: 14px; border: 1px solid var(--border, #ffffff18); background: var(--card, rgba(16, 16, 20, 0.72)); }
  .es-table { width: 100%; border-collapse: collapse; font-size: 13px; }
  .es-table th, .es-table td { padding: 10px 12px; text-align: left; border-bottom: 1px solid rgba(255,255,255,0.06); vertical-align: middle; }
  .es-table th { font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted, #a1a1aa); background: rgba(255,255,255,0.02); }
  .es-mini-thumb { width: 38px; height: 52px; border-radius: 7px; object-fit: cover; background: #141418; border: 1px solid #ffffff1a; cursor: pointer; }
  .es-stage { display: inline-block; padding: 3px 9px; border-radius: 999px; font-size: 11.5px; font-weight: 600; background: rgba(215,179,93,0.14); color: #f5d67b; border: 1px solid rgba(215,179,93,0.3); white-space: nowrap; }
  .es-stage.ready { background: rgba(74,222,128,0.14); color: #86efac; border-color: rgba(74,222,128,0.35); }
  .es-stage.posted { background: rgba(148,163,184,0.14); color: #cbd5e1; border-color: rgba(148,163,184,0.3); }
  .es-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 12px; }
  .es-card {
    border-radius: 15px; border: 1px solid var(--border, #ffffff1a); background: var(--card, rgba(18, 18, 22, 0.76));
    padding: 13px; display: flex; flex-direction: column; gap: 10px;
  }
  .es-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
  .es-card-head b { font-size: 14px; }
  .es-media-box { position: relative; border-radius: 12px; overflow: hidden; background: #09090b; border: 1px solid #ffffff12; aspect-ratio: 9 / 14; display: grid; place-items: center; }
  .es-media-box img, .es-media-box video { width: 100%; height: 100%; object-fit: cover; display: block; }
  .es-needs-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(340px, 1fr)); gap: 14px; }
  .es-needs-card {
    border-radius: 16px; border: 1px solid color-mix(in srgb, var(--accent, #d7b35d) 36%, transparent);
    background: linear-gradient(160deg, rgba(215,179,93,0.06), transparent 45%), var(--card, rgba(18, 18, 22, 0.85));
    padding: 14px; display: flex; flex-direction: column; gap: 10px;
  }
  .es-take-strip { display: flex; gap: 6px; overflow-x: auto; padding-bottom: 2px; }
  .es-take-btn {
    padding: 3px; border-radius: 9px; border: 2px solid transparent; background: #09090b; cursor: pointer; flex: 0 0 auto;
  }
  .es-take-btn.selected { border-color: #e3c16c; }
  .es-take-btn img { width: 58px; height: 84px; object-fit: cover; border-radius: 6px; display: block; }
  .es-qc-box { padding: 8px 10px; border-radius: 10px; font-size: 12px; font-family: ui-monospace, monospace; background: rgba(0,0,0,0.45); border: 1px solid rgba(255,255,255,0.12); }
  .es-qc-box.warn { border-color: rgba(250,204,21,0.5); color: #fde047; }
  .es-qc-box.ok { border-color: rgba(74,222,128,0.45); color: #86efac; }
  .es-toast { padding: 9px 13px; border-radius: 11px; font-size: 12.5px; background: rgba(74,222,128,0.14); border: 1px solid rgba(74,222,128,0.4); color: #bbf7d0; }
  .es-toast.err { background: rgba(239,68,68,0.14); border-color: rgba(239,68,68,0.4); color: #fecaca; }
  .es-modal-backdrop { position: fixed; inset: 0; background: rgba(0,0,0,0.82); backdrop-filter: blur(8px); z-index: 9999; display: grid; place-items: center; padding: 18px; }
  .es-modal { max-width: 980px; width: 100%; max-height: 92dvh; overflow: auto; border-radius: 18px; border: 1px solid #d7b35d55; background: #111115; padding: 18px; display: flex; flex-direction: column; gap: 14px; }
  .es-modal-media { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; }
  .es-modal-media img, .es-modal-media video { width: 100%; max-height: 62dvh; object-fit: contain; border-radius: 12px; background: #000; border: 1px solid #ffffff1a; }
  .es-breakout { padding: 10px 12px; border-radius: 12px; background: rgba(215,179,93,0.12); border: 1px solid rgba(215,179,93,0.4); display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; }
  @media (max-width: 720px) { .es-needs-grid { grid-template-columns: 1fr; } .es-bar { padding: 12px; } }
</style>`;

class ElanaStudioView extends LitElement {
  static properties = {
    client: { attribute: false },
    data: { state: true },
    loading: { state: true },
    error: { state: true },
    activeTab: { state: true },
    stageFilter: { state: true },
    galleryFilter: { state: true },
    searchQuery: { state: true },
    selectedTakeByElq: { state: true },
    noteByElq: { state: true },
    postedUrlByElq: { state: true },
    qcByPath: { state: true },
    qcLoadingPath: { state: true },
    lightboxItem: { state: true },
    toast: { state: true },
    busyElq: { state: true },
  };

  declare client: GatewayBrowserClient | null;
  declare data: OverviewResponse | null;
  declare loading: boolean;
  declare error: string | null;
  declare activeTab: "dashboard" | "needs_you" | "gallery" | "analytics";
  declare stageFilter: string;
  declare galleryFilter: "all" | "stills" | "carousels" | "videos";
  declare searchQuery: string;
  declare selectedTakeByElq: Record<string, string>;
  declare noteByElq: Record<string, string>;
  declare postedUrlByElq: Record<string, string>;
  declare qcByPath: Record<string, ClipQcResult>;
  declare qcLoadingPath: string | null;
  declare lightboxItem: UnifiedQueueItem | null;
  declare toast: { text: string; isError?: boolean } | null;
  declare busyElq: string | null;

  private requested = false;

  constructor() {
    super();
    this.client = null;
    this.data = null;
    this.loading = false;
    this.error = null;
    this.activeTab = "needs_you";
    this.stageFilter = "all";
    this.galleryFilter = "all";
    this.searchQuery = "";
    this.selectedTakeByElq = {};
    this.noteByElq = {};
    this.postedUrlByElq = {};
    this.qcByPath = {};
    this.qcLoadingPath = null;
    this.lightboxItem = null;
    this.toast = null;
    this.busyElq = null;
  }

  protected createRenderRoot(): HTMLElement | DocumentFragment {
    return this;
  }

  protected updated(): void {
    if (!this.requested && this.client) {
      this.requested = true;
      void this.refresh();
    }
  }

  private showToast(text: string, isError = false): void {
    this.toast = { text, isError };
    if (!isError) {
      setTimeout(() => {
        if (this.toast?.text === text) this.toast = null;
      }, 5000);
    }
  }

  private async refresh(): Promise<void> {
    if (!this.client) return;
    this.loading = true;
    this.error = null;
    try {
      const res = await this.client.request<OverviewResponse>("elana-studio.overview", {});
      this.data = res;
      if (this.activeTab === "needs_you" && res.needsYou.length === 0) {
        this.activeTab = "dashboard";
      }
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
    } finally {
      this.loading = false;
    }
  }

  private async runClipQc(clipPath: string): Promise<void> {
    if (!this.client || !clipPath) return;
    this.qcLoadingPath = clipPath;
    try {
      const qc = await this.client.request<ClipQcResult>("elana-studio.clip.qc", { clipPath });
      this.qcByPath = { ...this.qcByPath, [clipPath]: qc };
    } catch (err) {
      this.showToast(`FFmpeg QC failed: ${err instanceof Error ? err.message : String(err)}`, true);
    } finally {
      this.qcLoadingPath = null;
    }
  }

  private async decide(params: {
    elqId: string;
    pageId?: string | null;
    gate: string;
    action: "approve" | "reject" | "mark_posted";
    choice?: string;
    fps?: 60 | 120;
  }): Promise<void> {
    if (!this.client) return;
    this.busyElq = params.elqId;
    try {
      const note = this.noteByElq[params.elqId] || "";
      const postedUrl = this.postedUrlByElq[params.elqId] || "";
      const res = await this.client.request<{
        ok: boolean;
        approvalId?: string;
        nextStage?: string;
      }>("elana-studio.decide", {
        ...params,
        note,
        postedUrl: params.action === "mark_posted" ? postedUrl : undefined,
      });
      const extra = res.approvalId ? ` (approvalId: ${res.approvalId})` : "";
      this.showToast(`${params.elqId} updated${res.nextStage ? ` -> ${res.nextStage}` : ""}${extra}`);
      await this.refresh();
    } catch (err) {
      this.showToast(`Decision failed: ${err instanceof Error ? err.message : String(err)}`, true);
    } finally {
      this.busyElq = null;
    }
  }

  private async pushApprovalCard(params: {
    elqId: string;
    gate: string;
    gateLabel?: string;
    title: string;
    summary: string;
    details?: string;
    pageId?: string | null;
    credits?: number | null;
    thumbnailPath?: string | null;
    isTest?: boolean;
  }): Promise<void> {
    if (!this.client) return;
    this.busyElq = params.elqId;
    try {
      const res = await this.client.request<{ ok: boolean; approvalId: string }>(
        "elana-studio.approval.push",
        params,
      );
      this.showToast(`Sent approval card to Phone/Discord (${res.approvalId}).`);
    } catch (err) {
      this.showToast(`Push failed: ${err instanceof Error ? err.message : String(err)}`, true);
    } finally {
      this.busyElq = null;
    }
  }

  private async runBatchGo(): Promise<void> {
    if (!this.client || !this.data?.batchGo?.items.length) return;
    this.busyElq = "BATCH_GO";
    try {
      const elqIds = this.data.batchGo.items.map((i) => i.elqId);
      const res = await this.client.request<{
        ok: boolean;
        approved: Array<{ elqId: string; approvalId: string }>;
        totalQuoted480p: number;
      }>("elana-studio.batch.go", { elqIds });
      this.showToast(
        `Batch Go approved ${res.approved.length} reels (${res.totalQuoted480p} cr 480p quoted).`,
      );
      await this.refresh();
    } catch (err) {
      this.showToast(`Batch Go blocked: ${err instanceof Error ? err.message : String(err)}`, true);
    } finally {
      this.busyElq = null;
    }
  }

  private async resumeCredits(): Promise<void> {
    if (!this.client) return;
    this.busyElq = "CREDITS_RESUME";
    try {
      const res = await this.client.request<{ ok: boolean; lastKnownBalance: number | null }>(
        "elana-studio.credits.resume",
        {},
      );
      this.showToast(
        `Credit ledger resumed (synced to ${res.lastKnownBalance ?? "live"} cr).`,
      );
      await this.refresh();
    } catch (err) {
      this.showToast(`Resume failed: ${err instanceof Error ? err.message : String(err)}`, true);
    } finally {
      this.busyElq = null;
    }
  }

  private filteredItems(): UnifiedQueueItem[] {
    const items = this.data?.items ?? [];
    const q = this.searchQuery.trim().toLowerCase();
    return items.filter((item) => {
      if (this.stageFilter !== "all" && item.stage !== this.stageFilter) return false;
      if (q && !item.elqId.toLowerCase().includes(q) && !item.title.toLowerCase().includes(q) && !item.character.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }

  private renderDashboard() {
    const d = this.data!;
    const items = this.filteredItems();
    return html`
      <div class="es-controls">
        <input
          class="es-input"
          placeholder="Search ELQ id or character..."
          .value=${this.searchQuery}
          @input=${(e: Event) => { this.searchQuery = (e.target as HTMLInputElement).value; }}
        />
        <button class="es-chip ${this.stageFilter === "all" ? "active" : ""}" @click=${() => { this.stageFilter = "all"; }}>
          All (${d.items.length})
        </button>
        ${d.stages.map((st) => {
          const count = d.items.filter((i) => i.stage === st).length;
          return html`<button class="es-chip ${this.stageFilter === st ? "active" : ""}" @click=${() => { this.stageFilter = st; }}>
            ${st} (${count})
          </button>`;
        })}
      </div>

      <div class="es-table-wrap">
        <table class="es-table">
          <thead>
            <tr>
              <th>Preview</th>
              <th>Item</th>
              <th>Stage</th>
              <th>Owner</th>
              <th>Planned</th>
              <th>Credits</th>
              <th>Assets</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            ${items.length === 0
              ? html`<tr><td colspan="8" style="color:var(--muted,#a1a1aa);text-align:center;padding:24px">No queue items match this filter.</td></tr>`
              : items.map((item) => {
                  const stageCls = item.stage === "Ready to post" ? "ready" : item.stage === "Posted" ? "posted" : "";
                  return html`<tr>
                    <td>
                      ${item.previewThumbUrl
                        ? html`<img class="es-mini-thumb" src=${item.previewThumbUrl} alt=${item.elqId} @click=${() => { this.lightboxItem = item; }} />`
                        : html`<div class="es-mini-thumb"></div>`}
                    </td>
                    <td>
                      <b>${item.title}</b>
                      <div style="font-size:11.5px;color:var(--muted,#a1a1aa)">${item.elqId} · ${item.mediaType} · ${item.slot}</div>
                    </td>
                    <td><span class="es-stage ${stageCls}">${item.stage}</span></td>
                    <td>${item.owner}</td>
                    <td>${item.plannedDate || "-"}</td>
                    <td>${item.creditsSpent > 0 ? `${item.creditsSpent} cr` : "-"}</td>
                    <td style="font-size:12px;color:var(--muted,#a1a1aa)">
                      ${item.assets.filter((a) => a.kind === "still" || a.kind === "carousel").length} img ·
                      ${item.video480p ? "480p " : ""}${item.videoUpscaled ? "upscaled" : ""}
                    </td>
                    <td>
                      <button class="es-btn" @click=${() => { this.lightboxItem = item; }}>Inspect</button>
                    </td>
                  </tr>`;
                })}
          </tbody>
        </table>
      </div>
    `;
  }

  private renderNeedsYou() {
    const cards = this.data?.needsYou ?? [];
    const batchGo = this.data?.batchGo;
    const batchCard =
      batchGo && batchGo.count > 0
        ? html`<div class="es-breakout" style="margin-bottom:4px">
            <div>
              <b>Batch Go Ready: ${batchGo.count} reel${batchGo.count === 1 ? "" : "s"} waiting for 480p</b>
              <div style="font-size:12.5px;color:var(--muted,#a1a1aa);margin-top:3px">
                ${batchGo.items.map((i) => i.elqId).join(", ")} ·
                <b>${batchGo.total480pCredits} cr</b> first pass (${batchGo.perReel480pCredits} cr/reel) ·
                <b>${batchGo.totalFullPresetBCredits} cr</b> full Preset B w/ Gaia 1K 60fps (${batchGo.perReelFullCredits} cr/reel) ·
                Weekly remaining: ${batchGo.weeklyRemaining} / ${batchGo.weeklyBudget} cr
              </div>
            </div>
            <div class="es-controls">
              <button
                class="es-btn primary"
                ?disabled=${!batchGo.canRunNow || this.busyElq === "BATCH_GO"}
                @click=${() => void this.runBatchGo()}
              >
                ${this.busyElq === "BATCH_GO"
                  ? "Approving..."
                  : batchGo.paused
                    ? "Ledger Paused"
                    : !batchGo.withinWeeklyBudget480p
                      ? "Over Weekly Cap"
                      : `Batch Go (${batchGo.count} · ${batchGo.total480pCredits} cr)`}
              </button>
            </div>
          </div>`
        : nothing;

    if (cards.length === 0) {
      return html`${batchCard}<div class="es-card" style="text-align:center;padding:32px">
        <b>Nothing waiting on you right now</b>
        <span style="color:var(--muted,#a1a1aa);font-size:13px">All 6 approval gates are clear. Check Dashboard or Gallery for in-progress work.</span>
      </div>`;
    }

    return html`${batchCard}<div class="es-needs-grid">
      ${cards.map((card) => {
        const picked = this.selectedTakeByElq[card.elqId] || card.stills[0]?.name || "";
        const qc = card.video480pPath ? this.qcByPath[card.video480pPath] : undefined;
        const busy = this.busyElq === card.elqId;

        return html`<div class="es-needs-card">
          <div class="es-card-head">
            <div>
              <span class="es-stage">${card.gateLabel}</span>
              <div style="margin-top:6px"><b>${card.title}</b></div>
              <small style="color:var(--muted,#a1a1aa)">${card.elqId} · ${card.stage}${card.plannedDate ? ` · Planned ${card.plannedDate}` : ""}</small>
            </div>
            ${card.estimatedCredits ? html`<span class="es-pill warn"><i></i>~${card.estimatedCredits} cr</span>` : nothing}
          </div>

          <div style="font-size:13px;line-height:1.45">${card.summary}</div>

          ${card.video480pUrl
            ? html`<div class="es-media-box">
                <video controls playsinline preload="metadata" src=${card.video480pUrl}></video>
              </div>
              <div class="es-controls">
                <button
                  class="es-btn"
                  ?disabled=${this.qcLoadingPath === card.video480pPath}
                  @click=${() => card.video480pPath && void this.runClipQc(card.video480pPath)}
                >${this.qcLoadingPath === card.video480pPath ? "Running FFmpeg QC..." : "Run FFmpeg Motion QC"}</button>
              </div>
              ${qc
                ? html`<div class="es-qc-box ${qc.frozenBody || qc.cadenceStutterLikely || qc.lastSecondFreeze ? "warn" : "ok"}">${qc.summary}</div>`
                : nothing}`
            : card.videoUpscaledUrl
              ? html`<div class="es-media-box"><video controls playsinline preload="metadata" src=${card.videoUpscaledUrl}></video></div>`
              : card.previewThumbUrl
                ? html`<div class="es-media-box"><img src=${card.previewThumbUrl} alt=${card.elqId} /></div>`
                : nothing}

          ${card.gate === "still_pick" && card.stills.length > 0
            ? html`<div class="es-take-strip">
                ${card.stills.map(
                  (st) => html`<button
                    class="es-take-btn ${picked === st.name ? "selected" : ""}"
                    title=${st.name}
                    @click=${() => { this.selectedTakeByElq = { ...this.selectedTakeByElq, [card.elqId]: st.name }; }}
                  ><img src=${st.url} alt=${st.name} /></button>`,
                )}
              </div>`
            : nothing}

          ${card.details ? html`<div style="font-size:12px;color:var(--muted,#a1a1aa);white-space:pre-wrap">${card.details}</div>` : nothing}

          <input
            class="es-input"
            style="min-width:0;width:100%"
            placeholder="Optional note or reject reason..."
            .value=${this.noteByElq[card.elqId] || ""}
            @input=${(e: Event) => { this.noteByElq = { ...this.noteByElq, [card.elqId]: (e.target as HTMLInputElement).value }; }}
          />

          ${card.gate === "final_signoff" && card.stage === "Ready to post"
            ? html`<input
                class="es-input"
                style="min-width:0;width:100%"
                placeholder="Paste Instagram URL after you publish manually..."
                .value=${this.postedUrlByElq[card.elqId] || ""}
                @input=${(e: Event) => { this.postedUrlByElq = { ...this.postedUrlByElq, [card.elqId]: (e.target as HTMLInputElement).value }; }}
              />`
            : nothing}

          <div class="es-controls">
            ${card.gate === "confirm_480p_topaz"
              ? html`
                  <button class="es-btn primary" ?disabled=${busy} @click=${() => void this.decide({ elqId: card.elqId, pageId: card.pageId, gate: card.gate, action: "approve", fps: 60 })}>
                    Confirm 480p -> Topaz 60fps
                  </button>
                  <button class="es-btn" ?disabled=${busy} @click=${() => void this.decide({ elqId: card.elqId, pageId: card.pageId, gate: card.gate, action: "approve", fps: 120 })}>
                    Topaz 120fps
                  </button>
                `
              : card.gate === "final_signoff" && card.stage === "Ready to post"
                ? html`
                    <button class="es-btn primary" ?disabled=${busy} @click=${() => void this.decide({ elqId: card.elqId, pageId: card.pageId, gate: "mark_posted", action: "mark_posted" })}>
                      Mark Posted (Ica Only)
                    </button>
                  `
                : html`
                    <button class="es-btn primary" ?disabled=${busy} @click=${() => void this.decide({ elqId: card.elqId, pageId: card.pageId, gate: card.gate, action: "approve", choice: picked })}>
                      ${card.gate === "still_pick" ? `Pick ${picked || "take"}` : card.gate === "animate_480p_go" ? "Approve 480p (18 cr)" : "Approve"}
                    </button>
                  `}
            <button class="es-btn danger" ?disabled=${busy} @click=${() => void this.decide({ elqId: card.elqId, pageId: card.pageId, gate: card.gate, action: "reject" })}>
              Reject
            </button>
            <button
              class="es-btn"
              ?disabled=${busy}
              title="Send this card with thumbnail to Discord & Mobile Push"
              @click=${() =>
                void this.pushApprovalCard({
                  elqId: card.elqId,
                  gate: card.gate,
                  gateLabel: card.gateLabel,
                  title: `${card.gateLabel}: ${card.title}`,
                  summary: card.summary,
                  details: card.details,
                  pageId: card.pageId,
                  credits: card.estimatedCredits,
                  thumbnailPath: card.previewThumbPath,
                })}
            >
              Send to Phone/Discord
            </button>
          </div>
        </div>`;
      })}
    </div>`;
  }

  private renderGallery() {
    const items = this.filteredItems().filter((item) => {
      if (item.assets.length === 0) return false;
      if (this.galleryFilter === "stills") return item.mediaType === "STILL" || item.assets.some((a) => a.kind === "still");
      if (this.galleryFilter === "carousels") return item.mediaType === "CAROUSEL" || item.assets.some((a) => a.kind === "carousel");
      if (this.galleryFilter === "videos") return Boolean(item.video480p || item.videoUpscaled);
      return true;
    });

    return html`
      <div class="es-controls">
        <input
          class="es-input"
          placeholder="Filter gallery by ELQ or character..."
          .value=${this.searchQuery}
          @input=${(e: Event) => { this.searchQuery = (e.target as HTMLInputElement).value; }}
        />
        ${(["all", "stills", "carousels", "videos"] as const).map(
          (f) => html`<button class="es-chip ${this.galleryFilter === f ? "active" : ""}" @click=${() => { this.galleryFilter = f; }}>
            ${f[0].toUpperCase() + f.slice(1)}
          </button>`,
        )}
      </div>

      <div class="es-grid">
        ${items.map((item) => html`<div class="es-card">
          <div class="es-card-head">
            <div>
              <b>${item.title}</b>
              <div style="font-size:11.5px;color:var(--muted,#a1a1aa)">${item.elqId} · ${item.mediaType}</div>
            </div>
            <span class="es-stage">${item.stage}</span>
          </div>
          <div class="es-media-box" style="cursor:pointer" @click=${() => { this.lightboxItem = item; }}>
            ${item.videoUpscaled
              ? html`<video muted loop playsinline preload="metadata" src=${item.videoUpscaled.url}></video>`
              : item.video480p
                ? html`<video muted loop playsinline preload="metadata" src=${item.video480p.url}></video>`
                : item.previewThumbUrl
                  ? html`<img loading="lazy" src=${item.previewThumbUrl} alt=${item.elqId} />`
                  : html`<span style="color:var(--muted,#a1a1aa);font-size:12px">No preview</span>`}
          </div>
          <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;color:var(--muted,#a1a1aa)">
            <span>${item.assets.filter((a) => a.kind === "still" || a.kind === "carousel").length} stills · ${(item.video480p ? 1 : 0) + (item.videoUpscaled ? 1 : 0)} clips</span>
            <button class="es-btn" @click=${() => { this.lightboxItem = item; }}>Open</button>
          </div>
        </div>`)}
      </div>
    `;
  }

  private renderAnalytics() {
    const a = this.data?.analytics;
    if (!a || !a.available) {
      return html`<div class="es-card">No local IG analytics CSVs found yet under H:\\My Drive\\Elana\\analytics\\instagram.</div>`;
    }

    return html`
      <div class="es-kpis">
        <div class="es-kpi">
          <small>Followers (@elanawrld)</small>
          <b>${a.followers?.toLocaleString() ?? "-"}</b>
          <span>${a.followerDelta7d !== null ? `${a.followerDelta7d >= 0 ? "+" : ""}${a.followerDelta7d.toLocaleString()} vs 7d ago` : "Daily Google Apps Script sync"}</span>
        </div>
        <div class="es-kpi">
          <small>Latest Snapshot</small>
          <b>${a.latestSnapshotDate ?? "-"}</b>
          <span>${a.mediaCount ?? 0} total posts tracked</span>
        </div>
        <div class="es-kpi">
          <small>12h Breakout Rule (3 Dec)</small>
          <b>${a.breakouts.length} flagged</b>
          <span>&gt;50K views or avg watch &gt;= 6s w/ &gt;20K</span>
        </div>
      </div>

      ${a.breakouts.length > 0
        ? html`<div class="es-card">
            <b>Recent Breakouts Flagged</b>
            ${a.breakouts.map(
              (b) => html`<div class="es-breakout">
                <div>
                  <b>${b.caption || b.postId}</b>
                  <div style="font-size:12px;color:var(--muted,#a1a1aa)">${b.breakoutReason} · ${b.savesPer100}% saves · ${b.sharesPer100}% shares</div>
                </div>
                ${b.permalink ? html`<a class="es-btn" href=${b.permalink} target="_blank" rel="noopener">Open Reel ↗</a>` : nothing}
              </div>`,
            )}
          </div>`
        : nothing}

      <div class="es-table-wrap">
        <table class="es-table">
          <thead>
            <tr>
              <th>Recent Post</th>
              <th>Type</th>
              <th>Views</th>
              <th>Reach</th>
              <th>Avg Watch</th>
              <th>Saves / 100</th>
              <th>Shares / 100</th>
            </tr>
          </thead>
          <tbody>
            ${a.recentPosts.map(
              (p) => html`<tr>
                <td>
                  <b>${p.caption || p.postId}</b>
                  <div style="font-size:11px;color:var(--muted,#a1a1aa)">${p.timestamp.slice(0, 10)}</div>
                </td>
                <td>${p.mediaProductType}</td>
                <td>${p.views.toLocaleString()}</td>
                <td>${p.reach.toLocaleString()}</td>
                <td>${p.avgWatchMs > 0 ? `${(p.avgWatchMs / 1000).toFixed(1)}s` : "-"}</td>
                <td>${p.savesPer100}</td>
                <td>${p.sharesPer100}</td>
              </tr>`,
            )}
          </tbody>
        </table>
      </div>
    `;
  }

  private renderLightbox() {
    const item = this.lightboxItem;
    if (!item) return nothing;
    const videos = item.assets.filter((a) => a.kind.startsWith("video_"));
    const stills = item.assets.filter((a) => a.kind === "still" || a.kind === "carousel");

    return html`<div class="es-modal-backdrop" @click=${(e: Event) => { if (e.target === e.currentTarget) this.lightboxItem = null; }}>
      <div class="es-modal">
        <div class="es-card-head">
          <div>
            <b>${item.title}</b>
            <div style="font-size:12px;color:var(--muted,#a1a1aa)">${item.elqId} · ${item.stage} · ${item.owner}</div>
          </div>
          <button class="es-btn" @click=${() => { this.lightboxItem = null; }}>Close</button>
        </div>

        ${videos.length > 0
          ? html`<div class="es-modal-media">
              ${videos.map((v) => {
                const qc = this.qcByPath[v.fullPath];
                return html`<div class="es-card">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
                    <b style="font-size:12.5px">${v.name}</b>
                    <button class="es-btn" ?disabled=${this.qcLoadingPath === v.fullPath} @click=${() => void this.runClipQc(v.fullPath)}>
                      ${this.qcLoadingPath === v.fullPath ? "Checking..." : "FFmpeg QC"}
                    </button>
                  </div>
                  <video controls playsinline preload="metadata" src=${v.url}></video>
                  ${qc ? html`<div class="es-qc-box ${qc.frozenBody || qc.cadenceStutterLikely ? "warn" : "ok"}">${qc.summary}</div>` : nothing}
                </div>`;
              })}
            </div>`
          : nothing}

        ${stills.length > 0
          ? html`<div class="es-modal-media">
              ${stills.map(
                (s) => html`<div class="es-card">
                  <b style="font-size:12.5px">${s.name}</b>
                  <img src=${s.url} alt=${s.name} />
                </div>`,
              )}
            </div>`
          : nothing}

        ${item.caption ? html`<div class="es-qc-box">Caption: ${item.caption}</div>` : nothing}
        ${item.motion ? html`<div class="es-qc-box">Motion: ${item.motion}</div>` : nothing}
      </div>
    </div>`;
  }

  protected render() {
    const d = this.data;
    const hf = d?.higgsfield;
    const pct = hf ? Math.min(100, Math.round((hf.weeklySpent / Math.max(1, hf.weeklyBudget)) * 100)) : 0;

    return html`${STYLE}<div class="es-root">
      <div class="es-bar">
        <div class="es-title">
          <b>Elana Studio · @elanawrld</b>
          <small>Unified Production Queue, Visual Gallery, 6-Gate Approvals & IG Analytics (Desktop + Tablet)</small>
        </div>
        ${d
          ? html`
              <span class="es-pill ${d.health.driveQueueOk ? "ok" : "down"}"><i></i>Drive Queue</span>
              <span class="es-pill ${d.health.notionOk ? "ok" : "warn"}" title=${d.health.notionError || "Connected"}>
                <i></i>${d.health.notionOk ? "Notion Live" : "Notion Local Cache"}
              </span>
              <span class="es-pill ${d.health.higgsfieldOk ? "ok" : "down"}" title=${hf?.accountStatus || ""}>
                <i></i>Higgsfield
              </span>
            `
          : nothing}
        <button
          class="es-btn"
          ?disabled=${this.busyElq === "ELQ-TEST"}
          title="Send a 0-credit test approval card to Discord and Mobile Push"
          @click=${() =>
            void this.pushApprovalCard({
              elqId: "ELQ-TEST",
              gate: "idea_approval",
              gateLabel: "Test Card",
              title: "Elana Studio Test Card (0 cr)",
              summary: "Safe 0-credit test card. Tap Approve or Deny on Discord or Phone to verify.",
              credits: 0,
              thumbnailPath: d?.items.find((i) => i.previewThumbPath)?.previewThumbPath ?? null,
              isTest: true,
            })}
        >
          Test Phone/Discord Card
        </button>
        <button class="es-btn" ?disabled=${this.loading} @click=${() => void this.refresh()}>
          ${this.loading ? "Refreshing..." : "Refresh"}
        </button>
      </div>

      ${hf?.paused
        ? html`<div class="es-toast err" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
            <span><b>Credit Circuit-Breaker Active:</b> ${hf.pauseReason || "Unexpected Higgsfield balance change."}</span>
            <button
              class="es-btn primary"
              ?disabled=${this.busyElq === "CREDITS_RESUME"}
              @click=${() => void this.resumeCredits()}
            >
              ${this.busyElq === "CREDITS_RESUME" ? "Syncing..." : "Acknowledge & Resume Ledger"}
            </button>
          </div>`
        : nothing}

      ${this.toast ? html`<div class="es-toast ${this.toast.isError ? "err" : ""}">${this.toast.text}</div>` : nothing}
      ${this.error ? html`<div class="es-toast err">Failed to load Elana Studio: ${this.error}</div>` : nothing}

      ${d
        ? html`
            <div class="es-kpis">
              <div class="es-kpi">
                <small>Needs You</small>
                <b>${d.needsYou.length} pending</b>
                <span>6 review-first gates enforced</span>
              </div>
              <div class="es-kpi">
                <small>Weekly Credits (${hf?.isoWeek})</small>
                <b>${hf?.weeklySpent ?? 0} / ${hf?.weeklyBudget ?? 350} cr</b>
                <div class="es-meter"><div style="width:${pct}%"></div></div>
                <span>${hf?.accountStatus || ""}</span>
              </div>
              <div class="es-kpi">
                <small>Reel Reserve (/ready)</small>
                <b>${d.reserve?.readyReels ?? 0} / ${d.reserve?.targetReels ?? 6}</b>
                <span>
                  ${(d.reserve?.sameDayRuleActive ?? ((d.reserve?.readyReels ?? 0) >= (d.reserve?.targetReels ?? 6)))
                    ? "Same-day guard ON (>= 6)"
                    : "Same-day guard paused (< 6)"}
                  ${d.reserve?.inSync === false
                    ? ` · Sync drift (${(d.reserve.unmatchedFiles ?? []).length} extra, ${(d.reserve.missingFiles ?? []).length} missing)`
                    : ""}
                </span>
              </div>
              <div class="es-kpi">
                <small>Public Queue Items</small>
                <b>${d.items.length} active</b>
                <span>NSFW / Patreon stays strictly local</span>
              </div>
            </div>

            <div class="es-tabs">
              <button class="es-tab ${this.activeTab === "needs_you" ? "active" : ""}" @click=${() => { this.activeTab = "needs_you"; }}>
                Needs You ${d.needsYou.length > 0 ? html`<span class="es-badge">${d.needsYou.length}</span>` : nothing}
              </button>
              <button class="es-tab ${this.activeTab === "dashboard" ? "active" : ""}" @click=${() => { this.activeTab = "dashboard"; }}>
                Dashboard
              </button>
              <button class="es-tab ${this.activeTab === "gallery" ? "active" : ""}" @click=${() => { this.activeTab = "gallery"; }}>
                Gallery
              </button>
              <button class="es-tab ${this.activeTab === "analytics" ? "active" : ""}" @click=${() => { this.activeTab = "analytics"; }}>
                Analytics
              </button>
              <a class="es-tab" href="/ica-studio">Generate ↗</a>
              <a class="es-tab" href="/agents">Agents ↗</a>
            </div>

            ${this.activeTab === "dashboard" ? this.renderDashboard() : nothing}
            ${this.activeTab === "needs_you" ? this.renderNeedsYou() : nothing}
            ${this.activeTab === "gallery" ? this.renderGallery() : nothing}
            ${this.activeTab === "analytics" ? this.renderAnalytics() : nothing}
            ${this.renderLightbox()}
          `
        : html`<div class="es-card">Loading @elanawrld Command Center...</div>`}
    </div>`;
  }
}

if (!customElements.get("elana-studio-view")) {
  customElements.define("elana-studio-view", ElanaStudioView);
}
