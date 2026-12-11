import { ApiError } from "@anton/api-client";
import type {
  IntegrationDetail,
  IntegrationDto,
  IntegrationPinDecisionRequest,
} from "@anton/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { useApiClient } from "../app/ApiProvider.js";
import {
  CONFIG_OFF_NOTE,
  REFRESH_NOTE,
  RETRY_NOTE,
  STALE_NOTE,
  SUCCESS_NOTE,
} from "./integration-text.js";

/** One card: the summary always, the detail unless its own read failed (then only that card shows an error). */
export interface IntegrationEntry {
  readonly summary: IntegrationDto;
  readonly detail: IntegrationDetail | null;
}

export type IntegrationsState =
  | { readonly status: "loading" }
  | { readonly status: "failed" }
  | { readonly status: "ready"; readonly items: readonly IntegrationEntry[] };

export interface IntegrationsController {
  readonly state: IntegrationsState;
  /** A fixed text after a failed or refused change (shown as an alert). */
  readonly note: string | null;
  /** A fixed text after a change the server accepted (shown in a polite status region). */
  readonly success: string | null;
  /** The key of the change in flight, e.g. `native` or `native:system.get_time`. */
  readonly busy: string | null;
  setEnabled(id: string, enabled: boolean): void;
  setToolEnabled(id: string, toolId: string, enabled: boolean): void;
  approve(id: string, decision: IntegrationPinDecisionRequest): void;
  reject(id: string, decision: IntegrationPinDecisionRequest): void;
  revoke(id: string, toolName: string): void;
  reload(): void;
}

function noteOf(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "integration_stale_review") return STALE_NOTE;
    if (error.code === "integration_config_disabled") return CONFIG_OFF_NOTE;
  }
  return RETRY_NOTE;
}

/**
 * Loads every integration with its detail and runs the changes. No optimistic update: the screen
 * changes only from a server answer, one change at a time (guarded synchronously, so a double click
 * sends one). After any answer the list is read again, so a refusal shows the server's real state.
 */
export function useIntegrations(): IntegrationsController {
  const api = useApiClient();
  const [state, setState] = useState<IntegrationsState>({ status: "loading" });
  const [note, setNote] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef(false);
  const generation = useRef(0);

  // Resolves true when the list was read. A newer load or an unmount makes an older answer moot.
  const load = useCallback(async (): Promise<boolean> => {
    const mine = ++generation.current;
    try {
      const list = await api.listIntegrations();
      const details = await Promise.allSettled(
        list.items.map((item) => api.getIntegration(item.id)),
      );
      if (mine !== generation.current) return false;
      const items = list.items.map((summary, index): IntegrationEntry => {
        const result = details[index];
        return { summary, detail: result?.status === "fulfilled" ? result.value : null };
      });
      setState({ status: "ready", items });
      return true;
    } catch {
      if (mine === generation.current) {
        setState((current) => (current.status === "ready" ? current : { status: "failed" }));
      }
      return false;
    }
  }, [api]);

  useEffect(() => {
    void load();
    return () => {
      generation.current += 1;
    };
  }, [load]);

  const run = useCallback(
    (key: string, action: () => Promise<unknown>): void => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(key);
      setNote(null);
      setSuccess(null);
      let accepted = false;
      void action()
        .then(() => {
          accepted = true;
        })
        .catch((error: unknown) => {
          setNote(noteOf(error));
        })
        .then(() => load())
        .then((refreshed) => {
          if (!refreshed) setNote(REFRESH_NOTE);
          else if (accepted) setSuccess(SUCCESS_NOTE);
        })
        .finally(() => {
          // Busy stays set until the reload has answered, so the screen is never half-updated.
          busyRef.current = false;
          setBusy(null);
        });
    },
    [load],
  );

  return {
    state,
    note,
    success,
    busy,
    setEnabled: (id, enabled) => {
      run(id, () => api.setIntegrationEnabled(id, enabled));
    },
    setToolEnabled: (id, toolId, enabled) => {
      run(`${id}:${toolId}`, () => api.setIntegrationToolEnabled(id, toolId, enabled));
    },
    approve: (id, decision) => {
      run(`${id}:pins`, () => api.approveIntegrationPins(id, decision));
    },
    reject: (id, decision) => {
      run(`${id}:pins`, () => api.rejectIntegrationPins(id, decision));
    },
    revoke: (id, toolName) => {
      run(`${id}:pin:${toolName}`, () => api.revokeIntegrationPin(id, toolName));
    },
    reload: () => {
      void load();
    },
  };
}
