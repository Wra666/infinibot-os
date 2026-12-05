import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  _resetApprovalRegistry,
  getApprovalRequest,
} from "../../src/autonomy/approval-registry.js";
import { computeMotionStats, parseSignalstatsYavg } from "./clip-qc.js";
import {
  applyBatchGo,
  applyNeedsYouDecision,
  buildBatchGoSummary,
  deriveNeedsYouCards,
  mergeQueueAndLocalMedia,
  pushNeedsYouApprovalCard,
  reconcileReserve,
} from "./decisions.js";
import {
  evaluateBalanceMismatch,
  evaluatePostJobMismatch,
  loadCreditLedger,
  parseHiggsfieldBalance,
  resumeCreditLedger,
  saveCreditLedger,
} from "./higgsfield.js";
import {
  appendNoteLine,
  assertPublicMediaPath,
  assertSafeQueueUpdate,
  validateSeedancePrompt,
  verifyApprovedId,
} from "./guards.js";
import { readIgAnalytics, scanLocalElqFolders } from "./media-index.js";

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "elana-studio-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

const VALID_PROMPT = `SCENE + SUBJECT: Night market stall with warm lanterns; the Evil Witch from the reference image, smiling while holding a glowing purple potion bottle near her shoulder and a glass in her other hand.

SHOT BEATS: 0.0-0.5 s: motion starts immediately as her wrist tilts to swirl the glowing purple liquid and her brow lifts into a playful grin. 0.5-5.0 s: in one continuous, lively arc, she gently swirls the bottle in a circular wrist motion while leaning slightly forward and tilting her head toward the viewer, her shoulders and black hair strands shifting naturally as bright violet light pulses across her face and dress, with soft lantern flicker behind her. 5.0-6.0 s: her motion eases into a warm lingering grin with ongoing hair sway, glowing liquid swirl, and soft lantern light through 6.0 s.

CAMERA: eye-level medium shot, subject centered, very subtle handheld breathing drift (under 3% push-in max) to keep motion fluid.

PALETTE, LIGHT, AUDIO: dark indigo night market palette with rich violet potion glow and warm amber lanterns across her face and clothes, quiet distant night market hum and soft glass liquid swirl ambience.

LOCK: one woman only; same outfit, hair, and props as the reference. Keep the exact art style of the image: same face, same line work, same shading, same proportions throughout. No style change, no realistic or generic anime face. Props keep their exact shape, no warping. No text, no watermark, no film grain.`;

describe("elana-studio safety guards", () => {
  it("hard-blocks _patreon-nsfw paths from public cloud bridges", () => {
    const tmp = makeTempDir();
    const nsfwDir = path.join(tmp, "_patreon-nsfw", "2026-12-05_StaffMage_Archmage");
    fs.mkdirSync(nsfwDir, { recursive: true });
    const file = path.join(nsfwDir, "take1.png");
    fs.writeFileSync(file, "png");

    expect(() => assertPublicMediaPath(file, "image", [tmp])).toThrow(/NSFW\/protected path blocked/i);
  });

  it("allows valid public still paths under configured roots", () => {
    const tmp = makeTempDir();
    const elqDir = path.join(tmp, "ELQ-16 Evil Witch - REEL");
    fs.mkdirSync(elqDir, { recursive: true });
    const file = path.join(elqDir, "ELQ-16_EvilWitch_v2.png");
    fs.writeFileSync(file, "png");

    expect(assertPublicMediaPath(file, "image", [tmp])).toBe(path.resolve(file));
  });

  it("validates a compliant 5-section Prompt Vault prompt", () => {
    const res = validateSeedancePrompt(VALID_PROMPT);
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
  });

  it("rejects freeze words, off-screen anatomy, and repeated breath cues", () => {
    const bad = VALID_PROMPT.replace(
      "she gently swirls the bottle",
      "she stays still with face-to-toes balance and takes a slow breath while her breath rises",
    );
    const res = validateSeedancePrompt(bad);
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes("stays still"))).toBe(true);
    expect(res.errors.some((e) => e.includes("face-to-toes"))).toBe(true);
    expect(res.errors.some((e) => e.includes("breath/breathing"))).toBe(true);
  });

  it("enforces append-only Notes and blocks Stage=Posted or Patreon cloud links", () => {
    const merged = appendNoteLine("4 Dec 2026 (Ica): picked v2", "Animator", "480p preflight ok", "5 Dec 2026 03:30 Oslo");
    expect(merged).toContain("4 Dec 2026 (Ica): picked v2");
    expect(merged).toContain("5 Dec 2026 03:30 Oslo (Animator): 480p preflight ok");

    expect(() => assertSafeQueueUpdate({ stage: "Posted" }, { branch: "Public" })).toThrow(/Posted/i);
    expect(() =>
      assertSafeQueueUpdate({ driveFolder: "https://drive.google.com/..." }, { branch: "Patreon-only" }),
    ).toThrow(/Patreon-only/i);
  });

  it("enforces single-use approved ApprovalRegistry records", () => {
    const stateDir = makeTempDir();
    fs.mkdirSync(path.join(stateDir, "approvals"), { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, "approvals", "approvals.json"),
      JSON.stringify({
        approvals: [
          { id: "apr-ok", status: "approved", title: "ELQ-16 480p", decidedBy: "Ica", decidedVia: "ui", decidedAt: 123 },
          { id: "apr-pending", status: "pending", title: "ELQ-17 480p" },
        ],
      }),
    );

    const ok = verifyApprovedId({
      stateDir,
      approvalId: "apr-ok",
      consumedApprovalIds: new Set(),
    });
    expect(ok.decidedBy).toBe("Ica");

    expect(() =>
      verifyApprovedId({ stateDir, approvalId: "apr-ok", consumedApprovalIds: new Set(["apr-ok"]) }),
    ).toThrow(/already used/i);
    expect(() =>
      verifyApprovedId({ stateDir, approvalId: "apr-pending", consumedApprovalIds: new Set() }),
    ).toThrow(/pending/i);
  });
});

