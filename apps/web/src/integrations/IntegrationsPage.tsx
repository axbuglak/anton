import type { IntegrationDetail } from "@anton/shared";
import { useEffect, useId, useRef, useState, type ReactElement } from "react";
import { codeText, DETAIL_FAILED_NOTE, nameText, STATUS_TEXT } from "./integration-text.js";
import { ReviewPanel } from "./ReviewPanel.js";
import {
  useIntegrations,
  type IntegrationEntry,
  type IntegrationsController,
} from "./use-integrations.js";

function HealthLine({
  integration,
}: {
  readonly integration: IntegrationDetail;
}): ReactElement | null {
  const { health } = integration;
  if (health === null) return null;
  const parts = [`State: ${codeText(health.state)}`];
  if (health.circuit !== null) parts.push(`circuit ${codeText(health.circuit)}`);
  if (health.inFlightCalls !== null) parts.push(`${String(health.inFlightCalls)} calls running`);
  return (
    <p className="integration-card__meta">
      {parts.join(" · ")}
      {health.lastErrorCode === null ? "" : ` · last error: ${codeText(health.lastErrorCode)}`}
    </p>
  );
}

function FailedCard({ entry }: { readonly entry: IntegrationEntry }): ReactElement {
  return (
    <section
      className="integration-card"
      aria-label={nameText(entry.summary.displayName)}
      data-status="error"
    >
      <h3 className="integration-card__title">{nameText(entry.summary.displayName)}</h3>
      <p role="alert">{DETAIL_FAILED_NOTE}</p>
    </section>
  );
}

function IntegrationCard({
  integration,
  controller,
}: {
  readonly integration: IntegrationDetail;
  readonly controller: IntegrationsController;
}): ReactElement {
  const titleId = useId();
  const { busy } = controller;
  const anyBusy = busy !== null;
  const canTurnOn = integration.configEnabled;
  const toggleLabel = integration.enabled ? "Turn off" : "Turn on";
  const name = nameText(integration.displayName);

  return (
    <section
      className="integration-card"
      aria-labelledby={titleId}
      data-status={integration.status}
    >
      <div className="integration-card__header">
        <h3 id={titleId} className="integration-card__title">
          {name}
        </h3>
        <span className="integration-card__status">{STATUS_TEXT[integration.status]}</span>
      </div>
      <HealthLine integration={integration} />
      {integration.configEnabled ? null : (
        <p className="muted">
          {integration.kind === "mcp"
            ? "The configuration file leaves this server off. Only that file can turn it on."
            : "Not set up in the server configuration."}
        </p>
      )}
      <p className="integration-card__meta">
        {String(integration.enabledToolCount)} of {String(integration.toolCount)} tools on
      </p>
      {integration.configEnabled && (integration.enabled || canTurnOn) ? (
        <button
          type="button"
          className="button"
          aria-label={`${toggleLabel}: ${name}`}
          aria-disabled={anyBusy}
          onClick={() => {
            if (!anyBusy) controller.setEnabled(integration.id, !integration.enabled);
          }}
        >
          {toggleLabel}
        </button>
      ) : null}

      {integration.review === null ? null : (
        <ReviewPanel
          integration={integration}
          review={integration.review}
          controller={controller}
        />
      )}

      {integration.tools.length === 0 ? null : (
        <ul className="integration-card__tools" aria-label={`Tools of ${name}`}>
          {integration.tools.map((tool) => (
            <li key={tool.id} className="integration-tool">
              <span className="integration-tool__name">
                {nameText(tool.name)} <span className="muted">({tool.risk} risk)</span>
              </span>
              <button
                type="button"
                role="switch"
                className="integration-tool__switch"
                aria-checked={tool.toolEnabled}
                aria-disabled={anyBusy}
                aria-label={`${nameText(tool.name)} enabled`}
                onClick={() => {
                  if (!anyBusy)
                    controller.setToolEnabled(integration.id, tool.id, !tool.toolEnabled);
                }}
              >
                {tool.toolEnabled ? (tool.enabled ? "On" : "On (integration off)") : "Off"}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * Settings for integrations (P6-04, ADR-0047): status, health, last error code, tools and the
 * switches, plus the review of MCP tools. Everything shown is plain text. No tool description is
 * ever sent by the server, so none can be shown.
 */
export function IntegrationsPage(): ReactElement {
  const controller = useIntegrations();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (focused) return;
    headingRef.current?.focus();
    setFocused(true);
  }, [focused]);
  const { state, note, success } = controller;

  return (
    <section className="integrations" aria-labelledby="integrations-title">
      <h2 id="integrations-title" ref={headingRef} tabIndex={-1} className="memory__title">
        Integrations
      </h2>
      <p className="muted">
        Turn integrations and single tools on or off. A change applies to the next tool call, also
        in an answer that is already running. Servers are added in the configuration file only.
      </p>
      {note === null ? null : <p role="alert">{note}</p>}
      <p role="status" className="muted">
        {success ?? ""}
      </p>
      {state.status === "failed" ? (
        <p role="alert">
          The integrations could not be loaded.{" "}
          <button
            type="button"
            className="button"
            onClick={() => {
              controller.reload();
            }}
          >
            Try again
          </button>
        </p>
      ) : state.status === "loading" ? (
        <p className="muted">Loading…</p>
      ) : (
        <div className="integrations__list">
          {state.items.map((entry) =>
            entry.detail === null ? (
              <FailedCard key={entry.summary.id} entry={entry} />
            ) : (
              <IntegrationCard
                key={entry.summary.id}
                integration={entry.detail}
                controller={controller}
              />
            ),
          )}
        </div>
      )}
    </section>
  );
}
