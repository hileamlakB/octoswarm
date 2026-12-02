/**
 * MCP surface of the coordinator: six coordination tools plus `roster` (who is running),
 * `spawn`, `wait` and `status` for managed agents, `attach_artifact` for screenshots, videos and
 * reports, `headroom` for the machine's memory and process room, `message_human` for the human's
 * inbox, and `request_resource`/`withdraw_request` for what only the human can provide, served over
 * Streamable HTTP on loopback.
 *
 * The endpoint is stateless (one McpServer per HTTP request, per the SDK's stateless pattern),
 * and each request is authenticated by the launch-bound bearer token, which fixes the calling
 * agent's identity. All requests hit the same Coordinator, so there is one lease store per run.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ORCHESTRATOR_ID } from "../events/types.js";
import { PRODUCT_NAME, PRODUCT_VERSION } from "../name.js";
import { BROADCAST, CoordinationError, MAX_BODY_CHARS, MAX_SUBJECT_CHARS, MAX_TTL_SECONDS, MIN_TTL_SECONDS, type Coordinator } from "./coordinator.js";
import type { ManagedAgentsApi } from "./managed-api.js";
import type { ArtifactsApi } from "./artifacts-api.js";
import type { ResourcesApi } from "./resources-api.js";
import type { RosterApi } from "./roster-api.js";
import type { HumanApi } from "./human-api.js";
import type { RequestsApi } from "./requests-api.js";
import {
  MAX_REQUEST_CHECK_CHARS,
  MAX_REQUEST_CHECKS,
  MAX_REQUEST_FIELD_CHARS,
  MAX_REQUEST_KEY_CHARS,
  MAX_REQUEST_TEXT_CHARS,
  MAX_REQUEST_TITLE_CHARS,
  MAX_REQUEST_UNBLOCKS,
  RESOURCE_REQUEST_TYPES,
  RESOURCE_REQUEST_URGENCY,
  RequestError,
} from "../requests/requests.js";
import { HUMAN_MESSAGE_IMPORTANCE, HUMAN_MESSAGE_KINDS, HumanMessageError, MAX_HUMAN_BODY_CHARS, MAX_HUMAN_LINK_CHARS, MAX_HUMAN_LINKS, MAX_HUMAN_TITLE_CHARS } from "../human/messages.js";
import { ROSTER_DEFAULT_LIMIT, ROSTER_MAX_LIMIT, ROSTER_MAX_RECENT_MINUTES } from "./roster.js";

export const COORDINATION_SERVER_NAME = `${PRODUCT_NAME}-coordination`;
export const COORDINATION_TOOLS = ["send", "inbox", "claim", "renew", "release", "who_has", "roster", "spawn", "wait", "status", "attach_artifact", "headroom", "message_human", "request_resource", "withdraw_request"] as const;
/** Without a managed-agents host (tests, a bare coordinator) only these are served. */
export const MESSAGING_TOOLS = COORDINATION_TOOLS.slice(0, 6);
export const MCP_PATH = "/mcp";

function ok(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function failure(error: unknown): CallToolResult {
  if (error instanceof CoordinationError) return { isError: true, content: [{ type: "text", text: `${error.code}: ${error.message}` }] };
  throw error;
}

function run(fn: () => unknown): CallToolResult {
  try {
    return ok(fn());
  } catch (error) {
    return failure(error);
  }
}

async function runAsync(fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return ok(await fn());
  } catch (error) {
    return failure(error);
  }
}

