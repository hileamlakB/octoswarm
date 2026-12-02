import { useSyncExternalStore } from "react";

/** Which way the agent graph flows: left to right, or top down. */
export type GraphDirection = "LR" | "TB";

export const DIRECTION_KEY = "octoswarm.graph.direction";
export const MOTION_KEY = "octoswarm.motion";
export const FOLLOW_KEY = "octoswarm.graph.follow";
export const HIDE_ABANDONED_KEY = "octoswarm.graph.hideAbandoned";

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** The browser globals this module touches, typed locally so it also loads in Node tests. */
const host = globalThis as {
  localStorage?: KeyValueStore;
  matchMedia?: (query: string) => { matches: boolean };
  document?: { documentElement: { dataset: Record<string, string | undefined> } };
};

function browserStorage(): KeyValueStore | undefined {
  try {
    return host.localStorage;
  } catch {
    return undefined;
  }
}

export function readDirection(storage: KeyValueStore | undefined = browserStorage()): GraphDirection {
  return storage?.getItem(DIRECTION_KEY) === "TB" ? "TB" : "LR";
}

export function writeDirection(direction: GraphDirection, storage: KeyValueStore | undefined = browserStorage()): void {
  storage?.setItem(DIRECTION_KEY, direction);
}

function prefersReducedMotion(): boolean {
  return host.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

/** Animations are on unless switched off, or the OS asks for reduced motion and nobody switched them on. */
export function readMotion(storage: KeyValueStore | undefined = browserStorage(), reduced = prefersReducedMotion()): boolean {
  const stored = storage?.getItem(MOTION_KEY);
  if (stored === "on") return true;
  if (stored === "off") return false;
  return !reduced;
}

export function writeMotion(on: boolean, storage: KeyValueStore | undefined = browserStorage()): void {
  storage?.setItem(MOTION_KEY, on ? "on" : "off");
}

/** Whether the camera follows new agents as they appear. Off unless switched on. */
export function readFollow(storage: KeyValueStore | undefined = browserStorage()): boolean {
  return storage?.getItem(FOLLOW_KEY) === "on";
}

export function writeFollow(on: boolean, storage: KeyValueStore | undefined = browserStorage()): void {
  storage?.setItem(FOLLOW_KEY, on ? "on" : "off");
}

/** Whether abandoned attempts (and their messages) are hidden from the graph and message board. On unless switched off. */
export function readHideAbandoned(storage: KeyValueStore | undefined = browserStorage()): boolean {
  return storage?.getItem(HIDE_ABANDONED_KEY) !== "off";
}

export function writeHideAbandoned(on: boolean, storage: KeyValueStore | undefined = browserStorage()): void {
  storage?.setItem(HIDE_ABANDONED_KEY, on ? "on" : "off");
}

/** A tiny shared store so the toolbar and every graph (including split panes) agree without prop drilling. */
function createPref<T>(read: () => T, write: (value: T) => void, apply?: (value: T) => void) {
  let value: T | undefined;
  const listeners = new Set<() => void>();
  const get = (): T => {
    if (value === undefined) {
      value = read();
      apply?.(value);
    }
    return value;
  };
  const set = (next: T): void => {
    value = next;
    write(next);
    apply?.(next);
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  return { get, set, subscribe };
}

const direction = createPref<GraphDirection>(() => readDirection(), (value) => writeDirection(value));

const motion = createPref<boolean>(
  () => readMotion(),
  (value) => writeMotion(value),
  (value) => {
    if (host.document) host.document.documentElement.dataset.motion = value ? "on" : "off";
  },
);

const follow = createPref<boolean>(() => readFollow(), (value) => writeFollow(value));

const hideAbandoned = createPref<boolean>(() => readHideAbandoned(), (value) => writeHideAbandoned(value));

export function useGraphDirection(): [GraphDirection, (value: GraphDirection) => void] {
  return [useSyncExternalStore(direction.subscribe, direction.get), direction.set];
}

/** Whether the graph's camera follows new agents; otherwise it stays where the user left it. */
export function useFollowAgents(): [boolean, (value: boolean) => void] {
  return [useSyncExternalStore(follow.subscribe, follow.get), follow.set];
}

export function useHideAbandoned(): [boolean, (value: boolean) => void] {
  return [useSyncExternalStore(hideAbandoned.subscribe, hideAbandoned.get), hideAbandoned.set];
}

/** Whether animations play. Applied app-wide as `data-motion` on the root element. */
export function useMotion(): [boolean, (value: boolean) => void] {
  return [useSyncExternalStore(motion.subscribe, motion.get), motion.set];
}

/** Sets `data-motion` before first paint so status pulses honour the saved choice everywhere. */
export function initMotion(): void {
  motion.get();
}
