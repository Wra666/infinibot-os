import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { resetMeshState } from "./mesh-reset.js";

const tempDirs: string[] = [];

function makeTempStateDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "infinibot-mesh-reset-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe("resetMeshState", () => {
  it("clears verification records, review threads, approvals, subagent history, claude-code sessions, and InfiCode DB rows while preserving user data", () => {
    const dir = makeTempStateDir();

    // 1. Verification records + review thread directory
    const verDir = path.join(dir, "verification");
    fs.mkdirSync(path.join(verDir, "run-123"), { recursive: true });
    fs.writeFileSync(
      path.join(verDir, "records.json"),
      JSON.stringify({ version: 1, records: [{ runId: "run-123", state: "needs_owner" }] }),
      "utf8",
    );
    fs.writeFileSync(path.join(verDir, "events.jsonl"), '{"seq":1}\n', "utf8");
    fs.writeFileSync(
      path.join(verDir, "kanban-reconcile.json"),
      JSON.stringify({ version: 1, entries: { "run-123": true } }),
      "utf8",
    );
    fs.writeFileSync(path.join(verDir, "run-123", "review-thread.jsonl"), '{"msg":"hi"}\n', "utf8");

    // 2. Approvals
    fs.mkdirSync(path.join(dir, "approvals"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "approvals", "approvals.json"),
      JSON.stringify({ version: 1, records: [{ id: "ap-1", status: "pending" }] }),
      "utf8",
    );

    // 3. Subagent history
    fs.mkdirSync(path.join(dir, "subagents"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "subagents", "history.json"),
      JSON.stringify({ version: 1, entries: [{ runId: "run-123", label: "InfiCode opus" }] }),
      "utf8",
    );

    // 4. Sessions (mix of main + claude-code)
    const sessionsPath = path.join(dir, "agents", "main", "sessions", "sessions.json");
    fs.mkdirSync(path.dirname(sessionsPath), { recursive: true });
    fs.writeFileSync(
      sessionsPath,
      JSON.stringify({
        "agent:main:main": { label: "Main Chat" },
        "agent:main:discord:channel:123": { label: "Discord" },
        "claude-code:abc": { label: "InfiCode test" },
        "agent:main:claude-code:def": { label: "Nested test" },
        "agent:opus:subagent:111": { label: "InfiCode opus" },
        "agent:main:terminal-inficode-coder-local": { label: "Terminal test" },
        "agent:main:mcp-wra-123": { label: "MCP session" },
      }),
      "utf8",
    );

    // 5. databases.db with InfiCode test rows + real user row
    const dbPath = path.join(dir, "databases.db");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE database_rows (id TEXT PRIMARY KEY, title TEXT)");
    db.prepare("INSERT INTO database_rows (id, title) VALUES (?, ?)").run("r1", "InfiCode opus");
    db.prepare("INSERT INTO database_rows (id, title) VALUES (?, ?)").run("r2", "Elana Launch Plan");
    db.close();

    // 6. Today's work-activity
    const today = new Date().toISOString().slice(0, 10);
    const waDir = path.join(dir, "work-activity");
    fs.mkdirSync(waDir, { recursive: true });
    fs.writeFileSync(path.join(waDir, `${today}.jsonl`), '{"event":"test"}\n', "utf8");

    const summary = resetMeshState({ stateDir: dir });

    expect(summary.verificationRecords).toBe(1);
    expect(summary.reviewThreadDirs).toBe(1);
    expect(summary.approvals).toBe(1);
    expect(summary.subagentHistoryFiles).toBe(1);
    expect(summary.claudeSessionsPruned).toBe(5);
    expect(summary.databaseTestRowsDeleted).toBe(1);
    expect(summary.workActivityCleared).toBe(true);

    // Verify files on disk
    expect(fs.existsSync(path.join(verDir, "run-123"))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(verDir, "records.json"), "utf8")).records).toEqual([]);
    expect(fs.readFileSync(path.join(verDir, "events.jsonl"), "utf8")).toBe("");
    expect(JSON.parse(fs.readFileSync(path.join(dir, "approvals", "approvals.json"), "utf8")).records).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "subagents", "history.json"), "utf8")).entries).toEqual([]);

    // Main session preserved, claude-code sessions removed
    const remainingSessions = JSON.parse(fs.readFileSync(sessionsPath, "utf8")) as Record<string, unknown>;
    expect(Object.keys(remainingSessions)).toEqual(["agent:main:main", "agent:main:discord:channel:123"]);

    // Real DB row preserved, InfiCode row deleted
    const db2 = new DatabaseSync(dbPath);
    const remainingRows = db2.prepare("SELECT id, title FROM database_rows").all() as Array<{ id: string; title: string }>;
    db2.close();
    expect(remainingRows).toEqual([{ id: "r2", title: "Elana Launch Plan" }]);
  });
});
