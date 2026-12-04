/**
 * Ica Studio plugin (manifest v2).
 *
 * Embeds the local Ica Studio web interface (default dev server at
 * http://127.0.0.1:7871) inside InfiniBot and provides read-only status
 * probes for both Ica Studio and Forge Neo (http://127.0.0.1:7860).
 * Never reads or stores credentials, and never writes to production folders.
 */
import { Type } from "@sinclair/typebox";
import type { GatewayRequestHandler, InfiniBotPluginApi } from "infinibot/plugin-sdk";

type IcaStudioConfig = {
  studioUrl: string;
  forgeUrl: string;
  timeoutMs: number;
};

type EndpointProbe = {
  ok: boolean;
  url: string;
  httpStatus?: number;
  error?: string;
};

type IcaStudioStatus = {
  ok: boolean;
  url: string;
  studio: EndpointProbe;
  forge: EndpointProbe;
  checkedAt: string;
};

function normalizeBaseUrl(value: unknown, fallback: string): string {
  const raw = typeof value === "string" && value.trim() ? value.trim() : fallback;
  return raw.replace(/\/+$/, "");
}

function readConfig(raw: Record<string, unknown> | undefined): IcaStudioConfig {
  const studioUrl = normalizeBaseUrl(raw?.studioUrl, "http://127.0.0.1:7871");
  const forgeUrl = normalizeBaseUrl(raw?.forgeUrl, "http://127.0.0.1:7860");
  const timeoutMs =
    typeof raw?.timeoutMs === "number" && Number.isFinite(raw.timeoutMs) && raw.timeoutMs >= 500
      ? raw.timeoutMs
      : 5000;
  return { studioUrl, forgeUrl, timeoutMs };
}

async function probeEndpoint(url: string, timeoutMs: number): Promise<EndpointProbe> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: "GET", signal: controller.signal });
    // Treat any HTTP response (including 401 when Forge has gradio auth) as reachable.
    const reachable = res.status > 0 && res.status < 500;
    return {
      ok: reachable,
      url,
      httpStatus: res.status,
      ...(reachable ? {} : { error: `HTTP ${res.status}` }),
    };
  } catch (err) {
    return {
      ok: false,
      url,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function checkStatus(cfg: IcaStudioConfig): Promise<IcaStudioStatus> {
  const [studio, forge] = await Promise.all([
    probeEndpoint(cfg.studioUrl, cfg.timeoutMs),
    probeEndpoint(cfg.forgeUrl, cfg.timeoutMs),
  ]);
  return {
    ok: studio.ok,
    url: cfg.studioUrl,
    studio,
    forge,
    checkedAt: new Date().toISOString(),
  };
}

export default function register(api: InfiniBotPluginApi): void {
  const getConfig = () => readConfig(api.pluginConfig);

  const statusHandler: GatewayRequestHandler = async ({ respond }) => {
    respond(true, await checkStatus(getConfig()));
  };
  api.registerGatewayMethod("ica-studio.status", statusHandler);

  api.registerTool(
    {
      label: "Ica Studio: status",
      name: "ica_studio_status",
      description:
        "Read-only health check for the local Ica Studio server and Forge Neo API. Never triggers generation or writes files.",
      parameters: Type.Object({}),
      execute: async () => {
        const status = await checkStatus(getConfig());
        return {
          content: [{ type: "text" as const, text: JSON.stringify(status, null, 2) }],
          details: { tool: "ica_studio_status" },
        };
      },
    },
    { optional: false },
  );
}
