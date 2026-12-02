/** What the coordination endpoint needs to serve `headroom`; the run's resource monitor implements it. */
export interface ResourcesApi {
  /** Memory, processes, CPU, running and queued agents, admission and heavy commands, in plain words. */
  headroom(): unknown;
  /** One sentence for tool results near or past the machine's limits; undefined while there is room. */
  warning(): string | undefined;
}
