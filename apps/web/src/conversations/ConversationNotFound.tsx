import { useEffect, useRef, type ReactElement } from "react";
import { Link } from "../routing/Link.js";

/** Fixed text: the server's answer is never shown, and the URL says nothing the person needs. */
export function ConversationNotFound(): ReactElement {
  const headingRef = useRef<HTMLHeadingElement>(null);

  // The content of main was replaced without a page load: move focus so it is announced.
  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  return (
    <section className="not-found" aria-labelledby="not-found-title">
      <h2 id="not-found-title" ref={headingRef} className="not-found__title" tabIndex={-1}>
        This conversation no longer exists
      </h2>
      <Link to={{ kind: "home" }} className="button button--primary">
        Back to the start
      </Link>
    </section>
  );
}
