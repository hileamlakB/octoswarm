/**
 * Capability catalog: what this machine can actually run. Lists installed backends, probes the
 * models each one might run, attaches known prices and machine resources, and renders it for the
 * planner, which makes every model and parallelism choice from it.
 */
import { execFileSync } from "node:child_process";
import { cpus, freemem, platform, totalmem } from "node:os";
import { statfsSync } from "node:fs";
import { join } from "node:path";
import { probeBackend, probeSandbox, type ProbeResult } from "../agents/probe.js";
import type { AdapterRegistry } from "../agents/registry.js";
import type { BackendFailure } from "../agents/failure.js";
import type { Config, RoleProfile } from "../config/config.js";
import type { EnvMap } from "../config/env.js";
import type { Pricing } from "../config/pricing.js";
import { adapterPricing } from "../agents/adapter.js";
import { logger } from "../log.js";
import { ProbeCache } from "./probe-cache.js";

/** Models worth probing per backend when nothing else names them. Extend with `catalog.models` in config. */
export const KNOWN_MODELS: Record<string, string[]> = {
  "claude-code": ["claude-opus-5-5", "claude-sonnet-5-5"],
  codex: ["gpt-6-astra", "gpt-5.5"],
  // Ids from `agent models`; any other id the account lists works when named in the goal or config.
  cursor: ["composer-2.5", "claude-opus-5-5-high"],
};

/** Mentions like `cursor:composer-2.5` or `codex/gpt-5.5` in free text (the goal), for known backends. */
export function runnersInText(text: string, backends: readonly string[]): Runner[] {
  const runners: Runner[] = [];
  const pattern = /(?<![\w-])([a-z][a-z-]*)[:/]([A-Za-z0-9][\w.-]*(?:\[[^\]\s]*\])?)/g;
  for (const match of text.matchAll(pattern)) {
    const backend = match[1]!;
    const model = match[2]!.replace(/[.-]+$/, "");
    if (!backends.includes(backend) || !model) continue;
    if (!runners.some((runner) => runner.backend === backend && runner.model === model)) runners.push({ backend, model });
  }
  return runners;
}

/**
 * Bootstrap order for the planner when neither a flag nor the config names one: the first
 * entry that passed its probe plans the run. Override with `--planner` or `catalog.plannerPreference`.
 */
export const PLANNER_PREFERENCE: readonly { backend: string; model: string }[] = [
  { backend: "codex", model: "gpt-6-astra" },
  { backend: "claude-code", model: "claude-opus-5-5" },
  { backend: "codex", model: "gpt-5.5" },
  { backend: "claude-code", model: "claude-sonnet-5-5" },
];

export type ModelStatus = "ok" | "failed" | "unprobed";

export interface CatalogModel {
  model: string;
  status: ModelStatus;
  detail?: string;
  failure?: BackendFailure;
  price?: Pricing;
}

export type SandboxStatus = "ok" | "failed" | "unverified";

/** Result of running one shell command through the backend, as its agents run. */
export interface SandboxCheck {
  status: SandboxStatus;
  /** The model that ran the check. */
  model: string;
  /** Which sandbox was exercised (e.g. "read-only sandbox, as planners run"). */
  label: string;
  detail?: string;
  failure?: BackendFailure;
}

export interface CatalogBackend {
  backend: string;
  command?: string;
  installed: boolean;
  version?: string;
  models: CatalogModel[];
  /** Every model id the account can use, when the CLI lists them (Cursor). */
  accountModels?: string[];
  /** Unset when the backend has no sandbox check, probing is off, or no model passed its probe. */
  sandbox?: SandboxCheck;
}

export interface MachineInfo {
  platform: string;
  cpus: number;
  memoryGb: number;
  freeMemoryGb: number;
  freeDiskGb?: number;
}

export interface Catalog {
  backends: CatalogBackend[];
  machine: MachineInfo;
}

export interface Runner {
  backend: string;
  model: string;
}

export interface CatalogOptions {
  registry: AdapterRegistry;
  config: Config;
  env: EnvMap;
  /** A backend's own environment (`backends.<id>.env`); unset: `env` for every backend. */
  envFor?: (backend: string) => EnvMap;
  cwd: string;
  rawDir: string;
  signal?: AbortSignal;
  /** Call each model with a one-word prompt; otherwise only check that the CLI starts. */
  probe: boolean;
  /** Each real probe, so its usage can be billed. */
  onProbe?: (result: ProbeResult) => void;
  /** More runners to probe, e.g. those the goal names. */
  extraRunners?: readonly Runner[];
}

const round = (value: number): number => Math.round(value * 10) / 10;

