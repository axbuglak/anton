import { useEffect, useRef, type ReactElement } from "react";
import { MemoryAnnouncer } from "./announcer.js";
import { ReviewPanel } from "./ReviewPanel.js";
import { SearchPanel } from "./SearchPanel.js";
import { StatusPanel } from "./StatusPanel.js";

/** The knowledge area: search, the memory review queue and the index status. A pure UI over the API. */
export function MemoryPage(): ReactElement {
  const headingRef = useRef<HTMLHeadingElement>(null);

  // The content of main was replaced without a page load: move focus so it is announced.
  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  return (
    <section className="memory" aria-labelledby="memory-title">
      <h2 id="memory-title" ref={headingRef} className="memory__title" tabIndex={-1}>
        Knowledge and memory
      </h2>
      <MemoryAnnouncer>
        <SearchPanel />
        <ReviewPanel />
        <StatusPanel />
      </MemoryAnnouncer>
    </section>
  );
}
