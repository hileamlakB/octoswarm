import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { RunState } from "../../../src/state/run-state";
import {
  artifactTitle,
  fileName,
  formatBytes,
  formatMediaDuration,
  KIND_LABEL,
  mediaSrc,
  playable,
  thumbSrc,
  type ArtifactRecord,
} from "../lib/artifacts";
import { shortDateTime, timeOfDay } from "../lib/format";
import { CloseIcon } from "./Icons";
import { Markdown } from "./Markdown";
import "../artifacts.css";

export const MediaIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="2" y="3" width="12" height="10" rx="1.5" />
    <circle cx="5.8" cy="6.4" r="1.1" />
    <path d="m2.5 11.5 3.6-3.3 2.6 2.4 1.8-1.6 3 2.6" />
  </svg>
);

function DocGlyph() {
  return (
    <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 1.8h5.2L12 4.6v9.6H4z" />
      <path d="M9 1.8v3h3M6 8h4M6 10.5h4" />
    </svg>
  );
}

function PlayGlyph() {
  return (
    <span className="art-play" aria-hidden="true">
      <svg width="12" height="12" viewBox="0 0 12 12">
        <path d="M3.5 2.2v7.6L9.8 6z" fill="currentColor" />
      </svg>
    </span>
  );
}

/** One line of quiet facts about an artifact. */
function metaLine(item: ArtifactRecord): string {
  const parts: string[] = [];
  if (item.width && item.height) parts.push(`${item.width}\u00d7${item.height}`);
  if (item.durationMs !== undefined) parts.push(formatMediaDuration(item.durationMs));
  parts.push(formatBytes(item.size));
  return parts.join(" \u00b7 ");
}

/** The picture for a card or strip tile: thumbnail, video poster, a report's first screenshot, or a quiet glyph. */
function Cover({ state, item, className }: { state: RunState; item: ArtifactRecord; className?: string }) {
  const [failed, setFailed] = useState(false);
  const cover = item.kind === "report" ? item.links?.map((id) => state.artifacts?.items[id]).find((link) => link?.kind === "image") : item;
  const src = cover && !failed ? thumbSrc(state, cover) : undefined;
  return (
    <span className={`art-cover is-${item.kind}${className ? ` ${className}` : ""}`}>
      {src ? <img src={src} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setFailed(true)} /> : <span className="art-cover-glyph">{item.kind === "video" ? null : <DocGlyph />}</span>}
      {item.kind === "video" && <PlayGlyph />}
      {item.kind === "report" && src && (
        <span className="art-doc-badge" aria-hidden="true">
          <DocGlyph />
        </span>
      )}
    </span>
  );
}