/** Available kilobytes from POSIX `df -Pk` output: the column before the capacity percentage. */
export function parseDfAvailableKb(output: string): number | undefined {
  const last = output.trim().split("\n").at(-1) ?? "";
  const match = /\s(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s/.exec(`${last} `);
  return match ? Number(match[3]) : undefined;
}

/**
 * Bytes available to an unprivileged user on the filesystem holding `dir`. `df -Pk` is right on
 * macOS and Linux. statfs is only the fallback: Node exposes f_bsize, which on Linux is the
 * optimal transfer size (1 MiB on some FUSE, network and VM mounts), not the f_frsize unit the
 * block counts use, so bavail * bsize can overstate free space by orders of magnitude.
 */
export function freeDiskBytes(dir: string): number | undefined {
  try {
    const kb = parseDfAvailableKb(execFileSync("df", ["-Pk", dir], { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] }));
    if (kb !== undefined) return kb * 1024;
  } catch (error) {
    logger.debug("df failed; falling back to statfs", { dir, error: error instanceof Error ? error.message : String(error) });
  }
  try {
    const stats = statfsSync(dir);
    return stats.bavail * stats.bsize;
  } catch (error) {
    logger.debug("Could not read free disk space", { dir, error: error instanceof Error ? error.message : String(error) });
    return undefined;
  }
}

export function machineInfo(dir: string): MachineInfo {
  const freeBytes = freeDiskBytes(dir);
  const freeDiskGb = freeBytes === undefined ? undefined : round(freeBytes / 1e9);
  return { platform: platform(), cpus: cpus().length, memoryGb: round(totalmem() / 1e9), freeMemoryGb: round(freemem() / 1e9), freeDiskGb };
}

/** Backends to look at, with the models to try on each. */
function candidates(config: Config, extra: readonly Runner[] = []): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  const add = (backend: string, model?: string): void => {
    const models = result.get(backend) ?? new Set<string>();
    if (model) models.add(model);
    result.set(backend, models);
  };
  for (const backend of config.catalog.discover) {
    add(backend);
    for (const model of KNOWN_MODELS[backend] ?? []) add(backend, model);
  }
  for (const [backend, models] of Object.entries(config.catalog.models)) for (const model of models) add(backend, model);
  for (const profile of Object.values(config.roles)) add(profile.backend, profile.model);
  for (const runner of extra) add(runner.backend, runner.model);
  return result;
}

/** Whether `model` (optionally with bracket parameters) is one the account lists. */
function listed(accountModels: readonly string[], model: string): boolean {
  return accountModels.includes(model) || accountModels.includes(model.replace(/\[.*\]$/, ""));
}

export async function buildCatalog(options: CatalogOptions): Promise<Catalog> {
  const { config, registry } = options;
  const cache = config.catalog.probeCacheHours > 0 ? new ProbeCache(config.catalog.probeCacheHours) : undefined;
  const backends = await Promise.all(
    [...candidates(config, options.extraRunners)].map(async ([backend, models]): Promise<CatalogBackend> => {
      const adapter = registry.get(backend);
      const env = options.envFor?.(backend) ?? options.env;
      let version: string | undefined;
      let missing = "CLI not installed";
      try {
        version = await adapter.version(env);
      } catch (error) {
        missing = `version check failed: ${(error instanceof Error ? error.message : String(error)).trim().split("\n")[0]!.slice(0, 200)}`;
      }
      if (version === undefined) {
        return { backend, command: adapter.command, installed: false, models: [...models].map((model) => ({ model, status: "unprobed", detail: missing })) };
      }
      const accountModels = await adapter.listModels?.(env);
      const probed = await Promise.all(
        [...models].map(async (model): Promise<CatalogModel> => {
          const price = adapterPricing(adapter, config.pricing, model);
          if (accountModels && !listed(accountModels, model)) {
            const detail = `not among the ${accountModels.length} models \`${adapter.command ?? backend} models\` lists for this account`;
            return { model, status: "failed", price, detail, failure: { kind: "unsupported_model", detail } };
          }
          if (!options.probe) return { model, status: "unprobed", price };
          const cached = cache?.get(backend, version, model);
          if (cached) return { model, status: "ok", detail: "probe cached", price };
          const profile: RoleProfile = { ...(Object.values(config.roles).find((role) => role.backend === backend) ?? { backend, model }), backend, model };
          const result = await probeBackend(adapter, profile, {
            env,
            cwd: options.cwd,
            rawLogPath: join(options.rawDir, `probe-${backend}-${model.replace(/[^a-zA-Z0-9_.-]/g, "_")}.jsonl`),
            signal: options.signal,
          });
          options.onProbe?.(result);
          if (result.ok) cache?.set(backend, version, model);
          return result.ok
            ? { model, status: "ok", price, detail: result.reportedModel && result.reportedModel !== model ? `reports ${result.reportedModel}` : undefined }
            : { model, status: "failed", price, failure: result.failure, detail: result.failure?.detail ?? result.error?.slice(0, 200) };
        }),
      );
      const sandbox = options.probe ? await checkSandbox(options, cache, backend, version, probed) : undefined;
      if (sandbox?.failure) {
        for (const model of probed) {
          if (model.status !== "ok") continue;
          model.status = "failed";
          model.failure = sandbox.failure;
          model.detail = "sandbox check failed";
        }
      }
      return { backend, command: adapter.command, installed: true, version, models: probed, ...(accountModels ? { accountModels } : {}), ...(sandbox ? { sandbox } : {}) };
    }),
  );
  cache?.save();
  return { backends, machine: machineInfo(options.cwd) };
}

