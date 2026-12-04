/**
 * AgyCliBackend — wraps Google's Antigravity CLI (`agy`).
 *
 *   Install:       Windows: `irm https://antigravity.google/cli/install.ps1 | iex`
 *                  macOS/Linux: `curl -fsSL https://antigravity.google/cli/install.sh | bash`
 *   Binary:        agy            Version: agy --version
 *   Headless:      agy --input-format stream-json --output-format stream-json
 *                  (prompt written as NDJSON `{"event":"user","message":{"content":"..."}}` to stdin)
 *   Auto-approve:  --dangerously-skip-permissions (when approval policy allows)
 *   Model:         --model <model>
 *   Resume:        --resume <conversation-id>
 *   Auth:          Google AI Pro / Ultra or Antigravity desktop login (`agy`)
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnCli } from "../../process/win-spawn.js";
import {
  buildClaudeCoderPreamble,
  isSkillSystemEnabled,
  isSubstantialRun,
  triggerPostMortem,
  triggerReflection,
} from "../claude-code/skill-system.js";
import { cleanupMCPConfig, generateMCPConfig } from "../claude-code/mcp-bridge.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { checkCliInstalled, enrichedPath, osInstallHint, resolveBin } from "./bin-detect.js";
import { allowCoderBypassFlag } from "./approval-policy.js";
import { CappedOutput } from "./capped-output.js";
import type { CLIAgentConfig } from "../types/agent-types.js";
import type { BackgroundSession, LaunchOptions, SessionInfo } from "../claude-code/launcher.js";
import type {
  BackendInstallStatus,
  CoderBackend,
  CoderBackendCapabilities,
  McpServerEntry,
} from "./types.js";

const log = createSubsystemLogger("agy-backend");

const AGY_STDIO: ["pipe", "pipe", "pipe"] = ["pipe", "pipe", "pipe"];

export const AGY_MODELS: string[] = [
  "gemini-4-neon-medium",
  "gemini-4-neon-high",
  "gemini-4-hydrogen-medium",
  "gemini-4-carbon-medium",
];

function agyMcpConfigPath(): string {
  return join(homedir(), ".gemini", "antigravity", "mcp_config.json");
}

function repoRoot(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    return resolve(here, "..", "..", "..");
  } catch {
    return process.cwd();
  }
}

function readAgyMcpConfig(): { mcpServers: Record<string, Record<string, unknown>> } {
  const p = agyMcpConfigPath();
  if (!existsSync(p)) return { mcpServers: {} };
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8")) as {
      mcpServers?: Record<string, Record<string, unknown>>;
    };
    return { mcpServers: parsed?.mcpServers && typeof parsed.mcpServers === "object" ? parsed.mcpServers : {} };
  } catch {
    return { mcpServers: {} };
  }
}

function writeAgyMcpConfig(doc: { mcpServers: Record<string, Record<string, unknown>> }): void {
  const p = agyMcpConfigPath();
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
}

export function buildAgyArgs(config: CLIAgentConfig, options: LaunchOptions): string[] {
  const args: string[] = [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--disable-slash-commands",
  ];
  if (allowCoderBypassFlag(config.autoApprove)) {
    args.push("--dangerously-skip-permissions");
  }
  const model = options.model;
  if (model && model !== "default") {
    args.push("--model", model);
  }
  if (options.resumeSessionId) {
    args.push("--resume", options.resumeSessionId);
  }
  if (config.cliArgs && config.cliArgs.length > 0) {
    args.push(...config.cliArgs);
  }
  return args;
}

export function parseAgyOutput(stdout: string): {
  text: string;
  sessionId?: string;
  error?: string;
  json?: Record<string, unknown>;
} {
  let text = "";
  let sessionId: string | undefined;
  let error: string | undefined;
  let resultObj: Record<string, unknown> | undefined;

  for (const line of stdout.split("\n")) {
    const l = line.trim();
    if (!l || l[0] !== "{") continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(l) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof ev.conversation_id === "string") sessionId = ev.conversation_id;
    if (ev.event === "step_update" && ev.step_update && typeof ev.step_update === "object") {
      const su = ev.step_update as Record<string, unknown>;
      if (typeof su.conversation_id === "string") sessionId = su.conversation_id;
      if (su.step_type === "agent_response" && typeof su.text_delta === "string") {
        text += su.text_delta;
      }
    } else if (ev.event === "result" && ev.result && typeof ev.result === "object") {
      const res = ev.result as Record<string, unknown>;
      resultObj = res;
      if (typeof res.conversation_id === "string") sessionId = res.conversation_id;
      if (typeof res.status === "string" && res.status !== "SUCCESS") {
        error = typeof res.error === "string" ? res.error : `Antigravity CLI failed (${res.status})`;
      }
      if (!text.trim() && typeof res.response === "string") {
        text = res.response;
      }
    }
  }
  if (!text && !resultObj && stdout.trim() && !stdout.trim().startsWith("{")) {
    text = stdout.trim();
  }
  return { text: text || error || "", sessionId, error, json: resultObj };
}

export class AgyCliBackend implements CoderBackend {
  readonly id = "agy" as const;

  async spawn(
    config: CLIAgentConfig,
    task: string,
    workdir: string,
    options: LaunchOptions = {},
  ): Promise<SessionInfo> {
    const bg = this.spawnBackground(config, task, workdir, { ...options, durableRunId: undefined });
    return bg.finalPromise;
  }

  spawnBackground(
    config: CLIAgentConfig,
    task: string,
    workdir: string,
    options: LaunchOptions = {},
  ): BackgroundSession {
    const runId = options.runId ?? randomUUID();
    const startedAt = Date.now();
    const { effectiveTask, launchOptions } = this.prepareTask(task, workdir, options);
    const mcpSync = generateMCPConfig(config);
    const command = resolveBin("agy") ?? "agy";
    const args = buildAgyArgs(config, launchOptions);
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: enrichedPath() };
    if (config.env) for (const [k, v] of Object.entries(config.env)) env[k] = v;
    if (launchOptions.env) for (const [k, v] of Object.entries(launchOptions.env)) env[k] = v;
    const timeoutMs = config.timeoutMinutes * 60_000;

    const stdoutSubs = new Set<(chunk: string) => void>();
    const stderrSubs = new Set<(chunk: string) => void>();
    const child = spawnCli(command, args, { stdio: AGY_STDIO, cwd: workdir, env });

    const payload = `${JSON.stringify({ event: "user", message: { content: effectiveTask } })}\n`;
    try {
      child.stdin?.write(payload);
      child.stdin?.end();
    } catch {
      /* handled by close/error */
    }

    const stdoutBuf = new CappedOutput();
    const stderrBuf = new CappedOutput(16 * 1024, 1024 * 1024);

    child.stdout?.on("data", (d: Buffer) => {
      const chunk = d.toString();
      stdoutBuf.push(chunk);
      for (const fn of stdoutSubs) {
        try {
          fn(chunk);
        } catch {
          /* ignore */
        }
      }
    });
    child.stderr?.on("data", (d: Buffer) => {
      const chunk = d.toString();
      stderrBuf.push(chunk);
      for (const fn of stderrSubs) {
        try {
          fn(chunk);
        } catch {
          /* ignore */
        }
      }
    });

    const timer = setTimeout(() => {
      try {
        if (!child.killed) child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, timeoutMs);

    const finalPromise = new Promise<SessionInfo>((resolvePromise, reject) => {
      let settled = false;
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupMCPConfig(config.id);
        reject(err);
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupMCPConfig(config.id);
        const stdout = stdoutBuf.toString();
        const stderr = stderrBuf.toString();
        const parsed = parseAgyOutput(stdout);
        const durationMs = Date.now() - startedAt;
        const info: SessionInfo = {
          runId,
          agentId: config.id,
          output: parsed.text,
          json: parsed.json,
          sessionId: parsed.sessionId,
          exitCode: code,
          killed: child.killed,
          mcpServers: mcpSync.serverNames,
          durationMs,
        };
        if (isSkillSystemEnabled()) {
          if (code !== 0) {
            triggerPostMortem({
              info,
              task,
              workdir,
              stdoutTail: stdout.split("\n").slice(-200).join("\n"),
              stderrTail: stderr.slice(-2000),
            });
          } else if (isSubstantialRun(task, durationMs)) {
            triggerReflection({ info, task, workdir, output: parsed.text });
          }
        }
        resolvePromise(info);
      });
    });
    finalPromise.catch(() => {});

    return {
      runId,
      agentId: config.id,
      mcpServers: mcpSync.serverNames,
      startedAt,
      pid: child.pid,
      finalPromise,
      onStdout: (fn) => {
        stdoutSubs.add(fn);
        return () => stdoutSubs.delete(fn);
      },
      onStderr: (fn) => {
        stderrSubs.add(fn);
        return () => stderrSubs.delete(fn);
      },
      kill: (signal) => {
        try {
          return child.kill(signal);
        } catch {
          return false;
        }
      },
    };
  }

  private prepareTask(
    task: string,
    workdir: string,
    options: LaunchOptions,
  ): { effectiveTask: string; launchOptions: LaunchOptions } {
    let prefix = "";
    if (isSkillSystemEnabled()) prefix = buildClaudeCoderPreamble(workdir, { task }).preamble;
    if (options.systemPrompt) {
      prefix = prefix ? `${prefix}\n\n${options.systemPrompt}` : options.systemPrompt;
    }
    if (!prefix) return { effectiveTask: task, launchOptions: options };
    return {
      effectiveTask: `${prefix}\n\n---\n\n${task}`,
      launchOptions: { ...options, systemPrompt: undefined },
    };
  }

  async installMcp(serverName: string, entry: McpServerEntry): Promise<void> {
    const doc = readAgyMcpConfig();
    doc.mcpServers[serverName] = {
      ...(entry.command ? { command: entry.command } : {}),
      ...(entry.args ? { args: entry.args } : {}),
      ...(entry.env ? { env: entry.env } : {}),
      ...(entry.url ? { serverUrl: entry.url } : {}),
    };
    writeAgyMcpConfig(doc);
  }

  async uninstallMcp(serverName: string): Promise<void> {
    const doc = readAgyMcpConfig();
    delete doc.mcpServers[serverName];
    writeAgyMcpConfig(doc);
  }

  async listInstalledMcps(): Promise<string[]> {
    return Object.keys(readAgyMcpConfig().mcpServers);
  }

  getCapabilities(): CoderBackendCapabilities {
    return {
      id: "agy",
      displayName: "Antigravity CLI",
      supportsStreamJson: true,
      supportsMcpConfig: true,
      supportsSessionResume: true,
      supportsParallelSessions: true,
      modelFormat: "name",
    };
  }

  async checkInstalled(): Promise<BackendInstallStatus> {
    return checkCliInstalled(
      "agy",
      osInstallHint({
        win: "irm https://antigravity.google/cli/install.ps1 | iex",
        unix: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
      }),
    );
  }
}

