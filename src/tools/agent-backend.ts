/**
 * Generic Agent API backend client for the NAS MCP server.
 *
 * Every one of the user's sites (IndieCrowdfund, ImpositionPDF, ComicBistro,
 * LetterMyComic, …) exposes the SAME authenticated HTTPS Agent API:
 *   GET  {base}/api/agent/v1            identity + scopes
 *   GET  {base}/api/agent/v1/tools      catalog (draft-07 JSON Schema per tool)
 *   POST {base}/api/agent/v1/tools/{n}  run a tool (body = args)
 *
 * This module is the one client that speaks it. Construct an `AgentBackend` with
 * a descriptor (prefix, label, url, key/secret) and it:
 *   • converts each tool's JSON Schema to the Zod shape McpServer.registerTool
 *     wants,
 *   • registers every catalogued tool under `<prefix><name>` so families sort
 *     together and never collide,
 *   • refreshes the tool set from the live catalog on init (and keeps a bundled
 *     fallback if one is supplied, so tools exist on the very first request),
 *   • dispatches calls and maps responses to MCP content (errors → isError text
 *     the model can read and self-correct on).
 *
 * The write guard (`confirm`) is always registered as an OPTIONAL boolean and
 * never injected: each backend enforces it server-side and returns a readable
 * `confirmation_required` error, which we surface verbatim.
 */

import { z, type ZodTypeAny, type ZodRawShape } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { log, logToolCall } from "../logger.js";
import { textContent } from "../format.js";

const MUTATING_NOTE =
  "\n\nTHIS CHANGES DATA. Ask the user to approve the exact change first, then call with confirm: true.";
const CATALOG_PATH = "/api/agent/v1/tools";
const IDENTITY_PATH = "/api/agent/v1";
const TOOL_PATH = "/api/agent/v1/tools/";

/** A tool as advertised by a backend's catalog (draft-07 subset). */
export interface AgentCatalogEntry {
  name: string;
  description: string;
  scope?: string;
  mutating?: boolean;
  inputSchema?: Record<string, unknown>;
}

/** Everything needed to connect one backend. */
export interface AgentBackendDef {
  /** Stable id for logs, e.g. "imppdf". */
  id: string;
  /** Tool-name prefix, e.g. "imppdf_" (must end with "_"). */
  prefix: string;
  /** Human label used in error/log text, e.g. "ImpositionPDF". */
  label: string;
  /** Base URL, no trailing slash. */
  url: string;
  apiKey: string;
  apiSecret: string;
  /** Tool base-names that may run for minutes server-side (300s client timeout). */
  longTools?: Set<string>;
  /** Optional catalog to seed synchronously before the first live refresh. */
  fallbackCatalog?: AgentCatalogEntry[];
}

interface PreparedTool {
  toolName: string; // <prefix><name>
  baseName: string; // <name> (what the API expects)
  description: string;
  shape: ZodRawShape;
  timeoutMs: number;
}

// ─── JSON Schema (draft-07 subset) → Zod ──────────────────────────────────────

function nodeToZod(node: Record<string, unknown>): ZodTypeAny {
  const type = typeof node.type === "string" ? node.type : undefined;
  const enumVals = Array.isArray(node.enum) ? (node.enum as unknown[]) : undefined;
  let zt: ZodTypeAny;

  if (node.const !== undefined) {
    zt = z.literal(node.const as string | number | boolean);
  } else if (type === "string" && enumVals && enumVals.length > 0) {
    zt = z.enum(enumVals as [string, ...string[]]);
  } else if (type === "string") {
    let s = z.string();
    if (typeof node.minLength === "number") s = s.min(node.minLength);
    if (typeof node.maxLength === "number") s = s.max(node.maxLength);
    zt = s;
  } else if (type === "integer" || type === "number") {
    let n = z.number();
    if (type === "integer") n = n.int();
    if (typeof node.minimum === "number") n = n.min(node.minimum);
    if (typeof node.maximum === "number") n = n.max(node.maximum);
    if (typeof node.exclusiveMinimum === "number") n = n.gt(node.exclusiveMinimum);
    zt = n;
  } else if (type === "boolean") {
    zt = z.boolean();
  } else if (type === "array") {
    const items = (node.items && typeof node.items === "object" ? node.items : {}) as Record<string, unknown>;
    let arr = z.array(nodeToZod(items));
    if (typeof node.minItems === "number") arr = arr.min(node.minItems);
    if (typeof node.maxItems === "number") arr = arr.max(node.maxItems);
    zt = arr;
  } else if (type === "object") {
    const props = node.properties as Record<string, unknown> | undefined;
    zt = props && Object.keys(props).length > 0 ? z.object(objectShape(node)) : z.record(z.string(), z.unknown());
  } else {
    zt = z.unknown();
  }

  if (typeof node.description === "string") zt = zt.describe(node.description);
  return zt;
}

function objectShape(schema: Record<string, unknown>): ZodRawShape {
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  const shape: ZodRawShape = {};

  for (const [key, node] of Object.entries(props)) {
    // The write guard is enforced server-side (confirmation_required), never
    // client-side. Always an optional boolean — we never require or inject it.
    if (key === "confirm") {
      const desc = typeof node.description === "string" ? node.description : "Must be true. Send only after the user has approved the change.";
      shape[key] = z.boolean().optional().describe(desc);
      continue;
    }
    let zt = nodeToZod(node);
    if (node.default !== undefined) zt = zt.default(node.default);
    else if (!required.has(key)) zt = zt.optional();
    shape[key] = zt;
  }
  return shape;
}

// ─── Dispatch response shape ──────────────────────────────────────────────────