/** Runs the backend's sandbox check with its first working model. A failure with a known cause disables the backend. */
async function checkSandbox(options: CatalogOptions, cache: ProbeCache | undefined, backend: string, version: string, models: CatalogModel[]): Promise<SandboxCheck | undefined> {
  const adapter = options.registry.get(backend);
  const shellProbe = adapter.shellProbe;
  const model = models.find((entry) => entry.status === "ok")?.model;
  if (!shellProbe || !model) return undefined;
  const { label } = shellProbe;
  const cacheKey = `sandbox-check:${model}:${label}`;
  if (cache?.get(backend, version, cacheKey)) return { status: "ok", model, label, detail: "check cached" };
  const role = Object.values(options.config.roles).find((profile) => profile.backend === backend);
  const result = await probeSandbox(adapter, shellProbe, { ...(role ?? { backend, model }), backend, model }, {
    env: options.envFor?.(backend) ?? options.env,
    cwd: options.cwd,
    rawLogPath: join(options.rawDir, `sandbox-${backend}.jsonl`),
    signal: options.signal,
  });
  options.onProbe?.(result);
  if (result.verified) {
    cache?.set(backend, version, cacheKey);
    return { status: "ok", model, label };
  }
  if (result.ok) {
    logger.warn("Sandbox check inconclusive: the agent ran no shell command", { backend, model });
    return { status: "unverified", model, label, detail: "the agent did not run the check command" };
  }
  const detail = result.failure?.detail ?? result.error?.slice(0, 300);
  return { status: "failed", model, label, detail, failure: result.failure };
}

export function modelEntry(catalog: Catalog, runner: Runner): CatalogModel | undefined {
  return catalog.backends.find((entry) => entry.backend === runner.backend)?.models.find((entry) => entry.model === runner.model);
}

/** Usable runners: probed ok, or installed but not probed (probing disabled). */
export function availableRunners(catalog: Catalog): Runner[] {
  return catalog.backends.flatMap((entry) =>
    entry.installed ? entry.models.filter((model) => model.status !== "failed").map((model) => ({ backend: entry.backend, model: model.model })) : [],
  );
}

export function isAvailable(catalog: Catalog, runner: Runner): boolean {
  return availableRunners(catalog).some((item) => item.backend === runner.backend && item.model === runner.model);
}

/** First runner in `preference` that is available; falls back to any available runner. */
export function choosePlanner(catalog: Catalog, preference: readonly Runner[]): { runner: Runner; reason: string } | undefined {
  const preferred = preference.find((runner) => isAvailable(catalog, runner));
  if (preferred) return { runner: preferred, reason: "first available entry in the planner preference list" };
  const any = availableRunners(catalog)[0];
  return any ? { runner: any, reason: "no preferred planner is available; using the first working model" } : undefined;
}

function priceText(price: Pricing | undefined): string {
  if (!price) return "price unknown";
  const surcharge = price.surchargePerMTok ?? 0;
  return `~$${price.inputPerMTok + surcharge}/$${price.outputPerMTok + surcharge} per MTok in/out`;
}

/** Markdown view of the catalog for the planner brief. */
export function renderCatalog(catalog: Catalog, planner?: Runner): string {
  const rows = catalog.backends.flatMap((entry) =>
    entry.models.map((model) => {
      const state = !entry.installed ? "not installed" : model.status === "ok" ? "available" : model.status === "unprobed" ? "installed, not probed" : `unavailable (${model.detail ?? "probe failed"})`;
      return `| ${entry.backend} | ${model.model} | ${state} | ${priceText(model.price)} |`;
    }),
  );
  const { machine } = catalog;
  const lines = [
    "| backend | model | status | price |",
    "| --- | --- | --- | --- |",
    ...rows,
    "",
    `Machine: ${machine.cpus} CPUs, ${machine.memoryGb} GB RAM (${machine.freeMemoryGb} GB free)${machine.freeDiskGb !== undefined ? `, ${machine.freeDiskGb} GB free disk` : ""}, ${machine.platform}.`,
  ];
  if (planner) lines.push(`You are running on ${planner.backend} / ${planner.model}.`);
  return lines.join("\n");
}
