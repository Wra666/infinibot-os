/**
 * Hard safety guards for Elana Studio bridges.
 *
 * Code-enforces Ica's non-negotiable boundaries:
 *   1. Strict local-only NSFW / Patreon isolation (_patreon-nsfw hard-denied).
 *   2. Seedance 2.5 5-section Prompt Vault validation (zero freeze words, no
 *      repeated breath cues with generate_audio=true, no filter words).
 *   3. Single-use ApprovalRegistry verification before any Higgsfield spend.
 *   4. Append-only Notes and zero autonomous Stage = Posted writes.
 */
import fs from "node:fs";
import path from "node:path";

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const VIDEO_EXTS = new Set([".mp4", ".mov", ".webm", ".mkv"]);

const FORBIDDEN_PATH_SEGMENTS = ["_patreon-nsfw", "patreon-nsfw", "_archive"];

const REQUIRED_PROMPT_SECTIONS = [
  "SCENE + SUBJECT:",
  "SHOT BEATS:",
  "CAMERA:",
  "PALETTE, LIGHT, AUDIO:",
  "LOCK:",
];

const BANNED_FREEZE_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "stays still", regex: /\bstays?\s+still\b/i },
  { label: "stays steady", regex: /\bstays?\s+steady\b/i },
  { label: "rests still", regex: /\brests?\s+still\b/i },
  { label: "stay planted", regex: /\bstays?\s+planted\b/i },
  { label: "holds the pose", regex: /\bholds?\s+(?:the\s+)?(?:new\s+)?pose\b/i },
  { label: "holds at full glow", regex: /\bholds?\s+at\s+full\s+glow\b/i },
  { label: "unmoving", regex: /\bunmoving\b/i },
  { label: "full loop", regex: /\bfull\s+loop\b/i },
  { label: "face-to-toes", regex: /\bface-to-toes\b/i },
  { label: "legs and feet", regex: /\blegs\s+and\s+feet\b/i },
];

const BANNED_FILTER_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "seductive (NSFW filter risk)", regex: /\bseductive\b/i },
  { label: "playing card / casino term", regex: /\b(?:playing\s+cards?|deck\s+of\s+cards?|card\s+dealer|casino)\b/i },
];

export type PromptValidationResult = {
  ok: boolean;
  errors: string[];
  warnings: string[];
};