describe("elana-studio clip QC math", () => {
  it("parses ffmpeg signalstats YAVG and flags 12fps stutter vs smooth 24fps", () => {
    const sampleOut = [
      "frame:0 pts:0",
      "lavfi.signalstats.YAVG=2.10",
      "lavfi.signalstats.YAVG=0.10",
      "lavfi.signalstats.YAVG=2.20",
      "lavfi.signalstats.YAVG=0.12",
    ].join("\n");
    expect(parseSignalstatsYavg(sampleOut)).toEqual([2.1, 0.1, 2.2, 0.12]);

    const smoothDiffs = Array.from({ length: 144 }, () => 1.8);
    const smooth = computeMotionStats({
      file: "smooth.mp4",
      width: 480,
      height: 854,
      fps: 24,
      durationSec: 6.0,
      videoCodec: "h264",
      hasAudio: true,
      frameDiffs: smoothDiffs,
    });
    expect(smooth.frozenBody).toBe(false);
    expect(smooth.lastSecondFreeze).toBe(false);
    expect(smooth.cadenceStutterLikely).toBe(false);
    expect(smooth.uniqueFramesAt03).toBe(145);

    const stutterDiffs = Array.from({ length: 144 }, (_, i) => (i % 2 === 0 ? 2.0 : 0.1));
    const stutter = computeMotionStats({
      file: "stutter.mp4",
      width: 480,
      height: 854,
      fps: 24,
      durationSec: 6.0,
      videoCodec: "h264",
      hasAudio: true,
      frameDiffs: stutterDiffs,
    });
    expect(stutter.cadenceStutterLikely).toBe(true);
    expect(stutter.alternatingPairs).toBeGreaterThan(100);
  });
});

