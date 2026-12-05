/**
 * Discord delivery + interactive button resolution for the unified approval registry.
 *
 *   registry "requested" -> Discord embed card (with optional public thumbnail +
 *                           Approve / Deny buttons) -> optional 12h reminder
 *   operator taps apv:id=<id>;action=<approve|deny> -> operatorIds check (fail closed)
 *                                                   -> resolveApprovalRequest
 *   registry "resolved" (any surface / expiry) -> edit Discord card in place, strip buttons
 *
 * Security invariants:
 *   - Fail closed: if no Discord operatorIds are configured, button taps never approve.
 *   - Never auto-approves: reminders only ping once; expiry always resolves as denied.
 *   - Never attaches NSFW/protected local paths (_patreon-nsfw, _archive).
 */

import fs from "node:fs";
import path from "node:path";
import { Button, type ButtonInteraction, type ComponentData } from "@buape/carbon";
import { ButtonStyle, Routes } from "discord-api-types/v10";
import {
  attachDiscordMessage,
  getApprovalRequest,
  onApprovalEvent,
  resolveApprovalRequest,
  type ApprovalAction,
  type ApprovalEvent,
  type ApprovalRecord,
  type ApprovalRisk,
} from "../autonomy/approval-registry.js";
import { loadConfig, type InfinibotConfig } from "../config/config.js";
import type { DiscordApprovalsConfig } from "../config/types.approvals.js";
import { resolveDiscordAccount } from "../discord/accounts.js";
import { createDiscordClient } from "../discord/send.shared.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPublicBaseUrl } from "../notifications/public-base.js";

const log = createSubsystemLogger("approvals/discord");

export const DISCORD_APPROVAL_KEY = "apv";

const RISK_ORDER: ApprovalRisk[] = ["low", "medium", "high", "critical"];
const SAFE_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const BLOCKED_PATH_SEGMENTS = ["_patreon-nsfw", "patreon-nsfw", "_archive"];
const MAX_THUMBNAIL_BYTES = 7.5 * 1024 * 1024;

export interface DiscordEmbedPayload {
  title: string;
  description?: string;
  color: number;
  fields?: Array<{ name: string; value: string; inline?: boolean }>;
  image?: { url: string };
  footer?: { text: string };
  timestamp?: string;
}

export interface DiscordAttachmentFile {
  name: string;
  data: Buffer;
}

export interface ApprovalDiscordTransport {
  send(params: {
    targetKind: "channel" | "user";
    targetId: string;
    content?: string;
    embeds: DiscordEmbedPayload[];
    components?: unknown[];
    files?: DiscordAttachmentFile[];
  }): Promise<{ channelId: string; messageId: string }>;
  edit(params: {
    channelId: string;
    messageId: string;
    content?: string;
    embeds: DiscordEmbedPayload[];
    components?: unknown[];
  }): Promise<void>;
}

export interface ResolvedDiscordApprovals {
  enabled: boolean;
  targetKind: "channel" | "user" | null;
  targetId: string | null;
  operatorIds: Set<string>;
  accountId?: string;
  sources: Set<string> | null;
  minRisk: ApprovalRisk;
  reminderMs: number;
}

function normalizeSnowflake(raw: unknown): string | null {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/^(discord|user|channel):/i, "")
    .replace(/^<@!?(\d+)>$/, "$1")
    .replace(/^<#(\d+)>$/, "$1");
  return /^\d{15,22}$/.test(cleaned) ? cleaned : null;
}

function parseTarget(raw: string | undefined): { kind: "channel" | "user"; id: string } | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  if (/^user:/i.test(s) || /^<@!?\d+>$/.test(s)) {
    const id = normalizeSnowflake(s);
    return id ? { kind: "user", id } : null;
  }
  if (/^channel:/i.test(s) || /^<#\d+>$/.test(s)) {
    const id = normalizeSnowflake(s);
    return id ? { kind: "channel", id } : null;
  }
  const id = normalizeSnowflake(s);
  return id ? { kind: "channel", id } : null;
}

