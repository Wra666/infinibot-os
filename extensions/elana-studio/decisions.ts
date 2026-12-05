/**
 * Unified 9-Stage Queue aggregator + 6-Gate "Needs You" decision engine.
 *
 * Merges live Notion Queue rows (when configured) with local Drive/Forge media
 * folders so Desktop & Tablet (Tailscale) get instant previews of stills,
 * 4:5 carousels, 480p clips, and upscaled clips in one command center.
 *
 * All paid approvals (480p generation, Topaz 60/120fps upscale) write a
 * genuine approved record into InfiniBot's ApprovalRegistry so hard-gated
 * Animator tools can verify and consume them.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  createApprovalRequest,
  listApprovalRequests,
  resolveApprovalRequest,
  type ApprovalRecord,
} from "../../src/autonomy/approval-registry.js";
import {
  computeWeeklySpend,
  currentIsoWeekKey,
  loadCreditLedger,
  VERIFIED_TOPAZ_1080P_CREDITS,
  type ElanaStudioConfig,
} from "./higgsfield.js";
import type { ElanaMediaAsset, LocalElqFolder } from "./media-index.js";
import type { QueueRowSummary } from "./notion-bridge.js";
import { updateQueueItemWithRetry } from "./notion-bridge.js";

export const VERIFIED_SEEDANCE_480P_CREDITS = 18;
export const VERIFIED_PRESET_B_TOTAL_CREDITS =
  VERIFIED_SEEDANCE_480P_CREDITS + VERIFIED_TOPAZ_1080P_CREDITS;

export const UNIFIED_STAGES = [
  "Brief",
  "Still",
  "Inspect",
  "Motion Finalize",
  "Animate 480p",
  "Upscale",
  "CEO review",
  "Ready to post",
  "Posted",
] as const;

export type UnifiedStage = (typeof UNIFIED_STAGES)[number];

export type NeedsYouGateKind =
  | "idea_approval"
  | "still_pick"
  | "confirm_defect"
  | "animate_480p_go"
  | "confirm_480p_topaz"
  | "final_signoff";

export type UnifiedQueueItem = {
  elqId: string;
  pageId: string | null;
  title: string;
  character: string;
  mediaType: "REEL" | "STILL" | "CAROUSEL" | "UNKNOWN";
  stage: UnifiedStage;
  rawNotionStage: string | null;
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
  localFolderPath: string | null;
  assets: ElanaMediaAsset[];
  previewThumbUrl: string | null;
  previewThumbPath: string | null;
  video480p: ElanaMediaAsset | null;
  videoUpscaled: ElanaMediaAsset | null;
  source: "notion+local" | "notion" | "local";
};

export type NeedsYouCard = {
  id: string;
  elqId: string;
  pageId: string | null;
  gate: NeedsYouGateKind;
  gateLabel: string;
  title: string;
  character: string;
  stage: UnifiedStage;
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

export type LocalDecisionRecord = {
  id: string;
  timestamp: string;
  elqId: string;
  pageId: string | null;
  gate: NeedsYouGateKind | "mark_posted";
  action: "approve" | "reject" | "mark_posted";
  choice?: string;
  note?: string;
  postedUrl?: string;
  approvalId?: string;
  notionSynced: boolean;
};

type DecisionsStore = {
  history: LocalDecisionRecord[];
  overrides: Record<
    string,
    {
      stage?: UnifiedStage;
      pickedTake?: string;
      postedUrl?: string;
      caption?: string;
      approvalId480p?: string;
      approvalIdTopaz?: string;
      topazFps?: 60 | 120;
      updatedAt: string;
    }
  >;
};

function storePathFor(stateDir: string): string {
  return path.join(stateDir, "elana-studio", "decisions.json");
}

export function loadDecisionsStore(stateDir: string): DecisionsStore {
  const file = storePathFor(stateDir);
  if (!fs.existsSync(file)) {
    return { history: [], overrides: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<DecisionsStore>;
    return {
      history: Array.isArray(parsed.history) ? parsed.history : [],
      overrides: parsed.overrides && typeof parsed.overrides === "object" ? parsed.overrides : {},
    };
  } catch {
    return { history: [], overrides: {} };
  }
}

export function saveDecisionsStore(stateDir: string, store: DecisionsStore): void {
  const file = storePathFor(stateDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(store, null, 2), "utf8");
}

function inferStage(
  notionStage: string | null,
  assets: ElanaMediaAsset[],
  mediaType: LocalElqFolder["mediaType"],
  motion: string,
): UnifiedStage {
  const has480p = assets.some((a) => a.kind === "video_480p");
  const hasUp = assets.some((a) => a.kind === "video_upscaled");
  const hasStill = assets.some((a) => a.kind === "still" || a.kind === "carousel");
  const hasCaption = assets.some((a) => a.kind === "caption");

  const s = (notionStage ?? "").trim().toLowerCase();
  if (s === "posted") return "Posted";
  if (s === "ready to post") return "Ready to post";
  if (s === "ceo review") return "CEO review";
  if (s === "animate") {
    if (hasUp) return "CEO review";
    if (has480p) return "Upscale";
    return "Animate 480p";
  }
  if (s === "inspect") return "Inspect";
  if (s === "still") return "Still";
  if (s === "brief") return "Brief";

  // Local-only inference when Notion key is not configured yet.
  if (mediaType === "REEL") {
    if (hasUp && hasCaption) return "Ready to post";
    if (hasUp) return "CEO review";
    if (has480p) return "Upscale";
    if (hasStill && motion.trim()) return "Animate 480p";
    if (hasStill) return "Inspect";
    return "Still";
  }
  if (hasStill && hasCaption) return "Ready to post";
  if (hasStill) return "Inspect";
  return "Brief";
}

export function mergeQueueAndLocalMedia(params: {
  notionRows: QueueRowSummary[];
  localFolders: LocalElqFolder[];
  store: DecisionsStore;
}): UnifiedQueueItem[] {
  const localByElq = new Map<string, LocalElqFolder>();
  for (const f of params.localFolders) {
    localByElq.set(f.elqId.toUpperCase(), f);
  }

  const out: UnifiedQueueItem[] = [];
  const seenElq = new Set<string>();

  for (const row of params.notionRows) {
    const key = (row.elqId || "").toUpperCase();
    const local = key ? localByElq.get(key) : undefined;
    if (key) seenElq.add(key);

    const assets = local?.assets ?? [];
    const mediaType =
      local?.mediaType && local.mediaType !== "UNKNOWN"
        ? local.mediaType
        : row.slot?.toLowerCase() === "still"
          ? "STILL"
          : "REEL";
    const ov = key ? params.store.overrides[key] : undefined;
    const stage = ov?.stage ?? inferStage(row.stage, assets, mediaType, row.motion);
    const stills = assets.filter((a) => a.kind === "still" || a.kind === "carousel");
    const picked = ov?.pickedTake || row.pickedTake;
    const pickedAsset = stills.find((s) => s.name === picked) ?? stills[0] ?? null;
    const video480p = assets.find((a) => a.kind === "video_480p") ?? null;
    const videoUpscaled = assets.find((a) => a.kind === "video_upscaled") ?? null;
    const captionAsset = assets.find((a) => a.kind === "caption");

    out.push({
      elqId: row.elqId || row.pageId.slice(0, 8),
      pageId: row.pageId,
      title: row.item || `${row.elqId} ${local?.character ?? ""}`.trim(),
      character: local?.character || row.item.replace(/^#\d+\s*/, "").split(":")[0]?.trim() || "Unknown",
      mediaType,
      stage,
      rawNotionStage: row.stage,
      owner: row.owner || "ELANA CEO",
      slot: row.slot || "Party",
      plannedDate: row.plannedDate,
      creditsSpent: row.creditsSpent ?? 0,
      hold: row.hold,
      holdReason: row.holdReason,
      pickedTake: picked,
      caption: ov?.caption || row.caption || captionAsset?.captionText || "",
      motion: row.motion,
      defects: row.defects,
      driveFolder: row.driveFolder,
      localFolderPath: local?.folderPath ?? null,
      assets,
      previewThumbUrl: pickedAsset?.url ?? null,
      previewThumbPath: pickedAsset?.fullPath ?? null,
      video480p,
      videoUpscaled,
      source: local ? "notion+local" : "notion",
    });
  }

  for (const local of params.localFolders) {
    const key = local.elqId.toUpperCase();
    if (seenElq.has(key)) continue;
    const ov = params.store.overrides[key];
    const stage = ov?.stage ?? inferStage(null, local.assets, local.mediaType, "");
    const stills = local.assets.filter((a) => a.kind === "still" || a.kind === "carousel");
    const picked = ov?.pickedTake || "";
    const pickedAsset = stills.find((s) => s.name === picked) ?? stills[0] ?? null;
    const video480p = local.assets.find((a) => a.kind === "video_480p") ?? null;
    const videoUpscaled = local.assets.find((a) => a.kind === "video_upscaled") ?? null;
    const captionAsset = local.assets.find((a) => a.kind === "caption");

    out.push({
      elqId: local.elqId,
      pageId: null,
      title: `${local.elqId} ${local.character}`,
      character: local.character,
      mediaType: local.mediaType,
      stage,
      rawNotionStage: null,
      owner: "ELANA CEO",
      slot: local.mediaType === "STILL" ? "Still" : "Party",
      plannedDate: null,
      creditsSpent: 0,
      hold: false,
      holdReason: "",
      pickedTake: picked,
      caption: ov?.caption || captionAsset?.captionText || "",
      motion: "",
      defects: "",
      driveFolder: null,
      localFolderPath: local.folderPath,
      assets: local.assets,
      previewThumbUrl: pickedAsset?.url ?? null,
      previewThumbPath: pickedAsset?.fullPath ?? null,
      video480p,
      videoUpscaled,
      source: "local",
    });
  }

  return out;
}