function normalizeForCompare(p: string): string {
  return path.resolve(p).replace(/\//g, "\\").toLowerCase();
}

export function isUnderRoot(targetPath: string, rootPath: string): boolean {
  const normTarget = normalizeForCompare(targetPath);
  const normRoot = normalizeForCompare(rootPath).replace(/\\+$/, "");
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}\\`);
}

export function assertPublicMediaPath(
  filePath: string,
  kind: "image" | "video",
  allowedRoots: string[],
  options?: { checkExists?: boolean },
): string {
  const raw = (filePath || "").trim();
  if (!raw) {
    throw new Error("Media path is required.");
  }
  const resolved = path.resolve(raw);
  const lowered = normalizeForCompare(resolved);

  for (const seg of FORBIDDEN_PATH_SEGMENTS) {
    if (lowered.includes(`\\${seg}\\`) || lowered.endsWith(`\\${seg}`)) {
      throw new Error(
        `NSFW/protected path blocked: "${seg}" files must stay strictly local and can never enter public cloud bridges.`,
      );
    }
  }

  const ext = path.extname(resolved).toLowerCase();
  const validExts = kind === "image" ? IMAGE_EXTS : VIDEO_EXTS;
  if (!validExts.has(ext)) {
    throw new Error(`Invalid ${kind} file extension "${ext || "(none)"}" for ${resolved}.`);
  }

  const roots = allowedRoots.filter((r) => r && r.trim().length > 0);
  if (roots.length > 0 && !roots.some((root) => isUnderRoot(resolved, root))) {
    throw new Error(
      `Path "${resolved}" is outside allowed public roots (${roots.join(", ")}).`,
    );
  }

  if (options?.checkExists !== false && !fs.existsSync(resolved)) {
    throw new Error(`Public ${kind} file not found on disk: ${resolved}`);
  }

  return resolved;
}

export function extractSection(prompt: string, header: string): string {
  const idx = prompt.indexOf(header);
  if (idx < 0) return "";
  const after = prompt.slice(idx + header.length);
  let end = after.length;
  for (const other of REQUIRED_PROMPT_SECTIONS) {
    if (other === header) continue;
    const nextIdx = after.indexOf(other);
    if (nextIdx >= 0 && nextIdx < end) end = nextIdx;
  }
  return after.slice(0, end).trim();
}

export function validateSeedancePrompt(prompt: string): PromptValidationResult {
  const text = (prompt || "").trim();
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!text) {
    return { ok: false, errors: ["Prompt is empty."], warnings };
  }

  for (const section of REQUIRED_PROMPT_SECTIONS) {
    if (!text.includes(section)) {
      errors.push(`Missing required Prompt Vault section "${section}".`);
    }
  }

  const shotBeats = extractSection(text, "SHOT BEATS:");
  if (shotBeats) {
    for (const rule of BANNED_FREEZE_PATTERNS) {
      if (rule.regex.test(shotBeats)) {
        errors.push(`SHOT BEATS contains banned freeze/off-screen phrase: "${rule.label}".`);
      }
    }
    if (!/0\.0\s*[-–]\s*0\.5\s*s/i.test(shotBeats)) {
      warnings.push("SHOT BEATS does not explicitly open with a 0.0-0.5 s immediate motion beat.");
    }
  }

  // With generate_audio: true locked on, repeated breath cues cause gasping SFX.
  const breathMatches = text.match(/\bbreath(?:s|ing|e|ed)?\b/gi) ?? [];
  // Allow at most 1 mention (e.g., "handheld breathing drift" in CAMERA).
  if (breathMatches.length > 1) {
    errors.push(
      `Prompt mentions "breath/breathing" ${breathMatches.length} times (max 1 allowed with generate_audio=true to prevent gasping SFX).`,
    );
  }

  for (const rule of BANNED_FILTER_PATTERNS) {
    if (rule.regex.test(text)) {
      errors.push(`Prompt contains filter-blocked phrase: "${rule.label}".`);
    }
  }

  const lockSection = extractSection(text, "LOCK:");
  if (lockSection && !/keep the exact art style of the image/i.test(lockSection)) {
    errors.push('LOCK section must include "Keep the exact art style of the image".');
  }
  if (lockSection && !/no text,\s*no watermark,\s*no film grain/i.test(lockSection)) {
    errors.push('LOCK section must include "No text, no watermark, no film grain".');
  }

  return { ok: errors.length === 0, errors, warnings };
}

export function appendNoteLine(
  existingNotes: string | null | undefined,
  actor: string,
  message: string,
  dateLabel?: string,
): string {
  const cleanMsg = message.trim();
  if (!cleanMsg) {
    throw new Error("Cannot append an empty note line.");
  }
  const stamp =
    dateLabel ||
    new Intl.DateTimeFormat("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZone: "Europe/Oslo",
    }).format(new Date()) + " Oslo";
  const line = `${stamp} (${actor.trim()}): ${cleanMsg}`;
  const base = (existingNotes ?? "").trimEnd();
  return base ? `${base}\n${line}` : line;
}

export type QueueUpdatePatch = {
  stage?: string;
  owner?: string;
  caption?: string;
  motion?: string;
  defects?: string;
  pickedTake?: string;
  driveFolder?: string;
  creditsSpent?: number;
  hold?: boolean;
  holdReason?: string;
  noteAppend?: string;
};

export function assertSafeQueueUpdate(
  patch: QueueUpdatePatch,
  currentRow: { branch?: string | null; stage?: string | null },
): void {
  if (patch.stage && patch.stage.trim().toLowerCase() === "posted") {
    throw new Error(
      'Agents are forbidden from setting Stage = "Posted". Only Ica publishes and marks items Posted.',
    );
  }
  const isPatreon = (currentRow.branch ?? "").trim().toLowerCase() === "patreon-only";
  if (isPatreon && patch.driveFolder && patch.driveFolder.trim().length > 0) {
    throw new Error(
      "Patreon-only items cannot carry Google Drive or cloud file links.",
    );
  }
}

export type ApprovalCheckResult = {
  id: string;
  title: string;
  decidedBy: string | null;
  decidedVia: string | null;
  decidedAt: number | null;
};

export function verifyApprovedId(params: {
  stateDir: string;
  approvalId: string;
  consumedApprovalIds: Set<string>;
}): ApprovalCheckResult {
  const id = (params.approvalId || "").trim();
  if (!id) {
    throw new Error(
      "Missing approvalId. Request Ica's explicit approval via request_approval before spending credits.",
    );
  }
  if (params.consumedApprovalIds.has(id)) {
    throw new Error(
      `Approval ID "${id}" was already used for a prior paid job. Request a fresh approval from Ica.`,
    );
  }

  const approvalsFile = path.join(params.stateDir, "approvals", "approvals.json");
  if (!fs.existsSync(approvalsFile)) {
    throw new Error(
      `Approval registry not found at ${approvalsFile}. Cannot verify approvalId "${id}".`,
    );
  }

  const raw = JSON.parse(fs.readFileSync(approvalsFile, "utf8")) as
    | { records?: Record<string, unknown>; approvals?: Array<Record<string, unknown>> }
    | Array<Record<string, unknown>>;

  let rec: Record<string, unknown> | undefined;
  if (Array.isArray(raw)) {
    rec = raw.find((r) => String(r?.id ?? "") === id);
  } else if (raw && typeof raw === "object") {
    if (Array.isArray(raw.records)) {
      rec = (raw.records as Array<Record<string, unknown>>).find((r) => String(r?.id ?? "") === id);
    } else if (Array.isArray(raw.approvals)) {
      rec = raw.approvals.find((r) => String(r?.id ?? "") === id);
    } else if (raw.records && typeof raw.records === "object") {
      rec = (raw.records as Record<string, unknown>)[id] as Record<string, unknown> | undefined;
    } else {
      const candidate = (raw as Record<string, unknown>)[id];
      if (candidate && typeof candidate === "object") {
        rec = candidate as Record<string, unknown>;
      }
    }
  }

  if (!rec) {
    throw new Error(`Approval ID "${id}" not found in InfiniBot ApprovalRegistry.`);
  }
  const status = String(rec.status ?? "").toLowerCase();
  if (status !== "approved") {
    throw new Error(
      `Approval ID "${id}" is "${status || "unknown"}" (must be "approved" by Ica before spending credits).`,
    );
  }

  return {
    id,
    title: String(rec.title ?? ""),
    decidedBy: typeof rec.decidedBy === "string" ? rec.decidedBy : null,
    decidedVia: typeof rec.decidedVia === "string" ? rec.decidedVia : null,
    decidedAt: typeof rec.decidedAt === "number" ? rec.decidedAt : null,
  };
}
