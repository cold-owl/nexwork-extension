import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runTests } from "@vscode/test-electron";

async function main(): Promise<void> {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), "nexwork-vscode-"));
  const userDataDir = await mkdtemp(path.join(tmpdir(), "nexwork-vscode-user-"));
  const extensionsDir = await mkdtemp(path.join(tmpdir(), "nexwork-vscode-ext-"));
  const multiRootA = await mkdtemp(path.join(tmpdir(), "nexwork-vscode-rootA-"));
  const multiRootB = await mkdtemp(path.join(tmpdir(), "nexwork-vscode-rootB-"));
  const workspaceFile = path.join(workspaceRoot, "multi.code-workspace");

  try {
    await writeFile(path.join(multiRootA, "package.json"), JSON.stringify({
      name: "nexwork-multi-js",
      packageManager: "npm@10",
      dependencies: { example: "1.0.0" }
    }));
    await writeFile(path.join(multiRootA, "package-lock.json"), "{}");
    await writeFile(path.join(multiRootB, "requirements.txt"), "requests>=2.31\n");
    await writeFile(workspaceFile, JSON.stringify({
      folders: [
        { path: multiRootA },
        { path: multiRootB }
      ]
    }));

    await runTests({
      extensionDevelopmentPath: path.resolve(__dirname, "..", ".."),
      extensionTestsPath: path.resolve(__dirname, "suite", "index.js"),
      launchArgs: [
        workspaceFile,
        `--user-data-dir=${userDataDir}`,
        `--extensions-dir=${extensionsDir}`,
        "--disable-extensions",
        "--disable-workspace-trust"
      ]
    });
  } finally {
    await Promise.all([
      rm(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
      rm(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
      rm(extensionsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
      rm(multiRootA, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
      rm(multiRootB, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    ]);
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
