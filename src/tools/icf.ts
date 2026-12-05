/**
 * IndieCrowdfund Agent API tools for the NAS MCP server.
 *
 * IndieCrowdfund is one Agent-API backend among several (ImpositionPDF,
 * ComicBistro, LetterMyComic — see agent-backends.ts). They all speak the same
 * protocol, so the whole client lives in the generic `AgentBackend` engine; this
 * module just wires IndieCrowdfund into it: the `icf_` prefix, its long-running
 * tools, and the bundled fallback catalog so the icf_ tools exist on the first
 * request before the live catalog is fetched.
 *
 * The public functions (icfConfigured / initIcf / registerIcfTools) are kept so
 * the server wiring in index.ts is unchanged.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../config.js";
import { AgentBackend } from "./agent-backend.js";
import { ICF_FALLBACK_CATALOG } from "../icf-catalog.js";

/** Tools that can run for minutes server-side get a 300s client timeout; others 60s. */
const LONG_TOOLS = new Set(["run_ai_service", "send_email_campaign"]);

let backend: AgentBackend | undefined;

/** True when both ICF credentials are configured (gates registration). */
export function icfConfigured(config: Config): boolean {
  return Boolean(config.icfApiKey && config.icfApiSecret);
}

/**
 * Seeds the icf_ tools from the bundled catalog, then refreshes from the live
 * catalog and runs the identity check in the background. No-op when ICF is not
 * configured.
 */
export function initIcf(config: Config): void {
  if (!icfConfigured(config)) return;
  backend = new AgentBackend({
    id: "icf",
    prefix: "icf_",
    label: "IndieCrowdfund",
    url: config.icfApiUrl,
    apiKey: config.icfApiKey!,
    apiSecret: config.icfApiSecret!,
    longTools: LONG_TOOLS,
    fallbackCatalog: ICF_FALLBACK_CATALOG,
  });
  backend.init();
}

/** Registers every cached icf_ tool on a fresh per-request server. */
export function registerIcfTools(server: McpServer, _config: Config): void {
  backend?.register(server);
}