interface AgentResponse {
  ok?: boolean;
  tool?: string;
  result?: unknown;
  error?: { code?: string; message?: string; details?: Array<{ path?: string; message?: string }> };
}

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: true };

export class AgentBackend {
  private prepared: PreparedTool[] = [];
  private lastSource: "live" | "bundled" | "none" = "none";

  constructor(private readonly def: AgentBackendDef) {}

  private headers(): Record<string, string> {
    return { "X-API-Key": this.def.apiKey, "X-API-Secret": this.def.apiSecret, "Content-Type": "application/json" };
  }

  /** Converts a catalog into registerable descriptors; bad entries are skipped. */
  private prepare(catalog: AgentCatalogEntry[]): PreparedTool[] {
    const out: PreparedTool[] = [];
    for (const entry of catalog) {
      try {
        const shape = objectShape(entry.inputSchema ?? {});
        out.push({
          toolName: this.def.prefix + entry.name,
          baseName: entry.name,
          description: entry.mutating ? entry.description + MUTATING_NOTE : entry.description,
          shape,
          timeoutMs: this.def.longTools?.has(entry.name) ? 300_000 : 60_000,
        });
      } catch (err) {
        log.warn("agent_tool_prepare_failed", { backend: this.def.id, tool: entry.name, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return out;
  }

  /** POSTs one tool call and maps the response to MCP content (errors → isError). */
  private async call(baseName: string, args: unknown, timeoutMs: number): Promise<ToolResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.def.url}${TOOL_PATH}${encodeURIComponent(baseName)}`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(args ?? {}),
        signal: controller.signal,
      });
      const body = (await res.json().catch(() => undefined)) as AgentResponse | undefined;
      if (!res.ok || !body || body.ok === false) {
        const err = body?.error ?? { code: `http_${res.status}`, message: res.statusText || "request failed" };
        const details = Array.isArray(err.details) && err.details.length
          ? "\n" + err.details.map((d) => `- ${d.path ?? ""}: ${d.message ?? ""}`).join("\n")
          : "";
        return { content: [textContent(`${this.def.label} ${err.code ?? "error"}: ${err.message ?? "request failed"}${details}`)], isError: true };
      }
      // CSV results come back as a string field (format: "csv"); hand it over verbatim.
      const result = body.result;
      const resObj = result && typeof result === "object" ? (result as Record<string, unknown>) : undefined;
      const text = resObj && typeof resObj.csv === "string" ? `total=${resObj.total ?? ""}\n${resObj.csv}` : JSON.stringify(result ?? {}, null, 2);
      return { content: [textContent(text)] };
    } catch (e) {
      const aborted = e instanceof Error && e.name === "AbortError";
      const msg = aborted ? `request timed out after ${Math.round(timeoutMs / 1000)}s` : e instanceof Error ? e.message : String(e);
      return { content: [textContent(`${this.def.label} request_failed: ${msg}`)], isError: true };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Fetches the live catalog and, on success, replaces the cached tool set. */
  private async refreshCatalog(): Promise<void> {
    try {
      const res = await fetch(`${this.def.url}${CATALOG_PATH}`, { headers: this.headers(), signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`catalog fetch returned ${res.status}`);
      const data = (await res.json()) as { tools?: AgentCatalogEntry[] };
      if (!Array.isArray(data.tools) || data.tools.length === 0) throw new Error("catalog had no tools");
      this.prepared = this.prepare(data.tools);
      this.lastSource = "live";
      log.info("agent_catalog_loaded", { backend: this.def.id, source: "live", count: this.prepared.length });
    } catch (err) {
      log.warn("agent_catalog_refresh_failed", { backend: this.def.id, error: err instanceof Error ? err.message : String(err), keeping: this.lastSource, tools: this.prepared.length });
    }
  }

  /** Identity check: logs the key name, scopes and advertised tool count. */
  private async startupCheck(): Promise<void> {
    try {
      const res = await fetch(`${this.def.url}${IDENTITY_PATH}`, { headers: this.headers(), signal: AbortSignal.timeout(20_000) });
      const body = (await res.json().catch(() => undefined)) as { key?: { name?: string; scopes?: string[] }; tools?: number } | undefined;
      if (!res.ok) {
        log.warn("agent_identity_check_failed", { backend: this.def.id, status: res.status, hint: res.status === 401 ? "bad/revoked API key or secret" : undefined });
        return;
      }
      log.info("agent_identity", { backend: this.def.id, key: body?.key?.name, scopes: body?.key?.scopes, tools: body?.tools });
    } catch (err) {
      log.warn("agent_identity_check_failed", { backend: this.def.id, error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * Seeds the tool cache from the bundled fallback (if any) so tools are
   * available on the first request, then refreshes from the live catalog and
   * runs the identity check in the background.
   */
  init(): void {
    if (this.def.fallbackCatalog && this.def.fallbackCatalog.length) {
      this.prepared = this.prepare(this.def.fallbackCatalog);
      this.lastSource = "bundled";
      log.info("agent_tools_seeded", { backend: this.def.id, source: "bundled", count: this.prepared.length });
    }
    void this.refreshCatalog();
    void this.startupCheck();
  }

  /** Registers every cached tool on a fresh per-request server. */
  register(server: McpServer): void {
    for (const t of this.prepared) {
      server.registerTool(
        t.toolName,
        { description: t.description, inputSchema: t.shape },
        (async (args: unknown) => {
          const start = Date.now();
          const out = await this.call(t.baseName, args, t.timeoutMs);
          logToolCall({ tool: t.toolName, durationMs: Date.now() - start, success: out.isError !== true });
          return out;
        }) as never,
      );
    }
  }
}