/** Builds an MCP server whose tools act as `agentId` on the shared coordinator. */
export function createCoordinationMcpServer(
  coordinator: Coordinator,
  agentId: string,
  managed?: ManagedAgentsApi,
  artifacts?: ArtifactsApi,
  resources?: ResourcesApi,
  roster?: RosterApi,
  human?: HumanApi,
  requests?: RequestsApi,
): McpServer {
  const server = new McpServer({ name: COORDINATION_SERVER_NAME, version: PRODUCT_VERSION });
  server.registerTool(
    "send",
    {
      description:
        `Send a message to one agent, the planner, or everyone. to: a task id or title (reaches the agent working on that task now, or its latest attempt), ` +
        `an agent id, "${ORCHESTRATOR_ID}" or "planner" (the planner reads it on its next pass), "parent" (the agent that spawned you), or "${BROADCAST}" (every running agent plus the planner). ` +
        `The result says who it reached. If the address is unknown or ambiguous the send fails with close matches: retry with one of them; do not fall back to "${BROADCAST}". Recipients see it when they call inbox.`,
      inputSchema: {
        to: z.string().min(1).describe(`Task id or title, agent id, "${ORCHESTRATOR_ID}", "parent" or "${BROADCAST}"`),
        subject: z.string().min(1).max(MAX_SUBJECT_CHARS),
        body: z.string().min(1).max(MAX_BODY_CHARS),
      },
    },
    ({ to, subject, body }) => run(() => coordinator.send(agentId, to, subject, body)),
  );
  server.registerTool(
    "inbox",
    { description: "Return your unread messages and mark them read. Each message is returned once.", inputSchema: {} },
    () =>
      run(() => {
        const warning = resources?.warning();
        return { messages: coordinator.inbox(agentId), ...(warning ? { resources: warning } : {}) };
      }),
  );
  server.registerTool(
    "claim",
    {
      description:
        "Claim a task id or a repository-relative path glob (literal segments, *, ?, ** as a whole segment; a path also covers everything below it). " +
        "Exclusive claims conflict with any overlapping claim by another agent; shared claims conflict only with exclusive ones. The claim expires after ttlSeconds unless renewed.",
      inputSchema: {
        target: z.string().min(1).describe("Task id or path glob, e.g. src/coordination/**"),
        ttlSeconds: z.number().int().min(MIN_TTL_SECONDS).max(MAX_TTL_SECONDS),
        exclusive: z.boolean(),
      },
    },
    ({ target, ttlSeconds, exclusive }) => run(() => coordinator.claim(agentId, target, ttlSeconds, exclusive)),
  );
  server.registerTool(
    "renew",
    { description: "Extend one of your active claims by its original TTL.", inputSchema: { claimId: z.string().min(1) } },
    ({ claimId }) => run(() => coordinator.renew(agentId, claimId)),
  );
  server.registerTool(
    "release",
    { description: "Release one of your active claims.", inputSchema: { claimId: z.string().min(1) } },
    ({ claimId }) => run(() => coordinator.release(agentId, claimId)),
  );
  server.registerTool(
    "who_has",
    {
      description: "List active claims that overlap a task id or path (glob), with holder and remaining TTL.",
      inputSchema: { pathOrTask: z.string().min(1) },
    },
    ({ pathOrTask }) => run(() => ({ claims: coordinator.whoHas(pathOrTask) })),
  );
  if (roster) registerRosterTool(server, roster, agentId);
  if (managed) registerManagedTools(server, managed, agentId);
  if (artifacts) registerArtifactTool(server, artifacts, agentId);
  if (human) registerHumanTool(server, human, agentId);
  if (requests) registerRequestTools(server, requests, agentId);
  if (resources) {
    server.registerTool(
      "headroom",
      {
        description:
          "How much room the machine has right now: memory used of the limit, processes, CPU load, running agents, queued spawns, whether new agents are paused for memory, and heavy commands (Blender, Godot, ffmpeg) running or waiting. " +
          "Check it before starting several heavy processes at once or spawning more agents.",
        inputSchema: {},
      },
      () => run(() => resources.headroom()),
    );
  }
  return server;
}

function registerRosterTool(server: McpServer, roster: RosterApi, agentId: string): void {
  server.registerTool(
    "roster",
    {
      description:
        "Who is running in this run now: one line per task with its task id, title, agent id, worker or managed, backend:model, status (running, waiting on children, starting, gating, merging, queued), " +
        "the agent that spawned it, owned and claimed paths, how long it has run and what it is doing. You, your parent and your children are marked. " +
        `Call it to find the right agent before you send, then send to its task id. At most ${ROSTER_DEFAULT_LIMIT} rows by default; the rest are counted.`,
      inputSchema: {
        query: z.string().max(200).optional().describe("Words that must all match a task id, title, agent id, role, backend:model or status, or a path that overlaps what it owns, e.g. src/api or codex"),
        includeRecent: z.number().int().min(1).max(ROSTER_MAX_RECENT_MINUTES).optional().describe("Also list tasks that finished in the last N minutes (off by default)"),
        limit: z.number().int().min(1).max(ROSTER_MAX_LIMIT).optional().describe(`Rows to show (default ${ROSTER_DEFAULT_LIMIT})`),
      },
    },
    ({ query, includeRecent, limit }) => {
      try {
        return { content: [{ type: "text", text: roster.roster(agentId, { query, includeRecent, limit }) }] };
      } catch (error) {
        return failure(error);
      }
    },
  );
}

