import { createAccessPolicy, type AccessPolicy } from "./access-policy.js";

const LOOPBACK_HOSTNAMES = ["localhost", "127.0.0.1", "[::1]"];
const PORT_DIGITS = /^\d{1,5}$/;
const PLACEHOLDER_PORT = 80;

/**
 * Tests listen on port 0 and learn the port afterwards, so their policy accepts a loopback name
 * on any port. Production policies list exact ports, which is why this lives outside the build.
 */
class AnyPortLoopbackHosts extends Set<string> {
  override has(host: string): boolean {
    const separator = host.lastIndexOf(":");
    return (
      super.has(host) ||
      (separator > 0 &&
        LOOPBACK_HOSTNAMES.includes(host.slice(0, separator)) &&
        PORT_DIGITS.test(host.slice(separator + 1)))
    );
  }
}

const BASE = createAccessPolicy({ port: PLACEHOLDER_PORT, extraOrigins: [] });

export const TEST_ACCESS_POLICY: AccessPolicy = {
  allowedHosts: new AnyPortLoopbackHosts(BASE.allowedHosts),
  allowedOrigins: BASE.allowedOrigins,
};
