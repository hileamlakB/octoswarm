import { useEffect, useState, type MouseEvent, type ReactNode } from "react";

/** Something with a live log, or a split-view pin: a run, one agent of a run, or a loop folder. */
export interface LogTarget {
  project: string;
  run?: string;
  agent?: string;
}

/**
 * Where the multi-project tracker is. Without a project: the overview. With a run: its graph view,
 * `agent` selected. `split` shows the pinned runs and loops side by side.
 */
export interface Route {
  project?: string;
  run?: string;
  agent?: string;
  /** Section of the run view (Goal, Agents, Tasks...); absent means the agent graph. */
  view?: string;
  split?: boolean;
  pins?: LogTarget[];
  /** The New run page; `project` preselects its folder. */
  newRun?: boolean;
}

export const MAX_PINS = 4;
const NAVIGATE = "octoswarm:navigate";

export function pinKey(target: LogTarget): string {
  return [target.project, target.run ?? "", target.agent ?? ""].map(encodeURIComponent).join("/").replace(/\/+$/, "");
}

export function parsePin(key: string): LogTarget | undefined {
  const [project, run, agent] = key.split("/").map(decodeURIComponent);
  return project ? { project, run: run || undefined, agent: agent || undefined } : undefined;
}

export function sameTarget(a: LogTarget, b: LogTarget): boolean {
  return pinKey(a) === pinKey(b);
}

export function readRoute(): Route {
  const params = new URLSearchParams(window.location.search);
  const project = params.get("project") ?? undefined;
  if (params.get("new") === "1") return { newRun: true, project };
  return {
    project,
    run: project ? (params.get("run") ?? undefined) : undefined,
    agent: project && params.get("run") ? (params.get("agent") ?? undefined) : undefined,
    view: project && params.get("run") ? (params.get("view") ?? undefined) : undefined,
    split: params.get("split") === "1",
    pins: (params.get("pins") ?? "")
      .split(",")
      .map(parsePin)
      .filter((pin): pin is LogTarget => pin !== undefined)
      .slice(0, MAX_PINS),
  };
}

/** A URL for the route. Pins and `?theme=` carry over unless the route sets pins itself. */
export function routeHref(route: Route): string {
  const current = new URLSearchParams(window.location.search);
  const params = new URLSearchParams();
  if (route.newRun) params.set("new", "1");
  if (route.project) params.set("project", route.project);
  if (route.project && route.run) params.set("run", route.run);
  if (route.project && route.run && route.agent) params.set("agent", route.agent);
  if (route.project && route.run && route.view && route.view !== "graph") params.set("view", route.view);
  if (route.split) params.set("split", "1");
  const pins = route.pins ? route.pins.map(pinKey).join(",") : current.get("pins");
  if (pins) params.set("pins", pins);
  const theme = current.get("theme");
  if (theme) params.set("theme", theme);
  const query = params.toString();
  return `${window.location.pathname}${query ? `?${query}` : ""}`;
}

export function navigate(route: Route): void {
  window.history.pushState(null, "", routeHref(route));
  window.dispatchEvent(new Event(NAVIGATE));
}

/** Adds or removes a pin, keeping the current page. */
export function togglePin(target: LogTarget): void {
  const route = readRoute();
  const pins = route.pins ?? [];
  const next = pins.some((pin) => sameTarget(pin, target)) ? pins.filter((pin) => !sameTarget(pin, target)) : [...pins, target].slice(-MAX_PINS);
  navigate({ ...route, pins: next, split: route.split && next.length > 0 });
}

export function useRoute(): Route {
  const [route, setRoute] = useState(readRoute);
  useEffect(() => {
    const update = (): void => setRoute(readRoute());
    window.addEventListener("popstate", update);
    window.addEventListener(NAVIGATE, update);
    return () => {
      window.removeEventListener("popstate", update);
      window.removeEventListener(NAVIGATE, update);
    };
  }, []);
  return route;
}

/** A real link (middle-click opens a tab) that navigates in place on a plain click. */
export function RouteLink({ route, className, children, title }: { route: Route; className?: string; children: ReactNode; title?: string }) {
  const onClick = (event: MouseEvent<HTMLAnchorElement>): void => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(route);
  };
  return (
    <a href={routeHref(route)} className={className} title={title} onClick={onClick}>
      {children}
    </a>
  );
}

/** Row click that behaves like the row's link: modifier clicks open a new tab. */
export function onRowClick(route: Route) {
  return (event: MouseEvent<HTMLElement>): void => {
    if ((event.target as HTMLElement).closest("a, button")) return;
    if (event.metaKey || event.ctrlKey) window.open(routeHref(route), "_blank");
    else navigate(route);
  };
}
