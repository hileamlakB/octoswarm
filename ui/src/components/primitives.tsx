import { useId, useState, type ReactNode } from "react";
import { backendIdentity } from "../lib/backends";
import type { DisplayStatus } from "../lib/format";
import { statusLabel } from "../lib/format";
import { CheckIcon, ChevronIcon, CopyIcon } from "./Icons";

/**
 * Small building blocks shared by every view. Status is shown by color and shape together
 * (ring = queued, pulsing = running, diamond = blocked, square = failed), so it reads without color.
 */
export function StatusDot({ status, label, live }: { status: DisplayStatus; label?: string; live?: boolean }) {
  return <span className={`status-dot is-${status}${live ? " is-live" : ""}`} role="img" aria-label={label ?? statusLabel(status)} />;
}

/** Status dot followed by its word, colored for the status. `live` pulses a state that waits on someone, e.g. needs-you. */
export function StatusText({ status, children, live }: { status: DisplayStatus; children?: ReactNode; live?: boolean }) {
  return (
    <span className={`status-text is-${status}`}>
      <StatusDot status={status} label="" live={live} />
      {children ?? statusLabel(status)}
    </span>
  );
}

/** A tiny tinted square identifying a backend, optionally followed by its name and model. */
export function BackendMark({ backend, model, showLabel = true }: { backend: string; model?: string; showLabel?: boolean }) {
  const identity = backendIdentity(backend);
  return (
    <span className="backend-mark" title={model ? `${identity.label}, ${model}` : identity.label}>
      <span className={`backend-swatch tint-${identity.tint}`} aria-hidden="true" />
      {showLabel && <span className="backend-label">{identity.label}</span>}
      {model && <span className="backend-model">{model}</span>}
    </span>
  );
}

/** A value with a quiet label after it, e.g. "6m 17s elapsed". Lay several out in a StatLine. */
export function Stat({ value, label, tone, title }: { value: ReactNode; label?: string; tone?: DisplayStatus; title?: string }) {
  return (
    <span className={`stat${tone ? ` is-${tone}` : ""}`} title={title}>
      <span className="stat-value">{value}</span>
      {label && <span className="stat-label"> {label}</span>}
    </span>
  );
}

export function StatLine({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={`stat-line${className ? ` ${className}` : ""}`}>{children}</div>;
}

export function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="copy-button"
      aria-label={copied ? "Copied" : `Copy ${label}`}
      title={copied ? "Copied" : `Copy ${label}`}
      onClick={(event) => {
        event.stopPropagation();
        void navigator.clipboard?.writeText(value).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        });
      }}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
    </button>
  );
}

/** One label/value row in a definition list. `copy` adds a copy button that appears on hover. */
export function MetaRow({ label, children, copy, mono }: { label: string; children: ReactNode; copy?: string; mono?: boolean }) {
  return (
    <div className="meta-row">
      <dt>{label}</dt>
      <dd className={mono ? "mono" : undefined}>
        <span className="meta-value">{children}</span>
        {copy && <CopyButton value={copy} label={label.toLowerCase()} />}
      </dd>
    </div>
  );
}

export function MetaList({ children }: { children: ReactNode }) {
  return <dl className="meta-list">{children}</dl>;
}

/** A quiet show/hide toggle for secondary detail. */
export function Disclosure({ summary, children, defaultOpen = false, className }: { summary: ReactNode; children: ReactNode; defaultOpen?: boolean; className?: string }) {
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  return (
    <div className={`disclosure${open ? " is-open" : ""}${className ? ` ${className}` : ""}`}>
      <button type="button" className="disclosure-toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        <ChevronIcon />
        {summary}
      </button>
      {open && (
        <div className="disclosure-body" id={id}>
          {children}
        </div>
      )}
    </div>
  );
}

/** A titled block of content. The title is the one strong line; `aside` sits quietly on the right. */
export function Section({ title, aside, children, className }: { title: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`section${className ? ` ${className}` : ""}`}>
      <header className="section-head">
        <h3 className="section-title">{title}</h3>
        {aside && <span className="section-aside">{aside}</span>}
      </header>
      {children}
    </section>
  );
}

/** Short, quiet text label. Use sparingly: one per area at most. */
export function Tag({ children, title, tone }: { children: ReactNode; title?: string; tone?: "neutral" | "warning" }) {
  return (
    <span className={`tag tag-${tone ?? "neutral"}`} title={title}>
      {children}
    </span>
  );
}

export function EmptyState({ title, children, compact }: { title: string; children?: ReactNode; compact?: boolean }) {
  return (
    <div className={`empty${compact ? " is-compact" : ""}`}>
      <p className="empty-title">{title}</p>
      {children && <p className="empty-body">{children}</p>}
    </div>
  );
}

export function SimulatedTag() {
  return (
    <Tag title="Generated demo: no models were called">Simulated demo</Tag>
  );
}
