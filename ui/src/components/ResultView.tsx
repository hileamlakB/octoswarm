import { useEffect, useState } from "react";
import type { RunState } from "../../../src/state/run-state";
import { costCorrected } from "../../../src/state/run-state";
import { efficiency } from "../../../src/state/efficiency";
import { fetchResult, type RunResult } from "../lib/api";
import { costBasis, costBasisNote } from "../lib/backends";
import { agentCountText, formatCost, formatCostOf, formatTokens, plural, statusLabel } from "../lib/format";
import { runDisplayStatus } from "./PageHeader";
import { BackendMark, MetaList, MetaRow, Section, StatusText } from "./primitives";

/** The worker models the user allowed (with their notes) and how many workers and dollars each took. */
function WorkerModels({ state }: { state: RunState }) {
  const used = new Map<string, { backend: string; model: string; workers: number; costUsd: number }>();
  for (const id of state.agentOrder) {
    const agent = state.agents[id];
    if (!agent || agent.role !== "worker") continue;
    const key = `${agent.backend}:${agent.model}`;
    const entry = used.get(key) ?? { backend: agent.backend, model: agent.model, workers: 0, costUsd: 0 };
    entry.workers++;
    entry.costUsd += agent.costUsd;
    used.set(key, entry);
  }
  const fromGoal = (state.runChoices.workerModels ?? []).map((item) => ({ backend: item.slice(0, item.indexOf(":")), model: item.slice(item.indexOf(":") + 1), description: undefined as string | undefined }));
  const allowed = state.settings.workerPool ?? fromGoal;
  if (allowed.length < 2 && used.size < 2) return null;
  const rows = [...allowed.map((item) => ({ ...item, key: `${item.backend}:${item.model}` }))];
  for (const [key, entry] of used) if (!rows.some((row) => row.key === key)) rows.push({ backend: entry.backend, model: entry.model, description: undefined, key });
  return (
    <Section title="Worker models">
      {allowed.length > 0 && <p className="result-muted">{state.settings.workerPool ? "Allowed by your config or --workers" : "Allowed by your goal"}; the planner picked one per task.</p>}
      <ul className="result-catalog">
        {rows.map((row) => {
          const entry = used.get(row.key);
          return (
            <li key={row.key}>
              <BackendMark backend={row.backend} model={row.model} />
              <span className="result-muted">
                {entry ? `${plural(entry.workers, "worker")}, ${formatCost(entry.costUsd)}` : "unused"}
                {row.description ? ` · ${row.description}` : ""}
              </span>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

interface ResultViewProps {
  state: RunState;
  /** Static replays have no server to ask for the git details. */
  live: boolean;
}

export function ResultView({ state, live }: ResultViewProps) {
  const [result, setResult] = useState<RunResult>();
  const [error, setError] = useState<string>();
  const finished = state.status !== "running";

  useEffect(() => {
    if (!live || !state.runId) return;
    fetchResult(state.runId)
      .then((value) => {
        setResult(value);
        setError(undefined);
      })
      .catch((reason: Error) => setError(reason.message));
  }, [live, state.runId, state.status, state.merges.length, state.landed?.toSha]);

  const stats = efficiency(state);
  const outcome = state.landed
    ? `Landed on ${state.landed.branch} at ${state.landed.toSha.slice(0, 7)}`
    : result
      ? `On branch ${result.branch}${finished ? " (not landed)" : ""}`
      : finished
        ? "Not landed"
        : "Run in progress";

  return (
    <div className="result-view">
      <header className="result-header">
        <StatusText status={runDisplayStatus(state.status)}>{statusLabel(state.status)}</StatusText>
        <div className="result-outcome">{outcome}</div>
        {state.finishReason && <div className="result-reason">{state.finishReason.charAt(0).toUpperCase() + state.finishReason.slice(1)}</div>}
      </header>

      {result?.howToRun.length ? (
        <Section title="Try it">
          {result.checkout && <div className="result-muted">cd {result.checkout}</div>}
          <pre className="result-commands">{result.howToRun.join("\n")}</pre>
        </Section>
      ) : null}

      {result && (
        <Section title="Changes" aside={`${plural(result.commits.length, "commit")}, ${plural(result.files.length, "file")}, +${result.added} \u2212${result.removed}`}>
          {result.summary.length > 0 && (
            <ul className="result-list">
              {result.summary.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          )}
          <ul className="result-files">
            {result.files.slice(0, 40).map((file) => (
              <li key={file.path}>
                <span className="result-file">{file.path}</span>
                <span className="result-delta">
                  +{file.added} {"\u2212"}{file.removed}
                </span>
              </li>
            ))}
          </ul>
          {result.note && <div className="result-muted">{result.note}</div>}
        </Section>
      )}
      {error && <div className="result-muted">Git details unavailable: {error}</div>}
      {!live && (
        <div className="result-muted">
          Branch, commits and run instructions need the live tracker. Open this run with <code>octoswarm ui</code> to see them.
        </div>
      )}

      {state.choices.length > 0 && (
        <Section title="Choices">
          <ul className="result-choices">
            {state.choices.map((choice) => (
              <li key={`${choice.revision}-${choice.topic}`}>
                <span className={`choice-source source-${choice.source}`}>{choice.source === "user" ? "you asked" : "planner chose"}</span>
                <span className="choice-text">
                  <strong>{choice.topic}:</strong> {choice.choice}
                  {choice.reason && <span className="result-muted"> {choice.reason}</span>}
                </span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <WorkerModels state={state} />

      <Section title="Efficiency">
        <MetaList>
          <MetaRow label="Agents">
            {agentCountText({ managed: stats.agents.workers, inProcess: stats.agents.subagents })}, {plural(stats.agents.planners, "planner")}
          </MetaRow>
          <MetaRow label="Parallelism">
            {plural(stats.shape.peakAgents, "agent")} at once ({plural(stats.shape.peakWorkers, "worker")}), {plural(stats.shape.maxDepth, "level")} deep
          </MetaRow>
          <MetaRow label="Cost">
            {formatCostOf({ costUsd: stats.cost.total, costUnpriced: state.totals.costUnpriced })}
            {state.totals.costEstimated ? " estimated" : ""}
            {costCorrected(state.totals.costCorrectionUsd) ? `, corrected from ${formatCost(state.totals.costUsd + state.totals.costCorrectionUsd)} logged` : ""}: planning {formatCost(stats.cost.planners)}, workers {formatCost(stats.cost.workers)}, probes{" "}
            {formatCost(stats.cost.harness)}
          </MetaRow>
          <MetaRow label="How counted">{costBasisNote(costBasis(state)) || "No cost yet."}</MetaRow>
          <MetaRow label="Merges">
            {state.merges.filter((merge) => merge.status === "merged").length} merged, {plural(state.merges.filter((merge) => merge.status === "conflict").length, "conflict")}
          </MetaRow>
          {stats.subagentTokens > 0 && <MetaRow label="Subagents">{formatTokens(stats.subagentTokens)} tokens, counted in their workers</MetaRow>}
          {(stats.retries > 0 || stats.wastedCostUsd > 0) && (
            <MetaRow label="Retries">
              {stats.retries}, {formatCost(stats.wastedCostUsd)} spent on failed attempts
            </MetaRow>
          )}
          {stats.noOpWorkers.length > 0 && <MetaRow label="No commits">{stats.noOpWorkers.join(", ")}</MetaRow>}
          {stats.caps.map((cap) => (
            <MetaRow key={`${cap.kind}-${cap.agentId ?? ""}`} label="Limit hit">
              {cap.kind === "agents" ? "Agent" : "Depth"} limit: {cap.used} of {cap.limit}
              {cap.agentId ? `, at ${state.agents[cap.agentId]?.title ?? cap.agentId}` : ""}
            </MetaRow>
          ))}
        </MetaList>
      </Section>

      {state.catalog && (
        <Section title="Available models">
          <p className="result-muted">
            Planner: {state.catalog.planner.backend}, {state.catalog.planner.model}. {state.catalog.planner.reason}
          </p>
          <ul className="result-catalog">
            {state.catalog.backends.flatMap((backend) =>
              backend.models.map((model) => (
                <li key={`${backend.backend}/${model.model}`} className={model.status === "ok" ? "" : "unavailable"}>
                  <BackendMark backend={backend.backend} model={model.model} />
                  <span className="result-muted">{model.status}</span>
                </li>
              )),
            )}
          </ul>
        </Section>
      )}
    </div>
  );
}
