import { BackendMark } from "./primitives";

/** Backend swatch without a label. Kept for existing callers; new code should use BackendMark. */
export function BackendBadge({ backend }: { backend: string }) {
  return <BackendMark backend={backend} showLabel={false} />;
}
