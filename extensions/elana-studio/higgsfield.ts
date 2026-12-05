/**
 * Gated Higgsfield Seedance 2.5 + Topaz CLI bridge and ISO-week credit ledger.
 *
 * Never spends credits unless:
 *   1. Media path passes assertPublicMediaPath (never _patreon-nsfw).
 *   2. Seedance prompt passes validateSeedancePrompt (5 sections, zero freeze words).
 *   3. Live 0-credit preflight (higgsfield generate cost) fits within the 350 cr/week cap.
 *   4. An explicit, unused, operator-approved approvalId exists in ApprovalRegistry.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { runClipQc, type ClipQcMetrics } from "./clip-qc.js";
import {
  assertPublicMediaPath,
  validateSeedancePrompt,
  verifyApprovedId,
} from "./guards.js";

const execFileAsync = promisify(execFile);

export type ElanaStudioConfig = {
  weeklyCreditBudget: number;
  publicQueueRoot: string;
  publicOutputRoot: string;
  notionQueueDbId: string;
  notionCharactersDbId: string;
  notionInboxDbId?: string;
  defaultTopazFps: 60 | 120;
};

export type CreditSpendEntry = {
  timestamp: string;
  isoWeek: string;
  elqId: string;
  kind: "seedance_2_5_480p" | "topaz_upscale";
  credits: number;
  approvalId: string;
  jobId?: string;
  outputFile?: string;
  balanceBefore?: number | null;
  balanceAfter?: number | null;
  actualDelta?: number | null;
};

export type CreditLedger = {
  entries: CreditSpendEntry[];
  consumedApprovalIds: string[];
  lastKnownBalance?: number | null;
  lastCheckedAt?: string | null;
  paused?: boolean;
  pauseReason?: string | null;
  pausedAt?: string | null;
};

export function currentIsoWeekKey(date: Date = new Date()): string {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

function ledgerPathFor(stateDir: string): string {
  return path.join(stateDir, "elana-studio", "credits.json");
}

export function loadCreditLedger(stateDir: string): CreditLedger {
  const file = ledgerPathFor(stateDir);
  if (!fs.existsSync(file)) {
    return {
      entries: [],
      consumedApprovalIds: [],
      lastKnownBalance: null,
      lastCheckedAt: null,
      paused: false,
      pauseReason: null,
      pausedAt: null,
    };
  }
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<CreditLedger>;
  return {
    entries: Array.isArray(parsed.entries) ? parsed.entries : [],
    consumedApprovalIds: Array.isArray(parsed.consumedApprovalIds)
      ? parsed.consumedApprovalIds
      : [],
    lastKnownBalance:
      typeof parsed.lastKnownBalance === "number" && Number.isFinite(parsed.lastKnownBalance)
        ? parsed.lastKnownBalance
        : null,
    lastCheckedAt: typeof parsed.lastCheckedAt === "string" ? parsed.lastCheckedAt : null,
    paused: Boolean(parsed.paused),
    pauseReason: typeof parsed.pauseReason === "string" ? parsed.pauseReason : null,
    pausedAt: typeof parsed.pausedAt === "string" ? parsed.pausedAt : null,
  };
}

export function parseHiggsfieldBalance(raw: string): number | null {
  const m = /([\d,]+(?:\.\d+)?)\s*credits?\b/i.exec(raw || "");
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

export function evaluateBalanceMismatch(params: {
  lastKnownBalance: number | null | undefined;
  liveBalance: number | null | undefined;
  tolerance?: number;
}): { mismatched: boolean; diff: number; reason: string | null } {
  const tol = params.tolerance ?? 0.5;
  if (
    typeof params.lastKnownBalance !== "number" ||
    !Number.isFinite(params.lastKnownBalance) ||
    typeof params.liveBalance !== "number" ||
    !Number.isFinite(params.liveBalance)
  ) {
    return { mismatched: false, diff: 0, reason: null };
  }
  const diff = Math.round((params.liveBalance - params.lastKnownBalance) * 100) / 100;
  if (Math.abs(diff) > tol) {
    const dir = diff < 0 ? `${Math.abs(diff)} cr unlogged drop` : `+${diff} cr unexpected jump`;
    return {
      mismatched: true,
      diff,
      reason: `Higgsfield balance mismatch (${dir}): ledger expected ${params.lastKnownBalance} cr, live balance is ${params.liveBalance} cr. All clip jobs paused until Ica confirms.`,
    };
  }
  return { mismatched: false, diff, reason: null };
}

export function evaluatePostJobMismatch(params: {
  elqId: string;
  balanceBefore: number | null | undefined;
  balanceAfter: number | null | undefined;
  quotedCredits: number;
  tolerance?: number;
}): { mismatched: boolean; actualDelta: number | null; reason: string | null } {
  const tol = params.tolerance ?? 1.0;
  if (
    typeof params.balanceBefore !== "number" ||
    !Number.isFinite(params.balanceBefore) ||
    typeof params.balanceAfter !== "number" ||
    !Number.isFinite(params.balanceAfter)
  ) {
    return { mismatched: false, actualDelta: null, reason: null };
  }
  const actualDelta = Math.round((params.balanceBefore - params.balanceAfter) * 100) / 100;
  if (Math.abs(actualDelta - params.quotedCredits) > tol) {
    return {
      mismatched: true,
      actualDelta,
      reason: `Post-job credit mismatch on ${params.elqId}: quoted ${params.quotedCredits} cr, actual balance dropped ${actualDelta} cr (${params.balanceBefore} -> ${params.balanceAfter}). Paused until Ica confirms.`,
    };
  }
  return { mismatched: false, actualDelta, reason: null };
}

export function resumeCreditLedger(
  stateDir: string,
  opts?: { liveBalance?: number | null },
): CreditLedger {
  const ledger = loadCreditLedger(stateDir);
  ledger.paused = false;
  ledger.pauseReason = null;
  ledger.pausedAt = null;
  if (typeof opts?.liveBalance === "number" && Number.isFinite(opts.liveBalance)) {
    ledger.lastKnownBalance = Math.round(opts.liveBalance * 100) / 100;
  }
  ledger.lastCheckedAt = new Date().toISOString();
  saveCreditLedger(stateDir, ledger);
  return ledger;
}

export function saveCreditLedger(stateDir: string, ledger: CreditLedger): void {
  const file = ledgerPathFor(stateDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(ledger, null, 2), "utf8");
}

export function computeWeeklySpend(ledger: CreditLedger, isoWeek: string): number {
  return ledger.entries
    .filter((e) => e.isoWeek === isoWeek)
    .reduce((sum, e) => sum + (Number.isFinite(e.credits) ? e.credits : 0), 0);
}

async function runHiggsfieldCli(args: string[], timeoutMs = 120_000): Promise<string> {
  const isWin = process.platform === "win32";
  const bin = isWin ? "powershell.exe" : "higgsfield";
  const cliArgs = isWin
    ? ["-NoProfile", "-Command", "& higgsfield @args", ...args]
    : args;

  // On Windows PowerShell, pass each argument cleanly without shell interpolation.
  if (isWin) {
    const escaped = args
      .map((a) => `'${a.replace(/'/g, "''")}'`)
      .join(" ");
    const res = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-Command", `higgsfield ${escaped}`],
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
    );
    return `${res.stdout}\n${res.stderr}`.trim();
  }

  const res = await execFileAsync(bin, cliArgs, {
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
  return `${res.stdout}\n${res.stderr}`.trim();
}

function parseJsonObjectFromOutput(raw: string): Record<string, unknown> {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start >= 0 && end > start) {
    return JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
  }
  throw new Error(`Expected JSON output from higgsfield CLI, got: ${raw.slice(0, 240)}`);
}

export async function getHiggsfieldStatus(
  cfg: ElanaStudioConfig,
  stateDir: string,
): Promise<{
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
}> {
  const isoWeek = currentIsoWeekKey();
  const ledger = loadCreditLedger(stateDir);
  const weeklySpent = computeWeeklySpend(ledger, isoWeek);
  const weeklyRemaining = Math.max(0, cfg.weeklyCreditBudget - weeklySpent);

  try {
    const out = await runHiggsfieldCli(["account", "status"], 20_000);
    const firstLine = out.split(/\r?\n/)[0]?.trim() || out;
    const liveBalance = parseHiggsfieldBalance(firstLine);
    let dirty = false;

    if (liveBalance != null) {
      if (ledger.lastKnownBalance == null) {
        ledger.lastKnownBalance = liveBalance;
        dirty = true;
      } else if (!ledger.paused) {
        const check = evaluateBalanceMismatch({
          lastKnownBalance: ledger.lastKnownBalance,
          liveBalance,
        });
        if (check.mismatched) {
          ledger.paused = true;
          ledger.pauseReason = check.reason;
          ledger.pausedAt = new Date().toISOString();
          dirty = true;
        }
      }
      ledger.lastCheckedAt = new Date().toISOString();
      if (dirty) saveCreditLedger(stateDir, ledger);
    }

    return {
      ok: true,
      accountStatus: firstLine,
      liveBalance,
      lastKnownBalance: ledger.lastKnownBalance ?? null,
      paused: Boolean(ledger.paused),
      pauseReason: ledger.pauseReason ?? null,
      pausedAt: ledger.pausedAt ?? null,
      isoWeek,
      weeklyBudget: cfg.weeklyCreditBudget,
      weeklySpent,
      weeklyRemaining,
      defaultTopazFps: cfg.defaultTopazFps,
    };
  } catch (err) {
    return {
      ok: false,
      accountStatus: err instanceof Error ? err.message : String(err),
      liveBalance: null,
      lastKnownBalance: ledger.lastKnownBalance ?? null,
      paused: Boolean(ledger.paused),
      pauseReason: ledger.pauseReason ?? null,
      pausedAt: ledger.pausedAt ?? null,
      isoWeek,
      weeklyBudget: cfg.weeklyCreditBudget,
      weeklySpent,
      weeklyRemaining,
      defaultTopazFps: cfg.defaultTopazFps,
    };
  }
}

async function readLiveBalanceBestEffort(): Promise<number | null> {
  try {
    const out = await runHiggsfieldCli(["account", "status"], 20_000);
    return parseHiggsfieldBalance(out);
  } catch {
    return null;
  }
}

function assertLedgerNotPausedOrMismatched(
  stateDir: string,
  ledger: CreditLedger,
  liveBalance: number | null,
): void {
  if (ledger.paused) {
    throw new Error(
      `Credit ledger PAUSED: ${ledger.pauseReason || "manual pause active"}. Acknowledge and resume in Elana Studio before running any paid job.`,
    );
  }
  const check = evaluateBalanceMismatch({
    lastKnownBalance: ledger.lastKnownBalance,
    liveBalance,
  });
  if (check.mismatched) {
    ledger.paused = true;
    ledger.pauseReason = check.reason;
    ledger.pausedAt = new Date().toISOString();
    ledger.lastCheckedAt = new Date().toISOString();
    saveCreditLedger(stateDir, ledger);
    throw new Error(check.reason || "Higgsfield balance mismatch detected; jobs paused.");
  }
}

export async function preflightSeedance480p(
  cfg: ElanaStudioConfig,
  stateDir: string,
  params: { stillPath: string; prompt: string },
): Promise<{
  ok: boolean;
  credits: number;
  isoWeek: string;
  weeklySpent: number;
  weeklyRemaining: number;
  withinBudget: boolean;
  promptValidation: ReturnType<typeof validateSeedancePrompt>;
  resolvedStillPath: string;
}> {
  const resolvedStillPath = assertPublicMediaPath(params.stillPath, "image", [
    cfg.publicQueueRoot,
    cfg.publicOutputRoot,
  ]);
  const promptValidation = validateSeedancePrompt(params.prompt);
  if (!promptValidation.ok) {
    throw new Error(`Prompt Vault validation failed: ${promptValidation.errors.join(" | ")}`);
  }

  const out = await runHiggsfieldCli(
    [
      "generate",
      "cost",
      "seedance_2_5",
      "--mode",
      "omni_reference",
      "--aspect-ratio",
      "9:16",
      "--resolution",
      "480p",
      "--duration",
      "6",
      "--generate-audio",
      "true",
      "--prompt",
      params.prompt,
      "--image",
      resolvedStillPath,
      "--json",
    ],
    45_000,
  );
  const parsed = parseJsonObjectFromOutput(out);
  const credits = Number(parsed.credits ?? 0);
  if (!Number.isFinite(credits) || credits <= 0) {
    throw new Error(`Unexpected cost preflight response: ${out}`);
  }

  const isoWeek = currentIsoWeekKey();
  const ledger = loadCreditLedger(stateDir);
  const weeklySpent = computeWeeklySpend(ledger, isoWeek);
  const weeklyRemaining = Math.max(0, cfg.weeklyCreditBudget - weeklySpent);

  return {
    ok: true,
    credits,
    isoWeek,
    weeklySpent,
    weeklyRemaining,
    withinBudget: credits <= weeklyRemaining,
    promptValidation,
    resolvedStillPath,
  };
}

export type TopazEnhancementPreset = "proteus" | "gaia";

const TOPAZ_ENHANCEMENT_MODEL: Record<TopazEnhancementPreset, string> = {
  proteus: "prob-4",
  gaia: "ghq-5",
};

/**
 * Verified 5 Dec 2026 live on Higgsfield Ultra:
 *   topaz_video 1080p + apo-8 frame interpolation = 6 credits for both 60fps and 120fps.
 *   (CLI `generate cost` does not support topaz_video yet, so we use the live-verified 6 cr quote.)
 */
