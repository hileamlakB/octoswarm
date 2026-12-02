/**
 * Running token estimate for backends that report usage only when a turn ends (Codex). Each model
 * call reads the whole conversation so far, mostly from the prompt cache, and adds what it wrote;
 * tool output joins the conversation for the next call. Text is counted at about 4 characters per
 * token. The backend's own system prompt and tool schemas and the model's reasoning never appear
 * in the stream, so they are added per call; the defaults match a measured Codex run (29 calls:
 * about 5k hidden context tokens and 85 reasoning tokens each). The final report replaces it.
 */
import type { TokenUsage } from "../events/types.js";

const CHARS_PER_TOKEN = 4;

export interface EstimateCalibration {
  /** Tokens the backend adds to the context that the stream does not show. */
  hiddenContextTokens: number;
  reasoningTokensPerCall: number;
}

export const CODEX_CALIBRATION: EstimateCalibration = { hiddenContextTokens: 5_000, reasoningTokensPerCall: 85 };

function tokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export class LiveUsageEstimate {
  private context: number;
  private cachedPrefix = 0;
  private usage: TokenUsage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
  private dirty = false;

  constructor(
    prompt: string,
    private readonly calibration: EstimateCalibration = CODEX_CALIBRATION,
  ) {
    this.context = calibration.hiddenContextTokens + tokens(prompt);
  }

  /** The model produced `text` (a message or a tool call), after reading the context. */
  modelOutput(text: string): void {
    this.usage.inputTokens += this.context;
    this.usage.cachedInputTokens += this.cachedPrefix;
    const written = tokens(text);
    this.usage.outputTokens += written + this.calibration.reasoningTokensPerCall;
    this.context += written;
    this.cachedPrefix = this.context;
    this.dirty = true;
  }

  /** Tool output the next model call will read. */
  toolOutput(text: string): void {
    this.context += tokens(text);
  }

  /** The backend reported real usage: start the next estimate from here. */
  reconcile(): void {
    this.usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
    this.cachedPrefix = this.context;
    this.dirty = false;
  }

  /** The estimate since the last report, if it changed since the last call. */
  take(): TokenUsage | undefined {
    if (!this.dirty) return undefined;
    this.dirty = false;
    return { ...this.usage };
  }
}
