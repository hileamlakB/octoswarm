import { useEffect, useRef, useState, type ReactNode } from "react";

/** A toolbar button that opens a panel below it; outside clicks and Escape close it. */
export function Popover({ label, title, className, panelClassName, badge, children }: { label: ReactNode; title?: string; className?: string; panelClassName?: string; badge?: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return undefined;
    const close = (event: MouseEvent | KeyboardEvent): void => {
      if (event instanceof KeyboardEvent ? event.key === "Escape" : !root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);
  return (
    <div className={`popover-root${className ? ` ${className}` : ""}`} ref={root}>
      <button type="button" className={`toolbar-button${open ? " is-on" : ""}`} aria-expanded={open} aria-haspopup="dialog" title={title} onClick={() => setOpen(!open)}>
        {label}
        {badge !== undefined && <span className="toolbar-badge">{badge}</span>}
        <svg className="toolbar-caret" viewBox="0 0 10 10" width="8" height="8" aria-hidden="true">
          <path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div className={`popover${panelClassName ? ` ${panelClassName}` : ""}`} role="dialog">
          {children}
        </div>
      )}
    </div>
  );
}
