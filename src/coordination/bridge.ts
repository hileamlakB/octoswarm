/**
 * Thin stdio MCP bridge for CLIs that only launch stdio MCP servers.
 *
 * It holds no coordination state: tools/list and tools/call are forwarded verbatim to the
 * run's central coordinator endpoint, authenticated with the agent's launch-bound credential.
 *
 *   node dist/coordination/bridge.js --url <endpoint> --token-file <path>
 *
 * The URL and credential may instead come from OCTOSWARM_COORDINATION_URL and
 * OCTOSWARM_COORDINATION_TOKEN_FILE / OCTOSWARM_COORDINATION_TOKEN. Prefer a token file kept
 * outside the repository so the credential never lands in config files, prompts or events.
 */
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { PRODUCT_VERSION } from "../name.js";
import { COORDINATION_SERVER_NAME } from "./mcp.js";

export const ENV_URL = "OCTOSWARM_COORDINATION_URL";
export const ENV_TOKEN = "OCTOSWARM_COORDINATION_TOKEN";
export const ENV_TOKEN_FILE = "OCTOSWARM_COORDINATION_TOKEN_FILE";
/** Above the longest `wait` (see MAX_WAIT_SECONDS) so a long-poll ends by itself, not by the SDK's 60 s default. */
export const BRIDGE_CALL_TIMEOUT_MS = 290_000;

export interface BridgeConfig {
  url: string;
  token: string;
}

export function bridgeConfig(argv: readonly string[], env: NodeJS.ProcessEnv): BridgeConfig {
  const arg = (name: string): string | undefined => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const url = arg("--url") ?? env[ENV_URL];
  const tokenFile = arg("--token-file") ?? env[ENV_TOKEN_FILE];
  const token = tokenFile ? readFileSync(tokenFile, "utf8").trim() : env[ENV_TOKEN];
  if (!url) throw new Error(`coordination bridge: missing --url or ${ENV_URL}`);
  if (!token) throw new Error(`coordination bridge: missing --token-file, ${ENV_TOKEN_FILE} or ${ENV_TOKEN}`);
  return { url, token };
}

/** Runs the bridge on the given stdio transport until stdin closes. */
export async function runBridge(config: BridgeConfig, stdio = new StdioServerTransport()): Promise<void> {
  const upstream = new Client({ name: `${COORDINATION_SERVER_NAME}-bridge`, version: PRODUCT_VERSION });
  await upstream.connect(
    new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: { authorization: `Bearer ${config.token}` } } }),
  );
  const server = new Server({ name: COORDINATION_SERVER_NAME, version: PRODUCT_VERSION }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, (request) => upstream.listTools(request.params));
  server.setRequestHandler(CallToolRequestSchema, (request) => upstream.callTool(request.params, undefined, { timeout: BRIDGE_CALL_TIMEOUT_MS }));
  server.onclose = () => void upstream.close();
  await server.connect(stdio);
}

/** Path to this bridge's entry file (the .js file in dist when built). */
export function bridgeEntryPath(): string {
  return fileURLToPath(import.meta.url);
}

function isMain(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  Promise.resolve()
    .then(() => runBridge(bridgeConfig(process.argv.slice(2), process.env)))
    .catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    });
}
