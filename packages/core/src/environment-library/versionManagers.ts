import path from "node:path";
import semver from "semver";
import { mapWithConcurrency, throwIfAborted } from "../performance.js";
import type { EnvironmentInventoryReport, EnvironmentPlatform, ManagedToolVersion, VersionManagerInventoryEntry } from "./types.js";
import type { ToolchainProbe } from "../execution/toolchainProbe.js";

export interface VersionManagerDefinition {
  id: string; name: string; probeId: string; executable: string;
  listArgs: readonly string[]; platforms?: readonly EnvironmentPlatform[]; description: string;
}
export const VERSION_MANAGER_DEFINITIONS: readonly VersionManagerDefinition[] = [
  { id: "mise", name: "mise", probeId: "mise", executable: "mise", listArgs: ["--no-config", "ls", "--installed", "--json"], description: "Installed runtimes and tools managed by mise, without loading project or global configuration." },
  { id: "asdf", name: "asdf", probeId: "asdf", executable: "asdf", listArgs: ["current"], platforms: ["linux", "macos"], description: "Runtime versions selected by asdf." },
  { id: "fnm", name: "Fast Node Manager", probeId: "fnm", executable: "fnm", listArgs: ["list"], description: "Installed Node.js versions managed by fnm." },
  { id: "pyenv", name: "pyenv", probeId: "pyenv", executable: "pyenv", listArgs: ["versions"], platforms: ["linux", "macos"], description: "Installed and active Python versions managed by pyenv." },
  { id: "pyenv-win", name: "pyenv-win", probeId: "pyenv-win", executable: "pyenv", listArgs: ["versions"], platforms: ["windows"], description: "Installed Python versions and active selection managed by pyenv-win." },
  { id: "volta", name: "Volta", probeId: "volta", executable: "volta", listArgs: ["list", "all", "--format", "plain"], description: "Toolchain versions managed by Volta." },
  { id: "rustup", name: "rustup", probeId: "rustup", executable: "rustup", listArgs: ["toolchain", "list"], description: "Installed Rust toolchains managed by rustup." },
  { id: "uv", name: "uv", probeId: "uv", executable: "uv", listArgs: ["python", "list", "--only-installed", "--managed-python", "--no-config", "--output-format", "json"], description: "Python versions installed and managed by uv, excluding system interpreters." },
  { id: "nodenv", name: "nodenv", probeId: "nodenv", executable: "nodenv", listArgs: ["versions"], platforms: ["linux", "macos"], description: "Installed and active Node.js versions managed by nodenv." },
  { id: "rbenv", name: "rbenv", probeId: "rbenv", executable: "rbenv", listArgs: ["versions"], platforms: ["linux", "macos"], description: "Installed and active Ruby versions managed by rbenv." },
  { id: "goenv", name: "goenv", probeId: "goenv", executable: "goenv", listArgs: ["versions"], platforms: ["linux", "macos"], description: "Installed and active Go versions managed by goenv." },
  { id: "jenv", name: "jenv", probeId: "jenv", executable: "jenv", listArgs: ["versions"], platforms: ["linux", "macos"], description: "Installed and active JDK aliases managed by jenv." },
  { id: "nvm-windows", name: "NVM for Windows", probeId: "nvm", executable: "nvm", listArgs: ["list"], platforms: ["windows"], description: "Installed and default Node.js versions managed by NVM for Windows." },
  { id: "n", name: "n", probeId: "n", executable: "n", listArgs: ["ls"], platforms: ["linux", "macos"], description: "Downloaded Node.js versions cached by n; these are not necessarily installed as the active runtime." }
] as const;

