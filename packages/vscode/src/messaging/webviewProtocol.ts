export type WebviewMessage =
  | { type: "ready" }
  | { type: "scan" }
  | { type: "cancel-scan" }
  | { type: "exclude-action"; planId: string; actionId: string }
  | { type: "include-action"; planId: string; actionId: string }
  | { type: "set-optional-actions-excluded"; planId: string; excluded: boolean }
  | { type: "approve-and-run"; planId: string }
  | { type: "cancel-execution" }
;

/**
 * Cancellation requests must be handled immediately rather than queued behind
 * the long-running scan or execution request they are intended to stop.
 */
export function isCancellationMessage(
  value: unknown
): value is Extract<WebviewMessage, { type: "cancel-scan" | "cancel-execution" }> {
  return isWebviewMessage(value) &&
    (value.type === "cancel-scan" || value.type === "cancel-execution");
}

export function isWebviewMessage(value: unknown): value is WebviewMessage {
  if (!isRecord(value) || typeof value.type !== "string") {
    return false;
  }
  if (value.type === "ready" || value.type === "scan" || value.type === "cancel-scan" ||
      value.type === "cancel-execution") {
    return true;
  }
  if (value.type === "approve-and-run") {
    return typeof value.planId === "string";
  }
  if (value.type === "exclude-action" || value.type === "include-action") {
    return typeof value.planId === "string" &&
      typeof value.actionId === "string";
  }
  if (value.type === "set-optional-actions-excluded") {
    return typeof value.planId === "string" && typeof value.excluded === "boolean";
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
