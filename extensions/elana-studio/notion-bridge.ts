/**
 * Safe Notion REST bridge for Elana Queue and Elana Characters.
 *
 * Enforces:
 *   - Append-only Notes (fetches existing Notes first and appends a dated line).
 *   - Agents cannot set Stage = "Posted" (Ica only).
 *   - Patreon-only rows cannot receive Drive / cloud links.
 *   - Token is read from InfiniBot's existing Notion config or NOTION_API_KEY
 *     and never returned or logged.
 */
import fs from "node:fs";
import path from "node:path";
import { appendNoteLine, assertSafeQueueUpdate, type QueueUpdatePatch } from "./guards.js";
import type { ElanaStudioConfig } from "./higgsfield.js";

const NOTION_API_URL = "https://api.notion.com/v1";
const NOTION_VERSION = "2022-06-28";

export function resolveNotionApiKey(stateDir: string): string | null {
  if (process.env.NOTION_API_KEY?.trim()) {
    return process.env.NOTION_API_KEY.trim();
  }
  const cfgPath = path.join(stateDir, "infinibot.json");
  if (!fs.existsSync(cfgPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as {
      notion?: { apiKey?: string };
    };
    const key = raw.notion?.apiKey?.trim();
    return key || null;
  } catch {
    return null;
  }
}

async function notionRequest(
  apiKey: string,
  endpoint: string,
  init: RequestInit = {},
): Promise<Record<string, unknown>> {
  const res = await fetch(`${NOTION_API_URL}${endpoint}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(
      `Notion API ${res.status}: ${typeof body.message === "string" ? body.message : JSON.stringify(body)}`,
    );
  }
  return body;
}

function readRichText(prop: Record<string, unknown> | undefined): string {
  const arr = (prop?.rich_text ?? prop?.title) as Array<{ plain_text?: string }> | undefined;
  if (!Array.isArray(arr)) return "";
  return arr.map((t) => t.plain_text ?? "").join("");
}

function readSelect(prop: Record<string, unknown> | undefined): string | null {
  const sel = (prop?.select ?? prop?.status) as { name?: string } | null | undefined;
  return typeof sel?.name === "string" ? sel.name : null;
}

function readNumber(prop: Record<string, unknown> | undefined): number | null {
  return typeof prop?.number === "number" ? prop.number : null;
}

function readUniqueId(prop: Record<string, unknown> | undefined): string {
  const uid = prop?.unique_id as { prefix?: string; number?: number } | undefined;
  if (!uid || typeof uid.number !== "number") return "";
  return uid.prefix ? `${uid.prefix}-${uid.number}` : String(uid.number);
}

export type QueueRowSummary = {
  pageId: string;
  elqId: string;
  item: string;
  stage: string | null;
  owner: string | null;
  branch: string | null;
  slot: string | null;
  plannedDate: string | null;
  creditsSpent: number | null;
  hold: boolean;
  holdReason: string;
  pickedTake: string;
  driveFolder: string | null;
  caption: string;
  motion: string;
  defects: string;
  notes: string;
};

function parseQueuePage(page: Record<string, unknown>): QueueRowSummary {
  const props = (page.properties ?? {}) as Record<string, Record<string, unknown>>;
  const dateObj = props["Planned date"]?.date as { start?: string } | null | undefined;
  return {
    pageId: String(page.id ?? ""),
    elqId: readUniqueId(props["ID"]),
    item: readRichText(props["Item"]),
    stage: readSelect(props["Stage"]),
    owner: readSelect(props["Owner"]),
    branch: readSelect(props["Branch"]),
    slot: readSelect(props["Slot"]),
    plannedDate: typeof dateObj?.start === "string" ? dateObj.start : null,
    creditsSpent: readNumber(props["Credits spent"]),
    hold: Boolean(props["Hold"]?.checkbox),
    holdReason: readRichText(props["Hold reason"]),
    pickedTake: readRichText(props["Picked take"]),
    driveFolder: typeof props["Drive folder"]?.url === "string" ? props["Drive folder"].url : null,
    caption: readRichText(props["Caption"]),
    motion: readRichText(props["Motion"]),
    defects: readRichText(props["Defects"]),
    notes: readRichText(props["Notes"]),
  };
}

export async function listQueueItems(
  cfg: ElanaStudioConfig,
  stateDir: string,
  opts?: { stage?: string; includePosted?: boolean; limit?: number },
): Promise<{ ok: boolean; items: QueueRowSummary[]; configured: boolean; error?: string }> {
  const apiKey = resolveNotionApiKey(stateDir);
  if (!apiKey) {
    return {
      ok: false,
      configured: false,
      items: [],
      error: "Notion API key not configured in ~/.infinibot/infinibot.json (notion.apiKey) or NOTION_API_KEY.",
    };
  }

  let body: Record<string, unknown>;
  try {
    body = await notionRequest(apiKey, `/databases/${cfg.notionQueueDbId}/query`, {
      method: "POST",
      body: JSON.stringify({
        page_size: Math.min(100, Math.max(1, opts?.limit ?? 50)),
        sorts: [{ property: "Planned date", direction: "ascending" }],
      }),
    });
  } catch (err) {
    return {
      ok: false,
      configured: true,
      items: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const results = (body.results ?? []) as Array<Record<string, unknown>>;
  let items = results.map(parseQueuePage).filter((row) => {
    // Public queue bridge strictly excludes Patreon-only rows.
    if ((row.branch ?? "").toLowerCase() === "patreon-only") return false;
    if (!opts?.includePosted && (row.stage ?? "").toLowerCase() === "posted") return false;
    if (opts?.stage && (row.stage ?? "").toLowerCase() !== opts.stage.trim().toLowerCase()) {
      return false;
    }
    return true;
  });

  if (opts?.limit && items.length > opts.limit) {
    items = items.slice(0, opts.limit);
  }
  return { ok: true, configured: true, items };
}

function toRichTextProp(text: string): Record<string, unknown> {
  // Notion rich_text blocks cap each text chunk at 2000 chars.
  const chunks: Array<{ text: { content: string } }> = [];
  for (let i = 0; i < text.length; i += 1900) {
    chunks.push({ text: { content: text.slice(i, i + 1900) } });
  }
  return { rich_text: chunks.length > 0 ? chunks : [] };
}

export async function updateQueueItemSafe(
  cfg: ElanaStudioConfig,
  stateDir: string,
  params: {
    pageId: string;
    actor: string;
    patch: QueueUpdatePatch;
  },
): Promise<{ ok: boolean; pageId: string; updatedFields: string[] }> {
  const apiKey = resolveNotionApiKey(stateDir);
  if (!apiKey) {
    throw new Error(
      "Notion API key not configured in ~/.infinibot/infinibot.json (notion.apiKey) or NOTION_API_KEY.",
    );
  }

  // Always fetch existing page first so Branch/Stage guards and append-only Notes are exact.
  const currentPage = await notionRequest(apiKey, `/pages/${params.pageId}`, { method: "GET" });
  const current = parseQueuePage(currentPage);

  assertSafeQueueUpdate(params.patch, { branch: current.branch, stage: current.stage });

  const properties: Record<string, unknown> = {};
  const updatedFields: string[] = [];
  const p = params.patch;

  if (p.stage !== undefined) {
    properties["Stage"] = { status: { name: p.stage } };
    updatedFields.push("Stage");
  }
  if (p.owner !== undefined) {
    properties["Owner"] = { select: { name: p.owner } };
    updatedFields.push("Owner");
  }
  if (p.caption !== undefined) {
    properties["Caption"] = toRichTextProp(p.caption);
    updatedFields.push("Caption");
  }
  if (p.motion !== undefined) {
    properties["Motion"] = toRichTextProp(p.motion);
    updatedFields.push("Motion");
  }
  if (p.defects !== undefined) {
    properties["Defects"] = toRichTextProp(p.defects);
    updatedFields.push("Defects");
  }
  if (p.pickedTake !== undefined) {
    properties["Picked take"] = toRichTextProp(p.pickedTake);
    updatedFields.push("Picked take");
  }
  if (p.driveFolder !== undefined) {
    properties["Drive folder"] = { url: p.driveFolder || null };
    updatedFields.push("Drive folder");
  }
  if (p.creditsSpent !== undefined) {
    properties["Credits spent"] = { number: p.creditsSpent };
    updatedFields.push("Credits spent");
  }
  if (p.hold !== undefined) {
    properties["Hold"] = { checkbox: p.hold };
    updatedFields.push("Hold");
  }
  if (p.holdReason !== undefined) {
    properties["Hold reason"] = toRichTextProp(p.holdReason);
    updatedFields.push("Hold reason");
  }
  if (p.noteAppend !== undefined && p.noteAppend.trim()) {
    const merged = appendNoteLine(current.notes, params.actor, p.noteAppend);
    properties["Notes"] = toRichTextProp(merged);
    updatedFields.push("Notes (appended)");
  }

  if (updatedFields.length === 0) {
    return { ok: true, pageId: params.pageId, updatedFields: [] };
  }

  await notionRequest(apiKey, `/pages/${params.pageId}`, {
    method: "PATCH",
    body: JSON.stringify({ properties }),
  });

  return { ok: true, pageId: params.pageId, updatedFields };
}

const DEFAULT_INBOX_DB_ID = "41ca81b7-058a-81b9-bd6e-f96b70c9209f";

export async function appendInboxAlert(
  cfg: ElanaStudioConfig,
  stateDir: string,
  params: { title: string; detail: string; elqId?: string },
): Promise<boolean> {
  const apiKey = resolveNotionApiKey(stateDir);
  if (!apiKey) return false;
  const inboxDbId = cfg.notionInboxDbId?.trim() || DEFAULT_INBOX_DB_ID;
  const heading = params.elqId ? `[${params.elqId}] ${params.title}` : params.title;
  try {
    await notionRequest(apiKey, "/pages", {
      method: "POST",
      body: JSON.stringify({
        parent: { database_id: inboxDbId },
        properties: {
          title: {
            title: [{ text: { content: heading.slice(0, 180) } }],
          },
        },
        children: [
          {
            object: "block",
            type: "paragraph",
            paragraph: {
              rich_text: [{ type: "text", text: { content: params.detail.slice(0, 1800) } }],
            },
          },
        ],
      }),
    });
    return true;
  } catch {
    return false;
  }
}

export async function updateQueueItemWithRetry(
  cfg: ElanaStudioConfig,
  stateDir: string,
  params: {
    pageId: string;
    actor: string;
    elqId?: string;
    patch: QueueUpdatePatch;
    retryDelayMs?: number;
  },
): Promise<{ ok: boolean; pageId: string; updatedFields: string[]; error?: string; inboxLogged?: boolean }> {
  try {
    return await updateQueueItemSafe(cfg, stateDir, params);
  } catch (firstErr) {
    const delay = params.retryDelayMs ?? 600;
    if (delay > 0) {
      await new Promise((r) => setTimeout(r, delay));
    }
    try {
      return await updateQueueItemSafe(cfg, stateDir, params);
    } catch (secondErr) {
      const errMsg = secondErr instanceof Error ? secondErr.message : String(secondErr ?? firstErr);
      const inboxLogged = await appendInboxAlert(cfg, stateDir, {
        elqId: params.elqId,
        title: "Queue sync failed after 1 retry",
        detail: `Actor: ${params.actor}\nPage: ${params.pageId}\nError: ${errMsg}`,
      });
      return {
        ok: false,
        pageId: params.pageId,
        updatedFields: [],
        error: errMsg,
        inboxLogged,
      };
    }
  }
}

export type CharacterRowSummary = {
  pageId: string;
  name: string;
  status: string | null;
  castRole: string | null;
  lora: string;
  seed: string;
  generationSettings: string;
  characterSheetPrompt: string;
  negativePrompt: string;
  outfit: string;
  heldObject: string;
  homeScene: string;
};

export async function listCharacters(
  cfg: ElanaStudioConfig,
  stateDir: string,
): Promise<{ ok: boolean; configured: boolean; characters: CharacterRowSummary[]; error?: string }> {
  const apiKey = resolveNotionApiKey(stateDir);
  if (!apiKey) {
    return {
      ok: false,
      configured: false,
      characters: [],
      error: "Notion API key not configured in ~/.infinibot/infinibot.json (notion.apiKey) or NOTION_API_KEY.",
    };
  }

  let body: Record<string, unknown>;
  try {
    body = await notionRequest(apiKey, `/databases/${cfg.notionCharactersDbId}/query`, {
      method: "POST",
      body: JSON.stringify({ page_size: 100 }),
    });
  } catch (err) {
    return {
      ok: false,
      configured: true,
      characters: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
  const results = (body.results ?? []) as Array<Record<string, unknown>>;
  const characters: CharacterRowSummary[] = results.map((page) => {
    const props = (page.properties ?? {}) as Record<string, Record<string, unknown>>;
    return {
      pageId: String(page.id ?? ""),
      name: readRichText(props["Name"]),
      status: readSelect(props["Status"]),
      castRole: readSelect(props["Cast role"]),
      lora: readRichText(props["LoRA"]),
      seed: readRichText(props["Seed"]),
      generationSettings: readRichText(props["Generation Settings"]),
      characterSheetPrompt: readRichText(props["Character Sheet Prompt"]),
      negativePrompt: readRichText(props["Negative Prompt"]),
      outfit: readRichText(props["Outfit"]),
      heldObject: readRichText(props["Held object"]),
      homeScene: readRichText(props["Home scene"]),
    };
  });

  return { ok: true, configured: true, characters };
}
