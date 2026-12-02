import { useCallback, useEffect, useRef, useState } from "react";
import type { RunEvent } from "../../../src/events/types";
import { applyEvent, createRunState, settleAbandonedRun, type RunState } from "../../../src/state/run-state";
import { restoreSnapshot, type RunSnapshot } from "../../../src/state/snapshot";
import { fetchEventRange, fetchSnapshot, subscribeEvents } from "./api";

export const SPEEDS = [10, 30, 100, 300] as const;
/** Idle stretches longer than this (in run time) are skipped during playback. */
const MAX_GAP_MS = 8_000;
/** Live events render at most this often: a burst of events is one render, not one per frame. */
export const LIVE_RENDER_MS = 250;
/** Playback renders at most this often; events between renders are still all folded. */
const PLAY_RENDER_MS = 80;
/** A seek this many events forward folds them here; further, or backwards, asks the server. */
export const LOCAL_SEEK_EVENTS = 3_000;
/** Events fetched per playback request. */
const PLAY_CHUNK = 2_000;
/** Scrubbing waits this long for the slider to settle before asking the server. */
const SEEK_DEBOUNCE_MS = 120;

export interface RunView {
  state: RunState;
  /** Changes whenever `state` changes; use as a memo key. */
  version: string;
  /** Events in the run so far. */
  total: number;
  /** Time of the first event and of the latest one (NaN before any). */
  startMs: number;
  endMs: number;
  ready: boolean;
  /** `state` is the first screen only (a lite snapshot) while the whole one loads: no text, memory or messages yet. */
  partial: boolean;
  error?: string;
  /** Events replayed (exclusive end). `null` follows the live end. */
  cursor: number | null;
  setCursor: (cursor: number | null) => void;
  /** Replays the run up to and including the event with this seq. */
  seekSeq: (seq: number) => void;
  /** The state for the cursor is still being fetched; `state` is the previous one. */
  seeking: boolean;
  playing: boolean;
  setPlaying: (playing: boolean) => void;
  speed: number;
  setSpeed: (speed: number) => void;
  /** Current time for elapsed counters: wall clock when live, event time when scrubbing or finished. */
  nowMs: number;
}

interface ReplayPosition {
  cursor: number;
  state: RunState;
}

/**
 * A run's state. It opens on the first screen of the latest state the server folded (a lite
 * snapshot, a few hundred KB), then the whole snapshot, then folds only the events after it, live. Replay is on demand: a seek far away or backwards fetches the state at
 * that point from the server (which folds from its nearest checkpoint); a short seek forward and
 * playback fold the events in between here.
 *
 * `settled` means the server found no live process for this run. A log that then still reads as
 * running lost its final event, so the live end is closed out once it has loaded.
 */
