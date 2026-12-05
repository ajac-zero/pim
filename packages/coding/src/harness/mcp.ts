import { HARNESS_HOME } from "../vault/inject";
import type { HarnessTurn, McpServer } from "./types";

/**
 * What a CLI harness shares in handing a turn the MCP servers Pim injects (a thread's granted connectors, through Pim's MCP broker, which holds their credentials). The repository's own
 * MCP configuration (`.mcp.json`, `.codex/config.toml`, `.vibe/`) stays blocked for every harness: a server is only ever one of these, named in the turn.
 */

/** Where a turn's MCP files are, under the home and outside the checkout: named by the turn's session, so another turn's are never read. */
export const mcpDir = (sessionId: string, home = HARNESS_HOME) => `${home}/.pim-mcp/${sessionId.replace(/[^\w-]/g, "_")}`;

/** The environment variable that carries one server's token to a CLI that reads it from there. */
export const mcpTokenEnv = (server: Pick<McpServer, "name">) => `PIM_MCP_TOKEN_${server.name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;

/** What the turn's servers are, with none for a turn that gives none. */
export const turnServers = (turn: HarnessTurn): readonly McpServer[] => turn.mcp ?? [];
