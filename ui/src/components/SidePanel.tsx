import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentNode, MemoryEntry, RunState, TranscriptItem } from "../../../src/state/run-state";
import { formatTaskHandoffSummary } from "../../../src/state/task-handoff-display";
import { answersForTask, blockedNote, costCorrected } from "../../../src/state/run-state";
import { attemptStatus, attemptsOf } from "../../../src/state/abandoned";
import type { Answering } from "../lib/answers";
import type { Steering } from "../lib/steering";
import { PlannerFeedback, SteerBox, SteerRow } from "./SteerBox";
import { AnswerBox, AnswerList } from "./AnswerBox";
import { DecisionCard, NotesList } from "./Decisions";
import {
  FORK_LABEL,
  agentDisplayStatus,
  agentKind,
  cacheHitRate,
  cacheTitle,
  correctionTitle,
  elapsed,
  formatChars,
  formatCost,
  formatCostOf,
  formatDuration,
  formatShare,
  formatTokens,
  plural,
  roleLabel,
  shortDateTime,
  statusLabel,
  stripProvenance,
  taskDisplayStatus,
  timeOfDay,
} from "../lib/format";
import { entryKind, isHandoffFile, memoryFileLabel, memoryKindHeading } from "../lib/memory";
import { runEventsUrl } from "../lib/api";
import { useAgentDetail } from "../lib/agentDetail";
import { withDetail } from "../lib/withDetail";
import { describeReap, formatBytes } from "../../../src/processes/describe";
import { agentCostBasis, costUnreported } from "../lib/backends";
import { LogView } from "./LogView";
import { TaskLinks } from "./TaskPanel";
import { MessageRow, type MessageActions } from "./MessageRow";
import type { MessageTarget } from "./MessagesView";
import type { MessageFeed, MessageItem } from "../lib/messages";
import { describeToolCall, lastOutputText, liveStatus } from "../lib/activity";
import { Markdown } from "./Markdown";
import { ChevronIcon, CloseIcon } from "./Icons";
import { ArtifactGrid, ArtifactStrip, Lightbox } from "./Artifacts";
import { agentTreeArtifacts, markArtifactsSeen, withArtifacts } from "../lib/artifacts";
import { BackendMark, Disclosure, EmptyState, MetaList, MetaRow, Section, Stat, StatLine, StatusDot, StatusText } from "./primitives";

type Tab = "activity" | "media" | "brief" | "messages" | "memory" | "result" | "files" | "log";

interface SidePanelProps {
  /** Enables the live log tab. */
  runId?: string;
  state: RunState;
  agent: AgentNode;
  version: string;
  nowMs: number;
  onClose: () => void;
  onSelect: (agentId: string) => void;
  answering: Answering;
  steering: Steering;
  feed?: MessageFeed;
  onOpenMessages?: (target: Omit<MessageTarget, "nonce">) => void;
  /** Load the agent's full transcript and brief from the server (the live end, not a replay). */
  fullDetail?: boolean;
  /** Opens another task (its dependencies link to it). */
  onSelectTask?: (taskId: string) => void;
}

/** Prompts longer than this start collapsed. */
const LONG_PROMPT = 360;

const REAP_LABEL = { attempt: "Cleaned up", gate: "Gate cleanup", orphan: "Orphans stopped" } as const;

/** Processes left running when the attempt (or a gate checking it) ended, and stopped then. */
function prunedWorktreeText(task: RunState["tasks"][string] | undefined): string {
  if (task?.pruned?.reason === "merged") return task.branchPruned ? "removed after it merged; its branch was deleted too" : "removed after it merged; its work is in the branch it merged into";
  return task?.branchPruned ? "pruned as abandoned; its branch was deleted too" : "pruned as abandoned; the branch is kept, so it can be recreated";
}

