import path from "node:path";
import { describe, expect, it } from "vitest";
import { mergeTrustedExecutableRoots } from "./trustedExecutableRoots.js";

describe("mergeTrustedExecutableRoots", () => {
  it("preserves platform defaults and adds explicit absolute user roots", () => {
    const defaultRoot = path.resolve(path.parse(process.cwd()).root, "trusted-default");
    const additionalRoot = path.resolve(path.parse(process.cwd()).root, "user-tools");

    expect(mergeTrustedExecutableRoots([defaultRoot], [additionalRoot])).toEqual([
      defaultRoot,
      additionalRoot
    ]);
  });

  it("ignores relative, empty, non-string and malformed configuration entries", () => {
    const defaultRoot = path.resolve(path.parse(process.cwd()).root, "trusted-default");

    expect(mergeTrustedExecutableRoots([defaultRoot], [
      "relative-tools",
      "",
      "   ",
      null,
      42,
      "\0invalid"
    ])).toEqual([defaultRoot]);
  });

  it("deduplicates roots using platform-appropriate path comparison", () => {
    const root = path.resolve(path.parse(process.cwd()).root, "user-tools");
    const duplicate = process.platform === "win32"
      ? root.toUpperCase()
      : path.join(root, ".");

    expect(mergeTrustedExecutableRoots([root], [duplicate])).toEqual([root]);
  });
});
