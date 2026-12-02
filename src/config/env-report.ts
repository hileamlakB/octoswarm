import { ConfigError, workerProfiles, type Config } from "./config.js";
import { scopedEnv, type EnvTarget, type ResolvedEnv } from "./env.js";

export interface EnvReportOptions {
  /** `planner`, `critic`, `gates`, or a role profile (`worker`, a pool profile); unset: all of them. */
  role?: string;
  /** Run the agents on this backend instead of their profile's. */
  backend?: string;
  showValues?: boolean;
}

interface ReportTarget {
  label: string;
  target: EnvTarget;
}

const MASK = "****";

/** Every variable name the config sets or removes, at any scope. */
export function configuredEnvNames(config: Pick<Config, "env">): string[] {
  const { env } = config;
  const scopes = [{ vars: env.vars }, env.gates, ...Object.values(env.agents), ...Object.values(env.backends), ...Object.values(env.profiles)];
  return [...new Set(scopes.flatMap((scope) => Object.keys(scope?.vars ?? {})))].sort();
}

function criticTarget(config: Config, backend?: string): ReportTarget {
  const named = config.planning.criticModel;
  const profile = named && config.roles[named] ? named : "planner";
  const runner = named && !config.roles[named] && named.includes(":") ? named.slice(0, named.indexOf(":")) : undefined;
  const chosen = backend ?? runner ?? config.roles[profile]?.backend ?? config.roles.planner.backend;
  return { label: `critic: ${chosen}, profile "${profile}"`, target: { kind: "critic", backend: chosen, profile } };
}

function reportTargets(config: Config, options: EnvReportOptions): ReportTarget[] {
  const profileTarget = (name: string): ReportTarget => {
    const kind = name === "planner" ? "planner" : "worker";
    const backend = options.backend ?? config.roles[name]!.backend;
    return { label: `${kind}: ${backend}, profile "${name}"`, target: { kind, backend, profile: name } };
  };
  const gates: ReportTarget = { label: "gates: gate, test and check commands", target: { kind: "gates" } };
  if (options.role !== undefined) {
    if (options.role === "gates") return [gates];
    if (options.role === "critic") return [criticTarget(config, options.backend)];
    if (config.roles[options.role]) return [profileTarget(options.role)];
    throw new ConfigError(`--role must be planner, critic, gates or a role profile (${Object.keys(config.roles).join(", ")}), got ${JSON.stringify(options.role)}`);
  }
  const workers = [...new Set(["worker", ...workerProfiles(config)])].filter((name) => name !== "planner" && config.roles[name]);
  return [profileTarget("planner"), ...(config.planning.critic === "off" ? [] : [criticTarget(config, options.backend)]), ...workers.map(profileTarget), gates];
}

/**
 * What `octoswarm env` prints: for each agent kind and profile (or the one asked for), the
 * variables its CLI gets beyond the plain host environment and where each came from. Values are
 * masked unless `showValues`.
 */
export function formatEnvReport(config: Config, base: ResolvedEnv, options: EnvReportOptions = {}): string {
  const lines: string[] = [];
  for (const { label, target } of reportTargets(config, options)) {
    const scoped = scopedEnv(config.env, base, target);
    const names = Object.keys(scoped.env).sort();
    const shown = names.filter((name) => !config.env.inherit || scoped.sources[name] !== "host");
    const width = Math.max(4, ...shown.map((name) => name.length));
    const sourceWidth = Math.max(6, ...shown.map((name) => scoped.sources[name]!.length));
    lines.push(label);
    if (shown.length > 0) lines.push(`  ${"NAME".padEnd(width)}  ${"SOURCE".padEnd(sourceWidth)}  VALUE`);
    for (const name of shown) lines.push(`  ${name.padEnd(width)}  ${scoped.sources[name]!.padEnd(sourceWidth)}  ${options.showValues ? scoped.env[name] : MASK}`);
    const inherited = names.length - shown.length;
    if (inherited > 0) lines.push(`  + ${inherited} more from the host environment (env.inherit is true)`);
    if (shown.length === 0 && inherited === 0) lines.push("  (empty)");
    for (const entry of scoped.unset) lines.push(`  - ${entry.name} removed by ${entry.source}`);
    lines.push("");
  }
  const passthrough = [config.env.passthrough, config.env.gates.passthrough, ...Object.values(config.env.agents).map((scope) => scope?.passthrough ?? []), ...Object.values(config.env.backends).map((scope) => scope.passthrough), ...Object.values(config.env.profiles).map((scope) => scope.passthrough)].flat();
  if (config.env.inherit && passthrough.length > 0) lines.push("Note: env.inherit is true, so every host variable is passed and the passthrough lists only label them; set env.inherit to false to pass only those.");
  lines.push("Octoswarm also sets OCTOSWARM_* variables per agent and gate and puts its own directories first on PATH; config cannot override them.");
  if (!options.showValues) lines.push("Values are masked; --show-values prints them.");
  return `${lines.join("\n")}\n`;
}
