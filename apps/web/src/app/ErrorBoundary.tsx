import { Component, type ReactNode } from "react";
import { ConfigError } from "../config/config-error.js";

type Failure = "configuration" | "unexpected";

interface Props {
  readonly children: ReactNode;
  readonly onReload?: () => void;
}

interface State {
  readonly failure: Failure | null;
}

const MESSAGES: Record<Failure, string> = {
  configuration:
    "Anton is misconfigured. Check VITE_ANTON_API_BASE_URL: it must be empty or an http(s) URL with the same origin as this page.",
  unexpected: "Something went wrong. Reload the page to try again.",
};

function reloadPage(): void {
  window.location.reload();
}

// Fixed messages only: an error message or stack can carry user content, so it is never shown
// or logged. The name is enough to find the class of failure.
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { failure: null };

  static getDerivedStateFromError(error: unknown): State {
    return { failure: error instanceof ConfigError ? "configuration" : "unexpected" };
  }

  override componentDidCatch(error: unknown): void {
    console.error("Anton UI error:", error instanceof Error ? error.name : "UnknownError");
  }

  override render(): ReactNode {
    const { failure } = this.state;
    if (failure === null) return this.props.children;

    return (
      <div className="fatal" role="alert">
        <h1>Anton</h1>
        <p>{MESSAGES[failure]}</p>
        <button type="button" className="button" onClick={this.props.onReload ?? reloadPage}>
          Reload
        </button>
      </div>
    );
  }
}
