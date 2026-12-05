/**
 * Elana Studio plugin (manifest v2) — Unified Command Center + Gated Bridges.
 *
 * Serves:
 *   - Native Command Center overview, 6-gate Needs You decisions, Range-capable
 *     public media streaming (/plugins/elana-studio/media), and IG Analytics.
 *   - Hard-gated Higgsfield Seedance 2.5 / Topaz tools, local ffmpeg motion QC,
 *     and safe append-only Notion Queue & Characters tools.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type } from "@sinclair/typebox";
import type { GatewayRequestHandler, InfiniBotPluginApi } from "infinibot/plugin-sdk";
import { onApprovalEvent } from "../../src/autonomy/approval-registry.js";
import { runClipQc } from "./clip-qc.js";
import {
  applyBatchGo,
  applyNeedsYouDecision,
  buildBatchGoSummary,
  deriveNeedsYouCards,
  loadDecisionsStore,
  mergeQueueAndLocalMedia,
  pushNeedsYouApprovalCard,
  reconcileReserve,
  UNIFIED_STAGES,
  type NeedsYouGateKind,
} from "./decisions.js";
import { assertPublicMediaPath } from "./guards.js";
import {
  getHiggsfieldStatus,
  preflightSeedance480p,
  preflightTopazUpscale,
  resumeCreditLedger,
  runAnimate480p,
  runUpscaleTopaz,
  type ElanaStudioConfig,
} from "./higgsfield.js";
import {
  countReadyReels,
  handlePublicMediaHttp,
  readIgAnalytics,
  scanLocalElqFolders,
} from "./media-index.js";
import { listCharacters, listQueueItems, updateQueueItemSafe } from "./notion-bridge.js";

type ExtendedElanaConfig = ElanaStudioConfig & {
  readyRoot: string;
  analyticsRoot: string;
};

function readConfig(raw: Record<string, unknown> | undefined): ExtendedElanaConfig {
  const budget =
    typeof raw?.weeklyCreditBudget === "number" && Number.isFinite(raw.weeklyCreditBudget) && raw.weeklyCreditBudget > 0
      ? raw.weeklyCreditBudget
      : 350;
  const defaultTopazFps: 60 | 120 = raw?.defaultTopazFps === 120 ? 120 : 60;
  return {
    weeklyCreditBudget: budget,
    publicQueueRoot:
      typeof raw?.publicQueueRoot === "string" && raw.publicQueueRoot.trim()
        ? raw.publicQueueRoot.trim()
        : "H:\\My Drive\\Elana\\queue",
    publicOutputRoot:
      typeof raw?.publicOutputRoot === "string" && raw.publicOutputRoot.trim()
        ? raw.publicOutputRoot.trim()
        : "C:\\forgemcp\\output",
    readyRoot:
      typeof raw?.readyRoot === "string" && raw.readyRoot.trim()
        ? raw.readyRoot.trim()
        : "H:\\My Drive\\Elana\\ready",
    analyticsRoot:
      typeof raw?.analyticsRoot === "string" && raw.analyticsRoot.trim()
        ? raw.analyticsRoot.trim()
        : "H:\\My Drive\\Elana\\analytics\\instagram",
    notionQueueDbId:
      typeof raw?.notionQueueDbId === "string" && raw.notionQueueDbId.trim()
        ? raw.notionQueueDbId.trim()
        : "41ca81b7-058a-81ea-a137-fb4b60486047",
    notionCharactersDbId:
      typeof raw?.notionCharactersDbId === "string" && raw.notionCharactersDbId.trim()
        ? raw.notionCharactersDbId.trim()
        : "4a6aec7a-4fb2-493e-9016-d06da1a37a5c",
    notionInboxDbId:
      typeof raw?.notionInboxDbId === "string" && raw.notionInboxDbId.trim()
        ? raw.notionInboxDbId.trim()
        : "41ca81b7-058a-81b9-bd6e-f96b70c9209f",
    defaultTopazFps,
  };
}

function resolveStateDir(): string {
  return process.env.INFINIBOT_STATE_DIR?.trim() || path.join(os.homedir(), ".infinibot");
}

function asTextResult(tool: string, payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    details: { tool },
  };
}

let approvalListenerBound = false;

export default function register(api: InfiniBotPluginApi): void {
  const getConfig = () => readConfig(api.pluginConfig);

  // Sync Discord / Mobile approval resolutions back into Elana Studio decisions + Notion Queue.
  if (!approvalListenerBound) {
    approvalListenerBound = true;
    onApprovalEvent((evt) => {
      if (evt.type !== "resolved") return;
      const ref = evt.record.sourceRef;
      if (ref?.plugin !== "elana-studio") return;
      if (ref.isTest === "true") return;
      if (evt.record.decidedVia === "ui") return;
      const elqId = ref.elqId;
      const gate = ref.gate as NeedsYouGateKind | undefined;
      if (!elqId || !gate) return;
      const action = evt.record.status === "approved" ? "approve" : "reject";
      void applyNeedsYouDecision(getConfig(), resolveStateDir(), {
        elqId,
        pageId: ref.pageId ?? null,
        gate,
        action,
        note: evt.record.note ?? `Resolved via ${evt.record.decidedVia ?? "phone"}`,
        existingApprovalId: evt.record.id,
        decidedVia: evt.record.decidedVia === "discord" ? "discord" : "mobile",
      }).catch(() => {
        // Logged in Inbox/decisions by applyNeedsYouDecision on Notion failure.
      });
    });
  }

  // Public media streaming route (stills, 4:5 carousels, Range-capable 480p/upscaled MP4s).
  api.registerHttpRoute({
    path: "/plugins/elana-studio/media",
    handler: (req, res) => {
      handlePublicMediaHttp(req, res, getConfig());
    },
  });

  // Unified Command Center overview RPC.
  const overviewHandler: GatewayRequestHandler = async ({ respond }) => {
    const cfg = getConfig();
    const stateDir = resolveStateDir();
    const [hfStatus, notionRes] = await Promise.all([
      getHiggsfieldStatus(cfg, stateDir),
      listQueueItems(cfg, stateDir, { includePosted: true, limit: 100 }),
    ]);

    const localFolders = scanLocalElqFolders(cfg);
    const store = loadDecisionsStore(stateDir);
    const items = mergeQueueAndLocalMedia({
      notionRows: notionRes.items,
      localFolders,
      store,
    });
    const needsYou = deriveNeedsYouCards(items);
    const ready = countReadyReels(cfg.readyRoot);
    const reserve = reconcileReserve({
      readyFiles: ready.files,
      items,
      targetReels: 6,
    });
    const batchGo = buildBatchGoSummary({
      items,
      weeklyBudget: hfStatus.weeklyBudget,
      weeklySpent: hfStatus.weeklySpent,
      weeklyRemaining: hfStatus.weeklyRemaining,
      paused: hfStatus.paused,
      pauseReason: hfStatus.pauseReason,
    });
    const analytics = readIgAnalytics(cfg.analyticsRoot);

    respond(true, {
      ok: true,
      generatedAt: new Date().toISOString(),
      stages: UNIFIED_STAGES,
      health: {
        driveQueueOk: fs.existsSync(cfg.publicQueueRoot),
        forgeOutputOk: fs.existsSync(cfg.publicOutputRoot),
        notionConfigured: notionRes.configured,
        notionOk: notionRes.ok,
        notionError: notionRes.error ?? null,
        higgsfieldOk: hfStatus.ok,
      },
      higgsfield: hfStatus,
      reserve,
      batchGo,
      items,
      needsYou,
      recentDecisions: store.history.slice(0, 20),
      analytics,
    });
  };
  api.registerGatewayMethod("elana-studio.overview", overviewHandler);

  // Operator 6-gate decision RPC (approve, reject, pick_still, confirm_480p_topaz, mark_posted).
  const decideHandler: GatewayRequestHandler = async ({ params, respond }) => {
    try {
      const p = (params ?? {}) as {
        elqId?: string;
        pageId?: string | null;
        gate?: NeedsYouGateKind | "mark_posted";
        action?: "approve" | "reject" | "mark_posted";
        choice?: string;
        note?: string;
        postedUrl?: string;
        fps?: 60 | 120;
      };
      if (!p.elqId || !p.gate || !p.action) {
        respond(false, { error: "elqId, gate, and action are required." });
        return;
      }
      const res = await applyNeedsYouDecision(getConfig(), resolveStateDir(), {
        elqId: p.elqId,
        pageId: p.pageId,
        gate: p.gate,
        action: p.action,
        choice: p.choice,
        note: p.note,
        postedUrl: p.postedUrl,
        fps: p.fps,
      });
      respond(true, res);
    } catch (err) {
      respond(false, { error: err instanceof Error ? err.message : String(err) });
    }
  };
  api.registerGatewayMethod("elana-studio.decide", decideHandler);

  // On-demand local FFmpeg QC RPC for Gallery / Needs You video players.
  const clipQcHandler: GatewayRequestHandler = async ({ params, respond }) => {
    try {
      const cfg = getConfig();
      const rawPath = String((params as { clipPath?: string } | undefined)?.clipPath ?? "");
      const safePath = assertPublicMediaPath(rawPath, "video", [
        cfg.publicQueueRoot,
        cfg.publicOutputRoot,
      ]);
      respond(true, await runClipQc(safePath));
    } catch (err) {
      respond(false, { error: err instanceof Error ? err.message : String(err) });
    }
  };
  api.registerGatewayMethod("elana-studio.clip.qc", clipQcHandler);

  // 0-credit live preflight RPC for UI cards.
  const preflightHandler: GatewayRequestHandler = async ({ params, respond }) => {
    try {
      const cfg = getConfig();
      const stateDir = resolveStateDir();
      const p = (params ?? {}) as {
        mode?: "seedance_480p" | "topaz_upscale";
        stillPath?: string;
        prompt?: string;
        videoRef?: string;
        fps?: 60 | 120;
        topazModel?: "fps_boost" | "topaz_video";
      };
      if (p.mode === "topaz_upscale") {
        respond(
          true,
          await preflightTopazUpscale(cfg, stateDir, {
            videoRef: p.videoRef ?? "",
            fps: p.fps,
            model: p.topazModel,
          }),
        );
        return;
      }
      respond(
        true,
        await preflightSeedance480p(cfg, stateDir, {
          stillPath: p.stillPath ?? "",
          prompt: p.prompt ?? "",
        }),
      );
    } catch (err) {
      respond(false, { error: err instanceof Error ? err.message : String(err) });
    }
  };
  api.registerGatewayMethod("elana-studio.preflight", preflightHandler);

  const statusHandler: GatewayRequestHandler = async ({ respond }) => {
    respond(true, await getHiggsfieldStatus(getConfig(), resolveStateDir()));
  };
  api.registerGatewayMethod("elana-studio.status", statusHandler);

  const queueListHandler: GatewayRequestHandler = async ({ params, respond }) => {
    const p = (params ?? {}) as { stage?: string; includePosted?: boolean; limit?: number };
    respond(true, await listQueueItems(getConfig(), resolveStateDir(), p));
  };
  api.registerGatewayMethod("elana-studio.queue.list", queueListHandler);

  const charsListHandler: GatewayRequestHandler = async ({ respond }) => {
    respond(true, await listCharacters(getConfig(), resolveStateDir()));
  };
  api.registerGatewayMethod("elana-studio.characters.list", charsListHandler);

  // Push a Needs You card (or 0-credit test card) to Phone + Discord via ApprovalRegistry.
  const pushApprovalHandler: GatewayRequestHandler = async ({ params, respond }) => {
    try {
      const p = (params ?? {}) as {
        elqId?: string;
        gate?: string;
        gateLabel?: string;
        title?: string;
        summary?: string;
        details?: string;
        pageId?: string | null;
        credits?: number | null;
        thumbnailPath?: string | null;
        isTest?: boolean;
      };
      const isTest = Boolean(p.isTest);
      const record = pushNeedsYouApprovalCard({
        elqId: p.elqId?.trim() || (isTest ? "ELQ-TEST" : "ELQ-0"),
        gate: p.gate?.trim() || (isTest ? "idea_approval" : "animate_480p_go"),
        gateLabel: p.gateLabel || (isTest ? "Test Phone/Discord Card" : undefined),
        title: p.title?.trim() || (isTest ? "Elana Studio Test Approval (0 cr)" : `Approval for ${p.elqId}`),
        summary:
          p.summary?.trim() ||
          (isTest
            ? "Safe 0-credit test card from Elana Studio. Tap Approve or Deny to verify sync."
            : "Tap Approve or Deny."),
        details: p.details ?? "",
        pageId: p.pageId ?? null,
        credits: isTest ? 0 : (p.credits ?? null),
        thumbnailPath: p.thumbnailPath ?? null,
        isTest,
      });
      respond(true, { ok: true, approvalId: record.id, status: record.status });
    } catch (err) {
      respond(false, { error: err instanceof Error ? err.message : String(err) });
    }
  };
  api.registerGatewayMethod("elana-studio.approval.push", pushApprovalHandler);

  // One-tap Batch Go for waiting Animate 480p reels (locked 18 cr 480p + 6 cr Gaia 60fps after confirm).
  const batchGoHandler: GatewayRequestHandler = async ({ params, respond }) => {
    try {
      const cfg = getConfig();
      const stateDir = resolveStateDir();
      const p = (params ?? {}) as { elqIds?: string[]; note?: string };
      const notionRes = await listQueueItems(cfg, stateDir, { includePosted: false, limit: 100 });
      const items = mergeQueueAndLocalMedia({
        notionRows: notionRes.items,
        localFolders: scanLocalElqFolders(cfg),
        store: loadDecisionsStore(stateDir),
      });
      const res = await applyBatchGo(cfg, stateDir, {
        elqIds: Array.isArray(p.elqIds) ? p.elqIds : [],
        items,
        note: p.note,
      });
      respond(true, res);
    } catch (err) {
      respond(false, { error: err instanceof Error ? err.message : String(err) });
    }
  };
  api.registerGatewayMethod("elana-studio.batch.go", batchGoHandler);

  // Operator-only resume for paused Higgsfield credit ledger (syncs lastKnownBalance to live balance).
  const creditsResumeHandler: GatewayRequestHandler = async ({ respond }) => {
    try {
      const cfg = getConfig();
      const stateDir = resolveStateDir();
      const live = await getHiggsfieldStatus(cfg, stateDir);
      const ledger = resumeCreditLedger(stateDir, { liveBalance: live.liveBalance });
      respond(true, {
        ok: true,
        paused: ledger.paused,
        lastKnownBalance: ledger.lastKnownBalance,
      });
    } catch (err) {
      respond(false, { error: err instanceof Error ? err.message : String(err) });
    }
  };
  api.registerGatewayMethod("elana-studio.credits.resume", creditsResumeHandler);

  // ── Agent Tools ──────────────────────────────────────────────────────────

  api.registerTool(
    {
      label: "Elana: Higgsfield status & weekly budget",
      name: "elana_higgsfield_status",
      description:
        "Read-only check of Higgsfield account balance and weekly 350-credit ledger spend.",
      parameters: Type.Object({}),
      execute: async () =>
        asTextResult("elana_higgsfield_status", await getHiggsfieldStatus(getConfig(), resolveStateDir())),
    },
    { optional: false },
  );

  api.registerTool(
    {
      label: "Elana: Higgsfield 0-credit live cost preflight",
      name: "elana_higgsfield_preflight",
      description:
        "0-credit live cost estimate for Seedance 2.5 480p or Topaz 60/120fps upscale. Validates public-only paths and Prompt Vault format before quoting.",
      parameters: Type.Object({
        mode: Type.Union([Type.Literal("seedance_480p"), Type.Literal("topaz_upscale")]),
        stillPath: Type.Optional(Type.String()),
        prompt: Type.Optional(Type.String()),
        videoRef: Type.Optional(Type.String()),
        fps: Type.Optional(Type.Union([Type.Literal(60), Type.Literal(120)])),
        topazModel: Type.Optional(Type.Union([Type.Literal("fps_boost"), Type.Literal("topaz_video")])),
      }),
      execute: async (_id, args) => {
        const cfg = getConfig();
        const stateDir = resolveStateDir();
        if (args.mode === "seedance_480p") {
          const res = await preflightSeedance480p(cfg, stateDir, {
            stillPath: args.stillPath ?? "",
            prompt: args.prompt ?? "",
          });
          return asTextResult("elana_higgsfield_preflight", res);
        }
        const res = await preflightTopazUpscale(cfg, stateDir, {
          videoRef: args.videoRef ?? "",
          fps: args.fps,
          model: args.topazModel,
        });
        return asTextResult("elana_higgsfield_preflight", res);
      },
    },
    { optional: false },
  );

  api.registerTool(
    {
      label: "Elana: Animate 480p (Seedance 2.5, approval-gated)",
      name: "elana_higgsfield_animate_480p",
      description:
        "Hard-gated Seedance 2.5 480p 6s 9:16 omni_reference generator (generate_audio=true). Requires public still path, Prompt Vault validation, live preflight within 350 cr/week budget, and an unused Ica-approved approvalId. Runs ffmpeg motion QC automatically.",
      parameters: Type.Object({
        elqId: Type.String(),
        stillPath: Type.String(),
        prompt: Type.String(),
        outputPath: Type.String(),
        approvalId: Type.String(),
      }),
      execute: async (_id, args) =>
        asTextResult(
          "elana_higgsfield_animate_480p",
          await runAnimate480p(getConfig(), resolveStateDir(), args),
        ),
    },
    { optional: false },
  );

  api.registerTool(
    {
      label: "Elana: Topaz upscale 60/120fps (approval-gated)",
      name: "elana_higgsfield_upscale_topaz",
      description:
        "Hard-gated Topaz upscale (default 60fps, optional 120fps). Run ONLY after Ica confirms the 480p clip and issues a fresh approvalId.",
      parameters: Type.Object({
        elqId: Type.String(),
        source480pRef: Type.String(),
        outputPath: Type.String(),
        fps: Type.Optional(Type.Union([Type.Literal(60), Type.Literal(120)])),
        model: Type.Optional(Type.Union([Type.Literal("fps_boost"), Type.Literal("topaz_video")])),
        approvalId: Type.String(),
      }),
      execute: async (_id, args) =>
        asTextResult(
          "elana_higgsfield_upscale_topaz",
          await runUpscaleTopaz(getConfig(), resolveStateDir(), args),
        ),
    },
    { optional: false },
  );

  api.registerTool(
    {
      label: "Elana: Local ffmpeg motion QC",
      name: "elana_clip_qc",
      description:
        "Runs local ffprobe + ffmpeg frame-diff motion QC (unique frames @0.3, alternating stutter pairs, per-second mean diff, frozen body / last-1.5s freeze flags).",
      parameters: Type.Object({
        clipPath: Type.String(),
      }),
      execute: async (_id, args) =>
        asTextResult("elana_clip_qc", await runClipQc(args.clipPath)),
    },
    { optional: false },
  );

  api.registerTool(
    {
      label: "Elana: Notion Queue list (public only)",
      name: "elana_notion_queue_list",
      description:
        "Reads public rows from the Notion Queue database (strictly excludes Patreon-only rows).",
      parameters: Type.Object({
        stage: Type.Optional(Type.String()),
        includePosted: Type.Optional(Type.Boolean()),
        limit: Type.Optional(Type.Number()),
      }),
      execute: async (_id, args) =>
        asTextResult(
          "elana_notion_queue_list",
          await listQueueItems(getConfig(), resolveStateDir(), args),
        ),
    },
    { optional: false },
  );

  api.registerTool(
    {
      label: "Elana: Notion Queue safe update (append-only Notes)",
      name: "elana_notion_queue_update",
      description:
        "Safely updates a Notion Queue row. Always appends to Notes (never overwrites), forbids Stage=Posted (Ica only), and blocks Drive links on Patreon-only rows.",
      parameters: Type.Object({
        pageId: Type.String(),
        actor: Type.String(),
        stage: Type.Optional(Type.String()),
        owner: Type.Optional(Type.String()),
        caption: Type.Optional(Type.String()),
        motion: Type.Optional(Type.String()),
        defects: Type.Optional(Type.String()),
        pickedTake: Type.Optional(Type.String()),
        driveFolder: Type.Optional(Type.String()),
        creditsSpent: Type.Optional(Type.Number()),
        hold: Type.Optional(Type.Boolean()),
        holdReason: Type.Optional(Type.String()),
        noteAppend: Type.Optional(Type.String()),
      }),
      execute: async (_id, args) => {
        const { pageId, actor, ...patch } = args;
        return asTextResult(
          "elana_notion_queue_update",
          await updateQueueItemSafe(getConfig(), resolveStateDir(), { pageId, actor, patch }),
        );
      },
    },
    { optional: false },
  );

  api.registerTool(
    {
      label: "Elana: Notion Characters cast sheet list",
      name: "elana_notion_characters_list",
      description:
        "Reads locked character cast rows (LoRA, Seed, Generation Settings, Character Sheet Prompt, Negative Prompt) from Notion Elana Characters.",
      parameters: Type.Object({}),
      execute: async () =>
        asTextResult(
          "elana_notion_characters_list",
          await listCharacters(getConfig(), resolveStateDir()),
        ),
    },
    { optional: false },
  );

  api.registerTool(
    {
      label: "Elana: Push Phone/Discord approval card",
      name: "elana_request_approval",
      description:
        "Creates a pending approval in InfiniBot's unified ApprovalRegistry so Ica gets an interactive card with thumbnail on Phone push, Discord, and Elana Studio. Fail-closed (never auto-approves).",
      parameters: Type.Object({
        elqId: Type.String(),
        gate: Type.String(),
        title: Type.String(),
        summary: Type.String(),
        details: Type.Optional(Type.String()),
        pageId: Type.Optional(Type.String()),
        credits: Type.Optional(Type.Number()),
        thumbnailPath: Type.Optional(Type.String()),
      }),
      execute: async (_id, args) => {
        const rec = pushNeedsYouApprovalCard({
          elqId: args.elqId,
          gate: args.gate,
          title: args.title,
          summary: args.summary,
          details: args.details,
          pageId: args.pageId ?? null,
          credits: args.credits ?? null,
          thumbnailPath: args.thumbnailPath ?? null,
        });
        return asTextResult("elana_request_approval", {
          ok: true,
          approvalId: rec.id,
          status: rec.status,
          expiresAt: rec.expiresAt,
        });
      },
    },
    { optional: false },
  );

  api.registerTool(
    {
      label: "Elana: Reserve runway & Batch Go quote",
      name: "elana_batch_go_summary",
      description:
        "Reconciles local /ready files against Notion Queue Ready-to-post rows, checks the same-day posting rule (>= 6 reserve), and quotes waiting Animate 480p reels at locked Preset B pricing (18 cr 480p + 6 cr Gaia 1K 60fps = 24 cr).",
      parameters: Type.Object({}),
      execute: async () => {
        const cfg = getConfig();
        const stateDir = resolveStateDir();
        const [hfStatus, notionRes] = await Promise.all([
          getHiggsfieldStatus(cfg, stateDir),
          listQueueItems(cfg, stateDir, { includePosted: false, limit: 100 }),
        ]);
        const items = mergeQueueAndLocalMedia({
          notionRows: notionRes.items,
          localFolders: scanLocalElqFolders(cfg),
          store: loadDecisionsStore(stateDir),
        });
        const ready = countReadyReels(cfg.readyRoot);
        const reserve = reconcileReserve({ readyFiles: ready.files, items, targetReels: 6 });
        const batchGo = buildBatchGoSummary({
          items,
          weeklyBudget: hfStatus.weeklyBudget,
          weeklySpent: hfStatus.weeklySpent,
          weeklyRemaining: hfStatus.weeklyRemaining,
          paused: hfStatus.paused,
          pauseReason: hfStatus.pauseReason,
        });
        return asTextResult("elana_batch_go_summary", {
          ok: true,
          reserve,
          batchGo,
          higgsfield: {
            liveBalance: hfStatus.liveBalance,
            paused: hfStatus.paused,
            pauseReason: hfStatus.pauseReason,
          },
        });
      },
    },
    { optional: false },
  );
}
