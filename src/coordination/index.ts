/**
 * Per-run coordination service: one Coordinator, one loopback MCP endpoint, and stdio bridges
 * that forward to it. The harness owns lifecycle; agents only see the six MCP tools.
 *
 *   const service = await startCoordinationService({ log, events, isTask, credentialDir });
 *   const agent = service.registerAgent(agentId);      // on process launch
 *   service.heartbeat(agentId);                         // while the process is alive
 *   service.unregisterAgent(agentId);                   // on exit/death: releases leases
 *   service.checkCommit(agentId, stagedPaths, taskId);  // pre-commit hook
 *   await service.close();
 */
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LeaseReleaseReason } from "../events/types.js";
import { Coordinator, type CommitCheckResult, type CoordinatorOptions } from "./coordinator.js";
import { bridgeEntryPath, ENV_TOKEN_FILE, ENV_URL } from "./bridge.js";
import { COORDINATION_SERVER_NAME, startCoordinationEndpoint, type CoordinationEndpoint } from "./mcp.js";
import type { ManagedAgentsApi } from "./managed-api.js";
import type { ArtifactsApi } from "./artifacts-api.js";
import type { ResourcesApi } from "./resources-api.js";
import type { RosterApi } from "./roster-api.js";
import type { HumanApi } from "./human-api.js";
import type { RequestsApi } from "./requests-api.js";

export * from "./coordinator.js";
export * from "./targets.js";
export { closeMatches, resolveRecipient, RecipientError, type DirectoryEntry, type Resolved } from "./recipients.js";
export { COORDINATION_SERVER_NAME, COORDINATION_TOOLS, MESSAGING_TOOLS, createCoordinationMcpServer, startCoordinationEndpoint, MCP_PATH } from "./mcp.js";
export type { ManagedAgentsApi, SpawnRequest } from "./managed-api.js";
export type { ArtifactsApi, AttachArtifactRequest } from "./artifacts-api.js";
export type { ResourcesApi } from "./resources-api.js";
export type { RosterApi, RosterRequest } from "./roster-api.js";
export type { HumanApi, HumanPostResult } from "./human-api.js";
export type { RequestsApi, RequestResult } from "./requests-api.js";
export { buildRoster, formatRoster, mailDirectory, type RosterEntry, type RosterOptions, type RosterView } from "./roster.js";
export { bridgeConfig, bridgeEntryPath, runBridge, ENV_TOKEN, ENV_TOKEN_FILE, ENV_URL } from "./bridge.js";

export interface CoordinationServiceOptions extends CoordinatorOptions {
  /**
   * Directory (outside any tracked tree, e.g. the run directory) where per-agent credential
   * files are written with mode 0600. Required for `stdio` bridge invocations.
   */
  credentialDir?: string;
  port?: number;
}

/** How a CLI should launch or reach the coordination MCP server for one agent. */
export interface AgentMcpLaunch {
  agentId: string;
  sessionId: string;
  /** Streamable HTTP endpoint (for CLIs with native HTTP MCP support). */
  url: string;
  /** Bearer credential. Keep it out of events, prompts and tracked files. */
  token: string;
  /** 0600 file holding the token, when `credentialDir` was given. */
  tokenFile?: string;
  /** stdio bridge invocation (present when `tokenFile` is). Env carries only the URL and the token file path. */
  stdio?: { command: string; args: string[]; env: Record<string, string> };
  /** Header for HTTP transports: `Authorization: Bearer <token>`. */
  headers: Record<string, string>;
  serverName: string;
}

/** Command and arguments that run the stdio bridge with the current Node (via tsx when running from source). */
export function bridgeCommand(): { command: string; args: string[] } {
  const entry = bridgeEntryPath();
  return entry.endsWith(".ts") ? { command: process.execPath, args: ["--import", import.meta.resolve("tsx"), entry] } : { command: process.execPath, args: [entry] };
}

export class CoordinationService {
  /** Serves `spawn`, `wait` and `status` once set. */
  managed?: ManagedAgentsApi;
  /** Serves `attach_artifact` once set. */
  artifacts?: ArtifactsApi;
  /** Serves `headroom` (and resource warnings in `inbox`) once set. */
  resources?: ResourcesApi;
  /** Serves `roster` once set. */
  roster?: RosterApi;
  /** Serves `message_human` once set. */
  human?: HumanApi;
  /** Serves `request_resource` and `withdraw_request` once set. */
  requests?: RequestsApi;

  private constructor(
    readonly coordinator: Coordinator,
    private readonly endpoint: CoordinationEndpoint,
    private readonly credentialDir: string | undefined,
  ) {}

  static async start(options: CoordinationServiceOptions): Promise<CoordinationService> {
    const coordinator = new Coordinator(options);
    let service: CoordinationService | undefined;
    const endpoint = await startCoordinationEndpoint(coordinator, {
      port: options.port,
      managed: () => service?.managed,
      artifacts: () => service?.artifacts,
      resources: () => service?.resources,
      roster: () => service?.roster,
      human: () => service?.human,
      requests: () => service?.requests,
    });
    if (options.credentialDir) mkdirSync(options.credentialDir, { recursive: true, mode: 0o700 });
    service = new CoordinationService(coordinator, endpoint, options.credentialDir);
    return service;
  }

  get url(): string {
    return this.endpoint.url;
  }

  /** Registers a launched parent agent (re-registering starts a new session and drops old leases). */
  registerAgent(agentId: string): AgentMcpLaunch {
    const registration = this.coordinator.registerAgent(agentId);
    const launch: AgentMcpLaunch = {
      ...registration,
      url: this.url,
      headers: { Authorization: `Bearer ${registration.token}` },
      serverName: COORDINATION_SERVER_NAME,
    };
    if (this.credentialDir) {
      const tokenFile = join(this.credentialDir, `${agentId.replace(/[^A-Za-z0-9._-]/g, "_")}.token`);
      writeFileSync(tokenFile, `${registration.token}\n`, { mode: 0o600 });
      chmodSync(tokenFile, 0o600);
      const { command, args } = bridgeCommand();
      launch.tokenFile = tokenFile;
      launch.stdio = { command, args, env: { [ENV_URL]: this.url, [ENV_TOKEN_FILE]: tokenFile } };
    }
    return launch;
  }

  heartbeat(agentId: string): string[] {
    return this.coordinator.heartbeat(agentId);
  }

  releaseAgentLeases(agentId: string, reason: LeaseReleaseReason = "agent_exited"): string[] {
    return this.coordinator.releaseAgentLeases(agentId, reason);
  }

  /** Revokes the credential (and deletes its file) and releases the agent's leases. */
  unregisterAgent(agentId: string, reason: LeaseReleaseReason = "agent_exited"): void {
    this.coordinator.unregisterAgent(agentId, reason);
    if (this.credentialDir) rmSync(join(this.credentialDir, `${agentId.replace(/[^A-Za-z0-9._-]/g, "_")}.token`), { force: true });
  }

  checkCommit(agentId: string, stagedPaths: readonly string[], taskId?: string): CommitCheckResult {
    return this.coordinator.checkCommit(agentId, stagedPaths, taskId);
  }

  async close(options: { releaseLeases?: boolean } = {}): Promise<void> {
    this.coordinator.close(options);
    await this.endpoint.close();
    if (this.credentialDir) rmSync(this.credentialDir, { recursive: true, force: true });
  }
}

export function startCoordinationService(options: CoordinationServiceOptions): Promise<CoordinationService> {
  return CoordinationService.start(options);
}