function registerArtifactTool(server: McpServer, artifacts: ArtifactsApi, agentId: string): void {
  server.registerTool(
    "attach_artifact",
    {
      description:
        "Attach a screenshot, video or report to your trace so the user sees it in the dashboard. The file is copied into the run, so it survives worktree cleanup. " +
        "Call it for every screenshot, capture video and playtest or visual-check report you produce, with a caption saying what it shows. Screenshots a markdown report links to are attached with it.",
      inputSchema: {
        path: z.string().min(1).describe("File path, relative to your worktree or absolute"),
        kind: z.enum(["image", "video", "report", "file"]).optional().describe("Default: from the file extension"),
        caption: z.string().max(500).optional().describe("What it shows, in a sentence"),
        milestone: z.string().max(80).optional().describe("Milestone it belongs to, e.g. m2"),
      },
    },
    ({ path, kind, caption, milestone }) =>
      runAsync(async () => {
        try {
          return await artifacts.attach(agentId, { path, kind, caption, milestone });
        } catch (error) {
          if (error instanceof Error && error.name === "ArtifactError") throw new CoordinationError(error.message, "invalid");
          throw error;
        }
      }),
  );
}

function registerHumanTool(server: McpServer, human: HumanApi, agentId: string): void {
  server.registerTool(
    "message_human",
    {
      description:
        "Post a message to the human operator: it shows in the dashboard's Inbox (with a desktop notification) and in `octoswarm inbox`. " +
        "Use it only for genuinely notable things: a finding with real evidence (finding), a promising direction worth the human's attention (direction), " +
        "work only a human can do, such as physical, lab or hardware steps, credentials, gated data or sign-offs (handoff), a question only a human can answer (question), " +
        "or something going wrong that a human should know about (alert). Never for plan summaries, status or routine progress (the dashboard shows those); the project goal says how often. " +
        "To update an earlier message, post again with the same kind and title, or pass its id in `supersedes`: the new one replaces it in the inbox. " +
        "Nothing waits for an answer: keep working. A question that blocks your task still goes the usual way (orchestrator, or your blocker).",
      inputSchema: {
        kind: z.enum(HUMAN_MESSAGE_KINDS),
        title: z.string().min(1).max(MAX_HUMAN_TITLE_CHARS).describe("The point in one line, e.g. the claim"),
        body: z.string().min(1).max(MAX_HUMAN_BODY_CHARS).describe("Short markdown: why it matters, how strong the evidence is, what you suggest"),
        importance: z.enum(HUMAN_MESSAGE_IMPORTANCE).optional().describe("Default normal; urgent only when the human should act today"),
        links: z.array(z.string().min(1).max(MAX_HUMAN_LINK_CHARS)).max(MAX_HUMAN_LINKS).optional().describe("Repository paths, commits or URLs with the details"),
        supersedes: z.string().max(20).optional().describe("Id of an earlier message (h3) this one updates; it replaces that one in the inbox"),
      },
    },
    ({ kind, title, body, importance, links, supersedes }) =>
      run(() => {
        try {
          return human.post(agentId, { kind, title, body, importance, links, supersedes });
        } catch (error) {
          if (error instanceof HumanMessageError) throw new CoordinationError(error.message, "denied");
          throw error;
        }
      }),
  );
}

