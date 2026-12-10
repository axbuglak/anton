const SERVICE_WORKER_URL = "/sw.js";

interface Registrar {
  readonly isSecureContext: boolean;
  readonly serviceWorker?: {
    register: (url: string, options: { scope: string }) => Promise<unknown>;
  };
}

/**
 * Registers the static-shell worker. Production only: in development a worker would cache the
 * module graph and hide changes. A failure is logged by name and the app runs without it.
 */
export async function registerServiceWorker(
  isProduction: boolean,
  env: Registrar,
): Promise<boolean> {
  if (!isProduction || !env.isSecureContext || env.serviceWorker === undefined) return false;
  try {
    await env.serviceWorker.register(SERVICE_WORKER_URL, { scope: "/" });
    return true;
  } catch (error) {
    console.error("Anton service worker:", error instanceof Error ? error.name : "UnknownError");
    return false;
  }
}
