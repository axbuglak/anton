import type { AriaAttributes, MouseEvent, ReactNode } from "react";
import type { AppRoute } from "./route.js";
import { useHrefFor, useNavigate } from "./RouterProvider.js";

const PRIMARY_BUTTON = 0;

interface Props extends AriaAttributes {
  readonly to: AppRoute;
  readonly children: ReactNode;
  readonly className?: string;
  readonly id?: string;
  readonly title?: string;
  readonly target?: string;
  readonly tabIndex?: number;
  /** Runs after an in-app navigation, such as closing a drawer. Not called for browser-handled clicks. */
  readonly onNavigate?: () => void;
}

function isPlainLeftClick(event: MouseEvent<HTMLAnchorElement>, target: string | undefined) {
  const hasModifier = event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
  const opensElsewhere = target !== undefined && target !== "" && target !== "_self";
  return (
    event.button === PRIMARY_BUTTON && !hasModifier && !opensElsewhere && !event.defaultPrevented
  );
}

/**
 * A real anchor, so open-in-new-tab, copy-link and middle click keep working. Only a plain left
 * click is turned into an in-app navigation.
 */
export function Link({ to, children, onNavigate, ...anchorProps }: Props) {
  const navigate = useNavigate();
  const href = useHrefFor()(to);

  function handleClick(event: MouseEvent<HTMLAnchorElement>): void {
    if (!isPlainLeftClick(event, anchorProps.target)) {
      return;
    }
    event.preventDefault();
    navigate(to);
    onNavigate?.();
  }

  return (
    <a {...anchorProps} href={href} onClick={handleClick}>
      {children}
    </a>
  );
}