function registerRequestTools(server: McpServer, requests: RequestsApi, agentId: string): void {
  const call = (work: () => unknown): CallToolResult =>
    run(() => {
      try {
        return work();
      } catch (error) {
        if (error instanceof RequestError) throw new CoordinationError(error.message, "denied");
        throw error;
      }
    });
  server.registerTool(
    "request_resource",
    {
      description:
        "Ask the human for something the run cannot obtain itself: a credential that must be issued in the human's name, money or budget, a signed agreement or application, or a physical-world action. " +
        "Before filing, try the open routes (public mirrors, open-access copies, alternative datasets, building the tool yourself) and say what you tried in `triedAlready`. " +
        "It becomes a tracked request in the dashboard's Requests view and `octoswarm requests`, with a desktop notification, and the run checks `satisfiedWhen` until it is met. " +
        "Use it instead of describing the blocker in prose. Never put a secret in any field and never ask for one in chat: give a dropPath inside the run's secrets directory and the human installs the file there with `octoswarm request fulfill`. " +
        "Filing the same request again (same key, drop path, or type and title) updates the open one. Nothing waits for it: keep working on the workaround. " +
        "When it is met (or declined) the planner is told and blocked tasks it unblocks are requeued.",
      inputSchema: {
        type: z.enum(RESOURCE_REQUEST_TYPES),
        title: z.string().min(1).max(MAX_REQUEST_TITLE_CHARS).describe("What is needed, in one line"),
        why: z.string().min(1).max(MAX_REQUEST_TEXT_CHARS).describe("Markdown: why it is needed and what it unblocks"),
        provide: z.string().min(1).max(MAX_REQUEST_FIELD_CHARS).describe("Exactly what to provide, with the steps to get it and the file format (e.g. which variables an env file holds)"),
        dropPath: z.string().max(MAX_REQUEST_CHECK_CHARS).optional().describe("Where a file or secret goes: inside the secrets directory (absolute, relative to it, or with $VARS from the run's environment)"),
        action: z.string().max(MAX_REQUEST_FIELD_CHARS).optional().describe("What the human should do when it is not a file"),
        workaround: z.string().min(1).max(MAX_REQUEST_FIELD_CHARS).describe("What the run does meanwhile"),
        triedAlready: z.string().min(1).max(MAX_REQUEST_FIELD_CHARS).describe("The open routes you tried first (mirrors, open-access copies, alternative datasets, building the tool) and why each falls short"),
        urgency: z.enum(RESOURCE_REQUEST_URGENCY).optional().describe("Default normal; blocking only when work cannot go on even with the workaround"),
        unblocks: z.array(z.string().min(1)).max(MAX_REQUEST_UNBLOCKS).optional().describe("Task ids it unblocks (default: your task)"),
        satisfiedWhen: z
          .array(
            z.object({
              fileExists: z.string().max(MAX_REQUEST_CHECK_CHARS).optional().describe("Absolute path (or $VAR/...); the last part may hold *"),
              envVar: z.string().max(MAX_REQUEST_CHECK_CHARS).optional().describe("A variable name set in the run's environment"),
              command: z.string().max(MAX_REQUEST_CHECK_CHARS).optional().describe("Exits 0 when met; runs in the integration worktree, output discarded"),
            }),
          )
          .max(MAX_REQUEST_CHECKS)
          .optional()
          .describe("Checks, any of which means the request is met; default: the drop path exists"),
        key: z.string().max(MAX_REQUEST_KEY_CHARS).optional().describe("Stable id for this need, so refilings match"),
      },
    },
    (input) => call(() => requests.file(agentId, input)),
  );
  server.registerTool(
    "withdraw_request",
    {
      description: "Withdraw an open resource request you filed that is no longer needed (the planner may withdraw any).",
      inputSchema: {
        id: z.string().min(1).describe("The request id, e.g. r3"),
        reason: z.string().min(1).max(MAX_REQUEST_FIELD_CHARS).describe("Why it is no longer needed"),
      },
    },
    ({ id, reason }) => call(() => requests.withdraw(agentId, id, reason)),
  );
}

