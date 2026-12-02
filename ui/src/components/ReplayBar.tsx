import type { RunView } from "../lib/useRun";
import { SPEEDS } from "../lib/useRun";
import { formatClock } from "../lib/format";
import { PauseIcon, PlayIcon } from "./Icons";

export function ReplayBar({ view, live }: { view: RunView; live: boolean }) {
  const { total, cursor, setCursor, playing, setPlaying, speed, setSpeed, state, startMs, endMs, seeking } = view;
  const position = cursor ?? total;
  const atMs = cursor === null ? endMs : Date.parse(state.lastTs || "");
  const atEnd = cursor === null;
  const isRunning = state.status === "running" && live;
  const clock = (ms: number): string => (Number.isFinite(ms) ? formatClock(ms) : "00:00");

  const togglePlay = (): void => {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (atEnd) setCursor(0);
    setPlaying(true);
  };

  return (
    <footer className={`replay-bar${seeking ? " is-seeking" : ""}`} aria-busy={seeking}>
      <button type="button" className="play-button" onClick={togglePlay} aria-label={playing ? "Pause replay" : "Replay from here"} disabled={total === 0}>
        {playing ? <PauseIcon /> : <PlayIcon />}
      </button>
      <select className="speed-select" value={speed} onChange={(event) => setSpeed(Number(event.target.value))} aria-label="Playback speed">
        {SPEEDS.map((value) => (
          <option key={value} value={value}>
            {value}×
          </option>
        ))}
      </select>
      <input
        className="scrubber"
        type="range"
        min={0}
        max={total}
        value={position}
        onChange={(event) => {
          setPlaying(false);
          setCursor(Number(event.target.value));
        }}
        style={{ ["--progress" as string]: `${total ? (position / total) * 100 : 0}%` }}
        aria-label="Scrub through the run"
        aria-valuetext={`${clock(atMs - startMs)} of ${clock(endMs - startMs)}`}
        title={`Event ${position} of ${total}`}
      />
      <span className="replay-time">
        {seeking ? "…" : clock(atMs - startMs)} <span className="replay-total">/ {clock(endMs - startMs)}</span>
      </span>
      <button
        type="button"
        className={`toolbar-button replay-end${atEnd ? " is-on" : ""}`}
        onClick={() => {
          setPlaying(false);
          setCursor(null);
        }}
        disabled={atEnd && !isRunning}
      >
        {isRunning ? (
          <>
            <span className="live-dot" aria-hidden="true" />
            Live
          </>
        ) : atEnd ? (
          "At the end"
        ) : (
          "Jump to end"
        )}
      </button>
    </footer>
  );
}