export const VERIFIED_TOPAZ_1080P_CREDITS = 6;

export async function preflightTopazUpscale(
  cfg: ElanaStudioConfig,
  stateDir: string,
  params: {
    videoRef: string;
    fps?: 60 | 120;
    preset?: TopazEnhancementPreset;
    model?: "topaz_video" | "fps_boost";
  },
): Promise<{
  ok: boolean;
  model: "topaz_video" | "fps_boost";
  preset: TopazEnhancementPreset;
  fps: 60 | 120;
  credits: number;
  isoWeek: string;
  weeklySpent: number;
  weeklyRemaining: number;
  withinBudget: boolean;
}> {
  const fps = params.fps ?? cfg.defaultTopazFps;
  if (fps !== 60 && fps !== 120) {
    throw new Error(`Topaz FPS must be 60 or 120 (got ${String(fps)}).`);
  }
  const preset: TopazEnhancementPreset = params.preset ?? "gaia";
  const model = params.model ?? "topaz_video";

  const isLocalPath = /[\\/]/.test(params.videoRef) || /\.(mp4|mov|webm|mkv)$/i.test(params.videoRef);
  const videoArg = isLocalPath
    ? assertPublicMediaPath(params.videoRef, "video", [
        cfg.publicQueueRoot,
        cfg.publicOutputRoot,
      ])
    : params.videoRef.trim();

  let credits = VERIFIED_TOPAZ_1080P_CREDITS;
  if (model === "fps_boost") {
    const out = await runHiggsfieldCli(
      [
        "generate",
        "cost",
        "fps_boost",
        "--variant",
        "topaz",
        "--fps",
        String(fps),
        "--video",
        videoArg,
        "--json",
      ],
      45_000,
    );
    const parsed = parseJsonObjectFromOutput(out);
    credits = Number(parsed.credits ?? 0);
    if (!Number.isFinite(credits) || credits <= 0) {
      throw new Error(`Unexpected Topaz cost preflight response: ${out}`);
    }
  }

  const isoWeek = currentIsoWeekKey();
  const ledger = loadCreditLedger(stateDir);
  const weeklySpent = computeWeeklySpend(ledger, isoWeek);
  const weeklyRemaining = Math.max(0, cfg.weeklyCreditBudget - weeklySpent);

  return {
    ok: true,
    model,
    preset,
    fps,
    credits,
    isoWeek,
    weeklySpent,
    weeklyRemaining,
    withinBudget: credits <= weeklyRemaining,
  };
}

