import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useIsNarrow } from "./use-is-narrow.js";

const MAIN_ID = "main-content";
const SIDEBAR_ID = "app-sidebar";

export interface SidebarControls {
  /** Closes the overlay after the person chose something. A no-op on wide layouts. */
  readonly closeSidebar: () => void;
}

interface Props {
  /** Connection indicator, shown in the header. */
  readonly status: ReactNode;
  /**
   * Content of the conversation navigation (P2-08). A function receives the drawer controls,
   * so a list can close the overlay once a conversation was picked.
   */
  readonly sidebar?: ReactNode | ((controls: SidebarControls) => ReactNode);
  /** Links shown in the header after the title, such as the knowledge area (P4-09). */
  readonly headerNav?: ReactNode;
  /** Notices between the header and the content, such as the offline banner (P9-02). */
  readonly banner?: ReactNode;
  /** Content of the main area (P2-07). */
  readonly children: ReactNode;
}

const SIDEBAR_PLACEHOLDER = <p className="muted">Conversations will appear here.</p>;

export function AppShell({
  status,
  sidebar = SIDEBAR_PLACEHOLDER,
  headerNav,
  banner,
  children,
}: Props) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const restoreFocusRef = useRef(false);

  const isNarrow = useIsNarrow();

  // Wide layouts show the sidebar permanently. Closing it on the way there keeps a stale "open"
  // from coming back as an overlay when the window shrinks again.
  useEffect(() => {
    if (!isNarrow) setSidebarOpen(false);
  }, [isNarrow]);

  const closeSidebar = useCallback((): void => {
    // On wide layouts the sidebar is never open: nothing disappears, so focus stays where it is.
    restoreFocusRef.current = sidebarOpen;
    setSidebarOpen(false);
  }, [sidebarOpen]);

  // The element that was chosen sits in the sidebar, which disappears now: focus would fall to
  // the page. Anything that took focus meanwhile (the composer after a navigation) wins.
  useEffect(() => {
    if (sidebarOpen || !restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    const active = document.activeElement;
    const focusLost = active === null || active === document.body;
    if (focusLost || sidebarRef.current?.contains(active) === true) toggleRef.current?.focus();
  }, [sidebarOpen]);

  // Escape bubbles from anywhere in the shell. Another handler (an open menu, an input method
  // composition) may already own it, so only an untouched Escape closes the sidebar.
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== "Escape" || !sidebarOpen) return;
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    setSidebarOpen(false);
    toggleRef.current?.focus();
  };

  // The open sidebar overlay covers main below the breakpoint. Without `inert`, main stays in
  // the tab order and the accessibility tree behind it.
  const mainInert = sidebarOpen && isNarrow;

  return (
    <div className="shell" onKeyDown={handleKeyDown}>
      <a className="skip-link" href={`#${MAIN_ID}`}>
        Skip to content
      </a>
      <header className="shell__header">
        <button
          ref={toggleRef}
          type="button"
          className="button shell__toggle"
          aria-expanded={sidebarOpen}
          aria-controls={SIDEBAR_ID}
          onClick={() => {
            setSidebarOpen((open) => !open);
          }}
        >
          Conversations
        </button>
        <h1 className="shell__title">Anton</h1>
        {headerNav}
        {status}
      </header>
      {banner === undefined ? null : <div className="shell__banner">{banner}</div>}
      <aside
        ref={sidebarRef}
        id={SIDEBAR_ID}
        className="shell__sidebar"
        data-open={sidebarOpen}
        aria-label="Sidebar"
      >
        <nav aria-label="Conversations">
          {typeof sidebar === "function" ? sidebar({ closeSidebar }) : sidebar}
        </nav>
      </aside>
      <main id={MAIN_ID} className="shell__main" tabIndex={-1} inert={mainInert}>
        {children}
      </main>
    </div>
  );
}
