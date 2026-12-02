import { useCallback, useEffect, useMemo, useState } from "react";
import type { ResourceRequest } from "../../../src/requests/requests";
import { fetchRequestActions, postRequestAction } from "./api";
import { openCount } from "./resourceRequests";

export interface RequestActions {
  /** Short reason requests cannot be settled from this view; absent when they can. */
  disabled?: string;
  /** Actions submitted but not recorded in the log yet, by request id. */
  pending: ReadonlyMap<string, "fulfill" | "decline">;
  open: number;
  submit: (requestId: string, action: "fulfill" | "decline", note: string) => Promise<void>;
}

const POLL_MS = 3000;

export function useRequestActions(runId: string | undefined, token: string | undefined, disabled: string | undefined, requests: readonly ResourceRequest[], version: string): RequestActions {
  const [pending, setPending] = useState<ReadonlyMap<string, "fulfill" | "decline">>(new Map());
  const refresh = useCallback(async () => {
    if (!runId) return;
    try {
      setPending(new Map((await fetchRequestActions(runId)).pending.map((item) => [item.requestId, item.action])));
    } catch {
      setPending(new Map());
    }
  }, [runId]);

  useEffect(() => {
    setPending(new Map());
    void refresh();
  }, [refresh]);

  // Actions leave the run's inbox once the orchestrator records them; poll until they have.
  const waiting = useMemo(() => [...pending.keys()].filter((id) => requests.find((request) => request.id === id)?.status === "open").length, [pending, version]);
  useEffect(() => {
    if (waiting === 0) return undefined;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [waiting, refresh]);

  const submit = useCallback(
    async (requestId: string, action: "fulfill" | "decline", note: string) => {
      if (!runId || !token) throw new Error("This tracker cannot settle requests.");
      await postRequestAction(runId, token, { requestId, action, note });
      setPending((current) => new Map([...current, [requestId, action]]));
    },
    [runId, token],
  );

  const open = useMemo(() => openCount(requests, pending), [version, pending]);
  return { disabled: disabled ?? (token ? undefined : "Read-only"), pending, open, submit };
}