async function downloadUrlToFile(url: string, destPath: string): Promise<void> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to download clip (${res.status}) from ${url}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, buf);
}

export async function runAnimate480p(
  cfg: ElanaStudioConfig,
  stateDir: string,
  params: {
    elqId: string;
    stillPath: string;
    prompt: string;
    outputPath: string;
    approvalId: string;
  },
): Promise<{
  ok: boolean;
  elqId: string;
  creditsSpent: number;
  approvalId: string;
  jobId: string | null;
  mediaUrl: string | null;
  outputPath: string;
  qc: ClipQcMetrics | null;
}> {
  // 1. Validate output destination is also in public roots and never _patreon-nsfw.
  const resolvedOut = assertPublicMediaPath(
    params.outputPath,
    "video",
    [cfg.publicQueueRoot, cfg.publicOutputRoot],
    { checkExists: false },
  );

  // 2. Verify credit ledger circuit-breaker & operator approvalId (fail-closed, single-use).
  const ledger = loadCreditLedger(stateDir);
  const balanceBefore = await readLiveBalanceBestEffort();
  assertLedgerNotPausedOrMismatched(stateDir, ledger, balanceBefore);
  const consumed = new Set(ledger.consumedApprovalIds);
  verifyApprovedId({ stateDir, approvalId: params.approvalId, consumedApprovalIds: consumed });

  // 3. Live 0-credit preflight + prompt validation + weekly budget check.
  const pre = await preflightSeedance480p(cfg, stateDir, {
    stillPath: params.stillPath,
    prompt: params.prompt,
  });
  if (!pre.withinBudget) {
    throw new Error(
      `Budget cap exceeded: job costs ${pre.credits} cr, only ${pre.weeklyRemaining} cr left in ${pre.isoWeek} (budget ${cfg.weeklyCreditBudget} cr). Stop and ask Ica.`,
    );
  }

  // 4. Execute Seedance 2.5 480p 6s 9:16 omni_reference with generate_audio=true.
  const out = await runHiggsfieldCli(
    [
      "generate",
      "create",
      "seedance_2_5",
      "--mode",
      "omni_reference",
      "--aspect-ratio",
      "9:16",
      "--resolution",
      "480p",
      "--duration",
      "6",
      "--generate-audio",
      "true",
      "--prompt",
      params.prompt,
      "--image",
      pre.resolvedStillPath,
      "--wait",
      "--json",
    ],
    600_000,
  );
  const parsed = parseJsonObjectFromOutput(out);
  const jobId = typeof parsed.id === "string" ? parsed.id : typeof parsed.job_id === "string" ? parsed.job_id : null;
  const mediaUrl =
    typeof parsed.result_url === "string"
      ? parsed.result_url
      : typeof parsed.url === "string"
        ? parsed.url
        : typeof parsed.video_url === "string"
          ? parsed.video_url
          : null;

  let qc: ClipQcMetrics | null = null;
  if (mediaUrl) {
    await downloadUrlToFile(mediaUrl, resolvedOut);
    qc = await runClipQc(resolvedOut);
  }

  // 5. Reconcile post-job balance, record spend, and consume approvalId.
  const balanceAfter = await readLiveBalanceBestEffort();
  const postCheck = evaluatePostJobMismatch({
    elqId: params.elqId,
    balanceBefore,
    balanceAfter,
    quotedCredits: pre.credits,
  });
  ledger.entries.push({
    timestamp: new Date().toISOString(),
    isoWeek: pre.isoWeek,
    elqId: params.elqId,
    kind: "seedance_2_5_480p",
    credits: pre.credits,
    approvalId: params.approvalId,
    jobId: jobId ?? undefined,
    outputFile: mediaUrl ? resolvedOut : undefined,
    balanceBefore,
    balanceAfter,
    actualDelta: postCheck.actualDelta,
  });
  ledger.consumedApprovalIds.push(params.approvalId);
  if (balanceAfter != null) {
    ledger.lastKnownBalance = balanceAfter;
  } else if (ledger.lastKnownBalance != null) {
    ledger.lastKnownBalance = Math.round((ledger.lastKnownBalance - pre.credits) * 100) / 100;
  }
  ledger.lastCheckedAt = new Date().toISOString();
  if (postCheck.mismatched) {
    ledger.paused = true;
    ledger.pauseReason = postCheck.reason;
    ledger.pausedAt = new Date().toISOString();
  }
  saveCreditLedger(stateDir, ledger);

  return {
    ok: true,
    elqId: params.elqId,
    creditsSpent: pre.credits,
    approvalId: params.approvalId,
    jobId,
    mediaUrl,
    outputPath: resolvedOut,
    qc,
  };
}

