/// <reference types="vite/client" />

interface ImportMetaEnv {
  /**
   * Optional, non-secret base URL of the backend. Empty means same-origin relative URLs (the
   * default). A value must have the same origin as the page, because the server sends no CORS
   * headers (ADR-0016), and its path must not start with /api/v1, which the client adds itself.
   */
  readonly VITE_ANTON_API_BASE_URL?: string;
}
