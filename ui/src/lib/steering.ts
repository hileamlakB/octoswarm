import { useCallback } from "react";
import { postSteer } from "./api";

export interface Steering {
  /** Short reason messages cannot be sent from this view; absent when they can. */
  disabled?: string;
  submit: (agentId: string, text: string, interrupt: boolean) => Promise<{ live: boolean }>;
}

export function useSteering(runId: string | undefined, token: string | undefined, disabled: string | undefined): Steering {
  const submit = useCallback(
    async (agentId: string, text: string, interrupt: boolean) => {
      if (!runId || !token) throw new Error("This tracker cannot send messages.");
      const result = await postSteer(runId, token, { agentId, text, interrupt });
      return { live: result.live };
    },
    [runId, token],
  );
  return { disabled: disabled ?? (token ? undefined : "Read-only"), submit };
}
