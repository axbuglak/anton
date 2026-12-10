import type { NotificationDto } from "@anton/shared";
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import { formatTimestamp } from "../memory/display-text.js";
import { PushControl } from "../pwa/PushControl.js";
import { Link } from "../routing/Link.js";
import { parseRoute, type AppRoute } from "../routing/route.js";
import { useNotifications } from "./NotificationsProvider.js";

const KIND_LABEL: Record<NotificationDto["kind"], string> = {
  reminder: "Reminder",
  approval_needed: "Approval",
  job_failed: "Job failed",
  integration_error: "Integration",
};

/** The stored link is an in-app path. Only a path the router knows becomes a link. */
function routeOf(link: string | null): AppRoute | null {
  if (link === null) return null;
  const route = parseRoute(link, "/");
  return route.kind === "not_found" ? null : route;
}

function NotificationItem({
  item,
  onOpen,
  onMarkRead,
}: {
  readonly item: NotificationDto;
  readonly onOpen: () => void;
  readonly onMarkRead: (id: string, from: HTMLElement | null) => void;
}): ReactElement {
  const itemRef = useRef<HTMLLIElement>(null);
  const route = routeOf(item.link);
  // Title, body and kind are plain text by construction: only JSX text nodes, never HTML.
  const heading = (
    <>
      <span className="notification__kind">{KIND_LABEL[item.kind]}</span>{" "}
      <span className="notification__title">{item.title}</span>
      {item.occurrences > 1 ? (
        <span className="notification__count">{` (${String(item.occurrences)} times)`}</span>
      ) : null}
    </>
  );
  return (
    <li ref={itemRef} className="notification" data-read={item.read} tabIndex={-1}>
      <p className="notification__heading">
        {item.read ? null : <span className="visually-hidden">Unread: </span>}
        {route === null ? (
          heading
        ) : (
          <Link
            to={route}
            onNavigate={() => {
              onMarkRead(item.id, null);
              onOpen();
            }}
          >
            {heading}
          </Link>
        )}
      </p>
      {item.body === "" ? null : <p className="notification__body">{item.body}</p>}
      <p className="notification__meta">
        <time dateTime={item.updatedAt}>{formatTimestamp(item.updatedAt)}</time>
        {item.read ? null : (
          <button
            type="button"
            className="button notification__read"
            onClick={() => {
              onMarkRead(item.id, itemRef.current);
            }}
          >
            Mark read<span className="visually-hidden">{`: ${item.title}`}</span>
          </button>
        )}
      </p>
    </li>
  );
}

/**
 * A bell with the unread count (from the server) and a disclosure panel with the list. Escape
 * closes it and returns focus to the bell. The panel is a labelled region, not a modal: the page
 * behind stays usable.
 */
export function NotificationBell(): ReactElement | null {
  const notifications = useNotifications();
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const titleId = useId();
  const titleRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent): void {
      const target = event.target;
      if (!(target instanceof Node)) return;
      const inside =
        buttonRef.current?.contains(target) === true ||
        document.getElementById(panelId)?.contains(target) === true;
      if (!inside) setOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [open, panelId]);

  if (notifications === null) return null;
  const { items, unreadCount, loaded, stale, actionFailed, hasMore } = notifications;
  const count = unreadCount ?? 0;

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== "Escape" || !open || event.defaultPrevented) return;
    setOpen(false);
    buttonRef.current?.focus();
  };

  return (
    <div className="notification-bell" onKeyDown={handleKeyDown}>
      <button
        ref={buttonRef}
        type="button"
        className="button shell__link"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => {
          setOpen((current) => !current);
        }}
      >
        <span aria-hidden="true">🔔</span>
        <span className="visually-hidden">
          {count > 0 ? `Notifications, ${String(count)} unread` : "Notifications"}
          {stale ? " (may be out of date)" : ""}
        </span>
        {stale ? (
          <span className="notification-bell__stale" aria-hidden="true">
            !
          </span>
        ) : null}
        {count > 0 ? (
          <span className="approval-badge" aria-hidden="true">
            {count > 99 ? "99+" : count}
          </span>
        ) : null}
      </button>
      {open ? (
        <section id={panelId} className="notification-panel" aria-labelledby={titleId}>
          <header className="notification-panel__header">
            <h2 id={titleId} ref={titleRef} tabIndex={-1} className="notification-panel__title">
              Notifications
            </h2>
            <button
              type="button"
              className="button"
              disabled={count === 0}
              onClick={() => {
                // The button disables itself once nothing is unread: focus must not fall to body.
                titleRef.current?.focus();
                notifications.markAllRead();
              }}
            >
              Mark all read
            </button>
          </header>
          {stale ? (
            <p className="muted" role="status">
              Could not refresh notifications. The list may be out of date.{" "}
              <button type="button" className="button" onClick={notifications.retry}>
                Retry
              </button>
            </p>
          ) : null}
          {actionFailed ? (
            <p className="muted" role="status">
              Could not mark as read. Try again.
            </p>
          ) : null}
          {!loaded && items.length === 0 ? (
            <p className="muted">Loading…</p>
          ) : items.length === 0 ? (
            <p className="muted">Nothing new.</p>
          ) : (
            <ul className="notification-panel__list">
              {items.map((item) => (
                <NotificationItem
                  key={item.id}
                  item={item}
                  onOpen={() => {
                    setOpen(false);
                    // The link's own element is gone with the panel: the bell is the landmark.
                    buttonRef.current?.focus();
                  }}
                  onMarkRead={(id, from) => {
                    // The button vanishes once the server answers: keep focus on the item.
                    from?.focus();
                    notifications.markRead(id);
                  }}
                />
              ))}
            </ul>
          )}
          {hasMore ? (
            <button type="button" className="button" onClick={notifications.loadOlder}>
              Load older
            </button>
          ) : null}
          <PushControl />
        </section>
      ) : null}
    </div>
  );
}
