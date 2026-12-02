import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { AgentNode } from "../../src/state/run-state";
import { ReactFlowProvider } from "@xyflow/react";
import { fetchInfo, fetchRuns, type RunSummary, type ServerInfo } from "./lib/api";
import { useRun } from "./lib/useRun";
import { useTheme } from "./lib/theme";
import { Sidebar, VIEWS, type View } from "./components/Sidebar";
import { PageHeader } from "./components/PageHeader";
import { RunActions } from "./components/RunActions";
import { NeedsYouView } from "./components/NeedsYouView";
import { InboxView } from "./components/InboxView";
import { RequestsView } from "./components/RequestsView";
import { useRequestActions } from "./lib/requestActions";
import { useDesktopNotifications, useHumanInbox } from "./lib/humanInbox";
import { AgentGraph } from "./components/AgentGraph";
import { TaskGraph } from "./components/TaskGraph";
import { Timeline } from "./components/Timeline";
import { MemoryView } from "./components/MemoryView";
import { ResultView } from "./components/ResultView";
import { MessagesView, type MessageTarget } from "./components/MessagesView";
import { LocksView } from "./components/LocksView";
import { GalleryView } from "./components/GalleryView";
import { SidePanel } from "./components/SidePanel";
import { GoalPanel, GoalView } from "./components/GoalView";
import { ReplayBar } from "./components/ReplayBar";
import { GraphToolbar } from "./components/GraphToolbar";
import { EmptyState } from "./components/primitives";
import { needsLabel, runTitleOf } from "./lib/format";
import { GOAL_NODE_ID } from "./lib/flows";
import { useAnswering } from "./lib/answers";
import { useSteering } from "./lib/steering";
import { buildMessageFeed, conversationKey, foldMessagesOf, hideMessagesOf, type MessageItem } from "./lib/messages";
import { useAbandoned } from "./lib/abandoned";
import { kindDimmed, type KindFilter } from "./lib/format";
import { defaultGroupBy, groupAgents, isGroupBy, type AgentGroup, type GroupBy } from "./lib/grouping";
import { GroupBoard } from "./components/GroupBoard";
import { TasksTable } from "./components/TasksTable";
import { TaskPanel } from "./components/TaskPanel";
import { QueueStrip, QueueView } from "./components/Queue";
import { queueView, type StageId } from "./lib/queue";
import { DEFAULT_TASK_SORT, TASK_FILTERS, TASK_GROUP_OPTIONS, isTaskGroupBy, parseTaskSort, taskSortParam, type TaskFilter, type TaskGroupBy, type TaskSort } from "./lib/tasksTable";
import { needsViewAvailable, needsYouCount } from "../../src/state/run-state";

function readParams(): URLSearchParams {
  return new URLSearchParams(window.location.search);
}

function writeParam(key: string, value: string | undefined): void {
  const params = readParams();
  if (value === undefined) params.delete(key);
  else params.set(key, value);
  window.history.replaceState(null, "", `${window.location.pathname}?${params.toString()}`);
}

function isView(value: string | null): value is View {
  return value === "needs" || VIEWS.some((item) => item.id === value);
}

interface AppProps {
  /** Inside the projects shell: no own sidebar, views become tabs, `crumbs` lead back. */
  embedded?: boolean;
  crumbs?: ReactNode;
  /** Agent picked in the projects tree. */
  agent?: string;
  /** Section picked in the projects tree; changes go back through `onViewChange`. */
  view?: string;
  onViewChange?: (view: View) => void;
  /** The project the run belongs to, in the projects shell; Stop, Resume and Add task need it. */
  projectId?: string;
  /** The run's process is alive, as the projects overview last saw it. */
  live?: boolean;
}