export function resolveDiscordApprovalsConfig(cfg: InfinibotConfig): ResolvedDiscordApprovals {
  const ac: DiscordApprovalsConfig = cfg.approvals?.discord ?? {};
  const dc = cfg.channels?.discord;

  const operatorIds = new Set<string>();
  const addOp = (raw: unknown) => {
    const id = normalizeSnowflake(raw);
    if (id) operatorIds.add(id);
  };

  if (Array.isArray(ac.operatorIds) && ac.operatorIds.length > 0) {
    ac.operatorIds.forEach(addOp);
  } else {
    if (Array.isArray(dc?.dm?.allowFrom)) {
      dc.dm.allowFrom.forEach(addOp);
    }
    if (Array.isArray(dc?.execApprovals?.approvers)) {
      dc.execApprovals.approvers.forEach(addOp);
    }
  }

  const explicitTarget = parseTarget(ac.channelId);
  const firstOperator = operatorIds.values().next().value as string | undefined;
  const target = explicitTarget ?? (firstOperator ? { kind: "user" as const, id: firstOperator } : null);

  const account = resolveDiscordAccount({ cfg, accountId: ac.accountId });
  const hasToken = Boolean(account.token || process.env.DISCORD_BOT_TOKEN?.trim());

  const reminderHours =
    typeof ac.reminderHours === "number" && Number.isFinite(ac.reminderHours) && ac.reminderHours >= 0
      ? ac.reminderHours
      : 12;

  return {
    enabled: ac.enabled !== false && hasToken && Boolean(target) && operatorIds.size > 0,
    targetKind: target?.kind ?? null,
    targetId: target?.id ?? null,
    operatorIds,
    accountId: ac.accountId,
    sources: Array.isArray(ac.sources) && ac.sources.length > 0 ? new Set(ac.sources) : null,
    minRisk: ac.minRisk ?? "low",
    reminderMs: Math.round(reminderHours * 3_600_000),
  };
}

export function buildDiscordApprovalCustomId(approvalId: string, action: "approve" | "deny"): string {
  return `${DISCORD_APPROVAL_KEY}:id=${encodeURIComponent(approvalId)};action=${action}`;
}

export function parseDiscordApprovalCustomId(
  input: string | ComponentData | undefined,
): { approvalId: string; action: "approve" | "deny" } | null {
  if (!input) return null;
  let rawId = "";
  let rawAction = "";

  if (typeof input === "string") {
    if (!input.startsWith(`${DISCORD_APPROVAL_KEY}:`)) return null;
    const body = input.slice(DISCORD_APPROVAL_KEY.length + 1);
    for (const part of body.split(";")) {
      const eq = part.indexOf("=");
      if (eq < 0) continue;
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      if (k === "id") rawId = v;
      if (k === "action") rawAction = v;
    }
  } else if (typeof input === "object") {
    rawId = typeof input.id === "string" || typeof input.id === "number" ? String(input.id) : "";
    rawAction =
      typeof input.action === "string" || typeof input.action === "number"
        ? String(input.action)
        : "";
  }

  if (!rawId || (rawAction !== "approve" && rawAction !== "deny")) {
    return null;
  }
  try {
    return { approvalId: decodeURIComponent(rawId), action: rawAction };
  } catch {
    return { approvalId: rawId, action: rawAction };
  }
}

export function loadSafeThumbnailAttachment(
  thumbnailPath: string | undefined,
): DiscordAttachmentFile | null {
  const raw = (thumbnailPath ?? "").trim();
  if (!raw) return null;
  const resolved = path.resolve(raw);
  const lowered = resolved.replace(/\//g, "\\").toLowerCase();
  for (const seg of BLOCKED_PATH_SEGMENTS) {
    if (lowered.includes(`\\${seg}\\`) || lowered.endsWith(`\\${seg}`)) {
      log.warn("discord approvals: blocked protected/NSFW thumbnail path");
      return null;
    }
  }
  const ext = path.extname(resolved).toLowerCase();
  if (!SAFE_IMAGE_EXTS.has(ext)) return null;
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_THUMBNAIL_BYTES) return null;
    const data = fs.readFileSync(resolved);
    return { name: `preview${ext}`, data };
  } catch {
    return null;
  }
}

