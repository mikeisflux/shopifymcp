/**
 * Extra Agent-API backends beyond IndieCrowdfund (which has its own wiring in
 * icf.ts for its bundled fallback catalog).
 *
 * Each configured site — ImpositionPDF, ComicBistro, LetterMyComic, and any
 * added via config — becomes an `AgentBackend` whose tools register under its
 * own prefix (e.g. `imppdf_`, `comicbistro_`, `lettermycomic_`). They all speak
 * the identical Agent API, so this is just: build one client per configured
 * backend, init them in the background, and register their tools per request.
 *
 * Backends are driven entirely by config (env), so adding a site is a .env
 * change + restart — no code change here.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../config.js";
import { AgentBackend } from "./agent-backend.js";

let backends: AgentBackend[] = [];

/** Seeds and background-refreshes every configured extra backend. */
export function initAgentBackends(config: Config): void {
  backends = config.agentBackends.map(
    (b) =>
      new AgentBackend({
        id: b.id,
        prefix: b.prefix,
        label: b.label,
        url: b.url,
        apiKey: b.apiKey,
        apiSecret: b.apiSecret,
      }),
  );
  for (const b of backends) b.init();
}

/** Registers every configured extra backend's tools on a fresh per-request server. */
export function registerAgentBackendTools(server: McpServer, _config: Config): void {
  for (const b of backends) b.register(server);
}
