import { describe, expect, it } from "vitest";
import { isWebviewMessage } from "./webviewProtocol.js";

describe("webview protocol", () => {
  it("accepts supported execution messages", () => {
    expect(isWebviewMessage({ type: "ready" })).toBe(true);
    expect(isWebviewMessage({ type: "run-preflight", planId: "plan" })).toBe(true);
    expect(isWebviewMessage({
      type: "approve-action",
      planId: "plan",
      actionId: "action"
    })).toBe(true);
    expect(isWebviewMessage({ type: "start-execution", planId: "plan" })).toBe(true);
    expect(isWebviewMessage({ type: "cancel-execution" })).toBe(true);
    expect(isWebviewMessage({ type: "cancel-scan" })).toBe(true);
    expect(isWebviewMessage({ type: "history" })).toBe(true);
  });

  it("rejects malformed and unknown messages", () => {
    expect(isWebviewMessage({ type: "run-preflight" })).toBe(false);
    expect(isWebviewMessage({ type: "approve-action", planId: "plan" })).toBe(false);
    expect(isWebviewMessage({ type: "execute", command: "node" })).toBe(false);
    expect(isWebviewMessage({ type: "cancel-scan", planId: "unexpected" })).toBe(true);
  });
});