export function formatDiscordApprovalEmbed(
  record: ApprovalRecord,
  opts?: { attachmentName?: string | null },
): DiscordEmbedPayload {
  const color =
    record.risk === "critical"
      ? 0xed4245
      : record.risk === "high"
        ? 0xf59e0b
        : 0xd7b35d;

  const fields: Array<{ name: string; value: string; inline?: boolean }> = [];
  const ref = record.sourceRef ?? {};
  if (ref.elqId) {
    fields.push({ name: "Item", value: ref.elqId, inline: true });
  }
  if (ref.gateLabel || ref.gate) {
    fields.push({ name: "Gate", value: ref.gateLabel || ref.gate, inline: true });
  }
  if (ref.credits) {
    fields.push({ name: "Credits", value: `${ref.credits} cr`, inline: true });
  }
  if (record.details?.trim()) {
    const trimmed =
      record.details.length > 900 ? `${record.details.slice(0, 900)}...` : record.details;
    fields.push({ name: "Details", value: trimmed, inline: false });
  }
  const expiresSec = Math.floor(record.expiresAt / 1000);
  fields.push({
    name: "Expires",
    value: `<t:${expiresSec}:R> (auto-denies on expiry)`,
    inline: true,
  });

  const embed: DiscordEmbedPayload = {
    title: `Approval needed: ${record.title}`.slice(0, 250),
    description: (record.summary || "Tap Approve or Deny below.").slice(0, 2000),
    color,
    fields,
    footer: { text: `ID: ${record.id} | Fail-closed: never auto-approves` },
    timestamp: new Date(record.createdAt).toISOString(),
  };

  if (opts?.attachmentName) {
    embed.image = { url: `attachment://${opts.attachmentName}` };
  }
  return embed;
}

export function formatResolvedDiscordEmbed(record: ApprovalRecord): DiscordEmbedPayload {
  const expired = record.reason === "expired";
  const approved = record.status === "approved";
  const label = expired
    ? "Expired (Denied)"
    : approved
      ? "Approved"
      : record.status === "redirected"
        ? "Redirected"
        : "Denied";
  const color = expired ? 0x99aab5 : approved ? 0x57f287 : 0xed4245;

  const byText = record.decidedBy
    ? `${record.decidedBy}${record.decidedVia ? ` via ${record.decidedVia}` : ""}`
    : record.decidedVia || "system";

  const fields: Array<{ name: string; value: string; inline?: boolean }> = [];
  if (record.sourceRef?.elqId) {
    fields.push({ name: "Item", value: record.sourceRef.elqId, inline: true });
  }
  if (record.sourceRef?.credits) {
    fields.push({ name: "Credits", value: `${record.sourceRef.credits} cr`, inline: true });
  }
  if (record.note) {
    fields.push({ name: "Note", value: record.note.slice(0, 500), inline: false });
  }

  return {
    title: `${label}: ${record.title}`.slice(0, 250),
    description: `Decided by **${byText}**.`,
    color,
    fields,
    footer: { text: `ID: ${record.id}` },
    timestamp: new Date(record.decidedAt ?? Date.now()).toISOString(),
  };
}

export function buildDiscordApprovalComponents(
  record: ApprovalRecord,
  webUrl?: string | null,
): unknown[] {
  const buttons: Array<Record<string, unknown>> = [
    {
      type: 2,
      style: ButtonStyle.Success,
      label: "Approve",
      custom_id: buildDiscordApprovalCustomId(record.id, "approve"),
    },
    {
      type: 2,
      style: ButtonStyle.Danger,
      label: "Deny",
      custom_id: buildDiscordApprovalCustomId(record.id, "deny"),
    },
  ];
  if (webUrl) {
    const targetUrl =
      record.sourceRef?.plugin === "elana-studio"
        ? `${webUrl.replace(/\/$/, "")}/elana-studio`
        : `${webUrl.replace(/\/$/, "")}/approvals`;
    buttons.push({
      type: 2,
      style: ButtonStyle.Link,
      label: "Open Studio",
      url: targetUrl,
    });
  }
  return [{ type: 1, components: buttons }];
}

export function createDefaultDiscordApprovalTransport(
  getConfig: () => InfinibotConfig = loadConfig,
  accountId?: string,
): ApprovalDiscordTransport {
  return {
    async send(params) {
      if (
        process.env.INFINIBOT_SKIP_CHANNELS === "1" ||
        process.env.INFINIBOT_SKIP_CHANNELS === "true"
      ) {
        throw new Error("discord approvals: skipped (INFINIBOT_SKIP_CHANNELS)");
      }
      const cfg = getConfig();
      const { rest, request } = createDiscordClient({ accountId }, cfg);
      let channelId = params.targetId;
      if (params.targetKind === "user") {
        const dm = (await request(
          () =>
            rest.post(Routes.userChannels(), {
              body: { recipient_id: params.targetId },
            }) as Promise<{ id: string }>,
          "approval-dm-channel",
        )) as { id: string };
        if (!dm?.id) {
          throw new Error(`discord approvals: failed to open DM with user ${params.targetId}`);
        }
        channelId = dm.id;
      }

      const body: Record<string, unknown> = {
        ...(params.content ? { content: params.content } : {}),
        embeds: params.embeds,
        ...(params.components ? { components: params.components } : {}),
        ...(params.files?.length ? { files: params.files } : {}),
      };
      const msg = (await request(
        () =>
          rest.post(Routes.channelMessages(channelId), { body }) as Promise<{
            id: string;
            channel_id: string;
          }>,
        "approval-send",
      )) as { id: string; channel_id: string };
      return { channelId: msg.channel_id || channelId, messageId: msg.id };
    },

    async edit(params) {
      if (
        process.env.INFINIBOT_SKIP_CHANNELS === "1" ||
        process.env.INFINIBOT_SKIP_CHANNELS === "true"
      ) {
        return;
      }
      const cfg = getConfig();
      const { rest, request } = createDiscordClient({ accountId }, cfg);
      await request(
        () =>
          rest.patch(Routes.channelMessage(params.channelId, params.messageId), {
            body: {
              ...(params.content !== undefined ? { content: params.content } : {}),
              embeds: params.embeds,
              components: params.components ?? [],
            },
          }),
        "approval-edit",
      );
    },
  };
}