describe("elana-studio Phase 3 Command Center", () => {
  it("indexes public ELQ folders while strictly ignoring _patreon-nsfw and #posted", () => {
    const tmp = makeTempDir();
    const queueRoot = path.join(tmp, "queue");
    const outRoot = path.join(tmp, "output");
    fs.mkdirSync(path.join(queueRoot, "ELQ-16 Evil Witch - REEL"), { recursive: true });
    fs.writeFileSync(path.join(queueRoot, "ELQ-16 Evil Witch - REEL", "ELQ-16_EvilWitch_v2.png"), "png");
    fs.writeFileSync(path.join(queueRoot, "ELQ-16 Evil Witch - REEL", "ELQ-16_EvilWitch_v2_480p.mp4"), "mp4");
    fs.mkdirSync(path.join(queueRoot, "#posted", "ELQ-1 Staff Mage - REEL"), { recursive: true });
    fs.mkdirSync(path.join(outRoot, "_patreon-nsfw", "2026-12-05_StaffMage_Archmage"), { recursive: true });
    fs.writeFileSync(path.join(outRoot, "_patreon-nsfw", "2026-12-05_StaffMage_Archmage", "secret.png"), "png");

    const folders = scanLocalElqFolders({
      weeklyCreditBudget: 350,
      publicQueueRoot: queueRoot,
      publicOutputRoot: outRoot,
      notionQueueDbId: "q",
      notionCharactersDbId: "c",
      defaultTopazFps: 60,
    });

    expect(folders.map((f) => f.elqId)).toEqual(["ELQ-16"]);
    expect(folders[0].assets.map((a) => a.kind).sort()).toEqual(["still", "video_480p"]);
  });

  it("derives 480p -> Topaz confirmation card and writes a verified single-use ApprovalRegistry ID", async () => {
    const tmp = makeTempDir();
    const queueRoot = path.join(tmp, "queue");
    const stateDir = path.join(tmp, "state");
    fs.mkdirSync(path.join(queueRoot, "ELQ-16 Evil Witch - REEL"), { recursive: true });
    fs.writeFileSync(path.join(queueRoot, "ELQ-16 Evil Witch - REEL", "ELQ-16_EvilWitch_v2.png"), "png");
    fs.writeFileSync(path.join(queueRoot, "ELQ-16 Evil Witch - REEL", "ELQ-16_EvilWitch_v2_480p.mp4"), "mp4");

    const cfg = {
      weeklyCreditBudget: 350,
      publicQueueRoot: queueRoot,
      publicOutputRoot: path.join(tmp, "output"),
      notionQueueDbId: "q",
      notionCharactersDbId: "c",
      defaultTopazFps: 60 as const,
    };

    const folders = scanLocalElqFolders(cfg);
    const items = mergeQueueAndLocalMedia({
      notionRows: [],
      localFolders: folders,
      store: { history: [], overrides: {} },
    });
    const cards = deriveNeedsYouCards(items);
    expect(cards).toHaveLength(1);
    expect(cards[0].gate).toBe("confirm_480p_topaz");

    const res = await applyNeedsYouDecision(cfg, stateDir, {
      elqId: "ELQ-16",
      gate: "confirm_480p_topaz",
      action: "approve",
      fps: 60,
    });
    expect(res.ok).toBe(true);
    expect(res.approvalId).toBeTruthy();

    const verified = verifyApprovedId({
      stateDir,
      approvalId: res.approvalId!,
      consumedApprovalIds: new Set(),
    });
    expect(verified.decidedBy).toBe("Ica");
  });

  it("flags 3 Dec 12h breakouts from daily IG analytics CSVs", () => {
    const tmp = makeTempDir();
    fs.mkdirSync(path.join(tmp, "posts"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "account_history.csv"),
      "snapshot_date,followers,media_count,posts_captured,insights_failed,captured_at_utc\n2026-11-28,29500,130,130,0,2026-11-28T20:10:00Z\n2026-12-04,30508,133,135,0,2026-12-04T20:10:29Z\n",
    );
    fs.writeFileSync(
      path.join(tmp, "posts", "2026-12-04.csv"),
      [
        "snapshot_date,post_id,timestamp,media_product_type,media_type,permalink,likes,comments,views,reach,saved,shares,total_interactions,follows,profile_visits,avg_watch_ms,total_watch_ms,insights_error,caption,shared_to_feed,thumb_file",
        "2026-12-04,1,2026-12-03T20:00:00+0000,REELS,VIDEO,https://ig/1,900,10,55000,40000,1200,400,2510,,,5100,100000,,Boss respawn,true,1.jpg",
        "2026-12-04,2,2026-12-03T21:00:00+0000,REELS,VIDEO,https://ig/2,500,5,24000,15000,600,180,1285,,,6200,100000,,Night watch,true,2.jpg",
      ].join("\n"),
    );

    const summary = readIgAnalytics(tmp);
    expect(summary.available).toBe(true);
    expect(summary.followers).toBe(30508);
    expect(summary.followerDelta7d).toBe(1008);
    expect(summary.breakouts).toHaveLength(2);
  });
});

