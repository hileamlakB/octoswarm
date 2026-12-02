import { useMemo, useRef } from "react";
import { classifyAttempts } from "../../../src/state/abandoned";
import type { RunState } from "../../../src/state/run-state";
import { useHideAbandoned } from "./graphPrefs";

const NONE: ReadonlySet<string> = new Set();
const NO_FOLD: ReadonlyMap<string, string> = new Map();

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

function sameMap(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) if (b.get(key) !== value) return false;
  return true;
}

export interface OldAttempts {
  hide: boolean;
  setHide: (value: boolean) => void;
  /** Abandoned attempts and what they spawned, left out. */
  hidden: ReadonlySet<string>;
  /** Earlier attempts of kept tasks, drawn as the attempt that continued them. */
  folded: ReadonlyMap<string, string>;
}

/**
 * What "Hide old attempts" hides and folds (see `classifyAttempts`): nothing while it is off. Both keep
 * their identity while their contents do not change, so memos keyed on them rebuild only when they must.
 */
export function useAbandoned(state: RunState, version: string): OldAttempts {
  const [hide, setHide] = useHideAbandoned();
  const previous = useRef<{ hidden: ReadonlySet<string>; folded: ReadonlyMap<string, string> }>({ hidden: NONE, folded: NO_FOLD });
  const result = useMemo(() => {
    const next = hide ? classifyAttempts(state) : { hidden: NONE, folded: NO_FOLD };
    const hidden = sameSet(next.hidden, previous.current.hidden) ? previous.current.hidden : next.hidden;
    const folded = sameMap(next.folded, previous.current.folded) ? previous.current.folded : next.folded;
    previous.current = { hidden, folded };
    return previous.current;
  }, [hide, version]);
  return { hide, setHide, hidden: result.hidden, folded: result.folded };
}
