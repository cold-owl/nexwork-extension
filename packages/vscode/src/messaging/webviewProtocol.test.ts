import { describe, expect, it } from "vitest";
import { isCancellationMessage, isWebviewMessage } from "./webviewProtocol.js";

describe("webview protocol", () => {
  it("accepts the unified setup flow and supported navigation messages", () => {
    expect(isWebviewMessage({ type: "ready" })).toBe(true);
    expect(isWebviewMessage({ type: "scan" })).toBe(true);
    expect(isWebviewMessage({ type: "approve-and-run", planId: "plan" })).toBe(true);
    expect(isWebviewMessage({ type: "cancel-execution" })).toBe(true);
    expect(isWebviewMessage({ type: "cancel-scan" })).toBe(true);
    expect(isWebviewMessage({ type: "exclude-action", planId: "plan", actionId: "action" })).toBe(true);
    expect(isWebviewMessage({ type: "include-action", planId: "plan", actionId: "action" })).toBe(true);
    expect(isWebviewMessage({
      type: "set-optional-actions-excluded",
      planId: "plan",
      excluded: true
    })).toBe(true);
  });

  it("rejects malformed and obsolete execution messages", () => {
    expect(isWebviewMessage({ type: "approve-and-run" })).toBe(false);
    expect(isWebviewMessage({
      type: "set-optional-actions-excluded",
      planId: "plan",
      excluded: "true"
    })).toBe(false);
    expect(isWebviewMessage({
      type: "set-optional-actions-excluded",
      excluded: true
    })).toBe(false);
    expect(isWebviewMessage({ type: "approve-action", planId: "plan", actionId: "action" })).toBe(false);
    expect(isWebviewMessage({ type: "start-execution", planId: "plan" })).toBe(false);
    expect(isWebviewMessage({ type: "run-preflight", planId: "plan" })).toBe(false);
    expect(isWebviewMessage({ type: "history" })).toBe(false);
    expect(isWebviewMessage({ type: "execute", command: "node" })).toBe(false);
  });

  it("identifies cancellation messages for immediate handling", () => {
    expect(isCancellationMessage({ type: "cancel-scan" })).toBe(true);
    expect(isCancellationMessage({ type: "cancel-execution" })).toBe(true);
    expect(isCancellationMessage({ type: "scan" })).toBe(false);
    expect(isCancellationMessage({ type: "approve-and-run", planId: "plan" })).toBe(false);
    expect(isCancellationMessage({ type: "cancel-scan", unexpected: true })).toBe(true);
    expect(isCancellationMessage({ type: "cancel-execution", planId: 42 })).toBe(true);
    expect(isCancellationMessage(null)).toBe(false);
  });
});
