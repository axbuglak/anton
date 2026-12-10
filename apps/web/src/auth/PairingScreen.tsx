import { ApiError } from "@anton/api-client";
import { useState, type SyntheticEvent, type ReactElement } from "react";
import { useApiClient } from "../app/ApiProvider.js";

const MAX_TOKEN_CHARS = 128;

interface Props {
  /** Called after the server accepted the token and set the session cookie. */
  readonly onPaired: () => void;
}

function problemText(error: unknown): string {
  if (error instanceof ApiError && error.status === 429) {
    return "Too many attempts. Wait a little and try again.";
  }
  if (error instanceof ApiError && (error.status === 401 || error.status === 404)) {
    return "That token was not accepted. It may be wrong, used or expired.";
  }
  return "Pairing could not be completed. Check the connection and try again.";
}

/**
 * Asks for the one-time setup token printed at server start. The field is a password input and
 * the value lives only in this component's state: it is never written to storage or the URL, and
 * it is dropped as soon as the request is sent.
 */
export function PairingScreen({ onPaired }: Props): ReactElement {
  const api = useApiClient();
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  function submit(event: SyntheticEvent): void {
    event.preventDefault();
    if (busy || token.trim() === "") return;
    const presented = token.trim();
    setBusy(true);
    setProblem(null);
    setToken("");
    api
      .pair({ token: presented })
      .then(() => {
        onPaired();
      })
      .catch((error: unknown) => {
        setProblem(problemText(error));
        setBusy(false);
      });
  }

  return (
    <main className="pairing">
      <h1>Pair this browser</h1>
      <p className="muted">
        Enter the setup token printed in the server console when it started. It works once and
        expires after 15 minutes.
      </p>
      <form onSubmit={submit}>
        <label>
          Setup token
          <input
            type="password"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            maxLength={MAX_TOKEN_CHARS}
            value={token}
            onChange={(event) => {
              setToken(event.target.value);
            }}
          />
        </label>
        <button type="submit" className="button" disabled={busy || token.trim() === ""}>
          {busy ? "Pairing…" : "Pair"}
        </button>
      </form>
      {problem === null ? null : <p role="alert">{problem}</p>}
    </main>
  );
}
