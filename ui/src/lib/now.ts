import { createContext, useContext } from "react";

/** The graph's clock: wall time while live, the replay cursor's time otherwise. */
export const NowContext = createContext<number>(0);

export function useNow(): number {
  return useContext(NowContext);
}
