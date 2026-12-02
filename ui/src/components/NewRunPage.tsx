import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { Overview } from "../../../src/projects/types";
import { backendIdentity } from "../lib/backends";
import { fetchCandidates, fetchGoalFile, fetchRepoInfo, startRun, useLaunch, type LaunchCandidate, type LaunchRequest, type ModelChoice, type RepoInfo } from "../lib/launch";
import { navigate } from "../lib/router";
import { Disclosure, EmptyState, MetaList, MetaRow } from "./primitives";
import { SignInForm } from "./SignIn";

const OTHER = "\u0000other";

interface WorkerRow {
  model: string;
  description: string;
}

function Field({ label, htmlFor, hint, aside, children }: { label: string; htmlFor?: string; hint?: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return (
    <div className="field">
      <div className="field-head">
        <label className="field-label" htmlFor={htmlFor}>
          {label}
        </label>
        {aside && <span className="field-aside">{aside}</span>}
      </div>
      {children}
      {hint && <p className="field-hint">{hint}</p>}
    </div>
  );
}

/** A model picker grouped by backend; backends that are not installed are listed but disabled. */
export function ModelSelect({ id, value, onChange, models, empty }: { id?: string; value: string; onChange: (value: string) => void; models: ModelChoice[]; empty?: string }) {
  const known = models.some((group) => group.models.some((entry) => `${group.backend}:${entry.model}` === value));
  return (
    <select id={id} className="field-input field-select" value={value} onChange={(event) => onChange(event.target.value)}>
      {empty !== undefined && <option value="">{empty}</option>}
      {value && !known && <option value={value}>{value}</option>}
      {models.map((group) => (
        <optgroup key={group.backend} label={`${backendIdentity(group.backend).label}${group.installed ? "" : " (not installed)"}`}>
          {group.models.map((entry) => (
            <option key={entry.model} value={`${group.backend}:${entry.model}`} disabled={!group.installed}>
              {`${backendIdentity(group.backend).label} \u00b7 ${entry.model}`}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

function ListEditor({ items, onChange, placeholder, addLabel, label }: { items: string[]; onChange: (items: string[]) => void; placeholder: string; addLabel: string; label: string }) {
  return (
    <div className="list-editor">
      {items.map((item, index) => (
        <div key={index} className="list-row">
          <input
            className="field-input mono"
            value={item}
            aria-label={`${label} ${index + 1}`}
            placeholder={placeholder}
            onChange={(event) => onChange(items.map((current, at) => (at === index ? event.target.value : current)))}
          />
          <button type="button" className="icon-button" aria-label={`Remove ${label.toLowerCase()} ${index + 1}`} title="Remove" onClick={() => onChange(items.filter((_, at) => at !== index))}>
            <RemoveIcon />
          </button>
        </div>
      ))}
      <button type="button" className="text-button list-add" onClick={() => onChange([...items, ""])}>
        {addLabel}
      </button>
    </div>
  );
}

function RemoveIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
      <path d="M4 4l8 8M12 4l-8 8" strokeLinecap="round" />
    </svg>
  );
}

function parseOverrides(text: string): { value?: Record<string, unknown>; error?: string } {
  if (!text.trim()) return {};
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return { error: "Overrides must be a JSON object." };
    return { value: value as Record<string, unknown> };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Invalid JSON" };
  }
}

function hasBudget(overrides: Record<string, unknown> | undefined): string | undefined {
  const budget = overrides?.budget;
  if (typeof budget !== "object" || budget === null) return undefined;
  const parts = Object.entries(budget as Record<string, unknown>)
    .filter(([key]) => key.startsWith("max"))
    .map(([key, value]) => `${key} ${String(value)}`);
  return parts.length > 0 ? parts.join(", ") : undefined;
}

function useRepo(path: string | undefined): { repo?: RepoInfo; error?: string; loading: boolean } {
  const [state, setState] = useState<{ repo?: RepoInfo; error?: string; loading: boolean }>({ loading: false });
  useEffect(() => {
    if (!path) {
      setState({ loading: false });
      return;
    }
    let cancelled = false;
    setState({ loading: true });
    const timer = setTimeout(() => {
      fetchRepoInfo(path).then(
        (repo) => !cancelled && setState({ repo, loading: false }),
        (error: Error) => !cancelled && setState({ error: error.message, loading: false }),
      );
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [path]);
  return state;
}

export function NewRunPage({ overview, projectId }: { overview?: Overview; projectId?: string }) {
  const launch = useLaunch();
  const [candidates, setCandidates] = useState<LaunchCandidate[]>();
  const [candidatesError, setCandidatesError] = useState<string>();
  const [choice, setChoice] = useState<string>("");
  const [customPath, setCustomPath] = useState("");
  const [goal, setGoal] = useState("");
  const [goalSource, setGoalSource] = useState<string>();
  const [goalError, setGoalError] = useState<string>();
  const [title, setTitle] = useState("");
  const [planner, setPlanner] = useState("");
  const [workers, setWorkers] = useState<WorkerRow[]>([]);
  const [gates, setGates] = useState<string[]>([]);
  const [completionGates, setCompletionGates] = useState<string[]>([]);
  const [overrides, setOverrides] = useState("");
  const [step, setStep] = useState<"form" | "review">("form");
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string>();

  useEffect(() => {
    if (!launch.signedIn) return;
    fetchCandidates().then(setCandidates, (error: Error) => setCandidatesError(error.message));
  }, [launch.signedIn]);

  // Preselect the project the page was opened from.
  useEffect(() => {
    if (!candidates || choice) return;
    const project = overview?.projects.find((item) => item.id === projectId);
    if (!project) return;
    const match = candidates.find((candidate) => candidate.path === project.path || candidate.path.endsWith(project.path));
    if (match) setChoice(match.path);
    else {
      setChoice(OTHER);
      setCustomPath(project.path);
    }
  }, [candidates, projectId, overview]);

  const path = choice === OTHER ? customPath.trim() || undefined : choice || undefined;
  const { repo, error: repoError, loading } = useRepo(path);

  useEffect(() => {
    if (!repo) return;
    setPlanner(repo.config.planner ?? "");
    setWorkers(repo.config.workers.map((worker) => ({ model: worker.model, description: worker.description ?? "" })));
    setGates(repo.config.gates ?? repo.suggested.gates);
    setCompletionGates(repo.config.completionGates ?? repo.suggested.completionGates);
  }, [repo?.repo]);

  const parsedOverrides = useMemo(() => parseOverrides(overrides), [overrides]);
  const gateSource = repo
    ? repo.config.gates !== undefined || repo.config.completionGates !== undefined
      ? `From ${repo.config.source ?? "the project's config"}`
      : repo.suggested.sources.length > 0
        ? `Suggested from ${repo.suggested.sources.join("; ")}`
        : "No checks found in the project"
    : undefined;
  const defaultModel = repo?.models.find((group) => group.installed)?.models[0];
  const defaultRunner = defaultModel ? `${repo?.models.find((group) => group.installed)?.backend}:${defaultModel.model}` : "";

  const problems = [
    !path ? "Pick a project folder." : undefined,
    repoError,
    repo && !repo.hasCommits ? "The repository has no commits yet; commit something first." : undefined,
    !goal.trim() ? "Write the goal." : undefined,
    workers.some((worker) => !worker.model) ? "Pick a model for every worker row." : undefined,
    parsedOverrides.error ? `Overrides: ${parsedOverrides.error}` : undefined,
  ].filter((item): item is string => item !== undefined);
  const ready = repo !== undefined && !loading && problems.length === 0;

  const request = (): LaunchRequest => ({
    path: repo?.repo ?? path ?? "",
    goal,
    title: title.trim() || undefined,
    planner: planner || undefined,
    workers: workers.length > 0 ? workers.map((worker) => ({ model: worker.model, description: worker.description.trim() || undefined })) : undefined,
    gates: gates.map((gate) => gate.trim()).filter(Boolean),
    completionGates: completionGates.map((gate) => gate.trim()).filter(Boolean),
    overrides: parsedOverrides.value,
  });

  const start = (): void => {
    setStarting(true);
    setStartError(undefined);
    startRun(request()).then(
      (result) => navigate(result.projectId ? { project: result.projectId, run: result.runId } : {}),
      (error: Error) => {
        setStarting(false);
        setStartError(error.message);
      },
    );
  };

  const loadGoal = (file: string): void => {
    if (!file || !repo) return;
    setGoalError(undefined);
    fetchGoalFile(repo.repo, file).then(
      (result) => {
        setGoal(result.text);
        setGoalSource(result.file);
      },
      (error: Error) => setGoalError(error.message),
    );
  };

  const header = (
    <header className="newrun-head">
      <h1 className="projects-title">New run</h1>
      <p className="newrun-sub">Starts a run in a project folder, the same way <code>octoswarm run</code> does. It keeps running if this dashboard stops.</p>
    </header>
  );

  if (!launch.enabled) {
    return (
      <div className="projects-page newrun">
        {header}
        <EmptyState title="Starting runs from the dashboard is off">
          Restart the dashboard with <code>octoswarm serve --allow-launch</code> to start, stop and resume runs here.
        </EmptyState>
      </div>
    );
  }
  if (!launch.signedIn) {
    return (
      <div className="projects-page newrun">
        {header}
        <div className="form-card">
          <SignInForm />
        </div>
      </div>
    );
  }

  if (step === "review") {
    const values = request();
    const budget = hasBudget(values.overrides);
    return (
      <div className="projects-page newrun">
        {header}
        <div className="form-card">
          <h2 className="form-card-title">Review</h2>
          <MetaList>
            <MetaRow label="Project" mono>
              {values.path}
            </MetaRow>
            {repo?.branch && (
              <MetaRow label="Starts from" mono>
                {repo.branch}
                {!repo.clean && <span className="meta-note"> (uncommitted changes are not included)</span>}
              </MetaRow>
            )}
            {values.title && <MetaRow label="Title">{values.title}</MetaRow>}
            <MetaRow label="Goal">
              <span className="review-goal">{goal.trim().split("\n").slice(0, 6).join("\n")}</span>
              <span className="meta-note">
                {goalSource ? `${goalSource}, ` : ""}
                {goal.length.toLocaleString()} characters
              </span>
            </MetaRow>
            <MetaRow label="Planner" mono={Boolean(values.planner)}>
              {values.planner ?? "Automatic"}
            </MetaRow>
            <MetaRow label="Workers">
              {values.workers?.length ? (
                <ul className="review-list">
                  {values.workers.map((worker) => (
                    <li key={worker.model}>
                      <span className="mono">{worker.model}</span>
                      {worker.description && <span className="meta-note"> {worker.description}</span>}
                    </li>
                  ))}
                </ul>
              ) : (
                "The planner picks per task from every model that works"
              )}
            </MetaRow>
            <MetaRow label="Merge gates">
              {values.gates.length ? (
                <ul className="review-list mono">
                  {values.gates.map((gate) => (
                    <li key={gate}>{gate}</li>
                  ))}
                </ul>
              ) : (
                "None"
              )}
            </MetaRow>
            <MetaRow label="Completion gates">
              {values.completionGates.length ? (
                <ul className="review-list mono">
                  {values.completionGates.map((gate) => (
                    <li key={gate}>{gate}</li>
                  ))}
                </ul>
              ) : (
                "None: the run completes on the planner's word"
              )}
            </MetaRow>
            <MetaRow label="Budget">{budget ?? "No limits"}</MetaRow>
            {values.overrides && (
              <MetaRow label="Overrides" mono>
                <code className="review-json">{JSON.stringify(values.overrides)}</code>
              </MetaRow>
            )}
          </MetaList>
          {startError && <pre className="form-error">{startError}</pre>}
          <div className="form-actions">
            <button type="button" className="button is-quiet" onClick={() => setStep("form")} disabled={starting}>
              Back
            </button>
            <button type="button" className="button is-primary" onClick={start} disabled={starting}>
              {starting ? "Starting\u2026" : "Start run"}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="projects-page newrun">
      {header}
      <div className="form-card">
        <Field label="Project" htmlFor="newrun-project" hint={repo ? <RepoLine repo={repo} /> : loading ? "Reading the project\u2026" : undefined}>
          <select id="newrun-project" className="field-input field-select" value={choice} onChange={(event) => setChoice(event.target.value)}>
            <option value="" disabled>
              {candidates ? "Pick a folder" : "Loading\u2026"}
            </option>
            {(candidates ?? []).map((candidate) => (
              <option key={candidate.path} value={candidate.path}>
                {candidate.name} {"\u2014"} {candidate.path}
              </option>
            ))}
            <option value={OTHER}>Another git repository{"\u2026"}</option>
          </select>
          {choice === OTHER && (
            <input
              className="field-input mono field-gap"
              placeholder="/absolute/path/to/repository"
              aria-label="Repository path"
              value={customPath}
              onChange={(event) => setCustomPath(event.target.value)}
            />
          )}
          {(repoError ?? candidatesError) && <p className="field-error">{repoError ?? candidatesError}</p>}
        </Field>

        <Field
          label="Goal"
          htmlFor="newrun-goal"
          aside={
            repo && repo.goalFiles.length > 0 ? (
              <select className="field-input field-select field-compact" aria-label="Load the goal from a file" value="" onChange={(event) => loadGoal(event.target.value)}>
                <option value="">Load from file{"\u2026"}</option>
                {repo.goalFiles.map((file) => (
                  <option key={file} value={file}>
                    {file}
                  </option>
                ))}
              </select>
            ) : undefined
          }
          hint={goalSource ? `Loaded from ${goalSource}. Edits here are what the run gets.` : "What the run should achieve, and how you will judge it done."}
        >
          <textarea
            id="newrun-goal"
            className="field-input field-textarea"
            rows={12}
            value={goal}
            placeholder="Describe the goal"
            onChange={(event) => setGoal(event.target.value)}
          />
          {goalError && <p className="field-error">{goalError}</p>}
        </Field>

        <Field label="Title" htmlFor="newrun-title" aside="Optional" hint="Shown in the sidebar. Without one, the planner names the run.">
          <input id="newrun-title" className="field-input" maxLength={120} value={title} onChange={(event) => setTitle(event.target.value)} />
        </Field>

        <Field label="Planner" htmlFor="newrun-planner" hint="Automatic uses the first model that passes its probe.">
          <ModelSelect id="newrun-planner" value={planner} onChange={setPlanner} models={repo?.models ?? []} empty="Automatic" />
        </Field>

        <Field label="Worker models" aside="Optional" hint={workers.length === 0 ? "Without a list, the planner picks per task from every model that works." : "The planner picks one per task; the first is the default. A note helps it choose."}>
          <div className="list-editor">
            {workers.map((worker, index) => (
              <div key={index} className="list-row worker-row">
                <ModelSelect
                  value={worker.model}
                  onChange={(model) => setWorkers(workers.map((row, at) => (at === index ? { ...row, model } : row)))}
                  models={repo?.models ?? []}
                  empty="Pick a model"
                />
                <input
                  className="field-input"
                  placeholder="When to use it (optional)"
                  aria-label={`Note for worker model ${index + 1}`}
                  value={worker.description}
                  onChange={(event) => setWorkers(workers.map((row, at) => (at === index ? { ...row, description: event.target.value } : row)))}
                />
                <button type="button" className="icon-button" aria-label={`Remove worker model ${index + 1}`} title="Remove" onClick={() => setWorkers(workers.filter((_, at) => at !== index))}>
                  <RemoveIcon />
                </button>
              </div>
            ))}
            <button type="button" className="text-button list-add" onClick={() => setWorkers([...workers, { model: workers.length === 0 ? defaultRunner : "", description: "" }])}>
              Add a worker model
            </button>
          </div>
        </Field>

        <Field label="Merge gates" aside={gateSource} hint="Checked on each task's branch before it merges. has-commits requires at least one commit.">
          <ListEditor items={gates} onChange={setGates} placeholder="npm test" addLabel="Add a gate" label="Merge gate" />
        </Field>

        <Field label="Completion gates" hint="Run on the integration branch before the run counts as complete.">
          <ListEditor items={completionGates} onChange={setCompletionGates} placeholder="npm run build" addLabel="Add a completion gate" label="Completion gate" />
        </Field>

        <Disclosure summary="Advanced" className="newrun-advanced">
          <Field label="Config overrides" htmlFor="newrun-overrides" hint="JSON merged over the project's config for this run, e.g. concurrency or subagents. No budget or cap applies unless you set one here.">
            <textarea
              id="newrun-overrides"
              className="field-input field-textarea mono"
              rows={5}
              spellCheck={false}
              placeholder={'{ "concurrency": 4 }'}
              value={overrides}
              onChange={(event) => setOverrides(event.target.value)}
            />
            {parsedOverrides.error && <p className="field-error">{parsedOverrides.error}</p>}
          </Field>
        </Disclosure>

        <div className="form-actions">
          {!ready && problems.length > 0 && path && <span className="form-hint">{problems[0]}</span>}
          <button type="button" className="button is-primary" disabled={!ready} onClick={() => setStep("review")}>
            Review
          </button>
        </div>
      </div>
    </div>
  );
}

function RepoLine({ repo }: { repo: RepoInfo }) {
  if (!repo.hasCommits) return <>No commits yet.</>;
  return (
    <>
      Starts from <span className="mono">{repo.branch ?? "a detached HEAD"}</span>
      {repo.clean ? "." : "; uncommitted changes are not included."}
    </>
  );
}