function registerManagedTools(server: McpServer, managed: ManagedAgentsApi, agentId: string): void {
  const maxWait = managed.maxWaitSeconds(agentId);
  const waitFor = async (ids: string[] | undefined, timeoutSeconds: number | undefined, signal: AbortSignal): Promise<unknown> =>
    managed.wait(agentId, ids, Math.min(timeoutSeconds ?? maxWait, maxWait), signal);
  server.registerTool(
    "spawn",
    {
      description:
        "Start a managed agent: a separate worker process with its own git worktree branched from your branch, the full task brief and gates. " +
        "When it finishes, its branch merges into YOUR branch and its result comes to your inbox. You cannot finish while one you spawned is still open. " +
        "Use it for separable work that deserves its own branch; for quick lookups use your built-in subagents instead.",
      inputSchema: {
        title: z.string().min(1).max(120),
        objective: z.string().min(1).max(MAX_BODY_CHARS),
        definitionOfDone: z.array(z.string().min(1)).max(20).optional().describe("Checks that say the work is done"),
        ownedPaths: z.array(z.string().min(1)).max(50).optional().describe("Repository paths it should stay inside"),
        backendModel: z.string().optional().describe("backend:model, e.g. claude-code:claude-haiku-4-5; default: the same as yours"),
        notes: z.string().max(MAX_BODY_CHARS).optional(),
        wait: z.boolean().optional().describe(`Block until it settles (up to ${maxWait}s per call; call wait again if it is still running)`),
        fork: z.boolean().optional().describe("Start it from a copy of your conversation instead of an empty one (same backend and model only). Worth it while your context is small and mostly relevant to its piece"),
      },
    },
    ({ title, objective, definitionOfDone, ownedPaths, backendModel, notes, wait, fork }, extra) =>
      runAsync(async () => {
        const spawned = managed.spawn(agentId, { title, objective, definitionOfDone: definitionOfDone ?? [], ownedPaths: ownedPaths ?? [], runner: backendModel, notes, ...(fork !== undefined ? { fork } : {}) }) as { id: string };
        return wait ? { spawned, wait: await waitFor([spawned.id], undefined, extra.signal) } : spawned;
      }),
  );
  server.registerTool(
    "wait",
    {
      description: `Block until managed agents you spawned settle (done, failed, blocked or cancelled), at most timeoutSeconds (cap ${maxWait}). Returns each one's status, result and merge; "settled": false means some are still running, so call wait again.`,
      inputSchema: {
        ids: z.array(z.string().min(1)).optional().describe("Default: every managed agent you spawned that is still open"),
        timeoutSeconds: z.number().int().min(1).optional(),
      },
    },
    ({ ids, timeoutSeconds }, extra) => runAsync(() => waitFor(ids, timeoutSeconds, extra.signal)),
  );
  server.registerTool(
    "status",
    {
      description: "Status of the managed agents you spawned (default: all of them): task status, attempt, runner, branch, result and merge.",
      inputSchema: { ids: z.array(z.string().min(1)).optional() },
    },
    ({ ids }) => run(() => managed.status(agentId, ids)),
  );
}

export interface CoordinationEndpoint {
  /** e.g. http://127.0.0.1:53111/mcp */
  url: string;
  close(): Promise<void>;
}

function bearer(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  const match = header?.match(/^Bearer\s+(\S+)$/i);
  return match?.[1];
}

function reject(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "content-type": "application/json" }).end(
    JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }),
  );
}

/** Serves the coordinator over MCP Streamable HTTP on 127.0.0.1 (random port by default). */
export async function startCoordinationEndpoint(
  coordinator: Coordinator,
  options: {
    port?: number;
    managed?: () => ManagedAgentsApi | undefined;
    artifacts?: () => ArtifactsApi | undefined;
    resources?: () => ResourcesApi | undefined;
    roster?: () => RosterApi | undefined;
    human?: () => HumanApi | undefined;
    requests?: () => RequestsApi | undefined;
  } = {},
): Promise<CoordinationEndpoint> {
  const http: Server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      if (!res.headersSent) reject(res, 500, error instanceof Error ? error.message : String(error));
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? "").split("?")[0];
    if (path !== MCP_PATH) return reject(res, 404, "not found");
    const session = coordinator.authenticate(bearer(req));
    if (!session) return reject(res, 401, "missing or invalid coordination credential");
    if (req.method !== "POST") return reject(res, 405, "method not allowed (stateless endpoint: POST only)");
    const server = createCoordinationMcpServer(coordinator, session.agentId, options.managed?.(), options.artifacts?.(), options.resources?.(), options.roster?.(), options.human?.(), options.requests?.());
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  }

  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(options.port ?? 0, "127.0.0.1", () => resolve());
  });
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}${MCP_PATH}`,
    close: () =>
      new Promise<void>((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };
}
