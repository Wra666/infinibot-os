import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _resetApprovalRegistry,
  createApprovalRequest,
  getApprovalRequest,
} from "../autonomy/approval-registry.js";
import type { InfinibotConfig } from "../config/config.js";
import {
  buildDiscordApprovalCustomId,
  handleDiscordApprovalButtonDecision,
  installDiscordApprovals,
  loadSafeThumbnailAttachment,
  parseDiscordApprovalCustomId,
  resolveDiscordApprovalsConfig,
  type ApprovalDiscordTransport,
} from "./discord-approvals.js";

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "discord-approvals-test-"));
  tmpDirs.push(dir);
  return dir;
}

function makeCfg(operatorIds: string[] = ["123456789012345678"]): InfinibotConfig {
  return {
    channels: {
      discord: {
        token: "test-bot-token",
      },
    },
    approvals: {
      discord: {
        enabled: true,
        operatorIds,
        reminderHours: 12,
      },
    },
  } as InfinibotConfig;
}

describe("discord approvals bridge", () => {
  let uninstall: (() => void) | null = null;
  let prevStateDir: string | undefined;

  beforeEach(() => {
    prevStateDir = process.env.INFINIBOT_STATE_DIR;
    const dir = makeTempDir();
    process.env.INFINIBOT_STATE_DIR = dir;
    _resetApprovalRegistry({ dir, persist: true });
  });

  afterEach(() => {
    uninstall?.();
    uninstall = null;
    _resetApprovalRegistry({ persist: false });
    if (prevStateDir === undefined) {
      delete process.env.INFINIBOT_STATE_DIR;
    } else {
      process.env.INFINIBOT_STATE_DIR = prevStateDir;
    }
    for (const d of tmpDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
    vi.useRealTimers();
  });

  it("parses custom IDs and blocks _patreon-nsfw thumbnails", () => {
    const cid = buildDiscordApprovalCustomId("elana-123", "approve");
    expect(parseDiscordApprovalCustomId(cid)).toEqual({
      approvalId: "elana-123",
      action: "approve",
    });

    const tmp = makeTempDir();
    const nsfwDir = path.join(tmp, "_patreon-nsfw");
    fs.mkdirSync(nsfwDir, { recursive: true });
    const nsfwImg = path.join(nsfwDir, "secret.png");
    fs.writeFileSync(nsfwImg, "png");
    expect(loadSafeThumbnailAttachment(nsfwImg)).toBeNull();

    const pubImg = path.join(tmp, "ELQ-16.png");
    fs.writeFileSync(pubImg, "pngdata");
    const att = loadSafeThumbnailAttachment(pubImg);
    expect(att?.name).toBe("preview.png");
    expect(att?.data.toString()).toBe("pngdata");
  });

  it("sends Discord card with thumbnail, enforces operatorIds fail-closed, and edits in place on resolution", async () => {
    const tmp = makeTempDir();
    const thumb = path.join(tmp, "ELQ-16.png");
    fs.writeFileSync(thumb, "fakepng");

    const sent: Array<Parameters<ApprovalDiscordTransport["send"]>[0]> = [];
    const edited: Array<Parameters<ApprovalDiscordTransport["edit"]>[0]> = [];
    const transport: ApprovalDiscordTransport = {
      async send(params) {
        sent.push(params);
        return { channelId: "dm-chan-1", messageId: "msg-1" };
      },
      async edit(params) {
        edited.push(params);
      },
    };

    const cfg = makeCfg(["123456789012345678"]);
    uninstall = installDiscordApprovals({
      getConfig: () => cfg,
      transport,
      getWebUrl: () => "http://127.0.0.1:18789",
    });

    const rec = createApprovalRequest({
      source: "custom",
      title: "Go: Seedance 2.5 480p ELQ-16",
      summary: "18 cr Seedance 2.5 480p first pass",
      details: "Evil Witch potion swirl",
      risk: "medium",
      timeoutMs: 7 * 86_400_000,
      resumable: true,
      sourceRef: {
        plugin: "elana-studio",
        elqId: "ELQ-16",
        gate: "animate_480p_go",
        credits: "18",
        thumbnailPath: thumb,
      },
      resolverPolicy: { approveVia: ["discord", "ui"] },
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(sent).toHaveLength(1);
    expect(sent[0].targetKind).toBe("user");
    expect(sent[0].targetId).toBe("123456789012345678");
    expect(sent[0].files?.[0]?.name).toBe("preview.png");
    expect(sent[0].embeds[0].image?.url).toBe("attachment://preview.png");

    // Unauthorized user is rejected (fail-closed)
    const bad = handleDiscordApprovalButtonDecision({
      userId: "999999999999999999",
      username: "stranger",
      customId: buildDiscordApprovalCustomId(rec.id, "approve"),
      cfg,
    });
    expect(bad.ok).toBe(false);
    expect(getApprovalRequest(rec.id)?.status).toBe("pending");

    // Configured operator approves -> record approved & Discord message edited
    const ok = handleDiscordApprovalButtonDecision({
      userId: "123456789012345678",
      username: "Ica",
      customId: buildDiscordApprovalCustomId(rec.id, "approve"),
      cfg,
    });
    expect(ok.ok).toBe(true);
    expect(getApprovalRequest(rec.id)?.status).toBe("approved");
    expect(getApprovalRequest(rec.id)?.decidedVia).toBe("discord");

    await new Promise((r) => setTimeout(r, 15));
    expect(edited).toHaveLength(1);
    expect(edited[0].components).toEqual([]);
    expect(edited[0].embeds[0].title).toContain("Approved");
  });

  it("fails closed when no operatorIds are configured", () => {
    const emptyCfg = makeCfg([]);
    const resolved = resolveDiscordApprovalsConfig(emptyCfg);
    expect(resolved.enabled).toBe(false);
    expect(resolved.operatorIds.size).toBe(0);
  });
});
