import { describe, expect, it } from "vitest";
import {
  DEFAULT_PUSH_ENDPOINT_ALLOWLIST,
  MAX_PUSH_ENDPOINT_CHARS,
  checkPushEndpoint,
  isValidAllowlistEntry,
  type EndpointProblem,
} from "./endpoint-policy.js";

const PERMISSIVE: string[] = ["*.example.com", "example.com", "evil.test"];

describe("push endpoint policy", () => {
  it.each([
    "https://fcm.googleapis.com/fcm/send/abc",
    "https://updates.push.services.mozilla.com/wpush/v2/abc",
    "https://wns2-par02p.notify.windows.com/w/?token=x",
    "https://web.push.apple.com/QAbc",
  ])("accepts the known service %s", (url) => {
    expect(checkPushEndpoint(url).ok).toBe(true);
  });

  const refused: Array<[string, string, EndpointProblem, string[]?]> = [
    ["http", "http://fcm.googleapis.com/x", "not_https"],
    ["loopback name", "https://localhost/x", "local_name", PERMISSIVE],
    ["loopback ip", "https://127.0.0.1/x", "ip_literal", PERMISSIVE],
    ["loopback hex", "https://0x7f.1/x", "ip_literal", PERMISSIVE],
    ["loopback decimal", "https://2130706433/x", "ip_literal", PERMISSIVE],
    ["private 10/8", "https://10.0.0.5/x", "ip_literal", PERMISSIVE],
    ["private 192.168", "https://192.168.1.1/x", "ip_literal", PERMISSIVE],
    ["private 172.16", "https://172.16.0.9/x", "ip_literal", PERMISSIVE],
    ["link-local", "https://169.254.1.1/x", "ip_literal", PERMISSIVE],
    ["metadata ip", "https://169.254.169.254/latest/meta-data", "ip_literal", PERMISSIVE],
    ["ipv6 loopback", "https://[::1]/x", "ip_literal", PERMISSIVE],
    ["ipv6 unique local", "https://[fd00::1]/x", "ip_literal", PERMISSIVE],
    ["ipv6 link-local", "https://[fe80::1]/x", "ip_literal", PERMISSIVE],
    ["ipv4-mapped ipv6", "https://[::ffff:127.0.0.1]/x", "ip_literal", PERMISSIVE],
    ["userinfo", "https://user:pw@fcm.googleapis.com/x", "credentials"],
    ["userinfo trick", "https://fcm.googleapis.com@evil.test/x", "credentials", PERMISSIVE],
    ["explicit port", "https://fcm.googleapis.com:8443/x", "port"],
    ["local suffix", "https://printer.local/x", "local_name", ["*.local", "printer.local"]],
    ["internal suffix", "https://svc.internal/x", "local_name", ["svc.internal"]],
    ["punycode", "https://xn--fcm-googleapis-x5b.com/x", "invalid_host", ["*.com"]],
    ["ideographic dot", "https://fcm.googleapis.com\u3002evil.test/x", "not_allowed_host"],
    ["unicode letters", "https://fcm.googleapis.cöm/x", "invalid_host", PERMISSIVE],
    ["trailing dot", "https://fcm.googleapis.com./x", "invalid_host"],
    ["suffix trick", "https://fcm.googleapis.com.evil.test/x", "not_allowed_host"],
    ["prefix trick", "https://evilfcm.googleapis.com.test/x", "not_allowed_host"],
    ["apex of a wildcard", "https://notify.windows.com/x", "not_allowed_host"],
    ["wildcard lookalike", "https://xnotify.windows.com/x", "not_allowed_host"],
    ["not allowlisted", "https://push.example.org/x", "not_allowed_host"],
    ["not a url", "not a url", "invalid_url"],
    ["javascript", "javascript:alert(1)", "not_https"],
    ["long", `https://fcm.googleapis.com/${"a".repeat(MAX_PUSH_ENDPOINT_CHARS)}`, "too_long"],
  ];
  it.each(refused)("refuses %s", (_name, url, problem, allowlist) => {
    const result = checkPushEndpoint(url, allowlist);
    expect(result).toEqual({ ok: false, problem });
  });

  it("an operator allowlist replaces the default, so a default host is then refused", () => {
    expect(checkPushEndpoint("https://push.example.com/x", ["*.example.com"]).ok).toBe(true);
    expect(checkPushEndpoint("https://fcm.googleapis.com/x", ["*.example.com"]).ok).toBe(false);
  });

  it("validates allowlist entries", () => {
    for (const good of DEFAULT_PUSH_ENDPOINT_ALLOWLIST)
      expect(isValidAllowlistEntry(good)).toBe(true);
    for (const bad of [
      "*",
      "com",
      "*.com.",
      "http://a.example",
      "10.0.0.1",
      "a b.example",
      "*.*.example.com",
      "xn--a.com",
    ]) {
      expect(isValidAllowlistEntry(bad), bad).toBe(false);
    }
  });
});
