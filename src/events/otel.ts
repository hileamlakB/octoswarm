/**
 * Exports a run's event log as OTLP/JSON traces using the OpenTelemetry GenAI semantic
 * conventions: each agent is an `invoke_agent` span (nested by parent agent) and each tool call
 * an `execute_tool` span. The output can be POSTed to any OTLP collector at /v1/traces
 * (Langfuse, Phoenix, Jaeger, ...).
 */
import { createHash } from "node:crypto";
import type { RunEvent } from "./types.js";
import { PRODUCT_NAME, PRODUCT_VERSION } from "../name.js";

type AttributeValue = { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean };

interface OtlpAttribute {
  key: string;
  value: AttributeValue;
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpAttribute[];
  status: { code: number; message?: string };
}

export interface OtlpExport {
  resourceSpans: {
    resource: { attributes: OtlpAttribute[] };
    scopeSpans: { scope: { name: string; version: string }; spans: OtlpSpan[] }[];
  }[];
}

const SPAN_KIND_INTERNAL = 1;
const STATUS_OK = 1;
const STATUS_ERROR = 2;

const PROVIDERS: Record<string, string> = {
  "claude-code": "anthropic",
  codex: "openai",
  cursor: "cursor",
};

function hexId(seed: string, bytes: number): string {
  return createHash("sha256").update(seed).digest("hex").slice(0, bytes * 2);
}

function nanos(iso: string): string {
  return `${BigInt(Date.parse(iso)) * 1_000_000n}`;
}

function attr(key: string, value: string | number | boolean | undefined): OtlpAttribute[] {
  if (value === undefined || value === "") return [];
  if (typeof value === "string") return [{ key, value: { stringValue: value } }];
  if (typeof value === "boolean") return [{ key, value: { boolValue: value } }];
  return Number.isInteger(value) ? [{ key, value: { intValue: String(value) } }] : [{ key, value: { doubleValue: value } }];
}

interface AgentSpanDraft {
  spanId: string;
  parentSpanId?: string;
  start: string;
  end?: string;
  name: string;
  attributes: Record<string, string | number | boolean | undefined>;
  failed: boolean;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export function toOtlp(events: readonly RunEvent[]): OtlpExport {
  const runStarted = events.find((event) => event.type === "run_started");
  const runId = runStarted?.type === "run_started" ? runStarted.runId : "run";
  const traceId = hexId(runId, 16);
  const lastTs = events.at(-1)?.ts ?? new Date().toISOString();
  const agents = new Map<string, AgentSpanDraft>();
  const tools = new Map<string, { span: OtlpSpan; agentId: string }>();
  const spans: OtlpSpan[] = [];

  for (const event of events) {
    switch (event.type) {
      case "agent_spawned":
        agents.set(event.agentId, {
          spanId: hexId(`${runId}/${event.agentId}`, 8),
          parentSpanId: event.parentId ? hexId(`${runId}/${event.parentId}`, 8) : undefined,
          start: event.ts,
          name: `invoke_agent ${event.title}`,
          attributes: {
            "gen_ai.operation.name": "invoke_agent",
            "gen_ai.agent.id": event.agentId,
            "gen_ai.agent.name": event.title,
            "gen_ai.provider.name": PROVIDERS[event.backend] ?? event.backend,
            "gen_ai.request.model": event.model,
            "gen_ai.conversation.id": runId,
            [`${PRODUCT_NAME}.agent.role`]: event.role,
            [`${PRODUCT_NAME}.agent.backend`]: event.backend,
            [`${PRODUCT_NAME}.task.id`]: event.taskId,
          },
          failed: false,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
        });
        break;
      case "agent_finished": {
        const agent = agents.get(event.agentId);
        if (agent) {
          agent.end = event.ts;
          agent.failed = event.status === "failed";
        }
        break;
      }
      case "usage": {
        const agent = agents.get(event.agentId);
        if (agent && !event.rolledUp) {
          agent.inputTokens += event.usage.inputTokens;
          agent.outputTokens += event.usage.outputTokens;
          agent.costUsd += event.costUsd ?? 0;
        }
        break;
      }
      case "tool_call": {
        const parent = agents.get(event.agentId);
        const span: OtlpSpan = {
          traceId,
          spanId: hexId(`${runId}/${event.agentId}/${event.callId}`, 8),
          parentSpanId: parent?.spanId,
          name: `execute_tool ${event.name}`,
          kind: SPAN_KIND_INTERNAL,
          startTimeUnixNano: nanos(event.ts),
          endTimeUnixNano: nanos(event.ts),
          attributes: [
            ...attr("gen_ai.operation.name", "execute_tool"),
            ...attr("gen_ai.tool.name", event.name),
            ...attr("gen_ai.tool.call.id", event.callId),
            ...attr(`${PRODUCT_NAME}.tool.input`, event.input),
          ],
          status: { code: STATUS_OK },
        };
        tools.set(`${event.agentId}/${event.callId}`, { span, agentId: event.agentId });
        spans.push(span);
        break;
      }
      case "tool_result": {
        const tool = tools.get(`${event.agentId}/${event.callId}`);
        if (tool) {
          tool.span.endTimeUnixNano = nanos(event.ts);
          if (!event.ok) tool.span.status = { code: STATUS_ERROR };
        }
        break;
      }
      default:
        break;
    }
  }

  for (const agent of agents.values()) {
    spans.push({
      traceId,
      spanId: agent.spanId,
      parentSpanId: agent.parentSpanId,
      name: agent.name,
      kind: SPAN_KIND_INTERNAL,
      startTimeUnixNano: nanos(agent.start),
      endTimeUnixNano: nanos(agent.end ?? lastTs),
      attributes: [
        ...Object.entries(agent.attributes).flatMap(([key, value]) => attr(key, value)),
        ...attr("gen_ai.usage.input_tokens", agent.inputTokens),
        ...attr("gen_ai.usage.output_tokens", agent.outputTokens),
        ...attr(`${PRODUCT_NAME}.cost_usd`, agent.costUsd || undefined),
      ],
      status: { code: agent.failed ? STATUS_ERROR : STATUS_OK },
    });
  }

  return {
    resourceSpans: [
      {
        resource: { attributes: [...attr("service.name", PRODUCT_NAME), ...attr("service.version", PRODUCT_VERSION)] },
        scopeSpans: [{ scope: { name: PRODUCT_NAME, version: PRODUCT_VERSION }, spans }],
      },
    ],
  };
}
