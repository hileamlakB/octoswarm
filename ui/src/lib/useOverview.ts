import { useEffect, useState } from "react";
import type { Overview } from "../../../src/projects/types";
import { subscribeOverview } from "./api";

export interface OverviewView {
  overview?: Overview;
  error?: string;
  /** Ticks every second, for relative times and running wall clocks. */
  nowMs: number;
}

export function useOverview(enabled: boolean): OverviewView {
  const [overview, setOverview] = useState<Overview>();
  const [error, setError] = useState<string>();
  const [nowMs, setNowMs] = useState(Date.now());

  useEffect(() => (enabled ? subscribeOverview(setOverview, setError) : undefined), [enabled]);
  useEffect(() => {
    if (!enabled) return undefined;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [enabled]);

  return { overview, error, nowMs };
}

/** Wall time now: the server's figure plus the time since it was made, while still running. */
export function liveWallMs(wallMs: number | undefined, running: boolean, generatedAt: string | undefined, nowMs: number): number | undefined {
  if (wallMs === undefined) return undefined;
  if (!running || !generatedAt) return wallMs;
  return wallMs + Math.max(0, nowMs - Date.parse(generatedAt));
}