export function registerInfinibotInAgy(opts: {
  gatewayUrl: string;
  gatewayToken?: string;
  gatewayPassword?: string;
  defaultSessionKey?: string;
  force?: boolean;
}): { path: string; changed: boolean } {
  const path = agyMcpConfigPath();
  const doc = readAgyMcpConfig();
  const env: Record<string, string> = { MOLTBOT_GATEWAY_URL: opts.gatewayUrl };
  if (opts.gatewayToken) env.MOLTBOT_GATEWAY_TOKEN = opts.gatewayToken;
  if (opts.gatewayPassword) env.MOLTBOT_GATEWAY_PASSWORD = opts.gatewayPassword;
  if (opts.defaultSessionKey) env.MOLTBOT_DEFAULT_SESSION_KEY = opts.defaultSessionKey;
  const nextEntry = {
    command: process.execPath,
    args: [join(repoRoot(), "dist", "cli", "mcp-stdio.js")],
    env,
  };
  if (!opts.force && JSON.stringify(doc.mcpServers.infinibot) === JSON.stringify(nextEntry)) {
    return { path, changed: false };
  }
  doc.mcpServers.infinibot = nextEntry;
  writeAgyMcpConfig(doc);
  log.info(`Registered InfiniBot MCP in ${path}`);
  return { path, changed: true };
}

export function isInfinibotRegisteredInAgy(): { path: string; registered: boolean } {
  return {
    path: agyMcpConfigPath(),
    registered: Boolean(readAgyMcpConfig().mcpServers.infinibot),
  };
}