const TOOL_KEYS: Readonly<Record<string,string>> = {
  node:"node",nodejs:"node",npm:"npm",pnpm:"pnpm",yarn:"yarn",bun:"bun",
  python:"python",cpython:"python",pypy:"python",rust:"rust",rustc:"rust",cargo:"rust",
  golang:"go",go:"go",java:"java",jdk:"java",ruby:"ruby",php:"php",dart:"dart",elixir:"elixir",erlang:"erlang",
  flutter:"flutter",swift:"swift",deno:"deno",dotnet:"dotnet",".net":"dotnet"
};
function isRecord(v:unknown):v is Record<string,unknown>{return typeof v==="object"&&v!==null&&!Array.isArray(v);}
function version(v:unknown):string|undefined {
  if(typeof v!=="string")return undefined;
  const s=v.trim().replace(/^v(?=\d)/u,"");
  if (/^(?:system|none|latest|not installed|no version set)$/iu.test(s)) return undefined;
  return /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,127}$/u.test(s)?s:undefined;
}
function pyenvVersion(value:string):string|undefined {
  const row = value.trim().replace(/^\*\s*/u, "");
  const candidate = row.split(/\s+/u)[0] ?? "";
  const match=/^(\d+(?:\.\d+){1,3}(?:(?:a|b|rc)\d+|[-+][0-9A-Za-z.-]+)?)(?:\/envs\/[^/]+)?$/iu.exec(candidate);
  return match?.[1];
}
function tool(v:unknown):string|undefined{return typeof v==="string"?TOOL_KEYS[v.trim().toLowerCase()]:undefined;}
function add(out:ManagedToolVersion[],seen:Set<string>,t:string|undefined,v:string|undefined,state:ManagedToolVersion["state"]):void {
  if(!t||!v)return;
  const key=t+"\0"+v;
  const existingIndex=out.findIndex((item)=>item.tool===t&&item.version===v);
  if(existingIndex>=0){
    const existing=out[existingIndex];
    const priority:Record<ManagedToolVersion["state"],number>={cached:0,installed:1,selected:2};
    if(existing && priority[state]>priority[existing.state]){
      out[existingIndex]={tool:t,version:v,state};
    }
    return;
  }
  if(!seen.has(key)){
    seen.add(key);
    out.push({tool:t,version:v,state});
  }
}
export function parseManagedToolVersions(id:string,output:string):ManagedToolVersion[] {
  const out:ManagedToolVersion[]=[],seen=new Set<string>();
  if(id==="mise"||id==="uv"){
    let data:unknown;try{data=JSON.parse(output);}catch{return out;}
    if(id==="uv"){
      const rows=Array.isArray(data)?data:isRecord(data)&&Array.isArray(data.interpreters)?data.interpreters:[];
      for (const row of rows) {
        if (!isRecord(row)) continue;
        const implementationName = typeof row.implementation === "string"
          ? row.implementation.trim().toLowerCase()
          : "";
        if (implementationName !== "python" &&
            implementationName !== "cpython" &&
            implementationName !== "pypy") continue;
        add(out, seen, "python", version(row.version), "installed");
      }
      return out;
    }
    const addRow=(key:unknown,row:unknown)=>{
      if(typeof row==="string"){add(out,seen,tool(key),version(row),"installed");return;}
      if(!isRecord(row))return;
      add(out,seen,tool(key),version(row.version),"installed");
      if(Array.isArray(row.versions))for(const v of row.versions){if(typeof v==="string")add(out,seen,tool(key),version(v),"installed");else if(isRecord(v))add(out,seen,tool(key),version(v.version),"installed");}
    };
    if(Array.isArray(data)){for(const row of data)if(isRecord(row))addRow(row.tool??row.name??row.plugin,row);}
    else if(isRecord(data))for(const [key,row]of Object.entries(data)){if(Array.isArray(row))row.forEach(v=>addRow(key,v));else addRow(key,row);}
    return out;
  }
  if(id==="nvm-windows"){
    for(const line of output.split(/\r?\n/u)){
      const match=/^\s*(\*)?\s*v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/u.exec(line);
      if(match) add(out,seen,"node",version(match[2]),match[1] ? "selected" : "installed");
    }
    return out;
  }
  if(id==="n"){
    for(const line of output.split(/\r?\n/u)){
      const match=/^\s*(?:node\/)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s*$/u.exec(line);
      if(match) add(out,seen,"node",version(match[1]),"cached");
    }
    return out;
  }
  if(id==="asdf"){
    for(const line of output.split(/\r?\n/u)){const s=line.trim();if(!s||/no version set|not installed/iu.test(s))continue;const cols=s.split(/\s+/u);if(cols.length>1)add(out,seen,tool(cols[0]),version(cols[1]),"selected");}
    return out;
  }
  if(id==="nodenv"||id==="rbenv"||id==="goenv"||id==="jenv"){
    const managedTool = id==="nodenv" ? "node" : id==="rbenv" ? "ruby" : id==="goenv" ? "go" : "java";
    for(const line of output.split(/\r?\n/u)){
      const row=line.trim();
      if(!row)continue;
      const selected=row.startsWith("*");
      const candidate=(selected?row.slice(1).trim():row).split(/\s+/u)[0];
      const managedVersion=version(candidate);
      if(managedVersion && /\d/u.test(managedVersion)){
        add(out,seen,managedTool,managedVersion,selected?"selected":"installed");
      }
    }
    return out;
  }
  if(id==="fnm"){
    for(const line of output.split(/\r?\n/u)){
      const selected = line.trimStart().startsWith("*");
      for(const v of line.match(/\bv?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/gu)??[]){
        add(out,seen,"node",version(v),selected ? "selected" : "installed");
      }
    }
    return out;
  }
  if(id==="pyenv"){
    for(const line of output.split(/\r?\n/u)){
      const selected = line.trimStart().startsWith("*");
      const v=pyenvVersion(line);
      if(v)add(out,seen,"python",v,selected ? "selected" : "installed");
    }
    return out;
  }
  if(id==="pyenv-win"){
    for(const line of output.split(/\r?\n/u)){
      const row=line.trim();
      if(!row)continue;
      const selected=row.startsWith("*");
      const candidate=(selected?row.slice(1).trim():row).split(/\s+/u)[0];
      const managedVersion=version(candidate);
      if(managedVersion && /\d/u.test(managedVersion)){
        add(out,seen,"python",managedVersion,selected?"selected":"installed");
      }
    }
    return out;
  }
  if(id==="volta"){
    const re=/\b(node|npm|pnpm|yarn|bun|deno)\s*@?\s*v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/giu;
    for(const m of output.matchAll(re))add(out,seen,tool(m[1]),version(m[2]),"installed");
    return out;
  }
  if(id==="rustup"){
    for(const line of output.split(/\r?\n/u)){const v=/^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/u.exec(line)?.[1];if(v&&!/no active toolchain/iu.test(line))add(out,seen,"rust",version(v),"installed");}
  }
  return out;
}
/**
 * Recognize the manager's listing shape separately from its contents. A valid
 * empty inventory (for example mise's {}) is different from empty output, an
 * error object, or output this parser does not understand.
 */