function ReapedRow({ item }: { item: Extract<TranscriptItem, { kind: "reaped" }> }) {
  const what = `${describeReap(item)}${item.gate ? ` · ${item.gate.replace(/^command: /, "")}` : ""}`;
  return (
    <div className="tool-row is-reaped">
      <div className="tool-head" title={`Stopped when ${item.reason === "gate" ? "the gate command" : item.reason === "orphan" ? "the run resumed after a crash" : "the attempt"} ended: ${what}`}>
        <span className="tool-chevron" aria-hidden="true" />
        <span className="tool-name">{REAP_LABEL[item.reason]}</span>
        <span className="tool-input">{what}</span>
        <time className="tool-state">{timeOfDay(item.ts)}</time>
      </div>
    </div>
  );
}

function TranscriptRow({ item, state, agent }: { item: TranscriptItem; state: RunState; agent: AgentNode }) {
  const [open, setOpen] = useState(false);
  if (item.kind === "reaped") return <ReapedRow item={item} />;
  if (item.kind === "steer") return <SteerRow state={state} agent={agent} steerId={item.steerId} text={item.text} ts={item.ts} />;
  if (item.kind === "message") {
    const long = item.role === "user" && item.text.length > LONG_PROMPT;
    return (
      <div className={`message is-${item.role}`}>
        <div className="message-meta">
          <span>{item.role === "assistant" ? "Agent" : "Prompt"}</span>
          <time>{timeOfDay(item.ts)}</time>
        </div>
        {item.role === "assistant" ? (
          <Markdown text={item.text} />
        ) : (
          <>
            <div className={`message-text${long && !open ? " is-clamped" : ""}`}>{item.text}</div>
            {long && (
              <button type="button" className="text-button message-more" onClick={() => setOpen(!open)}>
                {open ? "Show less" : "Show more"}
              </button>
            )}
          </>
        )}
      </div>
    );
  }
  const result = item.ok === undefined ? "pending" : item.ok ? "ok" : "error";
  const coordination = /coordination__(\w+)$/.exec(item.name)?.[1];
  const subject = coordination === "send" ? /"subject"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(item.input)?.[1] : undefined;
  return (
    <div className={`tool-row is-${result}${open ? " is-open" : ""}${coordination ? " is-coordination" : ""}`}>
      <button type="button" className="tool-head" onClick={() => setOpen(!open)} disabled={!item.output} aria-expanded={item.output ? open : undefined}>
        <span className="tool-chevron" aria-hidden="true">{item.output ? <ChevronIcon /> : null}</span>
        <span className="tool-name">{coordination ? describeToolCall(item.name, item.input) : item.name}</span>
        <span className="tool-input">{coordination ? (subject ?? "") : item.input}</span>
        {result === "error" && <span className="tool-state">{coordination === "send" ? "Not sent" : "Failed"}</span>}
        {result === "pending" && <span className="tool-state">Running</span>}
      </button>
      {open && item.output && <pre className="tool-output">{item.output}</pre>}
    </div>
  );
}

/** Messages this agent sent or received, oldest first; planner passes include the mail they read. */
function agentMessages(feed: MessageFeed, agent: AgentNode): MessageItem[] {
  const ids = new Set(feed.byAgent.get(agent.id) ?? []);
  return feed.items.filter((item) => {
    if (item.family === "memory") return false;
    if (ids.has(item.id)) return true;
    return agent.role === "planner" && item.ref.type === "coordination" && item.ref.message.handled?.agentId === agent.id;
  });
}

const PANEL_MESSAGES = 100;

function MessagesTab({ state, agent, feed, actions, onOpenAll }: { state: RunState; agent: AgentNode; feed: MessageFeed; actions: MessageActions; onOpenAll?: () => void }) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [all, setAll] = useState(false);
  const items = agentMessages(feed, agent);
  if (items.length === 0) return <EmptyState compact title="No messages to or from this agent." />;
  const shown = all ? items : items.slice(-PANEL_MESSAGES);
  const toggle = (id: string): void => {
    const next = new Set(open);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setOpen(next);
  };
  return (
    <div className="panel-messages">
      <div className="panel-messages-head">
        <span className="quiet">{plural(items.length, "message")}, oldest first</span>
        {onOpenAll && (
          <button type="button" className="text-button" onClick={onOpenAll}>
            Open in Messages
          </button>
        )}
      </div>
      {shown.length < items.length && (
        <button type="button" className="text-button" onClick={() => setAll(true)}>
          Show {items.length - shown.length} earlier
        </button>
      )}
      <ol className="msg-list">
        {shown.map((item) => (
          <MessageRow key={item.id} state={state} item={item} open={open.has(item.id)} onToggle={() => toggle(item.id)} actions={actions} perspective={agent.id} />
        ))}
      </ol>
    </div>
  );
}

