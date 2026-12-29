import { describe, expect, it } from "vitest";
import { isWebviewMessage } from "./webviewProtocol.js";

describe("webview protocol", () => {
  it("accepts the unified setup flow and supported navigation messages", () => {
    expect(isWebviewMessage({ type: "ready" })).toBe(true);
    expect(isWebviewMessage({ type: "scan" })).toBe(true);
    expect(isWebviewMessage({ type: "approve-and-run", planId: "plan" })).toBe(true);
    expect(isWebviewMessage({ type: "cancel-execution" })).toBe(true);
    expect(isWebviewMessage({ type: "cancel-scan" })).toBe(true);
    expect(isWebviewMessage({ type: "exclude-action", planId: "plan", actionId: "action" })).toBe(true);
    expect(isWebviewMessage({ type: "include-action", planId: "plan", actionId: "action" })).toBe(true);
  });

  it("rejects malformed and obsolete execution messages", () => {
    expect(isWebviewMessage({ type: "approve-and-run" })).toBe(false);
    expect(isWebviewMessage({ type: "approve-action", planId: "plan", actionId: "action" })).toBe(false);
    expect(isWebviewMessage({ type: "start-execution", planId: "plan" })).toBe(false);
    expect(isWebviewMessage({ type: "run-preflight", planId: "plan" })).toBe(false);
    expect(isWebviewMessage({ type: "history" })).toBe(false);
    expect(isWebviewMessage({ type: "execute", command: "node" })).toBe(false);
  });
});
