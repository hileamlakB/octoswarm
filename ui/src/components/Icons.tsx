import type { ReactNode } from "react";

function Icon({ children, size = 16 }: { children: ReactNode; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

export const GraphIcon = () => (
  <Icon>
    <circle cx="3.5" cy="8" r="1.8" />
    <circle cx="12.5" cy="3.5" r="1.8" />
    <circle cx="12.5" cy="12.5" r="1.8" />
    <path d="M5.2 7.2 10.8 4.3M5.2 8.8l5.6 2.9" />
  </Icon>
);

export const InboxIcon = () => (
  <Icon>
    <path d="M2 9.5 3.6 3.2A1 1 0 0 1 4.6 2.5h6.8a1 1 0 0 1 1 .7L14 9.5V13a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V9.5Z" />
    <path d="M2 9.5h3.5l1 1.8h3l1-1.8H14" />
  </Icon>
);

export const RequestIcon = () => (
  <Icon>
    <circle cx="5.5" cy="10.5" r="3" />
    <path d="m7.6 8.4 5.9-5.9M11.5 4.5l1.8 1.8M9.8 6.2l1.4 1.4" />
  </Icon>
);

export const GoalIcon = () => (
  <Icon>
    <circle cx="8" cy="8" r="6" />
    <circle cx="8" cy="8" r="3" />
    <circle cx="8" cy="8" r="0.6" fill="currentColor" />
  </Icon>
);

export const DagIcon = () => (
  <Icon>
    <rect x="1.5" y="2" width="5" height="3.5" rx="1" />
    <rect x="9.5" y="2" width="5" height="3.5" rx="1" />
    <rect x="5.5" y="10.5" width="5" height="3.5" rx="1" />
    <path d="M4 5.5v2.5h8V5.5M8 8v2.5" />
  </Icon>
);

export const QueueIcon = () => (
  <Icon>
    <rect x="1.5" y="6" width="3" height="4" rx="0.8" />
    <rect x="6.5" y="6" width="3" height="4" rx="0.8" />
    <path d="M11.5 8h3M13 6.5 14.5 8 13 9.5" />
  </Icon>
);

export const TimelineIcon = () => (
  <Icon>
    <path d="M2 3.5h7M5 8h9M3.5 12.5h6" />
  </Icon>
);

export const MemoryIcon = () => (
  <Icon>
    <path d="M3 2.5h7.5L13 5v8.5H3z" />
    <path d="M5.5 7h5M5.5 9.5h5M5.5 12h3" />
  </Icon>
);

export const ResultIcon = () => (
  <Icon>
    <circle cx="8" cy="8" r="6" />
    <path d="m5.5 8.2 1.8 1.8 3.4-3.6" />
  </Icon>
);

export const SunIcon = () => (
  <Icon>
    <circle cx="8" cy="8" r="2.8" />
    <path d="M8 1.5v1.3M8 13.2v1.3M1.5 8h1.3M13.2 8h1.3M3.4 3.4l.9.9M11.7 11.7l.9.9M3.4 12.6l.9-.9M11.7 4.3l.9-.9" />
  </Icon>
);

export const MoonIcon = () => (
  <Icon>
    <path d="M13 9.8A5.5 5.5 0 0 1 6.2 3a5.5 5.5 0 1 0 6.8 6.8z" />
  </Icon>
);

export const ChevronIcon = () => (
  <Icon size={14}>
    <path d="m6 4.5 3.5 3.5L6 11.5" />
  </Icon>
);

export const ChevronDownIcon = () => (
  <Icon size={14}>
    <path d="m4.5 6 3.5 3.5L11.5 6" />
  </Icon>
);

export const PlusIcon = () => (
  <Icon size={14}>
    <path d="M8 3v10M3 8h10" />
  </Icon>
);

export const StopIcon = () => (
  <svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
    <rect x="2" y="2" width="8" height="8" rx="1.2" />
  </svg>
);

export const CloseIcon = () => (
  <Icon size={14}>
    <path d="M4 4l8 8M12 4l-8 8" />
  </Icon>
);

export const CopyIcon = () => (
  <Icon size={13}>
    <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
    <path d="M10.5 5.5V3.8A1.3 1.3 0 0 0 9.2 2.5H3.8a1.3 1.3 0 0 0-1.3 1.3v5.4a1.3 1.3 0 0 0 1.3 1.3h1.7" />
  </Icon>
);

export const CheckIcon = () => (
  <Icon size={13}>
    <path d="m3 8.5 3.2 3L13 4.5" />
  </Icon>
);

export const PlayIcon = () => (
  <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
    <path d="M3 1.6v8.8a.6.6 0 0 0 .9.5l7-4.4a.6.6 0 0 0 0-1L3.9 1.1a.6.6 0 0 0-.9.5z" />
  </svg>
);

export const PauseIcon = () => (
  <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
    <rect x="2" y="1.5" width="3" height="9" rx="0.8" />
    <rect x="7" y="1.5" width="3" height="9" rx="0.8" />
  </svg>
);

export function Logo() {
  const dots = Array.from({ length: 8 }, (_, index) => {
    const angle = (index / 8) * Math.PI * 2;
    return <circle key={index} cx={12 + Math.cos(angle) * 8} cy={12 + Math.sin(angle) * 8} r={1.7} />;
  });
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" className="logo" aria-hidden="true">
      <circle cx="12" cy="12" r="3.4" />
      {dots}
    </svg>
  );
}

export const MessageIcon = () => (
  <Icon>
    <path d="M2.5 3.5h11v7.5H7l-3 2.5V11H2.5z" />
    <path d="M5 6.3h6M5 8.5h4" />
  </Icon>
);

export const LockIcon = () => (
  <Icon>
    <rect x="3" y="7" width="10" height="7" rx="1.2" />
    <path d="M5.2 7V5a2.8 2.8 0 0 1 5.6 0v2" />
  </Icon>
);