function shouldDeliver(record: ApprovalRecord, resolved: ResolvedDiscordApprovals): boolean {
  if (!resolved.enabled || !resolved.targetKind || !resolved.targetId) return false;
  if (resolved.sources && !resolved.sources.has(record.source)) return false;
  const minIdx = RISK_ORDER.indexOf(resolved.minRisk);
  const recIdx = RISK_ORDER.indexOf(record.risk);
  if (recIdx < minIdx) return false;
  return true;
}

const reminderTimers = new Map<string, ReturnType<typeof setTimeout>>();
let unsubscribe: (() => void) | null = null;

function clearReminder(id: string): void {
  const t = reminderTimers.get(id);
  if (t) {
    clearTimeout(t);
    reminderTimers.delete(id);
  }
}

export async function handleDiscordApprovalEvent(
  event: ApprovalEvent,
  deps: {
    getConfig: () => InfinibotConfig;
    transportFactory: (accountId?: string) => ApprovalDiscordTransport;
    getWebUrl?: () => string | null;
  },
): Promise<void> {
  const cfg = deps.getConfig();
  const resolved = resolveDiscordApprovalsConfig(cfg);

  if (event.type === "requested") {
    const rec = event.record;
    if (rec.status !== "pending") return;
    if (!shouldDeliver(rec, resolved)) return;

    const attachment = loadSafeThumbnailAttachment(rec.sourceRef?.thumbnailPath);
    const embed = formatDiscordApprovalEmbed(rec, {
      attachmentName: attachment?.name ?? null,
    });
    const webUrl = deps.getWebUrl ? deps.getWebUrl() : getPublicBaseUrl(cfg);
    const components = buildDiscordApprovalComponents(rec, webUrl);
    const transport = deps.transportFactory(resolved.accountId);

    try {
      const sent = await transport.send({
        targetKind: resolved.targetKind!,
        targetId: resolved.targetId!,
        embeds: [embed],
        components,
        files: attachment ? [attachment] : undefined,
      });
      attachDiscordMessage(rec.id, {
        channelId: sent.channelId,
        messageId: sent.messageId,
      });

      if (resolved.reminderMs > 0 && rec.expiresAt - Date.now() > resolved.reminderMs) {
        clearReminder(rec.id);
        const timer = setTimeout(() => {
          reminderTimers.delete(rec.id);
          const current = getApprovalRequest(rec.id);
          if (!current || current.status !== "pending") return;
          void transport
            .send({
              targetKind: "channel",
              targetId: sent.channelId,
              content: `Reminder: approval **${current.title}** (\`${current.id}\`) is still waiting. It will never auto-approve.`,
              embeds: [formatDiscordApprovalEmbed(current)],
              components: buildDiscordApprovalComponents(current, webUrl),
            })
            .then((rem) => {
              attachDiscordMessage(current.id, {
                channelId: rem.channelId,
                messageId: rem.messageId,
              });
            })
            .catch((err) => {
              log.warn("discord approval reminder failed", {
                id: current.id,
                error: String(err),
              });
            });
        }, resolved.reminderMs);
        (timer as { unref?: () => void }).unref?.();
        reminderTimers.set(rec.id, timer);
      }
    } catch (err) {
      log.warn("discord approval send failed", { id: rec.id, error: String(err) });
    }
    return;
  }

  if (event.type === "resolved") {
    const rec = event.record;
    clearReminder(rec.id);
    if (!rec.discord?.length) return;
    const transport = deps.transportFactory(resolved.accountId);
    const embed = formatResolvedDiscordEmbed(rec);
    for (const msg of rec.discord) {
      try {
        await transport.edit({
          channelId: msg.channelId,
          messageId: msg.messageId,
          embeds: [embed],
          components: [],
        });
      } catch (err) {
        log.warn("discord approval edit failed", {
          id: rec.id,
          messageId: msg.messageId,
          error: String(err),
        });
      }
    }
  }
}

