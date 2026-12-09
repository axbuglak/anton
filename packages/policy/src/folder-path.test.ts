import { describe, expect, it } from "vitest";
import { isInsideFolder, parseFolderPath } from "./folder-path.js";

describe("parseFolderPath", () => {
  it.each([
    ["Anton/Inbox", ["Anton", "Inbox"]],
    ["Anton/Inbox/", ["Anton", "Inbox"]],
    ["Anton//Inbox", ["Anton", "Inbox"]],
    ["./Anton/./Inbox", ["Anton", "Inbox"]],
    ["Anton/Café", ["Anton", "Café"]],
  ])("accepts %j", (raw, expected) => {
    expect(parseFolderPath(raw)).toEqual(expected);
  });

  it.each([
    ["an empty string", ""],
    ["a parent segment", "Anton/../Notes"],
    ["a leading parent segment", "../x"],
    ["a trailing parent segment", "Anton/Inbox/.."],
    ["an absolute path", "/etc"],
    ["a drive path", "C:/Users"],
    ["a drive path without a slash", "c:Anton"],
    ["a backslash", "Anton\\Inbox"],
    ["a backslash traversal", "Anton\\..\\Notes"],
    ["percent-encoded dots", "Anton/%2e%2e/Notes"],
    ["a percent-encoded slash", "Anton%2fInbox"],
    ["any percent sign", "Anton/100%"],
    ["a NUL character", "Anton/\0Inbox"],
    ["a newline", "Anton/\nInbox"],
    ["a zero-width space", "Anton/\u200bInbox"],
    ["a bidi override", "Anton/\u202eInbox"],
    ["a private-use character", "Anton/\ue000"],
    ["a lone surrogate", "Anton/\ud800"],
    ["too long", `Anton/${"a".repeat(1100)}`],
    ["a number", 7],
    ["null", null],
    ["an object", { toString: () => "Anton" }],
  ])("refuses %s", (_name, raw) => {
    expect(parseFolderPath(raw)).toBeUndefined();
  });

  it("returns no segments for a lone dot, so the caller refuses it", () => {
    expect(parseFolderPath(".")).toEqual([]);
    expect(parseFolderPath("/")).toBeUndefined();
  });
});

describe("isInsideFolder", () => {
  const allowed = ["Anton", "Inbox"];

  it.each([
    [["Anton", "Inbox"], true],
    [["Anton", "Inbox", "Sub"], true],
    [["Anton"], false],
    [["Anton", "Other"], false],
    [["Anton", "InboxX"], false],
    [["anton", "inbox"], false],
    [["Anton", "inbox"], false],
    [["ANTON", "Inbox"], false],
    [["Notes"], false],
    [[], false],
    // NFC vs NFD is a different spelling: the policy refuses what it cannot prove equal.
    [["Anton", "Cafe\u0301"], false],
  ])("%j inside Anton/Inbox is %s", (folder, expected) => {
    expect(isInsideFolder(allowed, folder)).toBe(expected);
  });

  it("never matches an empty allowed folder", () => {
    expect(isInsideFolder([], ["Anton"])).toBe(false);
  });

  it("matches NFC against NFC", () => {
    expect(isInsideFolder(["Anton", "Café"], ["Anton", "Café", "x"])).toBe(true);
  });
});
