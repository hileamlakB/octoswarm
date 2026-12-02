import { memo } from "react";
import { backendIdentity } from "../lib/backends";
import type { DisplayStatus } from "../lib/format";

const RAYS = [0, 45, 90, 135, 180, 225, 270, 315];

/** Simple marks per backend, drawn in the backend's tint; anything unknown gets its monogram. */
function BackendGlyph({ backend }: { backend: string }) {
  const identity = backendIdentity(backend);
  switch (identity.tint) {
    case "claude":
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          {RAYS.map((angle, index) => {
            const rad = (angle * Math.PI) / 180;
            const outer = index % 2 === 0 ? 6.4 : 5.4;
            return <line key={angle} x1={8 + Math.cos(rad) * 1.6} y1={8 + Math.sin(rad) * 1.6} x2={8 + Math.cos(rad) * outer} y2={8 + Math.sin(rad) * outer} stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />;
          })}
        </svg>
      );
    case "codex":
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.25">
          {[0, 60, 120].map((angle) => (
            <ellipse key={angle} cx="8" cy="8" rx="2.5" ry="5.8" transform={`rotate(${angle} 8 8)`} />
          ))}
        </svg>
      );
    case "gemini":
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M8 1.2C8.5 5.3 10.7 7.5 14.8 8 10.7 8.5 8.5 10.7 8 14.8 7.5 10.7 5.3 8.5 1.2 8 5.3 7.5 7.5 5.3 8 1.2Z" fill="currentColor" />
        </svg>
      );
    case "cursor":
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round">
          <path d="M8 1.8 13.4 4.9v6.2L8 14.2 2.6 11.1V4.9Z" />
          <path d="M2.6 4.9 8 8l5.4-3.1M8 8v6.2" />
        </svg>
      );
    case "octoswarm":
      return (
        <svg viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
          <circle cx="8" cy="8" r="2.3" />
          {RAYS.map((angle) => {
            const rad = (angle * Math.PI) / 180;
            return <circle key={angle} cx={8 + Math.cos(rad) * 5.6} cy={8 + Math.sin(rad) * 5.6} r="1.15" />;
          })}
        </svg>
      );
    default:
      return <span className="avatar-monogram">{identity.mark}</span>;
  }
}

function Badge({ status }: { status: string }) {
  if (status === "done")
    return (
      <span className="avatar-badge is-done" aria-hidden="true">
        <svg viewBox="0 0 10 10">
          <path d="m2.6 5.2 1.6 1.6 3.3-3.4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    );
  if (status === "failed")
    return (
      <span className="avatar-badge is-failed" aria-hidden="true">
        <svg viewBox="0 0 10 10">
          <path d="M3.3 3.3l3.4 3.4M6.7 3.3 3.3 6.7" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </span>
    );
  if (status === "blocked")
    return (
      <span className="avatar-badge is-blocked" aria-hidden="true">
        <svg viewBox="0 0 10 10">
          <path d="M5 2.6v3M5 7.3v.1" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      </span>
    );
  return null;
}

/** Circular backend avatar. Running agents get a slowly turning ring; finished ones a small badge. */
export const AgentAvatar = memo(function AgentAvatar({ backend, status, size = "md" }: { backend: string; status: DisplayStatus | string; size?: "sm" | "md" | "lg" }) {
  const tint = backendIdentity(backend).tint;
  return (
    <span className={`avatar avatar-${size} tint-${tint} is-${status}`}>
      <span className="avatar-ring" aria-hidden="true" />
      <span className="avatar-core">
        <BackendGlyph backend={backend} />
      </span>
      <Badge status={status} />
    </span>
  );
});