export async function runUpscaleTopaz(
  cfg: ElanaStudioConfig,
  stateDir: string,
  params: {
    elqId: string;
    source480pRef: string;
    outputPath: string;
    fps?: 60 | 120;
    preset?: TopazEnhancementPreset;
    model?: "topaz_video" | "fps_boost";
    approvalId: string;
  },
): Promise<{
  ok: boolean;
  elqId: string;
  fps: 60 | 120;
  creditsSpent: number;
  approvalId: string;
  jobId: string | null;
  mediaUrl: string | null;
  outputPath: string;
  qc: ClipQcMetrics | null;
}> {
  const resolvedOut = assertPublicMediaPath(
    params.outputPath,
    "video",
    [cfg.publicQueueRoot, cfg.publicOutputRoot],
    { checkExists: false },
  );

  const ledger = loadCreditLedger(stateDir);
  const balanceBefore = await readLiveBalanceBestEffort();
  assertLedgerNotPausedOrMismatched(stateDir, ledger, balanceBefore);
  verifyApprovedId({
    stateDir,
    approvalId: params.approvalId,
    consumedApprovalIds: new Set(ledger.consumedApprovalIds),
  });

  const pre = await preflightTopazUpscale(cfg, stateDir, {
    videoRef: params.source480pRef,
    fps: params.fps,
    preset: params.preset,
    model: params.model,
  });
  if (!pre.withinBudget) {
    throw new Error(
      `Budget cap exceeded: Topaz upscale costs ${pre.credits} cr, only ${pre.weeklyRemaining} cr left in ${pre.isoWeek}. Stop and ask Ica.`,
    );
  }

  const enhancementJson = JSON.stringify({
    model: TOPAZ_ENHANCEMENT_MODEL[pre.preset],
    params: null,
    astra_params: null,
  });
  const interpolationJson = JSON.stringify({
    model: "apo-8",
    fps: pre.fps,
    slowmo: 1,
  });

  const cliArgs =
    pre.model === "fps_boost"
      ? [
          "generate",
          "create",
          "fps_boost",
          "--variant",
          "topaz",
          "--fps",
          String(pre.fps),
          "--video",
          params.source480pRef,
          "--wait",
          "--json",
        ]
      : [
          "generate",
          "create",
          "topaz_video",
          "--resolution",
          "1080p",
          "--enhancement",
          enhancementJson,
          "--frame-interpolation",
          interpolationJson,
          "--video",
          params.source480pRef,
          "--wait",
          "--json",
        ];

  const out = await runHiggsfieldCli(cliArgs, 600_000);
  const parsed = parseJsonObjectFromOutput(out);
  const jobId = typeof parsed.id === "string" ? parsed.id : typeof parsed.job_id === "string" ? parsed.job_id : null;
  const mediaUrl =
    typeof parsed.result_url === "string"
      ? parsed.result_url
      : typeof parsed.url === "string"
        ? parsed.url
        : typeof parsed.video_url === "string"
          ? parsed.video_url
          : null;

  let qc: ClipQcMetrics | null = null;
  if (mediaUrl) {
    await downloadUrlToFile(mediaUrl, resolvedOut);
    qc = await runClipQc(resolvedOut);
  }

  const balanceAfter = await readLiveBalanceBestEffort();
  const postCheck = evaluatePostJobMismatch({
    elqId: params.elqId,
    balanceBefore,
    balanceAfter,
    quotedCredits: pre.credits,
  });
  ledger.entries.push({
    timestamp: new Date().toISOString(),
    isoWeek: pre.isoWeek,
    elqId: params.elqId,
    kind: "topaz_upscale",
    credits: pre.credits,
    approvalId: params.approvalId,
    jobId: jobId ?? undefined,
    outputFile: mediaUrl ? resolvedOut : undefined,
    balanceBefore,
    balanceAfter,
    actualDelta: postCheck.actualDelta,
  });
  ledger.consumedApprovalIds.push(params.approvalId);
  if (balanceAfter != null) {
    ledger.lastKnownBalance = balanceAfter;
  } else if (ledger.lastKnownBalance != null) {
    ledger.lastKnownBalance = Math.round((ledger.lastKnownBalance - pre.credits) * 100) / 100;
  }
  ledger.lastCheckedAt = new Date().toISOString();
  if (postCheck.mismatched) {
    ledger.paused = true;
    ledger.pauseReason = postCheck.reason;
    ledger.pausedAt = new Date().toISOString();
  }
  saveCreditLedger(stateDir, ledger);

  return {
    ok: true,
    elqId: params.elqId,
    fps: pre.fps,
    creditsSpent: pre.credits,
    approvalId: params.approvalId,
    jobId,
    mediaUrl,
    outputPath: resolvedOut,
    qc,
  };
}
