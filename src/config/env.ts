import { existsSync, readFileSync } from "node:fs";
import type { EnvAgentKind, EnvConfig, EnvScope } from "./config.js";

/**
 * Environment handling for agent processes.
 *
 * Secrets are only read from the process environment or a local .env file and are passed to
 * child processes. Values are never logged or written to the event log; only variable names.
 */

export type EnvMap = Record<string, string>;

/** Where a variable of the base environment came from. */
export type BaseSource = "host" | "env file" | "alias";

/** Parses KEY=VALUE lines. Supports `export`, quotes and comments; no interpolation. */
export function parseDotenv(text: string): EnvMap {
  const result: EnvMap = {};
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1] as string;
    let value = (match[2] as string).trim();
    const quoted = /^(["'])(.*)\1$/.exec(value);
    if (quoted) value = quoted[2] as string;
    else value = value.replace(/\s+#.*$/, "");
    result[key] = value;
  }
  return result;
}

export function loadDotenv(path: string): EnvMap {
  if (!existsSync(path)) return {};
  return parseDotenv(readFileSync(path, "utf8"));
}

export interface ResolvedEnv {
  env: EnvMap;
  /** Names of variables that were filled through aliases, for diagnostics. */
  aliased: string[];
  /** Where each variable came from; unset entries count as the host's. */
  sources?: Record<string, BaseSource>;
}

/**
 * Builds the environment for agent processes: process env, overlaid with the .env file
 * (process env wins), then aliases applied (`target <- source`) only when the target is unset.
 */
export function resolveEnv(processEnv: NodeJS.ProcessEnv, dotenv: EnvMap, aliases: Record<string, string>): ResolvedEnv {
  const env: EnvMap = { ...dotenv };
  const sources: Record<string, BaseSource> = Object.fromEntries(Object.keys(dotenv).map((key) => [key, "env file" as const]));
  for (const [key, value] of Object.entries(processEnv)) {
    if (value === undefined) continue;
    env[key] = value;
    sources[key] = "host";
  }
  const aliased: string[] = [];
  for (const [target, source] of Object.entries(aliases)) {
    const value = env[source];
    if (!env[target] && value) {
      env[target] = value;
      sources[target] = "alias";
      aliased.push(target);
    }
  }
  return { env, aliased, sources };
}

export function presentKeys(env: EnvMap, names: readonly string[]): string[] {
  return names.filter((name) => Boolean(env[name]));
}

export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Octoswarm's own variables: set per agent and gate, never from config. */
export const INTERNAL_ENV = /^OCTOSWARM_/i;
/** A `passthrough` entry: a variable name, `*` matching any run of name characters. */
export const ENV_PATTERN = /^[A-Za-z0-9_*]+$/;

/**
 * Host variables agents and gates keep with `env.inherit: false`: what a shell, git, TLS and a
 * proxy need, and Octoswarm's own.
 */
const BASELINE = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "COLORTERM", "LANG", "LANGUAGE", "LC_*", "TZ", "TMPDIR", "TMP", "TEMP", "XDG_*",
  "SSH_AUTH_SOCK", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "SystemRoot", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "OCTOSWARM_*",
];

function patternRegex(pattern: string): RegExp {
  return new RegExp(`^${pattern.replace(/\*/g, "[A-Za-z0-9_]*")}$`);
}

const BASELINE_REGEXES = BASELINE.map(patternRegex);

export function matchesPattern(name: string, pattern: string): boolean {
  return patternRegex(pattern).test(name);
}

/** `$$` (a literal `$`), `${NAME}` and `${NAME:-default}`. */
const REFERENCE = /\$\$|\$\{([^}:]*)(?::-([^}]*))?\}/g;

/** What is wrong with a value's `${...}` references, or undefined when they are well formed. */
export function templateError(value: string): string | undefined {
  for (const match of value.matchAll(REFERENCE)) {
    const name = match[1];
    if (name !== undefined && !ENV_NAME.test(name)) return `\${${name}} is not a variable reference: use \${NAME} or \${NAME:-default}`;
  }
  if (value.replace(REFERENCE, "").includes("${")) return 'has an unclosed "${": use ${NAME}, ${NAME:-default}, or $$ for a literal $';
  return undefined;
}

