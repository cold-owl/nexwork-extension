import { build } from "esbuild";
import { rm } from "node:fs/promises";

await rm("dist", { recursive: true, force: true });

await build({
  entryPoints: ["src/dashboard.tsx", "src/styles.css"],
  outdir: "dist",
  entryNames: "[name]",
  bundle: true,
  minify: true,
  target: ["es2022"],
  format: "iife",
  platform: "browser",
  jsx: "automatic",
  sourcemap: process.env.NEXWORK_SOURCEMAPS === "1"
});