export function useRun(runId: string | undefined, follow: boolean, settled = false, projectId?: string): RunView {
  const liveState = useRef<RunState>(createRunState());
  const total = useRef(0);
  const lastSeq = useRef(0);
  const firstTs = useRef<string | undefined>(undefined);
  const [version, setVersion] = useState(0);
  const [ready, setReady] = useState(false);
  const [partial, setPartial] = useState(false);
  const [error, setError] = useState<string>();
  const [cursor, setCursorState] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<number>(30);
  const [clock, setClock] = useState(Date.now());
  const [seeking, setSeekingState] = useState(false);
  const replay = useRef<ReplayPosition | undefined>(undefined);
  const seekingRef = useRef(false);
  const request = useRef(0);
  const seekTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const inflight = useRef<AbortController | undefined>(undefined);
  const bump = useCallback(() => setVersion((value) => value + 1), []);
  const setSeeking = (value: boolean): void => {
    seekingRef.current = value;
    setSeekingState(value);
  };

  const cancelSeek = (): void => {
    request.current++;
    clearTimeout(seekTimer.current);
    inflight.current?.abort();
    inflight.current = undefined;
  };

  useEffect(() => {
    liveState.current = createRunState();
    total.current = 0;
    lastSeq.current = 0;
    firstTs.current = undefined;
    replay.current = undefined;
    cancelSeek();
    setSeeking(false);
    setReady(false);
    setPartial(false);
    setError(undefined);
    setCursorState(null);
    setPlaying(false);
    bump();
    if (!runId) return undefined;
    let closed = false;
    let unsubscribe: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let scheduled = false;
    let lastRender = 0;
    const render = (): void => {
      if (scheduled) return;
      scheduled = true;
      timer = setTimeout(
        () =>
          requestAnimationFrame(() => {
            scheduled = false;
            lastRender = performance.now();
            if (!closed) bump();
          }),
        Math.max(0, LIVE_RENDER_MS - (performance.now() - lastRender)),
      );
    };
    const controller = new AbortController();
    const load = (snapshot: RunSnapshot): void => {
      liveState.current = restoreSnapshot(snapshot);
      total.current = snapshot.events;
      lastSeq.current = snapshot.seq;
      firstTs.current = snapshot.firstTs;
      setReady(true);
      bump();
    };
    fetchSnapshot(runId, { lite: true }, projectId, controller.signal)
      .then(async (first) => {
        if (closed) return;
        load(first);
        let snapshot = first;
        if (first.lite) {
          setPartial(true);
          snapshot = await fetchSnapshot(runId, {}, projectId, controller.signal);
          if (closed) return;
          load(snapshot);
          setPartial(false);
        }
        if (!follow) return;
        unsubscribe = subscribeEvents(
          runId,
          true,
          {
            onEvents: (batch: RunEvent[]) => {
              let added = false;
              for (const event of batch) {
                if (event.seq <= lastSeq.current) continue;
                lastSeq.current = event.seq;
                total.current++;
                firstTs.current ??= event.ts;
                applyEvent(liveState.current, event);
                added = true;
              }
              if (added) render();
            },
            onReady: () => setError(undefined),
            onError: setError,
          },
          projectId,
          snapshot.seq,
        );
      })
      .catch((reason: Error) => {
        if (!closed && reason.name !== "AbortError") setError(reason.message);
      });
    return () => {
      closed = true;
      controller.abort();
      unsubscribe?.();
      clearTimeout(timer);
      cancelSeek();
    };
  }, [runId, follow, projectId]);

  useEffect(() => {
    if (!ready || partial || !settled || liveState.current.status !== "running") return;
    settleAbandonedRun(liveState.current);
    bump();
  }, [ready, partial, settled]);

  /** Brings the replay to `position`: folds forward here when close, else asks the server. */
  const seek = useCallback(
    async (position: { at: number } | { seq: number }, token: number): Promise<void> => {
      if (!runId) return;
      const current = replay.current;
      const at = "at" in position ? position.at : undefined;
      if (current && at !== undefined && current.cursor === at) {
        setSeeking(false);
        return;
      }
      const controller = new AbortController();
      inflight.current = controller;
      try {
        let next: ReplayPosition;
        if (current && at !== undefined && at > current.cursor && at - current.cursor <= LOCAL_SEEK_EVENTS) {
          const { events } = await fetchEventRange(runId, current.cursor, at, projectId, controller.signal);
          if (token !== request.current) return;
          for (const event of events) applyEvent(current.state, event);
          next = { cursor: current.cursor + events.length, state: current.state };
        } else {
          const snapshot = await fetchSnapshot(runId, position, projectId, controller.signal);
          if (token !== request.current) return;
          next = { cursor: snapshot.events, state: restoreSnapshot(snapshot) };
        }
        replay.current = next;
        setCursorState(next.cursor >= total.current ? null : next.cursor);
        if (next.cursor >= total.current) replay.current = undefined;
        setSeeking(false);
        bump();
      } catch (reason) {
        if (token !== request.current || (reason as Error).name === "AbortError") return;
        setSeeking(false);
        setError((reason as Error).message);
      } finally {
        if (inflight.current === controller) inflight.current = undefined;
      }
    },
    [runId, projectId],
  );

  const setCursor = useCallback(
    (next: number | null) => {
      cancelSeek();
      if (next === null || next >= total.current) {
        replay.current = undefined;
        setSeeking(false);
        setCursorState(null);
        bump();
        return;
      }
      const at = Math.max(0, Math.floor(next));
      const token = request.current;
      setCursorState(at);
      if (replay.current?.cursor === at) {
        setSeeking(false);
        return;
      }
      setSeeking(true);
      const local = replay.current !== undefined && at > replay.current.cursor && at - replay.current.cursor <= LOCAL_SEEK_EVENTS;
      seekTimer.current = setTimeout(() => void seek({ at }, token), local ? 0 : SEEK_DEBOUNCE_MS);
    },
    [seek],
  );

  const seekSeq = useCallback(
    (seq: number) => {
      cancelSeek();
      setPlaying(false);
      setSeeking(true);
      void seek({ seq }, request.current);
    },
    [seek],
  );

  useEffect(() => {
    if (!playing || !runId) return undefined;
    let stopped = false;
    let frame = 0;
    const buffer: RunEvent[] = [];
    let fetching = false;
    let last = performance.now();
    let lastRender = 0;
    let virtual: number | undefined;
    let bufferFor: ReplayPosition | undefined;
    const fill = (position: ReplayPosition): void => {
      if (fetching) return;
      const from = position.cursor + buffer.length;
      if (from >= total.current) return;
      fetching = true;
      fetchEventRange(runId, from, from + PLAY_CHUNK, projectId)
        .then(({ events }) => {
          fetching = false;
          if (stopped || replay.current !== position || position.cursor + buffer.length !== from) return;
          buffer.push(...events);
        })
        .catch((reason: Error) => {
          fetching = false;
          if (!stopped) setError(reason.message);
        });
    };
    const tick = (now: number): void => {
      if (stopped) return;
      const position = replay.current;
      if (!position || seekingRef.current) {
        last = now;
        frame = requestAnimationFrame(tick);
        return;
      }
      if (bufferFor !== position) {
        buffer.length = 0;
        bufferFor = position;
        virtual = undefined;
      }
      if (buffer.length < PLAY_CHUNK / 2) fill(position);
      virtual ??= Date.parse(position.state.lastTs || firstTs.current || new Date().toISOString());
      virtual += (now - last) * speed;
      last = now;
      const next = buffer[0];
      if (next && Date.parse(next.ts) - virtual > MAX_GAP_MS) virtual = Date.parse(next.ts) - 500;
      let moved = 0;
      while (moved < buffer.length && Date.parse((buffer[moved] as RunEvent).ts) <= virtual) moved++;
      if (moved > 0) {
        for (const event of buffer.splice(0, moved)) applyEvent(position.state, event);
        position.cursor += moved;
      }
      if (position.cursor >= total.current) {
        replay.current = undefined;
        setCursorState(null);
        setPlaying(false);
        bump();
        return;
      }
      if (moved > 0 && now - lastRender >= PLAY_RENDER_MS) {
        lastRender = now;
        setCursorState(position.cursor);
        bump();
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      stopped = true;
      cancelAnimationFrame(frame);
      const position = replay.current;
      if (position) setCursorState(position.cursor);
    };
    // Playback restarts only when toggled or the speed changes, not on every cursor move.
  }, [playing, speed, runId, projectId]);

  const position = cursor === null ? undefined : replay.current;
  const state = position?.state ?? liveState.current;
  const isLive = cursor === null && state.status === "running" && follow;
  useEffect(() => {
    if (!isLive) return undefined;
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isLive]);

  const nowMs = isLive ? clock : Date.parse(state.endedAt ?? state.lastTs ?? new Date().toISOString());

  return {
    state,
    version: `${version}:${position ? position.cursor : "live"}`,
    total: total.current,
    startMs: Date.parse(firstTs.current ?? ""),
    endMs: Date.parse(liveState.current.lastTs ?? ""),
    ready,
    partial,
    error,
    cursor,
    setCursor,
    seekSeq,
    seeking,
    playing,
    setPlaying,
    speed,
    setSpeed,
    nowMs: Number.isFinite(nowMs) ? nowMs : clock,
  };
}