/** Fills in `${NAME}` references from `lookup`; `missing` lists references with no value and no default. */
export function interpolate(value: string, lookup: (name: string) => string | undefined): { value: string; refs: string[]; missing: string[] } {
  const refs: string[] = [];
  const missing: string[] = [];
  const result = value.replace(REFERENCE, (whole, name: string | undefined, fallback: string | undefined) => {
    if (whole === "$$") return "$";
    const found = lookup(name!);
    refs.push(name!);
    if (found !== undefined) return found;
    if (fallback !== undefined) return fallback;
    missing.push(name!);
    return "";
  });
  return { value: result, refs, missing };
}

/** Which agent or command the environment is for. Without `kind`: a backend's own checks (version, models, probes). */
export interface EnvTarget {
  kind?: EnvAgentKind | "gates";
  backend?: string;
  /** The role profile the agent runs (`roles.<profile>`). */
  profile?: string;
}

export interface EnvLayer {
  /** Config path of the layer's variables, e.g. `backends.codex.env`. */
  varsPath: string;
  passthroughPath: string;
  scope: EnvScope;
}

/** The config layers that apply to `target`, lowest first. */
export function envLayers(config: EnvConfig, target: EnvTarget): EnvLayer[] {
  const layers: EnvLayer[] = [{ varsPath: "env.vars", passthroughPath: "env.passthrough", scope: { vars: config.vars, passthrough: config.passthrough } }];
  const backend = target.backend !== undefined && target.kind !== "gates" ? config.backends[target.backend] : undefined;
  if (backend) layers.push({ varsPath: `backends.${target.backend}.env`, passthroughPath: `backends.${target.backend}.passthrough`, scope: backend });
  if (target.kind === "gates") layers.push({ varsPath: "env.gates.vars", passthroughPath: "env.gates.passthrough", scope: config.gates });
  else if (target.kind && config.agents[target.kind]) layers.push({ varsPath: `env.agents.${target.kind}.vars`, passthroughPath: `env.agents.${target.kind}.passthrough`, scope: config.agents[target.kind]! });
  const profile = target.profile !== undefined && target.kind !== "gates" ? config.profiles[target.profile] : undefined;
  if (profile) layers.push({ varsPath: `roles.${target.profile}.env`, passthroughPath: `roles.${target.profile}.passthrough`, scope: profile });
  return layers;
}

export interface ScopedEnv {
  env: EnvMap;
  /** Where each variable's value came from: "host", "env file", "alias", or a config path. */
  sources: Record<string, string>;
  /** Variables a layer removed with `null`, and which. */
  unset: { name: string; source: string }[];
}

/**
 * The environment an agent CLI or gate command gets before Octoswarm's own per-process variables,
 * lowest precedence first:
 *
 * 1. the base environment: the host's, over the env file, then aliases (see `resolveEnv`). With
 *    `env.inherit: false` only baseline names, env file entries, alias targets and names a
 *    `passthrough` of an applying layer lists are kept;
 * 2. `env.vars`; 3. `backends.<backend>.env`; 4. `env.agents.<kind>.vars` (or `env.gates.vars`);
 * 5. `roles.<profile>.env`.
 *
 * `${NAME}` in a value reads the full base environment (also names `inherit: false` drops), so a
 * secret can stay in the env file and reach only the scopes that name it. A `null` value removes
 * the variable. Octoswarm's per-agent variables (OCTOSWARM_*, its PATH entries) go on top.
 */
