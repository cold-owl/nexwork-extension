import { describe, expect, it } from "vitest";
import { parseManagedToolVersions, VERSION_MANAGER_DEFINITIONS } from "./versionManagers.js";
import { TOOLCHAIN_DEFINITIONS } from "../execution/toolchainProbe.js";

describe("version manager inventory", () => {
  it("runs mise inventory without loading project or global configuration", () => {
    expect(VERSION_MANAGER_DEFINITIONS.find((manager) => manager.id === "mise")?.listArgs)
      .toEqual(["--no-config", "ls", "--installed", "--json"]);
  });

  it("maps each manager to a registered read-only version probe", () => {
    for (const manager of VERSION_MANAGER_DEFINITIONS) {
      expect(TOOLCHAIN_DEFINITIONS[manager.probeId], manager.id).toBeDefined();
    }
  });

  it("parses installed mise versions and ignores unknown tools", () => {
    expect(parseManagedToolVersions("mise", JSON.stringify({
      node: [{ version: "22.14.0" }],
      python: [{ version: "3.13.1" }],
      other: [{ version: "1.0.0" }]
    }))).toEqual([
      { tool: "node", version: "22.14.0", state: "installed" },
      { tool: "python", version: "3.13.1", state: "installed" }
    ]);
  });

  it("marks concrete asdf selections as selected", () => {
    expect(parseManagedToolVersions(
      "asdf",
      "nodejs 22.14.0 /workspace/.tool-versions"
    )).toEqual([{ tool: "node", version: "22.14.0", state: "selected" }]);
  });

  it("does not mistake the asdf system fallback or unresolved pins for managed versions", () => {
    expect(parseManagedToolVersions(
      "asdf",
      [
        "nodejs system /workspace/.tool-versions",
        "python No version set. Run asdf set python <version>",
        "ruby latest /workspace/.tool-versions"
      ].join("\n")
    )).toEqual([]);
  });

  it("parses jenv JDK aliases and preserves the active selection", () => {
    expect(parseManagedToolVersions(
      "jenv",
      "* system (set by /home/user/.jenv/version)\n21\n21.0\n21.0.2\nopenjdk64-21.0.2"
    )).toEqual([
      { tool: "java", version: "21", state: "installed" },
      { tool: "java", version: "21.0", state: "installed" },
      { tool: "java", version: "21.0.2", state: "installed" },
      { tool: "java", version: "openjdk64-21.0.2", state: "installed" }
    ]);
    expect(parseManagedToolVersions(
      "jenv",
      "* openjdk64-21.0.2 (set by /workspace/.java-version)\n21.0.2"
    )).toEqual([
      { tool: "java", version: "openjdk64-21.0.2", state: "selected" },
      { tool: "java", version: "21.0.2", state: "installed" }
    ]);
  });

  it("parses pyenv-win installed Python versions and active selection", () => {
    expect(parseManagedToolVersions(
      "pyenv-win",
      "  3.12.0\n* 3.13.1 (set by C:\\Users\\user\\.python-version)\n  3.14.0-win32"
    )).toEqual([
      { tool: "python", version: "3.12.0", state: "installed" },
      { tool: "python", version: "3.13.1", state: "selected" },
      { tool: "python", version: "3.14.0-win32", state: "installed" }
    ]);
    expect(parseManagedToolVersions("pyenv-win", "No versions installed")).toEqual([]);
  });

  it("parses n cache versions as cached rather than installed runtimes", () => {
    expect(parseManagedToolVersions(
      "n",
      "v22.14.0\nnode/20.19.1\n"
    )).toEqual([
      { tool: "node", version: "22.14.0", state: "cached" },
      { tool: "node", version: "20.19.1", state: "cached" }
    ]);
  });

  it("parses NVM for Windows installed Node versions and its default marker", () => {
    expect(parseManagedToolVersions(
      "nvm-windows",
      [
        "* 24.1.0 (default)",
        "  22.14.0",
        "  v20.19.1"
      ].join("\n")
    )).toEqual([
      { tool: "node", version: "24.1.0", state: "selected" },
      { tool: "node", version: "22.14.0", state: "installed" },
      { tool: "node", version: "20.19.1", state: "installed" }
    ]);
    expect(parseManagedToolVersions(
      "nvm-windows",
      "No installations recognized."
    )).toEqual([]);
  });

  it("parses nodenv, rbenv and goenv installed and active version rows", () => {
    expect(parseManagedToolVersions(
      "nodenv",
      "20.19.4\n22.17.1\n* 24.4.1 (set by /workspace/.node-version)\nsystem"
    )).toEqual([
      { tool: "node", version: "20.19.4", state: "installed" },
      { tool: "node", version: "22.17.1", state: "installed" },
      { tool: "node", version: "24.4.1", state: "selected" }
    ]);
    expect(parseManagedToolVersions(
      "rbenv",
      "3.3.6\n* 3.4.1 (set by /workspace/.ruby-version)\njruby-9.4.7.0\nsystem"
    )).toEqual([
      { tool: "ruby", version: "3.3.6", state: "installed" },
      { tool: "ruby", version: "3.4.1", state: "selected" },
      { tool: "ruby", version: "jruby-9.4.7.0", state: "installed" }
    ]);
    expect(parseManagedToolVersions(
      "goenv",
      "1.23.4\n* 1.24.1 (set by /workspace/.go-version)\nsystem"
    )).toEqual([
      { tool: "go", version: "1.23.4", state: "installed" },
      { tool: "go", version: "1.24.1", state: "selected" }
    ]);
  });

  it("parses fnm, pyenv and Volta versions", () => {
    expect(parseManagedToolVersions("fnm", "* v22.14.0 default\nv20.18.1")).toEqual([
      { tool: "node", version: "22.14.0", state: "selected" },
      { tool: "node", version: "20.18.1", state: "installed" }
    ]);
    expect(parseManagedToolVersions(
      "pyenv",
      "3.13.1\n* 3.12.8 (set by /home/user/.pyenv/version)\nsystem"
    )).toEqual([
      { tool: "python", version: "3.13.1", state: "installed" },
      { tool: "python", version: "3.12.8", state: "selected" }
    ]);
    expect(parseManagedToolVersions("volta", "node@22.14.0\nnpm@10.9.2")).toEqual([
      { tool: "node", version: "22.14.0", state: "installed" },
      { tool: "npm", version: "10.9.2", state: "installed" }
    ]);
  });

  it("normalizes pyenv virtual-environment rows to their base Python version", () => {
    expect(parseManagedToolVersions(
      "pyenv",
      [
        "3.13.1",
        "* 3.12.8/envs/project-a (set by /home/user/.pyenv/version)",
        "3.13.1/envs/project-b",
        "3.12.8/envs/tools",
        "system",
        "miniconda3-latest"
      ].join("\n")
    )).toEqual([
      { tool: "python", version: "3.13.1", state: "installed" },
      { tool: "python", version: "3.12.8", state: "selected" }
    ]);
  });

  it("parses Rustup and uv-managed interpreters without persisting paths", () => {
    expect(parseManagedToolVersions(
      "rustup",
      "stable-x86_64-unknown-linux-gnu (default)"
    )).toEqual([
      { tool: "rust", version: "stable-x86_64-unknown-linux-gnu", state: "installed" }
    ]);
    expect(parseManagedToolVersions(
      "uv",
      JSON.stringify([{ implementation: "cpython", version: "3.13.1", path: "/private/path" }])
    )).toEqual([{ tool: "python", version: "3.13.1", state: "installed" }]);
    expect(VERSION_MANAGER_DEFINITIONS.find((manager) => manager.id === "uv")?.listArgs)
      .toEqual(["python", "list", "--only-installed", "--managed-python", "--no-config", "--output-format", "json"]);
  });

  it("recognizes PyPy as a Python implementation managed by uv", () => {
    expect(parseManagedToolVersions(
      "uv",
      JSON.stringify([{ implementation: "pypy", version: "3.10.16", path: "/private/pypy" }])
    )).toEqual([{ tool: "python", version: "3.10.16", state: "installed" }]);
  });

  it("does not infer Python from unknown uv interpreter implementations", () => {
    expect(parseManagedToolVersions(
      "uv",
      JSON.stringify([
        { implementation: "cpython", version: "3.13.1" },
        { implementation: "future-runtime", version: "3.14.0" }
      ])
    )).toEqual([{ tool: "python", version: "3.13.1", state: "installed" }]);
  });

  it("rejects malformed and unknown output", () => {
    expect(parseManagedToolVersions("mise", "not-json")).toEqual([]);
    expect(parseManagedToolVersions("unknown", "1.2.3")).toEqual([]);
  });
});