function isRecognizedListingOutput(id: string, output: string): boolean {
  const trimmed = output.trim();
  if (!trimmed) return false;

  if (id === "mise" || id === "uv") {
    let data: unknown;
    try {
      data = JSON.parse(trimmed);
    } catch {
      return false;
    }
    if (id === "uv") {
      const rows = Array.isArray(data)
        ? data
        : isRecord(data) && Array.isArray(data.interpreters)
          ? data.interpreters
          : undefined;
      return rows !== undefined && (
        rows.length === 0 ||
        rows.every((row) =>
          isRecord(row) &&
          typeof row.implementation === "string" &&
          typeof row.version === "string"
        )
      );
    }
    if (Array.isArray(data)) {
      return data.length === 0 || data.some((row) =>
        isRecord(row) && tool(row.tool ?? row.name ?? row.plugin) !== undefined
      );
    }
    if (!isRecord(data)) return false;
    const keys = Object.keys(data);
    return keys.length === 0 || keys.some((key) => tool(key) !== undefined);
  }

  const lines = trimmed.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  switch (id) {
    case "nvm-windows":
      return lines.some((line) =>
        /no installations recognized|no installed versions/iu.test(line) ||
        /^\s*\*?\s*v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/u.test(line)
      );
    case "n":
      return lines.some((line) =>
        /^\s*(?:node\/)?v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\s*$/u.test(line)
      );
    case "asdf":
      return lines.some((line) => {
        if (/no version set|not installed/iu.test(line)) return true;
        const [plugin, selected] = line.split(/\s+/u);
        return tool(plugin) !== undefined && (
          version(selected) !== undefined ||
          /^(?:system|latest|none)$/iu.test(selected ?? "")
        );
      });
    case "nodenv":
    case "rbenv":
    case "goenv":
    case "jenv":
      return lines.some((line) => {
        const row = line.replace(/^\*\s*/u, "").trim();
        const candidate = row.split(/\s+/u)[0];
        return /^system$/iu.test(candidate ?? "") ||
          (version(candidate) !== undefined && /\d/u.test(candidate ?? ""));
      });
    case "fnm":
      return lines.some((line) => /\bv?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/u.test(line));
    case "pyenv":
      return lines.some((line) =>
        pyenvVersion(line) !== undefined || /^\*?\s*system\b/iu.test(line)
      );
    case "pyenv-win":
      return lines.some((line) => {
        if (/^no (?:python )?versions? (?:are )?installed/iu.test(line)) return true;
        const row=line.replace(/^\*\s*/u,"").trim();
        const candidate=row.split(/\s+/u)[0];
        return version(candidate) !== undefined && /\d/u.test(candidate ?? "");
      });
    case "volta":
      return /\b(node|npm|pnpm|yarn|bun|deno)\s*@?\s*v?\d+\.\d+\.\d+/iu.test(trimmed);
    case "rustup":
      return lines.some((line) =>
        /no active toolchain/iu.test(line) ||
        /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\s+\((?:default|active|overridden)\))*$/u.test(line)
      );
    default:
      return false;
  }
}

