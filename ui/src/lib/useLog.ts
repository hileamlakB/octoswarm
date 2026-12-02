import { useEffect, useRef, useState } from "react";
import type { RunEvent } from "../../../src/events/types";
import { runEventLines, type LogLine } from "../../../src/projects/log-lines";
import type { LogTarget } from "./router";
import { LOG_TAIL_EVENTS } from "./api";

/** Lines kept per log; older ones are dropped as new ones arrive. */
export const MAX_LINES = 5000;

export interface LogView {
  lines: LogLine[];
  /** Changes whenever `lines` changes. */
  version: number;
  ready: boolean;
  error?: string;
}

function eventsUrl(target: LogTarget): string {
  return `/api/projects/${encodeURIComponent(target.project)}/runs/${encodeURIComponent(target.run ?? "")}/events?follow=1&tail=${LOG_TAIL_EVENTS}${target.agent ? `&agent=${encodeURIComponent(target.agent)}` : ""}`;
}

/**
 * Live lines for a run, one agent of it (with its subagents), or a loop folder. Updates are
 * batched to one render per animation frame.
 */
export function useLog(target: LogTarget, eventsUrlOverride?: string): LogView {
  const lines = useRef<LogLine[]>([]);
  const [version, setVersion] = useState(0);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string>();
  const key = `${target.project}/${target.run ?? ""}/${target.agent ?? ""}/${eventsUrlOverride ?? ""}`;

  useEffect(() => {
    lines.current = [];
    setReady(false);
    setError(undefined);
    setVersion((value) => value + 1);
    let pending = false;
    const flush = (): void => {
      if (pending) return;
      pending = true;
      requestAnimationFrame(() => {
        pending = false;
        if (lines.current.length > MAX_LINES) lines.current = lines.current.slice(-MAX_LINES);
        setVersion((value) => value + 1);
      });
    };
    const add = (batch: LogLine[]): void => {
      if (batch.length === 0) return;
      lines.current.push(...batch);
      flush();
    };

    if (!target.run) {
      const source = new EventSource(`/api/projects/${encodeURIComponent(target.project)}/log`);
      source.addEventListener("lines", (message) => add(JSON.parse((message as MessageEvent<string>).data) as LogLine[]));
      source.addEventListener("ready", () => setReady(true));
      source.onerror = () => setError(source.readyState === EventSource.CLOSED ? "Log stream closed" : "Reconnecting\u2026");
      let opened = false;
      source.onopen = () => {
        setError(undefined);
        // A reconnect replays the tail from the start.
        if (opened) lines.current = [];
        opened = true;
      };
      return () => source.close();
    }

    const included = new Set<string>(target.agent ? [target.agent] : []);
    let lastSeq = 0;
    const accept = (events: RunEvent[]): void => {
      const batch: LogLine[] = [];
      for (const event of events) {
        if (event.seq <= lastSeq) continue;
        lastSeq = event.seq;
        if (target.agent) {
          if (event.type === "agent_spawned" && event.parentId && included.has(event.parentId)) included.add(event.agentId);
          const agentId = "agentId" in event ? (event as { agentId?: string }).agentId : undefined;
          if (!agentId || !included.has(agentId)) continue;
        }
        batch.push(...runEventLines(event));
      }
      add(batch);
    };
    const source = new EventSource(eventsUrlOverride ?? eventsUrl(target));
    source.addEventListener("history", (message) => accept(JSON.parse((message as MessageEvent<string>).data) as RunEvent[]));
    source.addEventListener("ready", () => setReady(true));
    source.onmessage = (message) => accept([JSON.parse(message.data) as RunEvent]);
    source.onerror = () => setError(source.readyState === EventSource.CLOSED ? "Log stream closed" : "Reconnecting\u2026");
    source.onopen = () => setError(undefined);
    return () => source.close();
  }, [key]);

  return { lines: lines.current, version, ready, error };
}
