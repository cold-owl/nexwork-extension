export type WebviewMessage =
  | { type: "ready" }
  | { type: "scan" }
  | { type: "cancel-scan" }
  | { type: "exclude-action"; planId: string; actionId: string }
  | { type: "include-action"; planId: string; actionId: string }
  | { type: "approve-and-run"; planId: string }
  | { type: "cancel-execution" }
;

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
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
