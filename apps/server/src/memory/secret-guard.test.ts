import { createRedactor } from "@anton/agent-runtime";
import { describe, expect, it } from "vitest";
import { createSecretGuard } from "./secret-guard.js";

const guard = createSecretGuard(createRedactor({ literals: ["literal-secret-value-123"] }));

describe("createSecretGuard", () => {
  it.each([
    "my key is sk-test-0123456789abcdefABCDEF0123456789",
    "token ghp_0123456789abcdefghijklmnopqrstuvwxyz",
    "Bearer abcdefghijklmnopqrstuvwxyz0123456789",
    "my password is hunter2",
    "Passwort: geheim123",
    "api key = abcd1234",
    "мой пароль: qwerty123",
    "the value is literal-secret-value-123",
    "pwd = abc123",
    "passcode is 4821",
    "password set to blue42",
    "пароль от почты: qwerty1",
    "пароль для банка 12345",
    "пароль до пошти: qwerty1",
    "card 4111 1111 1111 1111",
    "my iban DE89 3704 0044 0532 0130 00",
    "-----BEGIN RSA PRIVATE KEY-----",
    "auth Bearer abcdefgh12345",
  ])("flags %s", (text) => {
    expect(guard(text)).toBe(true);
  });

  it.each([
    "I prefer dark mode",
    "My favourite word is password manager",
    "I take the key to the office every day",
    "Ich mag Tee",
    "I like a spin-off series",
    "Take the bypass road",
    "A pass-through entry",
    "Order number 1234 5678 9012 3456 is mine",
    "My compass is north",
  ])("allows %s", (text) => {
    expect(guard(text)).toBe(false);
  });
});
