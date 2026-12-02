import { RouteLink, type Route } from "../lib/router";

export interface Crumb {
  label: string;
  route?: Route;
}

/** Projects / project / run. The last crumb is the current page. */
export function Crumbs({ items }: { items: Crumb[] }) {
  return (
    <nav className="crumbs" aria-label="Breadcrumb">
      {items.map((item, index) => (
        <span key={index} className="crumb">
          {index > 0 && <span className="crumb-sep" aria-hidden="true">/</span>}
          {item.route && index < items.length - 1 ? (
            <RouteLink route={item.route} className="crumb-link">
              {item.label}
            </RouteLink>
          ) : (
            <span className="crumb-current" aria-current="page">
              {item.label}
            </span>
          )}
        </span>
      ))}
    </nav>
  );
}
