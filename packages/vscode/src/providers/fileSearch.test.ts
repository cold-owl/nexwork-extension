import { describe, expect, it } from "vitest";
import { buildFileSearchGlob, normalizeFileSearchQuery } from "./fileSearch.js";

describe("normalizeFileSearchQuery", () => {
  it("trims input and normalizes Windows separators", () => {
    expect(normalizeFileSearchQuery("  src\\components\\Button.tsx  "))
      .toBe("src/components/Button.tsx");
  });

  it("removes unsupported glob syntax and empty path segments", () => {
    expect(normalizeFileSearchQuery("src//[main]{test}?.ts"))
      .toBe("src/maintest.ts");
  });

  it("rejects queries containing no searchable characters", () => {
    expect(normalizeFileSearchQuery("  !!!  ")).toBe("");
    expect(buildFileSearchGlob("  !!!  ")).toBeUndefined();
  });
});

describe("buildFileSearchGlob", () => {
  it("matches partial file names and matching directory names", () => {
    expect(buildFileSearchGlob("package.json"))
      .toBe("**/{*package.json*,*package.json*/**}");
  });

  it("preserves ordered path fragments across multiple segments", () => {
    expect(buildFileSearchGlob("src\\components\\Button"))
      .toBe("**/{*src*/*components*/*Button*,*src*/*components*/*Button*/**}");
  });

  it("supports extension searches", () => {
    expect(buildFileSearchGlob(".ts"))
      .toBe("**/{*.ts*,*.ts*/**}");
  });
});
