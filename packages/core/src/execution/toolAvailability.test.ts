import { existsSync, realpathSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProcessRunner } from "./processRunner.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })
  ));
});

function executableOnPath(name: string): string | undefined {
  const pathEnv = process.env.PATH;
  if (!pathEnv) {
    return undefined;
  }
  const directories = pathEnv.split(process.platform === "win32" ? ";" : ":");
  const extensions = process.platform === "win32"
    ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";")
    : [""];
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = path.join(directory, `${name}${extension.toLowerCase()}`);
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          return realpathSync(candidate);
        }
      } catch {
        continue;
      }
    }
  }
  return undefined;
}

describe("actual tool availability", () => {
  for (const tool of [
    "node",
    "npm",
    "pnpm",
    "yarn",
    "bun",
    "python",
    "uv",
    "poetry",
    "cmake"
  ]) {
    it.skipIf(!executableOnPath(tool))(
      `probes actual ${tool} when available`,
      async () => {
        const root = await mkdtemp(path.join(tmpdir(), "nexwork-tool-"));
        temporaryDirectories.push(root);
        const executable = executableOnPath(tool);
        expect(executable).toBeDefined();
        const runner = new ProcessRunner({
          allowedExecutableNames: [tool],
          allowedExecutableRoots: [path.dirname(executable ?? "")],
          pathEnv: process.env.PATH
        });
        const result = await runner.run({
          executable: tool,
          args: ["--version"],
          cwd: root,
          workspaceRoot: root
        });

        if (result.status === "blocked-by-policy") {
          expect(result.error).toContain("Blocked by security policy");
          expect(result.resolvedExecutable).toBeDefined();
          return;
        }
        expect(result.status, `${tool} probe failed: ${result.error ?? result.status}`).toBe("succeeded");
        expect(result.exitCode).toBe(0);
      }
    );
  }
});
