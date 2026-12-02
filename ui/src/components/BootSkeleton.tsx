/** The page before anything loaded; the same markup index.html shows before the scripts run. */
export function BootSkeleton() {
  return (
    <div className="boot" aria-busy="true" aria-label="Loading">
      <div className="boot-side" />
      <div className="boot-main">
        <div className="boot-line" />
        <div className="boot-stats">
          <div className="boot-stat" />
          <div className="boot-stat" />
          <div className="boot-stat" />
          <div className="boot-stat" />
        </div>
        <div className="boot-canvas" />
      </div>
    </div>
  );
}
