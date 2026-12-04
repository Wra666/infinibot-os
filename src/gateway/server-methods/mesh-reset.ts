/**
 * mesh.reset — one-click cleanup for the Agent Mesh (/mesh).
 *
 * Clears completed/test run history, verification records & review threads,
 * pending approvals, today's work-activity log, stale claude-code:* test
 * sessions, and blocked InfiCode test rows in databases.db.
 *
 * Intentionally preserves:
 *   - Configured agents (infinibot.json)
 *   - Memory & identity files (MEMORY.md, SOUL.md, etc.)
 *   - Main user chat sessions & normal project/database rows
 *   - Any currently live/running subagents
 */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { resolveStateDir } from "../../config/paths.js";
import { clearSessionStoreCacheForTest } from "../../config/sessions/store.js";
import { clearExternalSessions } from "../../agents/external-session-registry.js";
import { clearFinishedSubagentRuns } from "../../agents/subagent-registry.js";
import { resetSubagentHistoryForTests } from "../../agents/subagent-history.js";
import { _resetApprovalRegistry } from "../../autonomy/approval-registry.js";
import { clearVerificationRecords } from "../../verification/store.js";
import { resetReviewThreadCacheForTests } from "../../verification/review-thread.js";
import { __resetKanbanReconcileForTests } from "../../verification/kanban-reconcile.js";
import { resetScreenshotIndexForTests } from "../../verification/screenshot-index.js";
import type { GatewayRequestHandlers } from "./types.js";

export const MESH_RESET_WRITE_METHODS = ["mesh.reset"] as const;

export interface MeshResetSummary {
  verificationRecords: number;
  reviewThreadDirs: number;
  approvals: number;
  subagentRuns: number;
  subagentHistoryFiles: number;
  claudeSessionsPruned: number;
  databaseTestRowsDeleted: number;
  workActivityCleared: boolean;
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, filePath);
}

function resetSubagentJsonFile(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  try {
    const cur = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    let next: unknown;
    if (Array.isArray(cur)) {
      next = [];
    } else if (cur && typeof cur === "object") {
      const obj = { ...(cur as Record<string, unknown>) };
      if (Array.isArray(obj.entries)) obj.entries = [];
      if (Array.isArray(obj.runs)) obj.runs = [];
      else if (obj.runs && typeof obj.runs === "object") obj.runs = {};
      if (Array.isArray(obj.reviews)) obj.reviews = [];
      else if (obj.reviews && typeof obj.reviews === "object") obj.reviews = {};
      if (obj.byRunId && typeof obj.byRunId === "object") obj.byRunId = {};
      next = obj;
    } else {
      next = [];
    }
    writeJsonAtomic(filePath, next);
    return true;
  } catch {
    return false;
  }
}

