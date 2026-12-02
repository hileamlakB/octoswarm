import { useEffect, useState } from "react";
import { App } from "./App";
import { fetchInfo, setApiScope, type ServerInfo } from "./lib/api";
import { navigate, useRoute, type Route } from "./lib/router";
import { useTheme } from "./lib/theme";
import { useOverview } from "./lib/useOverview";
import { Crumbs, type Crumb } from "./components/Crumbs";
import { ProjectPage } from "./components/ProjectPage";
import { ProjectsPage } from "./components/ProjectsPage";
import { NewRunPage } from "./components/NewRunPage";
import { SplitView } from "./components/SplitView";
import { TreeSidebar } from "./components/TreeSidebar";
import { EmptyState } from "./components/primitives";
import { BootSkeleton } from "./components/BootSkeleton";
import type { Overview } from "../../src/projects/types";

function crumbsFor(route: Route, overview: Overview | undefined): Crumb[] {
  const items: Crumb[] = [{ label: "Projects", route: {} }];
  if (route.newRun) return [...items, { label: "New run" }];
  if (route.split && (route.pins?.length ?? 0) > 0) return [...items, { label: `Split view (${route.pins?.length})` }];
  if (!route.project) return items;
  const project = overview?.projects.find((item) => item.id === route.project);
  items.push({ label: project?.name ?? route.project, route: { project: route.project } });
  if (route.run) {
    const run = project?.runs.find((item) => item.runId === route.run);
    items.push({ label: run ? run.title : route.run });
  }
  return items;
}

/** One tracker per launch: `ui`/`replay` show one repository's runs; `serve` shows every project. */
export function Root() {
  const [info, setInfo] = useState<ServerInfo>();
  const [loadError, setLoadError] = useState<string>();
  useEffect(() => {
    fetchInfo().then(setInfo, (error: Error) => setLoadError(error.message));
  }, []);
  const multi = info?.projects === true;
  const route = useRoute();
  const { overview, error, nowMs } = useOverview(multi);
  const [theme, toggleTheme] = useTheme();

  if (loadError) {
    return (
      <div className="fatal">
        <EmptyState title={"Can\u2019t reach the tracker server."}>{loadError}</EmptyState>
      </div>
    );
  }
  if (!info) return <BootSkeleton />;
  if (!multi) return <App />;

  const crumbs = <Crumbs items={crumbsFor(route, overview)} />;
  const split = route.split && (route.pins?.length ?? 0) > 0;
  let content;
  if (route.newRun) {
    content = (
      <div className="dz-scroll">
        <NewRunPage overview={overview} projectId={route.project} />
      </div>
    );
  } else if (split) {
    content = <SplitView route={route} overview={overview} nowMs={nowMs} />;
  } else if (route.project && route.run) {
    setApiScope(route.project);
    content = (
      <App
        key={`${route.project}/${route.run}`}
        embedded
        crumbs={crumbs}
        projectId={route.project}
        live={overview?.projects.find((project) => project.id === route.project)?.runs.find((run) => run.runId === route.run)?.live}
        agent={route.agent}
        view={route.view}
        onViewChange={(view) => navigate({ ...route, agent: undefined, view: view === "graph" ? undefined : view })}
      />
    );
  } else if (route.project) {
    content = (
      <div className="dz-scroll">
        <ProjectPage projectId={route.project} overview={overview} nowMs={nowMs} />
      </div>
    );
  } else {
    content = (
      <div className="dz-scroll">
        <ProjectsPage overview={overview} nowMs={nowMs} />
      </div>
    );
  }
  const runView = !route.newRun && !split && route.project !== undefined && route.run !== undefined;

  return (
    <div className="dz-app">
      <TreeSidebar info={info} overview={overview} connection={error} route={route} nowMs={nowMs} theme={theme} onToggleTheme={toggleTheme} />
      <div className="dz-main">
        {!runView && <div className="dz-crumbs">{crumbs}</div>}
        <div className="dz-content">{content}</div>
      </div>
    </div>
  );
}
