import { build } from "esbuild";
import { cp, rm } from "node:fs/promises";

await rm("dist", { recursive: true, force: true });

await build({
  entryPoints: ["src/extension.ts"],
  outfile: "dist/extension.js",
  bundle: true,
  platform: "node",
  format: "cjs",
  target: ["node20"],
  mainFields: ["module", "main"],
  external: ["vscode"],
  sourcemap: process.env.NEXWORK_SOURCEMAPS === "1"
});

await cp("../../apps/dashboard/dist", "dist", { recursive: true });
