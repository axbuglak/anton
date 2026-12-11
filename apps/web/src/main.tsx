import { createApiClient } from "@anton/api-client";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App.js";
import { readApiBaseUrl } from "./config/api-base-url.js";
import { DesktopQuickInputFocus } from "./desktop/DesktopQuickInputFocus.js";
import { registerServiceWorker } from "./pwa/register-service-worker.js";
import { createRootOptions } from "./root-options.js";
import "./styles/theme.css";
import "./styles/base.css";
import "./styles/shell.css";
import "./styles/chat.css";
import "./styles/markdown.css";
import "./styles/conversations.css";
import "./styles/toast.css";
import "./styles/memory.css";
import "./styles/approvals.css";
import "./styles/integrations.css";
import "./styles/tasks.css";
import "./styles/notifications.css";
import "./styles/mobile.css";

const container = document.getElementById("root");
if (container === null) {
  throw new Error("Missing #root element");
}

createRoot(container, createRootOptions(import.meta.env.DEV)).render(
  <StrictMode>
    <App createClient={() => createApiClient({ baseUrl: readApiBaseUrl() })} />
    <DesktopQuickInputFocus />
  </StrictMode>,
);

void registerServiceWorker(import.meta.env.PROD, globalThis);
