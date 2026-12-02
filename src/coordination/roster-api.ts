/** What the coordination endpoint needs to serve `roster`; the run context implements it from RunState. */
export interface RosterRequest {
  query?: string;
  /** Minutes: also list tasks that finished this recently. */
  includeRecent?: number;
  limit?: number;
}

export interface RosterApi {
  /** The agents running in the run as `callerId` sees them, as compact text. */
  roster(callerId: string, request: RosterRequest): string;
}