function normalizedName(name:string,platform:EnvironmentPlatform):string{return(platform==="windows"?name.replace(/\.(?:exe|cmd|bat)$/iu,""):name).trim().toLowerCase();}

/**
 * Return the executable selected by PATH/PATHEXT inventory order. Keep the
 * wrapper path (not ProcessRunner's underlying host executable, such as
 * node.exe for a .cmd shim) so a subsequent manager subcommand still invokes
 * the same manager entry point.
 */
function effectiveManagerExecutable(
  inventory: EnvironmentInventoryReport,
  executable: string,
  platform: EnvironmentPlatform
): string | undefined {
  const candidates = inventory.observations
    .filter((observation) =>
      observation.source === "executable" &&
      normalizedName(observation.name, platform) === executable &&
      typeof observation.location === "string" &&
      path.isAbsolute(observation.location)
    )
    .sort((left, right) =>
      (left.pathOrder ?? Number.MAX_SAFE_INTEGER) - (right.pathOrder ?? Number.MAX_SAFE_INTEGER) ||
      (left.extensionOrder ?? Number.MAX_SAFE_INTEGER) - (right.extensionOrder ?? Number.MAX_SAFE_INTEGER) ||
      (left.location ?? "").localeCompare(right.location ?? "")
    );
  return candidates[0]?.location;
}
export async function inspectVersionManagers(
  inventory: EnvironmentInventoryReport,
  root: string,
  probe: ToolchainProbe,
  platform: EnvironmentPlatform,
  signal?: AbortSignal,
  concurrency = 2
): Promise<VersionManagerInventoryEntry[]> {
  const seen = new Set(
    inventory.observations
      .filter((observation) => observation.source === "executable")
      .map((observation) => normalizedName(observation.name, platform))
  );
  const definitions = VERSION_MANAGER_DEFINITIONS.filter((definition) =>
    (!definition.platforms || definition.platforms.includes(platform)) &&
    seen.has(definition.executable)
  );

  return mapWithConcurrency(definitions, concurrency, async (definition) => {
    throwIfAborted(signal, "Version manager inventory cancelled.");
    const executablePath = effectiveManagerExecutable(inventory, definition.executable, platform);
    const managerProbe = executablePath
      ? await probe.probeToolAtPath(definition.probeId, executablePath, root, undefined, signal)
      : await probe.probeTool(definition.probeId, root, undefined, signal);
    const base: VersionManagerInventoryEntry = {
      id: definition.id,
      name: definition.name,
      probeId: definition.probeId,
      status: managerProbe.status,
      ...(managerProbe.version ? { version: managerProbe.version } : {}),
      ...(executablePath
        ? { resolvedExecutable: executablePath }
        : managerProbe.resolvedExecutable ? { resolvedExecutable: managerProbe.resolvedExecutable } : {}),
      managedVersions: [],
      summary: managerProbe.status === "available"
        ? definition.description
        : `${definition.name} version probe reported ${managerProbe.status}.`,
      // An unknown/unparseable version does not prove the manager is absent.
      // The fixed local listing command below can independently verify it.
      ...(managerProbe.status !== "unknown" && managerProbe.error
        ? { error: managerProbe.error }
        : {})
    };
    if (managerProbe.status !== "available" && managerProbe.status !== "unknown") {
      return base;
    }
    if (definition.id === "rustup") {
      const safeListingVersion = managerProbe.version
        ? semver.valid(managerProbe.version)
        : null;
      if (!safeListingVersion || semver.lt(safeListingVersion, "1.28.0")) {
        return {
          ...base,
          status: "unknown",
          summary: "Rustup version is older than 1.28.0 or could not be parsed; toolchain listing was skipped because older Rustup clients may automatically install a missing active toolchain.",
          error: "Update Rustup to version 1.28.0 or later before Nexwork inventories installed toolchains."
        };
      }
    }

    const listing = await probe.probeOperation({
      kind: "read-only-check",
      executable: executablePath ?? definition.executable,
      args: [...definition.listArgs],
      cwd: root
    }, root, undefined, signal);
    if (listing.exitCode !== 0 ||
        (listing.status !== "available" && listing.status !== "unknown")) {
      return {
        ...base,
        status: listing.status,
        summary: `${definition.name} version listing failed.`,
        ...(listing.error ? { error: listing.error } : {})
      };
    }

    // Parse stdout only: stderr diagnostics must not be mistaken for versions.
    const output = listing.stdout;
    if (!isRecognizedListingOutput(definition.id, output)) {
      return {
        ...base,
        status: "unknown",
        summary: `${definition.name} returned empty or unrecognized listing output; managed versions could not be verified.`,
        error: "Manager listing output was empty or did not match the expected read-only format."
      };
    }
    let managedVersions = parseManagedToolVersions(definition.id, output);
    let activeRustToolchain: string | undefined;
    if (definition.id === "rustup") {
      const active = await probe.probeOperation({
        kind: "read-only-check",
        executable: executablePath ?? definition.executable,
        args: ["show", "active-toolchain"],
        cwd: root
      }, root, undefined, signal);
      if (active.exitCode === 0 &&
          (active.status === "available" || active.status === "unknown")) {
        const firstToken = active.stdout.trim().split(/\s+/u)[0];
        activeRustToolchain = firstToken ? version(firstToken) : undefined;
      }
      if (activeRustToolchain) {
        managedVersions = managedVersions.map((item) =>
          item.tool === "rust" && item.version === activeRustToolchain
            ? { ...item, state: "selected" }
            : item
        );
      }
    }
    const emptySummary = definition.id === "asdf"
      ? `${definition.name} reported no selected versions.`
      : definition.id === "n"
        ? `${definition.name} reported no cached versions.`
        : `${definition.name} reported no installed versions.`;
    const summary = managedVersions.length
      ? definition.id === "rustup"
        ? activeRustToolchain && managedVersions.some((item) => item.tool === "rust" && item.state === "selected")
          ? `${definition.name} reports ${managedVersions.length} installed toolchain(s); the workspace-active toolchain is selected.`
          : `${definition.name} reports ${managedVersions.length} installed toolchain(s); the active workspace toolchain could not be matched.`
        : `${definition.name} reports ${managedVersions.length} managed version(s).`
      : emptySummary;
    return {
      ...base,
      status: "available",
      managedVersions,
      summary
    };
  }, signal);
}