/** Artifacts recorded together in an agent's trace, at the point they were recorded. */
export function ArtifactStrip({ state, items, onOpen }: { state: RunState; items: ArtifactRecord[]; onOpen: (item: ArtifactRecord) => void }) {
  const single = items.length === 1 ? items[0] : undefined;
  return (
    <div className="art-strip">
      <div className="art-strip-meta">
        <span>{single ? KIND_LABEL[single.kind] : `${items.length} artifacts`}</span>
        <time>{timeOfDay(items[0]?.ts ?? "")}</time>
      </div>
      <div className={`art-strip-row${single ? " is-single" : ""}`}>
        {items.map((item) => (
          <button key={item.id} type="button" className={`art-tile is-${item.kind}`} onClick={() => onOpen(item)} title={artifactTitle(item)}>
            <Cover state={state} item={item} />
            <span className="art-tile-caption">{artifactTitle(item)}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

/** A grid of artifact cards; renders more as it scrolls so thousands of screenshots stay fast. */
export function ArtifactGrid({ state, items, onOpen, compact, showAgent = true }: { state: RunState; items: ArtifactRecord[]; onOpen: (item: ArtifactRecord) => void; compact?: boolean; showAgent?: boolean }) {
  const [shown, setShown] = useState(60);
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => setShown(60), [items.length === 0]);
  useEffect(() => {
    const element = sentinel.current;
    if (!element || shown >= items.length) return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setShown((count) => count + 60);
    }, { rootMargin: "600px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [shown, items.length]);
  return (
    <>
      <div className={`art-grid${compact ? " is-compact" : ""}`}>
        {items.slice(0, shown).map((item) => {
          const agent = state.agents[item.agentId];
          return (
            <button key={item.id} type="button" className={`art-card is-${item.kind}`} onClick={() => onOpen(item)}>
              <Cover state={state} item={item} />
              <span className="art-card-body">
                <span className="art-card-caption">{artifactTitle(item)}</span>
                <span className="art-card-meta">
                  {showAgent && agent ? <span className="art-card-agent">{agent.title}</span> : <span>{KIND_LABEL[item.kind]}</span>}
                  <time>{timeOfDay(item.ts)}</time>
                </span>
              </span>
            </button>
          );
        })}
      </div>
      {shown < items.length && <div ref={sentinel} className="art-sentinel" aria-hidden="true" />}
    </>
  );
}

/** Where a report's `![](path)` points: a screenshot attached with it, matched by path. */
function linkedArtifact(state: RunState, report: ArtifactRecord, src: string): ArtifactRecord | undefined {
  const want = src.replace(/^(\.\.?\/)+/, "").replace(/^\//, "");
  const candidates = (report.links ?? []).map((id) => state.artifacts?.items[id]).filter((item): item is ArtifactRecord => item !== undefined);
  return candidates.find((item) => item.sourcePath === want || item.sourcePath.endsWith(`/${want}`) || want.endsWith(item.sourcePath));
}

function ReportBody({ state, item, onOpen }: { state: RunState; item: ArtifactRecord; onOpen: (item: ArtifactRecord) => void }) {
  const [text, setText] = useState<string>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let cancelled = false;
    setText(undefined);
    setError(undefined);
    fetch(mediaSrc(state, item, "original"))
      .then(async (response) => {
        if (!response.ok) throw new Error(`Could not load the report (${response.status})`);
        return response.text();
      })
      .then((body) => !cancelled && setText(body), (failure: Error) => !cancelled && setError(failure.message));
    return () => {
      cancelled = true;
    };
  }, [item.id]);
  const image = (src: string, alt: string): ReactNode => {
    const linked = linkedArtifact(state, item, src);
    if (!linked) return <span className="art-missing">{alt || src}</span>;
    return (
      <button type="button" className="art-inline" onClick={() => onOpen(linked)} title={alt || artifactTitle(linked)}>
        <img src={thumbSrc(state, linked)} alt={alt} loading="lazy" decoding="async" />
      </button>
    );
  };
  if (error) return <p className="quiet">{error}</p>;
  if (text === undefined) return <p className="quiet">Loading report{"\u2026"}</p>;
  const json = /\.json$/i.test(item.original.path);
  let body: ReactNode;
  if (json) {
    let pretty = text;
    try {
      pretty = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      // Shown as written.
    }
    body = <pre className="art-report-json">{pretty}</pre>;
  } else if (/\.(md|markdown)$/i.test(item.original.path)) body = <Markdown text={text} image={image} />;
  else body = <pre className="art-report-json">{text}</pre>;
  const markdown = /\.(md|markdown)$/i.test(item.original.path);
  const shownInline = new Set(
    markdown ? [...text.matchAll(/!\[[^\]]*\]\(([^)\s]+)/g)].map((match) => linkedArtifact(state, item, match[1] as string)?.id).filter((id): id is string => id !== undefined) : [],
  );
  const rest = (item.links ?? []).map((id) => state.artifacts?.items[id]).filter((link): link is ArtifactRecord => link !== undefined && !shownInline.has(link.id));
  return (
    <div className="art-report">
      {body}
      {rest.length > 0 && (
        <section className="art-report-links">
          <h4>Screenshots in this report</h4>
          <ArtifactGrid state={state} items={rest} onOpen={onOpen} compact showAgent={false} />
        </section>
      )}
    </div>
  );
}

/** Pan and zoom for one image: wheel or buttons to zoom, drag to pan, double-click to fit. */
function ZoomImage({ src, alt }: { src: string; alt: string }) {
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number; ox: number; oy: number }>(undefined);
  useEffect(() => setView({ scale: 1, x: 0, y: 0 }), [src]);
  const zoom = (factor: number): void => setView((current) => {
    const scale = Math.min(8, Math.max(1, current.scale * factor));
    return scale === 1 ? { scale, x: 0, y: 0 } : { ...current, scale };
  });
  const down = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (view.scale === 1) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX, y: event.clientY, ox: view.x, oy: view.y };
  };
  const move = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const start = drag.current;
    if (!start) return;
    setView((current) => ({ ...current, x: start.ox + event.clientX - start.x, y: start.oy + event.clientY - start.y }));
  };
  return (
    <div
      className={`art-zoom${view.scale > 1 ? " is-zoomed" : ""}`}
      onWheel={(event) => zoom(Math.exp(-event.deltaY * 0.0015))}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={() => (drag.current = undefined)}
      onDoubleClick={() => setView(view.scale > 1 ? { scale: 1, x: 0, y: 0 } : { scale: 2, x: 0, y: 0 })}
    >
      <img src={src} alt={alt} draggable={false} style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }} />
      <div className="art-zoom-controls" onPointerDown={(event) => event.stopPropagation()}>
        <button type="button" onClick={() => zoom(1 / 1.5)} aria-label="Zoom out" disabled={view.scale <= 1}>
          {"\u2212"}
        </button>
        <button type="button" onClick={() => setView({ scale: 1, x: 0, y: 0 })} aria-label="Fit to window">
          {view.scale === 1 ? "Fit" : `${Math.round(view.scale * 100)}%`}
        </button>
        <button type="button" onClick={() => zoom(1.5)} aria-label="Zoom in" disabled={view.scale >= 8}>
          +
        </button>
      </div>
    </div>
  );
}