export function deriveNeedsYouCards(items: UnifiedQueueItem[]): NeedsYouCard[] {
  const cards: NeedsYouCard[] = [];

  for (const item of items) {
    if (item.stage === "Posted") continue;
    const stills = item.assets.filter((a) => a.kind === "still" || a.kind === "carousel");

    // Gate 1: Idea Approval
    if (item.stage === "Brief" && item.hold) {
      cards.push({
        id: `${item.elqId}:idea_approval`,
        elqId: item.elqId,
        pageId: item.pageId,
        gate: "idea_approval",
        gateLabel: "1 · Idea Approval",
        title: item.title,
        character: item.character,
        stage: item.stage,
        plannedDate: item.plannedDate,
        summary: item.holdReason || "Approve concept brief to move to Public Still Maker.",
        details: item.motion || "Ready to generate 20-step explore stills in Forge.",
        estimatedCredits: 0,
        previewThumbUrl: item.previewThumbUrl,
        previewThumbPath: item.previewThumbPath,
        video480pUrl: null,
        video480pPath: null,
        videoUpscaledUrl: null,
        stills,
        caption: item.caption,
      });
      continue;
    }

    // Gate 2: Still Pick
    if (item.stage === "Still" && stills.length > 0 && !item.pickedTake) {
      cards.push({
        id: `${item.elqId}:still_pick`,
        elqId: item.elqId,
        pageId: item.pageId,
        gate: "still_pick",
        gateLabel: "2 · Still Pick",
        title: item.title,
        character: item.character,
        stage: item.stage,
        plannedDate: item.plannedDate,
        summary: `Pick your winning take (${stills.length} takes ready) to send to Inspector.`,
        details: stills.map((s) => s.name).join(" · "),
        estimatedCredits: 0,
        previewThumbUrl: item.previewThumbUrl,
        previewThumbPath: item.previewThumbPath,
        video480pUrl: null,
        video480pPath: null,
        videoUpscaledUrl: null,
        stills,
        caption: item.caption,
      });
      continue;
    }

    // Gate 3: Confirmed [STILL DEFECT] before Forge repair
    if (item.stage === "Inspect" && /\[STILL DEFECT\]/i.test(item.defects)) {
      cards.push({
        id: `${item.elqId}:confirm_defect`,
        elqId: item.elqId,
        pageId: item.pageId,
        gate: "confirm_defect",
        gateLabel: "3 · Confirm Still Defect",
        title: item.title,
        character: item.character,
        stage: item.stage,
        plannedDate: item.plannedDate,
        summary: "Inspector flagged a [STILL DEFECT]. Confirm before any Forge repair runs.",
        details: item.defects,
        estimatedCredits: 0,
        previewThumbUrl: item.previewThumbUrl,
        previewThumbPath: item.previewThumbPath,
        video480pUrl: null,
        video480pPath: null,
        videoUpscaledUrl: null,
        stills,
        caption: item.caption,
      });
      continue;
    }

    // Gate 5: 480p Clip Confirmation -> Topaz 60/120fps Upscale
    if (item.mediaType === "REEL" && item.stage === "Upscale" && item.video480p && !item.videoUpscaled) {
      cards.push({
        id: `${item.elqId}:confirm_480p_topaz`,
        elqId: item.elqId,
        pageId: item.pageId,
        gate: "confirm_480p_topaz",
        gateLabel: "5 · 480p Review -> Topaz Upscale",
        title: item.title,
        character: item.character,
        stage: item.stage,
        plannedDate: item.plannedDate,
        summary: "Watch the 480p clip and confirm before spending Topaz upscale credits (default 60fps).",
        details: item.video480p.name,
        estimatedCredits: 6,
        previewThumbUrl: item.previewThumbUrl,
        previewThumbPath: item.previewThumbPath,
        video480pUrl: item.video480p.url,
        video480pPath: item.video480p.fullPath,
        videoUpscaledUrl: null,
        stills,
        caption: item.caption,
      });
      continue;
    }

    // Gate 4: 480p Generation Go (Seedance 2.5 18 cr)
    if (item.mediaType === "REEL" && (item.stage === "Animate 480p" || item.stage === "Motion Finalize") && !item.video480p) {
      cards.push({
        id: `${item.elqId}:animate_480p_go`,
        elqId: item.elqId,
        pageId: item.pageId,
        gate: "animate_480p_go",
        gateLabel: "4 · Animate 480p Go (18 cr)",
        title: item.title,
        character: item.character,
        stage: item.stage,
        plannedDate: item.plannedDate,
        summary: "Approve Seedance 2.5 480p (omni_reference, Camera Option 1, generate_audio=true).",
        details: item.motion || "Motion brief ready for Animator.",
        estimatedCredits: 18,
        previewThumbUrl: item.previewThumbUrl,
        previewThumbPath: item.previewThumbPath,
        video480pUrl: null,
        video480pPath: null,
        videoUpscaledUrl: null,
        stills,
        caption: item.caption,
      });
      continue;
    }

    // Gate 6: Final Caption & Complete-Post Sign-Off
    if (item.stage === "CEO review" || item.stage === "Ready to post") {
      cards.push({
        id: `${item.elqId}:final_signoff`,
        elqId: item.elqId,
        pageId: item.pageId,
        gate: "final_signoff",
        gateLabel: item.stage === "Ready to post" ? "6 · Ready to Post (Ica Only)" : "6 · Final Caption & Sign-Off",
        title: item.title,
        character: item.character,
        stage: item.stage,
        plannedDate: item.plannedDate,
        summary: item.caption ? `Caption: "${item.caption}"` : "Review final asset and caption before posting.",
        details: item.videoUpscaled?.name || item.pickedTake || "Final asset ready",
        estimatedCredits: 0,
        previewThumbUrl: item.previewThumbUrl,
        previewThumbPath: item.previewThumbPath,
        video480pUrl: item.video480p?.url ?? null,
        video480pPath: item.video480p?.fullPath ?? null,
        videoUpscaledUrl: item.videoUpscaled?.url ?? null,
        stills,
        caption: item.caption,
      });
    }
  }

  return cards;
}