export function installDiscordApprovals(opts?: {
  getConfig?: () => InfinibotConfig;
  transport?: ApprovalDiscordTransport;
  getWebUrl?: () => string | null;
}): () => void {
  if (unsubscribe) return unsubscribe;
  const getConfig = opts?.getConfig ?? loadConfig;
  const transportFactory = (accountId?: string) =>
    opts?.transport ?? createDefaultDiscordApprovalTransport(getConfig, accountId);

  const off = onApprovalEvent((event) =>
    handleDiscordApprovalEvent(event, {
      getConfig,
      transportFactory,
      getWebUrl: opts?.getWebUrl,
    }),
  );
  unsubscribe = () => {
    off();
    for (const t of reminderTimers.values()) clearTimeout(t);
    reminderTimers.clear();
    unsubscribe = null;
  };
  return unsubscribe;
}

export function handleDiscordApprovalButtonDecision(params: {
  userId: string | undefined;
  username?: string | null;
  customId?: string;
  data?: ComponentData;
  cfg: InfinibotConfig;
}): {
  ok: boolean;
  ephemeral: boolean;
  message: string;
  record?: ApprovalRecord | null;
} {
  const parsed =
    parseDiscordApprovalCustomId(params.customId) ?? parseDiscordApprovalCustomId(params.data);
  if (!parsed) {
    return {
      ok: false,
      ephemeral: true,
      message: "This approval button is no longer valid.",
    };
  }

  const resolvedCfg = resolveDiscordApprovalsConfig(params.cfg);
  const actorId = normalizeSnowflake(params.userId);
  if (!actorId || resolvedCfg.operatorIds.size === 0 || !resolvedCfg.operatorIds.has(actorId)) {
    return {
      ok: false,
      ephemeral: true,
      message: "Only the configured operator can approve or deny this request.",
    };
  }

  const action: ApprovalAction = parsed.action;
  const res = resolveApprovalRequest(parsed.approvalId, {
    action,
    by: params.username?.trim() || `discord:${actorId}`,
    via: "discord",
    actor: { kind: "discord-component" },
  });

  if (!res.ok) {
    if (res.error === "already_resolved" && res.record) {
      return {
        ok: false,
        ephemeral: true,
        message: `Already ${res.record.status} by ${res.record.decidedBy ?? "system"}.`,
        record: res.record,
      };
    }
    return {
      ok: false,
      ephemeral: true,
      message: res.message || `Could not resolve approval (${res.error}).`,
      record: res.record,
    };
  }

  return {
    ok: true,
    ephemeral: false,
    message:
      action === "approve"
        ? `Approved **${res.record.title}**.`
        : `Denied **${res.record.title}**.`,
    record: res.record,
  };
}

export class UnifiedApprovalButton extends Button {
  label = "apv";
  customId = `${DISCORD_APPROVAL_KEY}:seed=1`;
  style = ButtonStyle.Primary;
  private getConfig: () => InfinibotConfig;

  constructor(opts: { getConfig?: () => InfinibotConfig } = {}) {
    super();
    this.getConfig = opts.getConfig ?? loadConfig;
  }

  async run(interaction: ButtonInteraction, data: ComponentData): Promise<void> {
    const raw = interaction.rawData as unknown as {
      member?: { user?: { id?: string; username?: string; global_name?: string | null } };
      user?: { id?: string; username?: string; global_name?: string | null };
      data?: { custom_id?: string };
    };
    const user = raw.member?.user ?? raw.user;
    const outcome = handleDiscordApprovalButtonDecision({
      userId: user?.id,
      username: user?.global_name || user?.username || null,
      customId: raw.data?.custom_id,
      data,
      cfg: this.getConfig(),
    });

    if (outcome.ok && outcome.record) {
      try {
        await interaction.update({
          embeds: [formatResolvedDiscordEmbed(outcome.record)] as never,
          components: [],
        });
        return;
      } catch {
        // Fall through to ephemeral follow-up if message was already updated.
      }
    }

    try {
      await interaction.reply({
        content: outcome.message,
        ephemeral: true,
      });
    } catch {
      // Interaction may have expired.
    }
  }
}

export function createUnifiedApprovalButton(opts?: { getConfig?: () => InfinibotConfig }): Button {
  return new UnifiedApprovalButton(opts);
}