function Stage({ state, item, onOpen }: { state: RunState; item: ArtifactRecord; onOpen: (item: ArtifactRecord) => void }) {
  if (item.kind === "image") return <ZoomImage src={mediaSrc(state, item, "original")} alt={artifactTitle(item)} />;
  if (item.kind === "video") {
    const poster = thumbSrc(state, item);
    if (playable(item)) {
      return (
        <div className="art-video" style={{ "--ratio": item.width && item.height ? item.width / item.height : 16 / 9 } as CSSProperties}>
          <video key={item.id} controls preload="metadata" poster={poster} src={mediaSrc(state, item, "playable")} />
        </div>
      );
    }
    return (
      <div className="art-video-wait">
        {poster && <img src={poster} alt="" />}
        <p>{item.processing ? "Preparing a playable copy\u2026" : (item.note ?? "This video cannot play in the browser.")}</p>
        <a className="art-button" href={mediaSrc(state, item, "download")}>
          Download original
        </a>
      </div>
    );
  }
  if (item.kind === "report") return <ReportBody state={state} item={item} onOpen={onOpen} />;
  return (
    <div className="art-video-wait">
      <p>{fileName(item)}</p>
      <a className="art-button" href={mediaSrc(state, item, "download")}>
        Download
      </a>
    </div>
  );
}

/** Full-size view of one artifact, with previous and next across `items`. */
export function Lightbox({ state, items, startId, onClose }: { state: RunState; items: ArtifactRecord[]; startId: string; onClose: () => void }) {
  // A screenshot opened from inside a report joins the list for this session.
  const [extra, setExtra] = useState<ArtifactRecord[]>([]);
  const list = useMemo(() => [...items, ...extra.filter((item) => !items.some((other) => other.id === item.id))], [items, extra]);
  const [currentId, setCurrentId] = useState(startId);
  const index = Math.max(0, list.findIndex((item) => item.id === currentId));
  const item = list[index];
  const go = (step: number): void => {
    const next = list[(index + step + list.length) % list.length];
    if (next) setCurrentId(next.id);
  };
  const open = (target: ArtifactRecord): void => {
    if (!list.some((other) => other.id === target.id)) setExtra((current) => [...current, target]);
    setCurrentId(target.id);
  };
  const latest = useRef({ go, onClose });
  latest.current = { go, onClose };
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
      if (event.key === "Escape") {
        event.stopImmediatePropagation();
        latest.current.onClose();
      } else if (event.key === "ArrowRight") latest.current.go(1);
      else if (event.key === "ArrowLeft") latest.current.go(-1);
    };
    // Capture, so Escape closes the lightbox before the side panel behind it.
    window.addEventListener("keydown", onKey, true);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.body.style.overflow = overflow;
    };
  }, []);
  if (!item) return null;
  const agent = state.agents[item.agentId];
  return createPortal(
    <div className="art-lightbox" role="dialog" aria-modal="true" aria-label={artifactTitle(item)} onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className={`art-lightbox-panel is-${item.kind}`}>
        <header className="art-lightbox-head">
          <div className="art-lightbox-title">
            <h2>{artifactTitle(item)}</h2>
            <p>
              <span>{KIND_LABEL[item.kind]}</span>
              {agent && <span>{agent.title}</span>}
              {item.milestone && <span>{item.milestone}</span>}
              <span title={shortDateTime(item.ts)}>{timeOfDay(item.ts)}</span>
              <span>{metaLine(item)}</span>
            </p>
            <p className="art-lightbox-path" title={item.sourcePath}>
              {item.sourcePath}
            </p>
          </div>
          <div className="art-lightbox-actions">
            {list.length > 1 && (
              <span className="art-counter">
                {index + 1} / {list.length}
              </span>
            )}
            <a className="art-button" href={mediaSrc(state, item, "download")}>
              Download
            </a>
            <button type="button" className="icon-button" onClick={onClose} aria-label="Close" title="Close (Esc)">
              <CloseIcon />
            </button>
          </div>
        </header>
        <div className="art-lightbox-stage">
          <Stage state={state} item={item} onOpen={open} />
          {list.length > 1 && (
            <>
              <button type="button" className="art-nav is-prev" onClick={() => go(-1)} aria-label="Previous (Left arrow)">
                <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M10 3.5 5.5 8l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
              <button type="button" className="art-nav is-next" onClick={() => go(1)} aria-label="Next (Right arrow)">
                <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
