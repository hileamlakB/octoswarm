import type { AgentAdapter } from "./adapter.js";
import { ClaudeCodeAdapter } from "./claude-code.js";
import { CodexAdapter } from "./codex.js";
import { CursorAdapter } from "./cursor.js";
import { GeminiCliAdapter } from "./gemini-cli.js";
import { OpenCodeAdapter } from "./opencode.js";
import type { BackendSettings } from "../config/config.js";

type AdapterFactory = (settings: BackendSettings) => AgentAdapter;

const FACTORIES: Record<string, AdapterFactory> = {
  "claude-code": (settings) => new ClaudeCodeAdapter(settings),
  codex: (settings) => new CodexAdapter(settings),
  cursor: (settings) => new CursorAdapter(settings),
  "gemini-cli": (settings) => new GeminiCliAdapter(settings),
  opencode: (settings) => new OpenCodeAdapter(settings),
};

export const BACKENDS = Object.keys(FACTORIES);

export class UnknownBackendError extends Error {
  constructor(name: string) {
    super(`Unknown backend "${name}". Available: ${BACKENDS.join(", ")}`);
    this.name = "UnknownBackendError";
  }
}

/** Resolves adapters by name. Tests and embedders can register extra adapters. */
export class AdapterRegistry {
  private readonly cache = new Map<string, AgentAdapter>();
  private readonly extra = new Map<string, AgentAdapter>();

  constructor(private readonly settings: Record<string, BackendSettings> = {}) {}

  register(adapter: AgentAdapter): void {
    this.extra.set(adapter.name, adapter);
  }

  get(name: string): AgentAdapter {
    const registered = this.extra.get(name) ?? this.cache.get(name);
    if (registered) return registered;
    const factory = FACTORIES[name];
    if (!factory) throw new UnknownBackendError(name);
    const adapter = factory(this.settings[name] ?? {});
    this.cache.set(name, adapter);
    return adapter;
  }
}
