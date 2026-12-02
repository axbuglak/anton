import { useEffect, useState } from "react";
import {
  CONNECTING_STATUS,
  startConnectionMonitor,
  type ConnectionMonitorOptions,
  type ConnectionStatus,
} from "./connection-monitor.js";

export function useConnectionStatus(options: ConnectionMonitorOptions): ConnectionStatus {
  const [status, setStatus] = useState<ConnectionStatus>(CONNECTING_STATUS);
  const { probe, intervalMs, retryIntervalMs, timeoutMs, failureThreshold } = options;

  useEffect(
    () =>
      startConnectionMonitor(
        { probe, intervalMs, retryIntervalMs, timeoutMs, failureThreshold },
        setStatus,
      ),
    [probe, intervalMs, retryIntervalMs, timeoutMs, failureThreshold],
  );

  return status;
}