/**
 * Mirrors an approved operator decision directly into InfiniBot's unified
 * ApprovalRegistry (<stateDir>/approvals/approvals.json) so Animator's
 * hard-gated tools can verify and consume the approvalId.
 */
export function recordOperatorApprovalInRegistry(params: {
  stateDir: string;
  title: string;
  summary: string;
  details: string;
  elqId: string;
  gate: string;
}): string {
  const approvalsFile = path.join(params.stateDir, "approvals", "approvals.json");
  fs.mkdirSync(path.dirname(approvalsFile), { recursive: true });

  let payload: Record<string, unknown> = { approvals: [] };
  if (fs.existsSync(approvalsFile)) {
    try {
      payload = JSON.parse(fs.readFileSync(approvalsFile, "utf8")) as Record<string, unknown>;
    } catch {
      payload = { approvals: [] };
    }
  }

  const id = `elana-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const now = Date.now();
  const record = {
    id,
    source: "custom",
    requester: { agentId: "elana-ceo", label: `Elana Studio · ${params.elqId}` },
    title: params.title,
    summary: params.summary,
    details: params.details,
    risk: "medium",
    options: ["approve", "deny"],
    sourceRef: { elqId: params.elqId, gate: params.gate },
    createdAt: now,
    expiresAt: now + 7 * 86_400_000,
    status: "approved",
    decision: "approved",
    action: "approve",
    note: "Approved by Ica in Elana Studio Needs You view",
    decidedAt: now,
    decidedBy: "Ica",
    decidedVia: "ui",
    reason: null,
    resumable: true,
  };

  if (Array.isArray(payload.records)) {
    payload.records.push(record);
  } else if (Array.isArray(payload.approvals)) {
    payload.approvals.push(record);
  } else if (payload.records && typeof payload.records === "object") {
    (payload.records as Record<string, unknown>)[id] = record;
  } else {
    payload.records = [record];
  }

  fs.writeFileSync(approvalsFile, JSON.stringify(payload, null, 2), "utf8");
  return id;
}

export type ReconciledReserve = {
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

export function reconcileReserve(params: {
  readyFiles: string[];
  items: UnifiedQueueItem[];
  targetReels?: number;
}): ReconciledReserve {
  const targetReels = params.targetReels ?? 6;
  const readyQueueItems = params.items.filter((i) => i.stage === "Ready to post");
  const queueElqSet = new Set(readyQueueItems.map((i) => i.elqId.toUpperCase()));
  const fileElqSet = new Set<string>();
  const unmatchedFiles: string[] = [];

  for (const file of params.readyFiles) {
    const m = /ELQ-(\d+)/i.exec(file);
    const elq = m ? `ELQ-${Number.parseInt(m[1], 10)}` : null;
    if (elq) {
      fileElqSet.add(elq);
      if (queueElqSet.size > 0 && !queueElqSet.has(elq)) {
        unmatchedFiles.push(file);
      }
    } else if (queueElqSet.size > 0) {
      unmatchedFiles.push(file);
    }
  }

  const missingFiles = readyQueueItems
    .filter((i) => i.mediaType === "REEL" && !fileElqSet.has(i.elqId.toUpperCase()))
    .map((i) => i.elqId);

  const readyReels = params.readyFiles.length;
  const notionReadyCount = readyQueueItems.length;
  const inSync =
    notionReadyCount === 0 || (unmatchedFiles.length === 0 && missingFiles.length === 0);
  const status: ReconciledReserve["status"] = !inSync
    ? "mismatch"
    : readyReels < targetReels
      ? "low"
      : "healthy";

  return {
    readyReels,
    notionReadyCount,
    targetReels,
    sameDayRuleActive: readyReels >= targetReels,
    inSync,
    status,
    unmatchedFiles,
    missingFiles,
    files: params.readyFiles,
  };
}

export type BatchGoItem = {
  elqId: string;
  pageId: string | null;
  title: string;
  character: string;
  plannedDate: string | null;
  previewThumbUrl: string | null;
  previewThumbPath: string | null;
  firstPassCredits: number;
  upscaleCredits: number;
  fullPresetBCredits: number;
};

export type BatchGoSummary = {
  items: BatchGoItem[];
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

export function buildBatchGoSummary(params: {
  items: UnifiedQueueItem[];
  weeklyBudget: number;
  weeklySpent: number;
  weeklyRemaining: number;
  paused?: boolean;
  pauseReason?: string | null;
}): BatchGoSummary {
  const waiting = params.items
    .filter(
      (i) =>
        i.mediaType === "REEL" &&
        !i.hold &&
        (i.stage === "Animate 480p" || i.stage === "Motion Finalize") &&
        !i.video480p,
    )
    .map((i) => ({
      elqId: i.elqId,
      pageId: i.pageId,
      title: i.title,
      character: i.character,
      plannedDate: i.plannedDate,
      previewThumbUrl: i.previewThumbUrl,
      previewThumbPath: i.previewThumbPath,
      firstPassCredits: VERIFIED_SEEDANCE_480P_CREDITS,
      upscaleCredits: VERIFIED_TOPAZ_1080P_CREDITS,
      fullPresetBCredits: VERIFIED_PRESET_B_TOTAL_CREDITS,
    }));

  const count = waiting.length;
  const total480pCredits = count * VERIFIED_SEEDANCE_480P_CREDITS;
  const totalFullPresetBCredits = count * VERIFIED_PRESET_B_TOTAL_CREDITS;
  const withinWeeklyBudget480p = total480pCredits <= params.weeklyRemaining;
  const withinWeeklyBudgetFull = totalFullPresetBCredits <= params.weeklyRemaining;
  const paused = Boolean(params.paused);

  return {
    items: waiting,
    count,
    perReel480pCredits: VERIFIED_SEEDANCE_480P_CREDITS,
    perReelTopazCredits: VERIFIED_TOPAZ_1080P_CREDITS,
    perReelFullCredits: VERIFIED_PRESET_B_TOTAL_CREDITS,
    total480pCredits,
    totalFullPresetBCredits,
    weeklyBudget: params.weeklyBudget,
    weeklySpent: params.weeklySpent,
    weeklyRemaining: params.weeklyRemaining,
    withinWeeklyBudget480p,
    withinWeeklyBudgetFull,
    paused,
    pauseReason: params.pauseReason ?? null,
    canRunNow: !paused && count > 0 && withinWeeklyBudget480p,
  };
}

export function pushNeedsYouApprovalCard(params: {
  elqId: string;
  gate: string;
  gateLabel?: string;
  title: string;
  summary: string;
  details?: string;
  pageId?: string | null;
  credits?: number | null;
  thumbnailPath?: string | null;
  risk?: "low" | "medium" | "high" | "critical";
  isTest?: boolean;
}): ApprovalRecord {
  const sourceRef: Record<string, string> = {
    plugin: "elana-studio",
    elqId: params.elqId,
    gate: params.gate,
  };
  if (params.gateLabel) sourceRef.gateLabel = params.gateLabel;
  if (params.pageId) sourceRef.pageId = params.pageId;
  if (typeof params.credits === "number" && Number.isFinite(params.credits)) {
    sourceRef.credits = String(params.credits);
  }
  if (params.thumbnailPath) sourceRef.thumbnailPath = params.thumbnailPath;
  if (params.isTest) sourceRef.isTest = "true";

  return createApprovalRequest({
    source: "custom",
    requester: { agentId: "elana-ceo", label: `Elana Studio · ${params.elqId}` },
    title: params.title,
    summary: params.summary,
    details: params.details ?? "",
    risk: params.risk ?? (params.credits && params.credits > 0 ? "medium" : "low"),
    options: ["approve", "deny"],
    sourceRef,
    timeoutMs: 7 * 86_400_000,
    resumable: true,
    resolverPolicy: { approveVia: ["discord", "ui"] },
  });
}

export async function applyNeedsYouDecision(
  cfg: ElanaStudioConfig,
  stateDir: string,
  params: {
    elqId: string;
    pageId?: string | null;
    gate: NeedsYouGateKind | "mark_posted";
    action: "approve" | "reject" | "mark_posted";
    choice?: string;
    note?: string;
    postedUrl?: string;
    fps?: 60 | 120;
    existingApprovalId?: string;
    decidedVia?: "ui" | "discord" | "mobile";
  },
): Promise<{
  ok: boolean;
  record: LocalDecisionRecord;
  approvalId?: string;
  nextStage?: UnifiedStage;
  notionError?: string;
  inboxLogged?: boolean;
}> {
  const key = params.elqId.trim().toUpperCase();
  const store = loadDecisionsStore(stateDir);
  const ov = store.overrides[key] ?? { updatedAt: new Date().toISOString() };

  // If Ica resolved this in UI and there is a matching pending ApprovalRegistry card,
  // resolve it in-place so Discord / Mobile buttons clear automatically.
  let matchedPendingId: string | undefined = params.existingApprovalId;
  if (!matchedPendingId && params.gate !== "mark_posted") {
    try {
      const pending = listApprovalRequests({ status: "pending", limit: 100 }).find(
        (r) =>
          r.sourceRef?.plugin === "elana-studio" &&
          (r.sourceRef?.elqId ?? "").toUpperCase() === key &&
          r.sourceRef?.gate === params.gate,
      );
      if (pending) {
        const res = resolveApprovalRequest(pending.id, {
          action: params.action === "reject" ? "deny" : "approve",
          note: params.note ?? null,
          by: "Ica",
          via: params.decidedVia === "discord" ? "discord" : "ui",
          actor:
            params.decidedVia === "discord"
              ? { kind: "discord-component" }
              : { kind: "rpc", clientMode: "ui" },
        });
        if (res.ok) matchedPendingId = pending.id;
      }
    } catch {
      // Fall back to direct file write below if in-memory registry isn't loaded.
    }
  }

  let approvalId: string | undefined = matchedPendingId;
  let nextStage: UnifiedStage | undefined;
  let notionStage: string | undefined;
  let noteLine = "";

  if (params.action === "reject") {
    noteLine = `Ica rejected (${params.gate}): ${params.note?.trim() || "no reason provided"}`;
  } else if (params.gate === "idea_approval") {
    nextStage = "Still";
    notionStage = "Still";
    noteLine = `Ica approved idea -> Still${params.note ? ` (${params.note.trim()})` : ""}`;
  } else if (params.gate === "still_pick") {
    nextStage = "Inspect";
    notionStage = "Inspect";
    if (params.choice) ov.pickedTake = params.choice;
    noteLine = `Ica picked still ${params.choice || "(take)"} -> Inspect`;
  } else if (params.gate === "confirm_defect") {
    noteLine = `Ica confirmed [STILL DEFECT] for Forge repair: ${params.note?.trim() || "approved repair"}`;
  } else if (params.gate === "animate_480p_go") {
    nextStage = "Animate 480p";
    notionStage = "Animate";
    if (!approvalId) {
      approvalId = recordOperatorApprovalInRegistry({
        stateDir,
        elqId: key,
        gate: params.gate,
        title: `Go: Seedance 2.5 480p ${key}`,
        summary: "18 cr Seedance 2.5 480p (omni_reference, Camera Option 1, generate_audio=true)",
        details: params.note?.trim() || `Approved 480p generation for ${key}`,
      });
    }
    ov.approvalId480p = approvalId;
    noteLine = `Ica approved 480p Seedance 2.5 generation (approvalId: ${approvalId})`;
  } else if (params.gate === "confirm_480p_topaz") {
    const fps: 60 | 120 = params.fps === 120 ? 120 : 60;
    nextStage = "Upscale";
    ov.topazFps = fps;
    if (!approvalId) {
      approvalId = recordOperatorApprovalInRegistry({
        stateDir,
        elqId: key,
        gate: params.gate,
        title: `Go: Topaz Gaia 1K ${fps}fps upscale ${key}`,
        summary: `480p confirmed by Ica -> run Topaz Gaia 1K ${fps}fps upscale (6 cr)`,
        details: params.note?.trim() || `480p confirmed for ${key} -> Topaz Gaia 1K ${fps}fps`,
      });
    }
    ov.approvalIdTopaz = approvalId;
    noteLine = `Ica confirmed 480p clip -> Topaz Gaia 1K ${fps}fps upscale approved (approvalId: ${approvalId})`;
  } else if (params.gate === "final_signoff") {
    nextStage = "Ready to post";
    notionStage = "Ready to post";
    if (params.choice) ov.caption = params.choice;
    noteLine = `Ica signed off final post -> Ready to post`;
  } else if (params.gate === "mark_posted" && params.action === "mark_posted") {
    nextStage = "Posted";
    if (params.postedUrl) ov.postedUrl = params.postedUrl.trim();
    noteLine = `Ica marked Posted${params.postedUrl ? ` (${params.postedUrl.trim()})` : ""}`;
  }

  if (nextStage) ov.stage = nextStage;
  ov.updatedAt = new Date().toISOString();
  store.overrides[key] = ov;

  // Attempt Notion sync with 1 automatic retry; log to Inbox if still failing.
  let notionSynced = false;
  let notionError: string | undefined;
  let inboxLogged: boolean | undefined;
  if (params.pageId && params.gate !== "mark_posted") {
    const sync = await updateQueueItemWithRetry(cfg, stateDir, {
      pageId: params.pageId,
      elqId: key,
      actor: params.decidedVia === "discord" ? "Ica (Discord)" : "Ica (Elana Studio)",
      patch: {
        stage: notionStage,
        pickedTake: params.gate === "still_pick" ? params.choice : undefined,
        caption: params.gate === "final_signoff" && params.choice ? params.choice : undefined,
        hold: params.action === "approve" ? false : undefined,
        holdReason: params.action === "approve" ? "" : undefined,
        noteAppend: noteLine,
      },
    });
    notionSynced = sync.ok;
    notionError = sync.error;
    inboxLogged = sync.inboxLogged;
  }

  const record: LocalDecisionRecord = {
    id: `dec-${Date.now().toString(36)}`,
    timestamp: new Date().toISOString(),
    elqId: key,
    pageId: params.pageId ?? null,
    gate: params.gate,
    action: params.action,
    choice: params.choice,
    note: params.note,
    postedUrl: params.postedUrl,
    approvalId,
    notionSynced,
  };
  store.history.unshift(record);
  if (store.history.length > 200) store.history.length = 200;
  saveDecisionsStore(stateDir, store);

  return { ok: true, record, approvalId, nextStage, notionError, inboxLogged };
}

export async function applyBatchGo(
  cfg: ElanaStudioConfig,
  stateDir: string,
  params: {
    elqIds: string[];
    items: UnifiedQueueItem[];
    note?: string;
  },
): Promise<{
  ok: boolean;
  approved: Array<{ elqId: string; approvalId: string; creditsQuoted: number }>;
  totalQuoted480p: number;
  totalProjectedFullPresetB: number;
  weeklyRemainingAfter480p: number;
}> {
  const ledger = loadCreditLedger(stateDir);
  if (ledger.paused) {
    throw new Error(
      `Batch Go blocked: credit ledger is PAUSED (${ledger.pauseReason || "unacknowledged balance mismatch"}). Resume ledger first.`,
    );
  }

  const want = [...new Set(params.elqIds.map((id) => id.trim().toUpperCase()).filter(Boolean))];
  if (want.length === 0) {
    throw new Error("Select at least one ELQ item for Batch Go.");
  }

  const isoWeek = currentIsoWeekKey();
  const weeklySpent = computeWeeklySpend(ledger, isoWeek);
  const weeklyRemaining = Math.max(0, cfg.weeklyCreditBudget - weeklySpent);
  const totalQuoted480p = want.length * VERIFIED_SEEDANCE_480P_CREDITS;
  if (totalQuoted480p > weeklyRemaining) {
    throw new Error(
      `Batch Go exceeds weekly cap: ${want.length} reels x 18 cr = ${totalQuoted480p} cr, only ${weeklyRemaining} cr left in ${isoWeek}.`,
    );
  }

  const byId = new Map(params.items.map((i) => [i.elqId.toUpperCase(), i]));
  const approved: Array<{ elqId: string; approvalId: string; creditsQuoted: number }> = [];

  for (const elqId of want) {
    const item = byId.get(elqId);
    const res = await applyNeedsYouDecision(cfg, stateDir, {
      elqId,
      pageId: item?.pageId ?? null,
      gate: "animate_480p_go",
      action: "approve",
      note:
        params.note?.trim() ||
        `Batch Go (${want.length} reels @ 18 cr 480p + 6 cr Gaia 1K 60fps after confirm)`,
    });
    if (res.approvalId) {
      approved.push({
        elqId,
        approvalId: res.approvalId,
        creditsQuoted: VERIFIED_SEEDANCE_480P_CREDITS,
      });
    }
  }

  return {
    ok: true,
    approved,
    totalQuoted480p,
    totalProjectedFullPresetB: want.length * VERIFIED_PRESET_B_TOTAL_CREDITS,
    weeklyRemainingAfter480p: Math.max(0, weeklyRemaining - totalQuoted480p),
  };
}