function sliceLabel(source: string): string {
  return isHandoffFile(source) ? `Handoff note from ${memoryFileLabel(source)}` : memoryFileLabel(source);
}

/** Groups what the agent wrote by kind, in a stable reading order. */
function groupAdded(state: RunState, entries: MemoryEntry[]): [string, MemoryEntry[]][] {
  const order = ["decision", "fact", "question", "note", "progress", "handoff"];
  const groups = new Map<string, MemoryEntry[]>();
  for (const entry of entries) {
    if (entry.kind === "plan" || entry.kind === "goal") continue;
    const kind = entryKind(state, entry);
    groups.set(kind, [...(groups.get(kind) ?? []), entry]);
  }
  return [...groups.entries()].sort(([a], [b]) => order.indexOf(a) - order.indexOf(b));
}

/** The brief repeats the agent title as its first heading; the panel already shows it. */
function briefBody(brief: string): string {
  return brief.replace(/^#\s+[^\n]*\n+/, "");
}

function MemoryTab({ state, agent }: { state: RunState; agent: AgentNode }) {
  const given = agent.memoryGiven;
  const totalChars = given.reduce((sum, slice) => sum + slice.chars, 0);
  const cut = given.filter((slice) => slice.fullChars !== undefined).length;
  const added = groupAdded(state, agent.memoryAdded);
  return (
    <div className="panel-sections">
      <Section title="Read when it started" aside={given.length > 0 ? formatChars(totalChars) : undefined}>
        {given.length === 0 ? (
          <p className="quiet">{agent.role === "subagent" ? "Subagents get their context from the agent that started them." : "It started without reading shared memory."}</p>
        ) : (
          <>
            {cut > 0 && (
              <p className="memory-cut-note">
                {cut === 1 ? "One section was" : `${cut} sections were`} cut to fit the brief's memory budget (memoryBudgetChars).
              </p>
            )}
            <ul className="row-list">
              {given.map((slice) => (
                <li key={`${slice.source}-${slice.kind}`} title={slice.source}>
                  <span>{sliceLabel(slice.source)}</span>
                  <span className="row-aside">
                    {slice.fullChars !== undefined ? (
                      <span className="memory-cut" title={slice.omitted ? `${slice.omitted} entries left out` : undefined}>
                        cut: {formatChars(slice.chars)} of {formatChars(slice.fullChars)}
                      </span>
                    ) : (
                      formatChars(slice.chars)
                    )}
                  </span>
                </li>
              ))}
            </ul>
          </>
        )}
      </Section>
      <Section title="Added to memory">
        {added.length === 0 ? (
          <p className="quiet">Nothing yet.</p>
        ) : (
          added.map(([kind, entries]) => (
            <div className="memory-group" key={kind}>
              <h4>{memoryKindHeading(kind)}</h4>
              <ul className="prose-list">
                {entries.map((entry) => (
                  <li key={entry.seq}>{entry.kind === "handoff" ? `Wrote ${memoryFileLabel(entry.file)}` : stripProvenance(entry.text)}</li>
                ))}
              </ul>
            </div>
          ))
        )}
      </Section>
    </div>
  );
}

/** The decisions and notes this agent left, below its handoff or blocker note. */
function AgentAsks({ state, agent, answering }: { state: RunState; agent: AgentNode; answering: Answering }) {
  const decisions = state.questions.filter((question) => question.agentId === agent.id);
  const notes = state.notes.filter((note) => note.agentId === agent.id);
  if (decisions.length === 0 && notes.length === 0) return null;
  return (
    <>
      {decisions.length > 0 && (
        <Section title={decisions.length === 1 ? "Decision" : "Decisions"}>
          <ul className="decision-list">
            {decisions.map((question) => (
              <li key={question.ref}>
                <DecisionCard state={state} question={question} answering={answering} showSource={false} />
              </li>
            ))}
          </ul>
        </Section>
      )}
      <NotesList state={state} notes={notes} showSource={false} />
    </>
  );
}

function ResultTab({ state, agent, answering }: { state: RunState; agent: AgentNode; answering: Answering }) {
  if (agent.handoff?.kind === "blocked" && agent.taskId) {
    const taskId = agent.taskId;
    const open = state.tasks[taskId]?.status === "blocked" && blockedNote(state, taskId)?.agentId === agent.id;
    const pending = answering.pending.filter((answer) => answer.taskId === taskId && !answer.questionRef);
    return (
      <div className="panel-sections">
        <div className="result is-blocked">
          <Markdown text={agent.handoff.content} />
        </div>
        <AnswerList answers={answersForTask(state, taskId).filter((answer) => !answer.questionRef)} pending={pending} />
        {open && <AnswerBox key={agent.id} target={taskId} actions={["requeue", "cancel", "note"]} answering={answering} />}
        <AgentAsks state={state} agent={agent} answering={answering} />
      </div>
    );
  }
  if (agent.handoff) {
    return (
      <div className="panel-sections">
        <div className="result">
          <Markdown text={agent.handoff.content} />
        </div>
        <AgentAsks state={state} agent={agent} answering={answering} />
      </div>
    );
  }
  if (agent.summary) return <Markdown text={agent.summary} />;
  return <EmptyState compact title={agent.status === "running" ? "Still working." : "No result was returned."} />;
}

function FilesTab({ agent }: { agent: AgentNode }) {
  return (
    <div className="panel-sections">
      {agent.diffStat && (
        <Section title="Changes" aside={plural(agent.diffStat.commits, "commit")}>
          <table className="diffstat">
            <tbody>
              {agent.diffStat.files.map((file) => (
                <tr key={file.path}>
                  <td className="mono">{file.path}</td>
                  <td className="added">+{file.added}</td>
                  <td className="removed">{"\u2212"}{file.removed}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
      )}
      <Section title="Files it touched">
        {agent.files.length === 0 ? (
          <p className="quiet">None recorded.</p>
        ) : (
          <ul className="row-list mono">
            {agent.files.map((file) => (
              <li key={file}>{file}</li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}

export function SidePanel({ runId, state, agent, version, nowMs, onClose, onSelect, answering, steering, feed, onOpenMessages, fullDetail = false, onSelectTask }: SidePanelProps) {
  const detail = useAgentDetail(runId, agent.id, fullDetail);
  const full = useMemo(() => withDetail(agent, detail), [version, agent.id, detail]);
  const kind = agentKind(agent);
  const steerable = kind !== undefined && agent.status === "running" && state.status === "running";
  const needsAnswer = agent.taskId !== undefined && state.tasks[agent.taskId]?.status === "blocked" && agent.handoff?.kind === "blocked";
  const [tab, setTab] = useState<Tab>(needsAnswer ? "result" : "activity");
  useEffect(() => {
    if (needsAnswer) setTab("result");
  }, [agent.id]);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const status = agentDisplayStatus(agent.status);
  const parent = agent.parentId ? state.agents[agent.parentId] : undefined;
  const task = agent.taskId ? state.tasks[agent.taskId] : undefined;
  const attempts = agent.role === "worker" ? attemptsOf(state, agent.id) : [];
  const tokens = agent.usage.inputTokens + agent.usage.outputTokens;
  const artifacts = useMemo(() => agentTreeArtifacts(state, agent.id), [version, agent.id]);
  const trace = useMemo(() => withArtifacts(full.transcript, artifacts), [full, artifacts]);
  const [openArtifact, setOpenArtifact] = useState<string>();
  useEffect(() => markArtifactsSeen(state.runId, agent.id, artifacts.length), [state.runId, agent.id, artifacts.length]);

  useEffect(() => {
    const element = scroller.current;
    if (element && tab === "activity" && stick.current) element.scrollTop = element.scrollHeight;
  }, [version, tab, agent.id]);

  useEffect(() => {
    if (scroller.current && tab !== "activity") scroller.current.scrollTop = 0;
  }, [tab, agent.id]);

  useEffect(() => {
    const close = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !event.defaultPrevented && !(event.target instanceof HTMLInputElement) && !(event.target instanceof HTMLTextAreaElement)) onClose();
    };
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, [onClose]);

  const tabs: { id: Tab; label: string }[] = [
    { id: "activity", label: "Activity" },
    ...(artifacts.length > 0 ? [{ id: "media" as const, label: `Media ${artifacts.length}` }] : []),
    ...(full.brief ? [{ id: "brief" as const, label: "Brief" }] : []),
    ...(feed ? [{ id: "messages" as const, label: "Messages" }] : []),
    { id: "memory", label: "Memory" },
    { id: "result", label: agent.handoff?.kind === "blocked" ? "Blocker" : "Result" },
    { id: "files", label: "Files" },
    ...(runId ? [{ id: "log" as const, label: "Log" }] : []),
  ];
  const active = tabs.some((item) => item.id === tab) ? tab : "activity";
  const live = liveStatus(agent, nowMs);

  return (
    <aside className="side-panel" aria-label={`${agent.title} details`}>
      <header className="panel-head">
        <div className="panel-title-row">
          <h2 className="panel-title">{agent.title}</h2>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close details" title="Close (Esc)">
            <CloseIcon />
          </button>
        </div>
        <div className="panel-sub">
          <StatusText status={status} />
          <span className="panel-role">{roleLabel(agent.role)}</span>
          {kind && <span className={`kind-badge kind-${kind}`} title={kind === "managed" ? "Own process, worktree, gates and merge" : "Runs inside its parent's process"}>{kind}</span>}
          {agent.role !== "orchestrator" && <BackendMark backend={agent.backend} model={agent.model} />}
        </div>
        <StatLine className="panel-stats">
          <Stat value={formatDuration(elapsed(agent.spawnedAt, agent.finishedAt, nowMs))} label={agent.finishedAt ? "total" : "so far"} />
          {tokens > 0 && <Stat value={formatTokens(tokens)} label="tokens" />}
          {agent.rolledUp ? <Stat value="Cost" label="counted in parent" /> : costUnreported(agent) ? <Stat value="Cost" label="not reported by Cursor" title="Not in the run total" /> : (agent.costUsd > 0 || agent.costUnpriced) && <Stat value={formatCostOf(agent)} label={[agent.costUnpriced ? "cost (no price for this model)" : agentCostBasis(agent), costCorrected(agent.costCorrectionUsd) ? "corrected" : ""].filter(Boolean).join(" · ")} title={correctionTitle(agent.costCorrectionUsd)} />}
          {agent.toolCalls > 0 && <Stat value={agent.toolCalls} label={agent.toolCalls === 1 ? "tool call" : "tool calls"} />}
          {!agent.rolledUp && cacheHitRate(agent.usage) !== undefined && <Stat value={formatShare(cacheHitRate(agent.usage)!)} label="from cache" title={cacheTitle(agent)} />}
        </StatLine>
        {agent.status === "running" && (live || agent.activity) && (
          <p className="panel-now">
            <StatusDot status="running" label="" />
            <span>{live?.text ?? agent.activity}</span>
            {live && agent.progress && <span className="panel-now-detail">{lastOutputText(live.quietFor)}</span>}
          </p>
        )}
        <Disclosure summary="Details" className="panel-details">
          <MetaList>
            {parent && (
              <MetaRow label="Started by">
                <button type="button" className="link" onClick={() => onSelect(parent.id)}>
                  {parent.title}
                </button>
              </MetaRow>
            )}
            {task && (
              <MetaRow label="Task" copy={task.spec.id}>
                <span className="meta-task">
                  {task.spec.title !== agent.title && <span>{task.spec.title}</span>}
                  <StatusText status={taskDisplayStatus(task.status)}>{statusLabel(task.status)}</StatusText>
                </span>
              </MetaRow>
            )}
            {task && task.attempt > 1 && <MetaRow label="Attempt">{task.attempt}</MetaRow>}
            {task && task.spec.dependsOn.length > 0 && (
              <MetaRow label="Depends on">
                <TaskLinks state={state} ids={task.spec.dependsOn} onSelectTask={onSelectTask} />
              </MetaRow>
            )}
            {task?.handoff && (() => {
              const summary = formatTaskHandoffSummary(task.handoff);
              return summary.length > 0 ? <MetaRow label="Pre-merge handoff">{summary.join(" · ")}</MetaRow> : null;
            })()}
            {task?.spec.profileReason && <MetaRow label="Why this model">{task.spec.profileReason}</MetaRow>}
            {task?.escalations?.map((step) => (
              <MetaRow key={`${step.attempt}-${step.to}`} label="Escalated">
                <span className="meta-escalation">
                  <span>
                    {step.from} → {step.to} for attempt {step.attempt}
                  </span>
                  <span className="meta-escalation-reason">{step.reason}</span>
                </span>
              </MetaRow>
            ))}
            <MetaRow label="Started">{shortDateTime(agent.spawnedAt)}</MetaRow>
            {agent.resumedFrom && (
              <MetaRow label="Session" copy={agent.resumedFrom} mono>
                continued from the interrupted attempt
              </MetaRow>
            )}
            {agent.fork && (
              <MetaRow label="Session" copy={agent.fork.from} mono>
                {FORK_LABEL[agent.fork.kind]}
                {agent.fork.fromAgent && state.agents[agent.fork.fromAgent] && (
                  <>
                    {" "}
                    <button type="button" className="link" onClick={() => onSelect(agent.fork!.fromAgent!)}>
                      ({agent.fork.fromAgent})
                    </button>
                  </>
                )}
              </MetaRow>
            )}
            {agent.firstRequest && agent.firstRequest.inputTokens > 0 && (
              <MetaRow label="First request">
                {`${agent.firstRequest.costUsd !== undefined ? `${formatCost(agent.firstRequest.costUsd)}, ` : ""}${formatShare(agent.firstRequest.cachedInputTokens / agent.firstRequest.inputTokens)} of ${formatTokens(agent.firstRequest.inputTokens)} tokens from cache`}
              </MetaRow>
            )}
            {agent.hung && <MetaRow label="Stopped">no output for too long</MetaRow>}
            {agent.lingered && <MetaRow label="Stopped">process stayed alive after its final result; result kept</MetaRow>}
            {agent.reaped && agent.reaped.processes > 0 && (
              <MetaRow label="Cleaned up">
                {plural(agent.reaped.processes, "leftover process", "leftover processes")}
                {agent.reaped.freedBytes > 0 ? `, ${formatBytes(agent.reaped.freedBytes)}` : ""}
              </MetaRow>
            )}
            {agent.status === "running" && agent.lastOutputAt && nowMs - Date.parse(agent.lastOutputAt) > 120_000 && (
              <MetaRow label="Last output">{formatDuration(nowMs - Date.parse(agent.lastOutputAt))} ago</MetaRow>
            )}
            {agent.branch && (
              <MetaRow label="Branch" copy={agent.branch} mono>
                {agent.branch.split("/").pop()}
              </MetaRow>
            )}
            {agent.worktreePruned && (
              <MetaRow label="Worktree">{prunedWorktreeText(agent.taskId ? state.tasks[agent.taskId] : undefined)}</MetaRow>
            )}
            <MetaRow label="Agent ID" copy={agent.id} mono>
              {agent.id}
            </MetaRow>
          </MetaList>
        </Disclosure>
        {attempts.length > 1 && (
          <Disclosure summary={`Attempts (${attempts.length})`} className="panel-details" defaultOpen>
            <ol className="attempt-list">
              {attempts.map(({ agent: attempt, number, sessionContinued }) => (
                <li key={attempt.id} className={attempt.id === agent.id ? "is-current" : undefined}>
                  {attempt.id === agent.id ? (
                    <span className="attempt-name">Attempt {number}</span>
                  ) : (
                    <button type="button" className="link attempt-name" onClick={() => onSelect(attempt.id)}>
                      Attempt {number}
                    </button>
                  )}
                  {attemptStatus(state, attempt) === "superseded" ? <StatusText status={agentDisplayStatus("interrupted")}>Superseded</StatusText> : <StatusText status={agentDisplayStatus(attempt.status)}>{statusLabel(attempt.status)}</StatusText>}
                  <span className="attempt-meta">
                    {shortDateTime(attempt.spawnedAt)}, {formatDuration(elapsed(attempt.spawnedAt, attempt.finishedAt, nowMs))}
                    {attempt.costUsd > 0 ? `, ${formatCostOf(attempt)}` : ""}
                  </span>
                  {sessionContinued !== undefined && <span className="attempt-meta">{sessionContinued ? "session continued" : "next started fresh"}</span>}
                </li>
              ))}
            </ol>
          </Disclosure>
        )}
        <div className="tabs" role="tablist" aria-label="Agent details">
          {tabs.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active === item.id}
              className={`tab${active === item.id ? " is-active" : ""}`}
              onClick={() => setTab(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </header>
      {active === "log" && runId ? (
        <div className="panel-log" role="tabpanel">
          <LogView target={{ project: "", run: runId, agent: agent.id }} eventsUrl={runEventsUrl(runId, agent.id)} compact />
        </div>
      ) : (
      <div
        className="panel-body"
        role="tabpanel"
        ref={scroller}
        onScroll={(event) => {
          const element = event.currentTarget;
          stick.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
        }}
      >
        {active === "activity" &&
          (trace.length === 0 ? (
            <EmptyState compact title="No activity yet." />
          ) : (
            trace.map((entry) =>
              entry.kind === "item" ? (
                <TranscriptRow key={entry.item.seq} item={entry.item} state={state} agent={agent} />
              ) : (
                <ArtifactStrip key={`a${entry.seq}`} state={state} items={entry.items} onOpen={(item) => setOpenArtifact(item.id)} />
              ),
            )
          ))}
        {active === "media" && <ArtifactGrid state={state} items={[...artifacts].reverse()} onOpen={(item) => setOpenArtifact(item.id)} compact showAgent={artifacts.some((item) => item.agentId !== agent.id)} />}
        {active === "activity" && steerable && <SteerBox key={agent.id} agent={agent} steering={steering} />}
        {active === "activity" && (agent.role === "planner" || agent.role === "orchestrator") && <PlannerFeedback state={state} steering={steering} onSelect={onSelect} />}
        {active === "brief" && full.brief && (
          <div className="brief">
            <Markdown text={briefBody(full.brief)} />
          </div>
        )}
        {active === "messages" && feed && (
          <MessagesTab
            key={agent.id}
            state={state}
            agent={agent}
            feed={feed}
            actions={{ onOpen: (messageId) => onOpenMessages?.({ messageId }), onSelectAgent: onSelect }}
            onOpenAll={onOpenMessages ? () => onOpenMessages({ agentId: agent.id }) : undefined}
          />
        )}
        {active === "memory" && <MemoryTab state={state} agent={agent} />}
        {active === "result" && <ResultTab state={state} agent={agent} answering={answering} />}
        {active === "files" && <FilesTab agent={agent} />}
      </div>
      )}
      {openArtifact && <Lightbox state={state} items={artifacts} startId={openArtifact} onClose={() => setOpenArtifact(undefined)} />}
    </aside>
  );
}