export function scopedEnv(config: EnvConfig, base: ResolvedEnv, target: EnvTarget): ScopedEnv {
  const layers = envLayers(config, target);
  const patterns = layers.flatMap((layer) => layer.scope.passthrough.map((pattern) => ({ pattern, path: layer.passthroughPath })));
  const env: EnvMap = {};
  const sources: Record<string, string> = {};
  for (const [name, value] of Object.entries(base.env)) {
    const source = base.sources?.[name] ?? "host";
    const passed = source === "host" ? patterns.find((entry) => matchesPattern(name, entry.pattern)) : undefined;
    if (!config.inherit && source === "host" && !passed && !BASELINE_REGEXES.some((regex) => regex.test(name))) continue;
    env[name] = value;
    sources[name] = passed ? `host (${passed.path})` : source;
  }
  const unset: ScopedEnv["unset"] = [];
  const lookup = (name: string): string | undefined => base.env[name];
  for (const layer of layers) {
    for (const [name, value] of Object.entries(layer.scope.vars)) {
      if (value === null) {
        delete env[name];
        delete sources[name];
        unset.push({ name, source: layer.varsPath });
        continue;
      }
      env[name] = interpolate(value, lookup).value;
      sources[name] = layer.varsPath;
    }
  }
  return { env, sources, unset: unset.filter((entry) => env[entry.name] === undefined) };
}

/**
 * Every `${NAME}` in the config that has no value in the base environment and no default, as
 * one message per variable; empty when all resolve.
 */
export function missingReferences(config: EnvConfig, base: ResolvedEnv): string[] {
  const problems: string[] = [];
  for (const layer of allLayers(config)) {
    for (const [name, value] of Object.entries(layer.scope.vars)) {
      if (value === null) continue;
      const { missing } = interpolate(value, (ref) => base.env[ref]);
      if (missing.length > 0) problems.push(`${layer.varsPath}.${name} references ${missing.map((ref) => `\${${ref}}`).join(", ")}, which ${missing.length === 1 ? "is" : "are"} not set in the environment or the env file (write \${${missing[0]}:-} to allow an empty value)`);
    }
  }
  return problems;
}

function allLayers(config: EnvConfig): EnvLayer[] {
  return [
    ...envLayers(config, {}),
    ...Object.entries(config.backends).map(([backend, scope]) => ({ varsPath: `backends.${backend}.env`, passthroughPath: `backends.${backend}.passthrough`, scope })),
    ...Object.entries(config.agents).map(([kind, scope]) => ({ varsPath: `env.agents.${kind}.vars`, passthroughPath: `env.agents.${kind}.passthrough`, scope: scope! })),
    { varsPath: "env.gates.vars", passthroughPath: "env.gates.passthrough", scope: config.gates },
    ...Object.entries(config.profiles).map(([profile, scope]) => ({ varsPath: `roles.${profile}.env`, passthroughPath: `roles.${profile}.passthrough`, scope })),
  ];
}

/** Names that suggest a credential: a KEY, TOKEN, SECRET, PASSWORD, CREDENTIAL, PAT or AUTH part. */
export const SECRET_ENV_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)S?$|(^|_)(KEYS?|TOKENS?|SECRETS?|PASSWORD|PASSWD|CREDENTIALS?|PAT|AUTH)(_|$)/i;
/** Shorter values are too likely to occur in ordinary text to be scrubbed from logs. */
export const MIN_REDACTED_LENGTH = 8;

/**
 * Values to keep out of the event log and raw agent logs: every credential-named variable of the
 * base environment, and every configured value that is credential-named or reads one through
 * `${NAME}`.
 */
export function secretValues(config: EnvConfig, base: ResolvedEnv): string[] {
  const values = new Set<string>();
  const add = (value: string | undefined): void => {
    if (value !== undefined && value.length >= MIN_REDACTED_LENGTH) values.add(value);
  };
  for (const [name, value] of Object.entries(base.env)) if (SECRET_ENV_NAME.test(name)) add(value);
  for (const layer of allLayers(config)) {
    for (const [name, value] of Object.entries(layer.scope.vars)) {
      if (value === null) continue;
      const resolved = interpolate(value, (ref) => base.env[ref]);
      if (SECRET_ENV_NAME.test(name) || resolved.refs.some((ref) => SECRET_ENV_NAME.test(ref))) add(resolved.value);
    }
  }
  return [...values];
}