/** The run view. */
export function App({ embedded, crumbs, agent, view: routeView, onViewChange, projectId, live }: AppProps = {}) {
  const params = readParams();
  const initialView = params.get("view");
  const [theme, toggleTheme] = useTheme();
  const [info, setInfo] = useState<ServerInfo>();
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [runsLoaded, setRunsLoaded] = useState(false);
  const [runId, setRunId] = useState<string | undefined>(params.get("run") ?? undefined);
  const [view, setLocalView] = useState<View>(isView(initialView) ? initialView : "graph");
  const setView = (next: View): void => {
    setLocalView(next);
    onViewChange?.(next);
  };
  const [selectedId, setSelectedId] = useState<string | undefined>(params.get("agent") ?? undefined);
  const [showDependencies, setShowDependencies] = useState(params.get("deps") === "1");
  const [showMemory, setShowMemory] = useState(params.get("memory") === "1");
  const [messagesOnly, setMessagesOnly] = useState(params.get("msgs") === "1");
  const [messageTarget, setMessageTarget] = useState<MessageTarget>();
  const [graphHighlight, setGraphHighlight] = useState<readonly string[]>();
  const [highlightBackend, setHighlightBackend] = useState<string | undefined>(params.get("backend") ?? undefined);
  const initialKind = params.get("kind");
  const [kindFilter, setKindFilter] = useState<KindFilter>(initialKind === "managed" || initialKind === "in-process" ? initialKind : "all");
  const [loadError, setLoadError] = useState<string>();
  const initialGroup = params.get("group");
  const [groupChoice, setGroupChoice] = useState<GroupBy | undefined>(isGroupBy(initialGroup) ? initialGroup : undefined);
  const [runningOnly, setRunningOnly] = useState(params.get("running") === "1");
  const [openGroups, setOpenGroups] = useState<ReadonlyMap<string, boolean>>(new Map());
  const initialTaskGroup = params.get("tgroup");
  const [taskGroup, setTaskGroup] = useState<TaskGroupBy>(isTaskGroupBy(initialTaskGroup) ? initialTaskGroup : "status");
  const [taskSort, setTaskSort] = useState<TaskSort>(parseTaskSort(params.get("tsort")) ?? DEFAULT_TASK_SORT);
  const [taskFilters, setTaskFilters] = useState<ReadonlySet<TaskFilter>>(new Set((params.get("tfilter") ?? "").split(",").filter((item): item is TaskFilter => TASK_FILTERS.includes(item as TaskFilter))));
  const [taskGraph, setTaskGraph] = useState(params.get("tlayout") === "graph");
  const [panelTaskId, setPanelTaskId] = useState<string>();
  const [queueStage, setQueueStage] = useState<StageId>();

  useEffect(() => {
    fetchInfo().then(setInfo, (error: Error) => setLoadError(error.message));
    fetchRuns()
      .then((runList) => {
        setRuns(runList);
        setRunsLoaded(true);
        setRunId((current) => current ?? runList[0]?.runId);
      })
      .catch((error: Error) => setLoadError(error.message));
  }, []);

  const follow = info?.mode === "live" && params.get("replay") !== "1";
  const summary = runs.find((item) => item.runId === runId);
  const run = useRun(info ? runId : undefined, follow, summary !== undefined && summary.status !== "running");
  const { state, version, nowMs } = run;
  const selected = selectedId ? state.agents[selectedId] : undefined;
  const simulated = summary?.simulated ?? false;
  const readOnly =
    info?.mode !== "live" ? "Recorded run" : simulated ? "Demo run" : !follow || run.cursor !== null ? "Replaying" : state.status === "completed" ? "Run finished" : undefined;
  const answering = useAnswering(info ? runId : undefined, info?.token, readOnly);
  const steering = useSteering(info ? runId : undefined, info?.token, readOnly);
  const humanMessages = state.humanMessages ?? [];
  const inboxReadOnly = info?.mode !== "live" ? "Recorded run" : simulated ? "Demo run" : !follow || run.cursor !== null ? "Replaying" : undefined;
  const humanInbox = useHumanInbox(info ? runId : undefined, info?.token, inboxReadOnly, humanMessages, version);
  const requestActions = useRequestActions(info ? runId : undefined, info?.token, inboxReadOnly, state.resourceRequests ?? [], version);
  const notifications = useDesktopNotifications(humanMessages, version, {
    runKey: runId,
    ready: run.ready,
    enabled: inboxReadOnly === undefined,
    runTitle: runTitleOf(state),
    pending: humanInbox.pending,
    onOpen: () => setView("inbox"),
  });
  const fullFeed = useMemo(() => buildMessageFeed(state), [version]);
  const { hidden, folded } = useAbandoned(state, version);
  const shownFeed = useMemo(() => hideMessagesOf(state, fullFeed, hidden), [fullFeed, hidden]);
  const feed = useMemo(() => foldMessagesOf(state, shownFeed, folded), [shownFeed, folded]);
  const foldedMessages = useMemo(() => feed.items.filter((item) => item.folded).length, [feed]);
  const autoGroup = useMemo(() => (run.ready ? defaultGroupBy(state) : undefined), [runId, run.ready]);
  const groupBy = groupChoice ?? autoGroup ?? "none";
  const groupable = view === "graph" || view === "timeline";
  const groups = useMemo(
    () => (groupBy === "none" || !groupable ? undefined : groupAgents(state, groupBy, { runningOnly, include: hidden.size > 0 ? (agent) => !hidden.has(agent.id) : undefined })),
    [version, groupBy, groupable, runningOnly, hidden],
  );
  useEffect(() => setOpenGroups(new Map()), [groupBy, runId]);
  const isGroupOpen = useCallback((group: AgentGroup): boolean => openGroups.get(group.id) ?? group.counts.running > 0, [openGroups]);
  const toggleGroup = (groupId: string): void => {
    const group = groups?.find((item) => item.id === groupId);
    setOpenGroups((current) => new Map(current).set(groupId, !(current.get(groupId) ?? (group ? group.counts.running > 0 : false))));
  };
  const dimmedOnBoard = (agent: AgentNode): boolean => (highlightBackend !== undefined && agent.backend !== highlightBackend) || kindDimmed(agent, kindFilter);
  const needsYou = needsYouCount(state);
  const needsAvailable = needsViewAvailable(state);

  useEffect(() => {
    if (agent) setSelectedId(agent);
  }, [agent]);

  useEffect(() => {
    if (embedded) setLocalView(isView(routeView ?? null) ? (routeView as View) : "graph");
  }, [routeView]);

  const initialCursor = params.get("at");
  useEffect(() => {
    if (run.ready && initialCursor !== null) run.setCursor(Number(initialCursor));
  }, [run.ready]);

  useEffect(() => writeParam("view", view), [view]);
  useEffect(() => writeParam("agent", selectedId), [selectedId]);
  useEffect(() => writeParam("deps", showDependencies ? "1" : undefined), [showDependencies]);
  useEffect(() => writeParam("memory", showMemory ? "1" : undefined), [showMemory]);
  useEffect(() => writeParam("msgs", messagesOnly ? "1" : undefined), [messagesOnly]);
  useEffect(() => writeParam("backend", highlightBackend), [highlightBackend]);
  useEffect(() => writeParam("kind", kindFilter === "all" ? undefined : kindFilter), [kindFilter]);
  useEffect(() => writeParam("group", groupChoice), [groupChoice]);
  useEffect(() => writeParam("running", runningOnly ? "1" : undefined), [runningOnly]);
  useEffect(() => writeParam("tgroup", taskGroup === "status" ? undefined : taskGroup), [taskGroup]);
  useEffect(() => writeParam("tsort", taskSortParam(taskSort)), [taskSort]);
  useEffect(() => writeParam("tfilter", taskFilters.size > 0 ? [...taskFilters].join(",") : undefined), [taskFilters]);
  useEffect(() => writeParam("tlayout", taskGraph ? "graph" : undefined), [taskGraph]);
  useEffect(() => {
    document.title = state.goal ? `${runTitleOf(state)} \u2013 ${info?.title ?? "Octoswarm"}` : (info?.title ?? "Octoswarm");
  }, [state.goal, state.plannerTitle, info]);

  const selectTask = (taskId: string): void => {
    const agentIds = state.tasks[taskId]?.agentIds ?? [];
    const worker = [...agentIds].reverse().find((id) => state.agents[id]?.role === "worker");
    if (worker) {
      setSelectedId(worker);
      setPanelTaskId(undefined);
    } else if (state.tasks[taskId]) {
      setSelectedId(undefined);
      setPanelTaskId(taskId);
    }
  };
  const selectAgent = (id: string | undefined): void => {
    setSelectedId(id);
    if (id) setPanelTaskId(undefined);
  };
  const queue = useMemo(() => queueView(state, nowMs), [version, nowMs]);
  const showStrip = queue.active && (view === "graph" || view === "tasks" || view === "timeline");

  const openMessages = (target: Omit<MessageTarget, "nonce">): void => {
    setMessageTarget({ ...target, nonce: Date.now() });
    setView("messages");
  };
  const showOnGraph = (item: MessageItem): void => {
    setGraphHighlight(item.agents);
    setSelectedId(undefined);
    setView("graph");
  };
  const replayFrom = (item: MessageItem): void => run.seekSeq(item.seq);
  const selectOnGraph = (id: string | undefined): void => {
    setGraphHighlight(undefined);
    setSelectedId(id);
  };

  const changeRun = (id: string): void => {
    setRunId(id);
    setSelectedId(undefined);
    setGraphHighlight(undefined);
    setMessageTarget(undefined);
    writeParam("run", id);
  };

  if (loadError) {
    return (
      <div className="fatal">
        <EmptyState title="Can\u2019t reach the tracker server.">{loadError}</EmptyState>
      </div>
    );
  }

  const tasksTable = view === "tasks" && !taskGraph;
  const viewLabel = view === "needs" ? needsLabel(state.autonomy) : (VIEWS.find((item) => item.id === view)?.label ?? "");

  return (
    <div className={`app${embedded ? " is-embedded" : ""}`}>
      {!embedded && (
        <Sidebar
          info={info}
          runs={runs}
          runId={runId}
          onRunChange={changeRun}
          state={state}
          view={view}
          onViewChange={setView}
          theme={theme}
          onToggleTheme={toggleTheme}
          needsYou={needsYou}
          needsAvailable={needsAvailable}
          inboxUnread={humanInbox.unread}
          requestsOpen={requestActions.open}
        />
      )}
      <div className="workspace">
        {crumbs && <div className="workspace-crumbs">{crumbs}</div>}
        <PageHeader
          state={state}
          nowMs={nowMs}
          simulated={simulated}
          onHealth={() => {
            setQueueStage(undefined);
            setView("queue");
          }}
          inbox={{ unread: humanInbox.unread, onOpen: () => setView("inbox") }}
          requests={{ open: requestActions.open, onOpen: () => setView("requests") }}
          actions={
            projectId && runId && info?.mode === "live" && !simulated && run.cursor === null ? (
              <RunActions projectId={projectId} runId={runId} state={state} live={(live ?? false) && state.status === "running"} />
            ) : undefined
          }
        />
        {showStrip && (
          <QueueStrip
            queue={queue}
            onOpen={(stage) => {
              setQueueStage(stage);
              setView("queue");
            }}
          />
        )}
        <GraphToolbar
            title={viewLabel}
            state={state}
            controls={{ backends: view === "graph" || view === "timeline", flows: view === "graph" && !groups, legend: view === "graph" || (view === "tasks" && taskGraph) || view === "timeline" }}
            groupBy={groupable ? groupBy : tasksTable ? taskGroup : undefined}
            groupOptions={tasksTable ? TASK_GROUP_OPTIONS : undefined}
            onGroupBy={(value) => (tasksTable ? isTaskGroupBy(value) && setTaskGroup(value) : isGroupBy(value) && setGroupChoice(value))}
            runningOnly={runningOnly}
            onRunningOnly={groupable && (groups || view === "timeline") ? setRunningOnly : undefined}
            showDependencies={showDependencies}
            onDependencies={setShowDependencies}
            showMemory={showMemory}
            onMemory={setShowMemory}
            highlightBackend={highlightBackend}
            onHighlightBackend={setHighlightBackend}
            kindFilter={kindFilter}
            onKindFilter={setKindFilter}
            messagesOnly={messagesOnly}
            onMessagesOnly={setMessagesOnly}
            abandoned={view === "graph" ? { hidden: hidden.size, folded: folded.size, noun: "agent" } : view === "messages" ? { hidden: fullFeed.items.length - shownFeed.items.length, folded: foldedMessages, noun: "message" } : undefined}
          />
        <main className="main">
          <div className="canvas">
            {!run.ready || (run.partial && !(view === "graph" || view === "timeline" || view === "tasks" || view === "queue" || view === "inbox" || view === "requests")) ? (
              runsLoaded && runs.length === 0 && info ? (
                <EmptyState title="No runs yet.">
                  Start one with <code>octoswarm run "your goal"</code>
                </EmptyState>
              ) : (
                <EmptyState title="Loading run\u2026" />
              )
            ) : (
              <ReactFlowProvider>
                {view === "graph" && groups && (
                  <GroupBoard state={state} nowMs={nowMs} groups={groups} isOpen={isGroupOpen} onToggle={toggleGroup} selectedId={selectedId} onSelect={selectOnGraph} dimmed={dimmedOnBoard} runningOnly={runningOnly} />
                )}
                {view === "graph" && !groups && (
                  <AgentGraph
                    state={state}
                    version={version}
                    nowMs={nowMs}
                    selectedId={selectedId}
                    onSelect={selectOnGraph}
                    showDependencies={showDependencies}
                    showMemory={showMemory}
                    highlightBackend={highlightBackend}
                    kindFilter={kindFilter}
                    showGoal
                    feed={feed}
                    messagesOnly={messagesOnly}
                    highlight={graphHighlight}
                    loading={!run.ready}
                    onOpenMessages={(a, b) => openMessages({ conversation: conversationKey(state, a, b) })}
                  />
                )}
                {view === "goal" && <GoalView state={state} />}
                {view === "inbox" && <InboxView state={state} nowMs={nowMs} inbox={humanInbox} notifications={notifications} onSelectAgent={selectAgent} onSelectTask={selectTask} onOpenRequests={() => setView("requests")} />}
                {view === "requests" && <RequestsView state={state} nowMs={nowMs} actions={requestActions} onSelectAgent={selectAgent} onSelectTask={selectTask} />}
                {view === "tasks" && (taskGraph ? (
                  <div className="task-graph-wrap">
                    <TaskGraph state={state} version={version} selectedTaskId={selected?.taskId ?? panelTaskId} onSelectTask={selectTask} />
                    <div className="task-layout-float">
                      <TaskLayoutSwitch graph={taskGraph} onGraph={setTaskGraph} />
                    </div>
                  </div>
                ) : (
                  <TasksTable
                    state={state}
                    version={version}
                    nowMs={nowMs}
                    groupBy={taskGroup}
                    sort={taskSort}
                    onSort={setTaskSort}
                    filters={taskFilters}
                    onFilters={setTaskFilters}
                    selectedTaskId={selected?.taskId ?? panelTaskId}
                    onSelectTask={selectTask}
                    layoutSwitch={<TaskLayoutSwitch graph={taskGraph} onGraph={setTaskGraph} />}
                  />
                ))}
                {view === "queue" && <QueueView state={state} queue={queue} nowMs={nowMs} stage={queueStage} onSelectTask={selectTask} />}
                {view === "timeline" && (
                  <Timeline
                    state={state}
                    version={version}
                    nowMs={nowMs}
                    selectedId={selectedId}
                    onSelect={setSelectedId}
                    highlightBackend={highlightBackend}
                    kindFilter={kindFilter}
                    feed={feed}
                    onOpenMessage={(messageId) => openMessages({ messageId })}
                    groups={groups}
                    isGroupOpen={isGroupOpen}
                    onToggleGroup={toggleGroup}
                    runningOnly={runningOnly}
                  />
                )}
                {view === "memory" && <MemoryView state={state} version={version} onSelectAgent={setSelectedId} />}
                {view === "messages" && (
                  <MessagesView state={state} feed={feed} target={messageTarget} onSelectAgent={setSelectedId} onShowOnGraph={showOnGraph} onReplay={run.total > 0 ? replayFrom : undefined} />
                )}
                {view === "locks" && <LocksView state={state} version={version} nowMs={nowMs} onSelectAgent={setSelectedId} />}
                {view === "gallery" && <GalleryView state={state} version={version} onSelectAgent={setSelectedId} />}
                {view === "result" && <ResultView state={state} live={info?.mode === "live"} />}
                {view === "needs" && <NeedsYouView state={state} version={version} answering={answering} onSelectTask={selectTask} />}
              </ReactFlowProvider>
            )}
          </div>
          {selectedId === GOAL_NODE_ID && view === "graph" && <GoalPanel state={state} onClose={() => setSelectedId(undefined)} steering={steering} onSelect={setSelectedId} />}
          {!selected && panelTaskId && state.tasks[panelTaskId] && (
            <TaskPanel state={state} taskId={panelTaskId} nowMs={nowMs} onClose={() => setPanelTaskId(undefined)} onSelectTask={selectTask} onSelectAgent={selectAgent} />
          )}
          {selected && (
            <SidePanel
              runId={runId}
              state={state}
              agent={selected}
              fullDetail={run.cursor === null}
              version={version}
              nowMs={nowMs}
              onClose={() => setSelectedId(undefined)}
              onSelect={setSelectedId}
              answering={answering}
              steering={steering}
              feed={feed}
              onOpenMessages={(target) => openMessages(target)}
              onSelectTask={selectTask}
            />
          )}
        </main>
        <ReplayBar view={run} live={follow} />
      </div>
    </div>
  );
}

function TaskLayoutSwitch({ graph, onGraph }: { graph: boolean; onGraph: (graph: boolean) => void }) {
  return (
    <div className="segmented" role="group" aria-label="Tasks layout">
      <button type="button" className={graph ? "" : "is-on"} aria-pressed={!graph} onClick={() => onGraph(false)}>
        Table
      </button>
      <button type="button" className={graph ? "is-on" : ""} aria-pressed={graph} onClick={() => onGraph(true)}>
        Graph
      </button>
    </div>
  );
}
