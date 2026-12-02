import { useCallback, useEffect, useState } from "react";
import { fetchPendingAnswers, postAnswer, type AnswerAction, type PendingAnswer } from "./api";

export interface Answering {
  /** Short reason answers cannot be sent from this view; absent when they can. */
  disabled?: string;
  /** A running orchestrator applies answers now; otherwise `octoswarm resume` does. */
  live: boolean;
  /** Answers sent but not applied yet. */
  pending: PendingAnswer[];
  submit: (target: string, text: string, action: AnswerAction) => Promise<{ live: boolean }>;
}

const POLL_MS = 1500;

export function useAnswering(runId: string | undefined, token: string | undefined, disabled: string | undefined): Answering {
  const [pending, setPending] = useState<PendingAnswer[]>([]);
  const [live, setLive] = useState(false);

  const refresh = useCallback(async () => {
    if (!runId) return;
    try {
      const result = await fetchPendingAnswers(runId);
      setPending(result.pending);
      setLive(result.live);
    } catch {
      setPending([]);
    }
  }, [runId]);

  useEffect(() => {
    setPending([]);
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (pending.length === 0) return undefined;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [pending.length, refresh]);

  const submit = useCallback(
    async (target: string, text: string, action: AnswerAction) => {
      if (!runId || !token) throw new Error("This tracker cannot send answers.");
      const result = await postAnswer(runId, token, { target, text, action });
      setPending((current) => [...current, result]);
      setLive(result.live);
      return { live: result.live };
    },
    [runId, token],
  );

  return { disabled: disabled ?? (token ? undefined : "Read-only"), live, pending, submit };
}