export function resetMeshState(opts?: { stateDir?: string }): MeshResetSummary {
  const stateDir = opts?.stateDir ?? resolveStateDir();
  const isDefaultStateDir = !opts?.stateDir;

  const summary: MeshResetSummary = {
    verificationRecords: 0,
    reviewThreadDirs: 0,
    approvals: 0,
    subagentRuns: 0,
    subagentHistoryFiles: 0,
    claudeSessionsPruned: 0,
    databaseTestRowsDeleted: 0,
    workActivityCleared: false,
  };

  // 1. Verification records, events, kanban-reconcile, and per-run review thread dirs
  if (isDefaultStateDir) {
    summary.verificationRecords = clearVerificationRecords();
    resetReviewThreadCacheForTests();
    __resetKanbanReconcileForTests();
    resetScreenshotIndexForTests();
  }
  const verDir = path.join(stateDir, "verification");
  if (fs.existsSync(verDir)) {
    for (const entry of fs.readdirSync(verDir, { withFileTypes: true })) {
      const full = path.join(verDir, entry.name);
      if (entry.isDirectory()) {
        fs.rmSync(full, { recursive: true, force: true });
        summary.reviewThreadDirs++;
      } else if (entry.name === "records.json" && !isDefaultStateDir) {
        try {
          const cur = JSON.parse(fs.readFileSync(full, "utf8")) as { records?: unknown[] | Record<string, unknown> };
          summary.verificationRecords = Array.isArray(cur.records)
            ? cur.records.length
            : cur.records && typeof cur.records === "object"
              ? Object.keys(cur.records).length
              : 0;
        } catch {
          /* ignore */
        }
        writeJsonAtomic(full, { version: 1, records: [] });
      } else if (entry.name === "events.jsonl" && !isDefaultStateDir) {
        fs.writeFileSync(full, "", "utf8");
      } else if (entry.name === "kanban-reconcile.json") {
        writeJsonAtomic(full, { version: 1, entries: {} });
      }
    }
  }

  // 2. Pending approvals (in-memory + disk)
  const approvalsDir = path.join(stateDir, "approvals");
  const approvalsPath = path.join(approvalsDir, "approvals.json");
  if (fs.existsSync(approvalsPath)) {
    try {
      const cur = JSON.parse(fs.readFileSync(approvalsPath, "utf8")) as { records?: unknown[] };
      summary.approvals = Array.isArray(cur.records) ? cur.records.length : 0;
    } catch {
      /* ignore */
    }
    writeJsonAtomic(approvalsPath, { version: 1, records: [] });
  }
  if (isDefaultStateDir) {
    _resetApprovalRegistry({ dir: approvalsDir, persist: true, keepListeners: true });
  }

  // 3. Subagent runs (finished), external sessions, & history/review files
  if (isDefaultStateDir) {
    summary.subagentRuns = clearFinishedSubagentRuns() + clearExternalSessions();
    resetSubagentHistoryForTests();
  }
  const subDir = path.join(stateDir, "subagents");
  for (const name of ["history.json", "reviews.json", "run-reviews.json"]) {
    if (resetSubagentJsonFile(path.join(subDir, name))) {
      summary.subagentHistoryFiles++;
    }
  }

  // 4. Prune spawned/test session entries (claude-code, subagent, terminal, gcmember, mcp)
  // while preserving core user chats (agent:main:main, discord, telegram, voicecall).
  const sessionsPath = path.join(stateDir, "agents", "main", "sessions", "sessions.json");
  if (fs.existsSync(sessionsPath)) {
    try {
      const store = JSON.parse(fs.readFileSync(sessionsPath, "utf8")) as Record<string, unknown>;
      let pruned = 0;
      for (const k of Object.keys(store)) {
        if (
          k.startsWith("claude-code:") ||
          k.includes(":claude-code:") ||
          k.includes(":subagent:") ||
          k.includes(":terminal-") ||
          k.includes(":gcmember-") ||
          k.includes(":mcp-")
        ) {
          delete store[k];
          pruned++;
        }
      }
      if (pruned > 0) {
        writeJsonAtomic(sessionsPath, store);
        summary.claudeSessionsPruned = pruned;
      }
    } catch {
      /* best effort */
    }
  }
  if (isDefaultStateDir) {
    clearSessionStoreCacheForTest();
  }

  // 5. Remove blocked InfiCode test rows from databases.db
  const dbPath = path.join(stateDir, "databases.db");
  if (fs.existsSync(dbPath)) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath);
      const hasTable = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='database_rows'")
        .get();
      if (hasTable) {
        const res = db.prepare("DELETE FROM database_rows WHERE title LIKE ?").run("InfiCode %");
        summary.databaseTestRowsDeleted = Number(res.changes ?? 0);
      }
    } catch {
      /* best effort */
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
    }
  }

  // 6. Clear today's work-activity JSONL log
  const workDir = path.join(stateDir, "work-activity");
  if (fs.existsSync(workDir)) {
    const today = new Date().toISOString().slice(0, 10);
    const todayLog = path.join(workDir, `${today}.jsonl`);
    if (fs.existsSync(todayLog)) {
      try {
        fs.writeFileSync(todayLog, "", "utf8");
        summary.workActivityCleared = true;
      } catch {
        /* best effort */
      }
    }
  }

  return summary;
}

export const meshResetHandlers: GatewayRequestHandlers = {
  "mesh.reset": async ({ respond, context }) => {
    try {
      const cleared = resetMeshState();
      try {
        context?.broadcast?.("mesh.reset", { ts: Date.now(), cleared });
      } catch {
        /* best effort */
      }
      respond(true, { ok: true, cleared });
    } catch (err) {
      respond(false, undefined, {
        code: "INTERNAL_ERROR",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  },
};