describe("elana-studio Tier 1 Slice 1 (B1, B4, B5)", () => {
  it("parses Higgsfield balance and triggers B5 balance-mismatch circuit-breaker", () => {
    expect(parseHiggsfieldBalance("elanaa329@gmail.com — ultra plan, 2157.58 credits")).toBe(2157.58);
    expect(parseHiggsfieldBalance("offline")).toBeNull();

    const preMismatch = evaluateBalanceMismatch({ lastKnownBalance: 2157.58, liveBalance: 2139.58 });
    expect(preMismatch.mismatched).toBe(true);
    expect(preMismatch.diff).toBe(-18);

    const postMismatch = evaluatePostJobMismatch({
      elqId: "ELQ-16",
      balanceBefore: 2157.58,
      balanceAfter: 2130.58,
      quotedCredits: 18,
    });
    expect(postMismatch.mismatched).toBe(true);
    expect(postMismatch.actualDelta).toBe(27);

    const stateDir = makeTempDir();
    saveCreditLedger(stateDir, {
      entries: [],
      consumedApprovalIds: [],
      lastKnownBalance: 2157.58,
      paused: true,
      pauseReason: "Unlogged spend detected",
      pausedAt: new Date().toISOString(),
    });
    const resumed = resumeCreditLedger(stateDir, { liveBalance: 2139.58 });
    expect(resumed.paused).toBe(false);
    expect(resumed.lastKnownBalance).toBe(2139.58);
    expect(loadCreditLedger(stateDir).paused).toBe(false);
  });

  it("reconciles B4 reserve against Notion Ready-to-post rows, applies V3 same-day rule, and quotes/executes Batch Go", async () => {
    const tmp = makeTempDir();
    const stateDir = path.join(tmp, "state");
    _resetApprovalRegistry({ dir: path.join(stateDir, "approvals"), persist: true });

    const cfg = {
      weeklyCreditBudget: 350,
      publicQueueRoot: path.join(tmp, "queue"),
      publicOutputRoot: path.join(tmp, "output"),
      notionQueueDbId: "q",
      notionCharactersDbId: "c",
      defaultTopazFps: 60 as const,
    };

    const items = mergeQueueAndLocalMedia({
      notionRows: [
        {
          pageId: "p1",
          elqId: "ELQ-21",
          item: "ELQ-21 Staff Mage",
          stage: "Ready to post",
          owner: "ELANA CEO",
          branch: "Public",
          slot: "Party",
          plannedDate: "2026-12-06",
          creditsSpent: 24,
          hold: false,
          holdReason: "",
          pickedTake: "",
          driveFolder: null,
          caption: "Ready caption",
          motion: "",
          defects: "",
          notes: "",
        },
        {
          pageId: "p2",
          elqId: "ELQ-22",
          item: "ELQ-22 Ice Mage",
          stage: "Animate",
          owner: "ELANA ANIMATOR",
          branch: "Public",
          slot: "Party",
          plannedDate: "2026-12-07",
          creditsSpent: 0,
          hold: false,
          holdReason: "",
          pickedTake: "take1.png",
          driveFolder: null,
          caption: "",
          motion: "Subtle drift",
          defects: "",
          notes: "",
        },
        {
          pageId: "p3",
          elqId: "ELQ-23",
          item: "ELQ-23 Evil Witch",
          stage: "Animate",
          owner: "ELANA ANIMATOR",
          branch: "Public",
          slot: "Party",
          plannedDate: "2026-12-08",
          creditsSpent: 0,
          hold: false,
          holdReason: "",
          pickedTake: "take2.png",
          driveFolder: null,
          caption: "",
          motion: "Potion swirl",
          defects: "",
          notes: "",
        },
      ],
      localFolders: [],
      store: { history: [], overrides: {} },
    });

    const reserve = reconcileReserve({
      readyFiles: [
        "ELQ-21_StaffMage.mp4",
        "ELQ-99_Extra.mp4",
        "ELQ-98.mp4",
        "ELQ-97.mp4",
        "ELQ-96.mp4",
        "ELQ-95.mp4",
      ],
      items,
      targetReels: 6,
    });
    expect(reserve.readyReels).toBe(6);
    expect(reserve.sameDayRuleActive).toBe(true);
    expect(reserve.inSync).toBe(false);
    expect(reserve.unmatchedFiles).toHaveLength(5);

    const summary = buildBatchGoSummary({
      items,
      weeklyBudget: 350,
      weeklySpent: 18,
      weeklyRemaining: 332,
      paused: false,
    });
    expect(summary.count).toBe(2);
    expect(summary.total480pCredits).toBe(36);
    expect(summary.totalFullPresetBCredits).toBe(48);
    expect(summary.canRunNow).toBe(true);

    const batchRes = await applyBatchGo(cfg, stateDir, {
      elqIds: ["ELQ-22", "ELQ-23"],
      items,
    });
    expect(batchRes.ok).toBe(true);
    expect(batchRes.approved).toHaveLength(2);
    expect(batchRes.totalQuoted480p).toBe(36);
    expect(batchRes.totalProjectedFullPresetB).toBe(48);

    // Pushing a B1 approval card and resolving via UI clears the pending ApprovalRegistry record.
    const pushed = pushNeedsYouApprovalCard({
      elqId: "ELQ-22",
      gate: "confirm_480p_topaz",
      title: "Topaz 60fps ELQ-22",
      summary: "Confirm 6 cr Gaia 1K 60fps",
      credits: 6,
    });
    expect(getApprovalRequest(pushed.id)?.status).toBe("pending");

    const decided = await applyNeedsYouDecision(cfg, stateDir, {
      elqId: "ELQ-22",
      gate: "confirm_480p_topaz",
      action: "approve",
      fps: 60,
    });
    expect(decided.approvalId).toBe(pushed.id);
    expect(getApprovalRequest(pushed.id)?.status).toBe("approved");
    _resetApprovalRegistry({ persist: false });
  });
});
