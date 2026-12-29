import { parse as parseToml } from "smol-toml";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import type { DependencyType, LockfileEntry } from "./types.js";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function parseJson(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value)) {
    throw new Error("Expected a JSON object");
  }
  return value;
}

export function parseJsoncRecord(text: string): Record<string, unknown> {
  const errors: ParseError[] = [];
  const value: unknown = parseJsonc(text, errors, { allowTrailingComma: true });
  if (errors.length > 0) {
    throw new Error(`Malformed JSONC at offset ${errors[0]?.offset ?? 0}`);
  }
  if (!isRecord(value)) {
    throw new Error("Expected a JSONC object");
  }
  return value;
}

export function parseTomlRecord(text: string): Record<string, unknown> {
  const value: unknown = parseToml(text);
  if (!isRecord(value)) {
    throw new Error("Expected a TOML table");
  }
  return value;
}

export function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

export function readStringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string") {
      result[key] = item;
    }
  }
  return result;
}

export function normalizePackageName(name: string): string {
  return name.trim().toLowerCase().replace(/[-_.]+/g, "-");
}

export function parsePackageLock(text: string): LockfileEntry[] {
  const parsed = parseJson(text);
  const entries: LockfileEntry[] = [];
  const packages = isRecord(parsed.packages) ? parsed.packages : {};
  for (const [packagePath, packageValue] of Object.entries(packages)) {
    if (!isRecord(packageValue) || packagePath === "") {
      continue;
    }
    const name = readString(packageValue.name) ?? packageNameFromNodeModulesPath(packagePath);
    const version = readString(packageValue.version);
    if (name && version) {
      entries.push({ name, version });
    }
  }
  if (entries.length === 0 && isRecord(parsed.dependencies)) {
    for (const [name, dependency] of Object.entries(parsed.dependencies)) {
      if (isRecord(dependency)) {
        const version = readString(dependency.version);
        if (version) {
          entries.push({ name, version });
        }
      }
    }
  }
  return entries;
}

export function parsePnpmLock(text: string): LockfileEntry[] {
  const entries: LockfileEntry[] = [];
  let inPackages = false;
  for (const line of text.split(/\r?\n/u)) {
    if (/^packages:\s*$/u.test(line)) {
      inPackages = true;
      continue;
    }
    if (inPackages && line && !line.startsWith(" ") && !line.startsWith("\t")) {
      break;
    }
    if (!inPackages) {
      continue;
    }
    const match = /^\s{2}['"]?([^:'"]+)['"]?:\s*(?:\{)?\s*$/u.exec(line);
    if (!match) {
      continue;
    }
    const parsed = parsePnpmPackageKey(match[1] ?? "");
    if (parsed) {
      entries.push(parsed);
    }
  }
  return entries;
}

export function parsePnpmPackageKey(key: string): LockfileEntry | undefined {
  let value = key.trim().replace(/^['"]|['"]$/gu, "").replace(/^\/+/u, "");
  const peerIndex = value.indexOf("(");
  if (peerIndex >= 0) {
    value = value.slice(0, peerIndex);
  }
  const separator = value.lastIndexOf("@");
  if (separator <= 0) {
    return undefined;
  }
  const name = value.slice(0, separator);
  const version = value.slice(separator + 1);
  if (!name || !version) {
    return undefined;
  }
  return { name, version };
}

export function parseYarnLock(text: string): LockfileEntry[] {
  const entries: LockfileEntry[] = [];
  let selectors: string[] = [];
  let version: string | undefined;
  const flush = (): void => {
    for (const selector of selectors) {
      const parsed = parseYarnSelector(selector);
      if (parsed && version) {
        entries.push({ name: parsed.name, version, requestedRange: parsed.requestedRange });
      }
    }
    selectors = [];
    version = undefined;
  };

  for (const line of text.split(/\r?\n/u)) {
    if (!line.startsWith(" ") && line.trim() && line.includes(":")) {
      flush();
      selectors = line.replace(/:\s*$/u, "").split(/,\s*/u).map((item) => item.replace(/^["']|["']$/gu, ""));
      continue;
    }
    const versionMatch = /^\s+version\s+["']([^"']+)["']/u.exec(line);
    if (versionMatch) {
      version = versionMatch[1];
    }
  }
  flush();
  return entries;
}

export function parseBunLock(text: string): LockfileEntry[] {
  const parsed = parseJsoncRecord(text);
  if (!isRecord(parsed.packages)) {
    return [];
  }
  const entries: LockfileEntry[] = [];
  for (const [name, value] of Object.entries(parsed.packages)) {
    if (!Array.isArray(value)) {
      continue;
    }
    const key = value[0];
    if (typeof key !== "string") {
      continue;
    }
    const parsedKey = parsePnpmPackageKey(key.replace(/^[^@]*@/u, ""));
    const version = parsedKey?.version ?? extractVersionFromPackageKey(key);
    if (version) {
      entries.push({ name, version });
    }
  }
  return entries;
}

export function parseTomlLock(text: string): LockfileEntry[] {
  const parsed = parseTomlRecord(text);
  if (!Array.isArray(parsed.package)) {
    return [];
  }
  const entries: LockfileEntry[] = [];
  for (const item of parsed.package) {
    if (!isRecord(item)) {
      continue;
    }
    const name = readString(item.name);
    const version = readString(item.version);
    if (name && version) {
      entries.push({ name, version });
    }
  }
  return entries;
}

export function parseRequirements(text: string): Array<{ name: string; requestedRange: string }> {
  const dependencies: Array<{ name: string; requestedRange: string }> = [];
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.replace(/#.*$/u, "").trim();
    if (!line || line.startsWith("-")) {
      continue;
    }
    const match = /^([A-Za-z0-9][A-Za-z0-9_.-]*)(?:\[[^\]]+\])?\s*(.*)$/u.exec(line);
    if (!match) {
      continue;
    }
    const name = match[1] ?? "";
    const requestedRange = (match[2] ?? "").trim().replace(/^@\s*/u, "") || "*";
    dependencies.push({ name, requestedRange });
  }
  return dependencies;
}

export function parseConanRequirements(text: string): Array<{ name: string; requestedRange: string }> {
  const dependencies: Array<{ name: string; requestedRange: string }> = [];
  let inRequires = false;
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === "[requires]") {
      inRequires = true;
      continue;
    }
    if (line.startsWith("[") && line !== "[requires]") {
      inRequires = false;
      continue;
    }
    if (!inRequires || !line) {
      continue;
    }
    const match = /^([^/\s]+)\/([^\s#]+)(?:#.*)?$/u.exec(line);
    if (match) {
      const requestedRange = (match[2] ?? "*").replace(/^\[|\]$/gu, "");
      dependencies.push({ name: match[1] ?? "", requestedRange });
    }
  }
  return dependencies;
}

export function parseCMakeFindPackages(text: string): Array<{ name: string; requestedRange: string }> {
  const dependencies: Array<{ name: string; requestedRange: string }> = [];
  const regex = /\bfind_package\s*\(\s*([A-Za-z0-9_.+-]+)(?:\s+([0-9][0-9A-Za-z_.+-]*))?/giu;
  for (const match of text.matchAll(regex)) {
    dependencies.push({ name: match[1] ?? "", requestedRange: match[2] ?? "*" });
  }
  return dependencies;
}

export interface ParsedTextDependency {
  name: string;
  requestedRange: string;
  type: DependencyType;
}

export function parseGoMod(text: string): { goVersion?: string; dependencies: ParsedTextDependency[] } {
  const dependencies: ParsedTextDependency[] = [];
  let inRequireBlock = false;
  let goVersion: string | undefined;
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.replace(/\/\/.*$/u, "").trim();
    if (!line) continue;
    const goMatch = /^go\s+([0-9]+(?:\.[0-9]+){0,2})$/u.exec(line);
    if (goMatch) {
      goVersion = goMatch[1];
      continue;
    }
    if (/^require\s*\($/u.test(line)) {
      inRequireBlock = true;
      continue;
    }
    if (inRequireBlock && line === ")") {
      inRequireBlock = false;
      continue;
    }
    const single = /^require\s+([^\s]+)\s+(v[^\s]+)$/u.exec(line);
    const block = inRequireBlock ? /^([^\s]+)\s+(v[^\s]+)$/u.exec(line) : undefined;
    const match = single ?? block;
    if (match) {
      dependencies.push({ name: match[1]!, requestedRange: match[2]!, type: "production" });
    }
  }
  return { ...(goVersion ? { goVersion } : {}), dependencies };
}

export function parseGoSum(text: string): LockfileEntry[] {
  const entries = new Map<string, LockfileEntry>();
  for (const line of text.split(/\r?\n/u)) {
    const parts = line.trim().split(/\s+/u);
    if (parts.length < 2) continue;
    const name = parts[0]!;
    const version = parts[1]!.replace(/\/go\.mod$/u, "");
    if (!version.startsWith("v")) continue;
    entries.set(name + "\0" + version, { name, version });
  }
  return [...entries.values()];
}

export function parseComposerManifest(text: string): ParsedTextDependency[] {
  const parsed = parseJson(text);
  const result: ParsedTextDependency[] = [];
  const append = (value: unknown, type: DependencyType): void => {
    if (!isRecord(value)) return;
    for (const [name, rangeValue] of Object.entries(value)) {
      const requestedRange = typeof rangeValue === "string" ? rangeValue : "*";
      result.push({ name, requestedRange: requestedRange || "*", type });
    }
  };
  append(parsed.require, "production");
  append(parsed["require-dev"], "development");
  return result;
}

export function parseComposerLock(text: string): LockfileEntry[] {
  const parsed = parseJson(text);
  const entries: LockfileEntry[] = [];
  for (const field of ["packages", "packages-dev"]) {
    const packages = Array.isArray(parsed[field]) ? parsed[field] as unknown[] : [];
    for (const item of packages) {
      if (!isRecord(item)) continue;
      const name = readString(item.name);
      const version = readString(item.version);
      if (name && version) entries.push({ name, version: version.replace(/^v(?=\d)/u, "") });
    }
  }
  return entries;
}

export function parseGemfile(text: string): ParsedTextDependency[] {
  const result: ParsedTextDependency[] = [];
  let groupType: DependencyType = "production";
  const lines = text.split(/\r?\n/u);
  for (const line of lines) {
    const group = /^\s*group\s+([^\n]+?)\s+do\b/u.exec(line);
    if (group) {
      groupType = /development|test/u.test(group[1] ?? "") ? "development" : "production";
      continue;
    }
    if (/^\s*end\s*(?:#.*)?$/u.test(line)) {
      groupType = "production";
      continue;
    }
    const match = /^\s*gem\s+["']([^"']+)["'](?:\s*,\s*["']([^"']+)["'])?/u.exec(line);
    if (match) {
      result.push({ name: match[1]!, requestedRange: match[2] ?? "*", type: groupType });
    }
  }
  return result;
}

export function parseGemfileLock(text: string): LockfileEntry[] {
  const entries: LockfileEntry[] = [];
  let inSpecs = false;
  for (const line of text.split(/\r?\n/u)) {
    if (/^\s{2}specs:\s*$/u.test(line)) {
      inSpecs = true;
      continue;
    }
    if (inSpecs && /^\S/u.test(line)) {
      inSpecs = false;
    }
    if (!inSpecs) continue;
    const match = /^\s{4}([A-Za-z0-9_.-]+)\s+\(([^)]+)\)$/u.exec(line);
    if (match) entries.push({ name: match[1]!, version: match[2]! });
  }
  return entries;
}

export function parseDenoManifest(text: string): ParsedTextDependency[] {
  const parsed = parseJsoncRecord(text);
  const result: ParsedTextDependency[] = [];
  const collect = (value: unknown): void => {
    if (!isRecord(value)) return;
    for (const [name, specifier] of Object.entries(value)) {
      if (typeof specifier !== "string") continue;
      const parsedSpecifier = parseRegistrySpecifier(specifier);
      if (parsedSpecifier) {
        result.push({ name: parsedSpecifier.name || name, requestedRange: parsedSpecifier.range, type: "production" });
      }
    }
  };
  collect(parsed.imports);
  collect(parsed.dependencies);
  if (isRecord(parsed.scopes)) {
    for (const scope of Object.values(parsed.scopes)) collect(scope);
  }
  return result;
}

export function parseDenoLock(text: string): LockfileEntry[] {
  const parsed = parseJsoncRecord(text);
  const entries: LockfileEntry[] = [];
  if (isRecord(parsed.specifiers)) {
    for (const [specifier, resolved] of Object.entries(parsed.specifiers)) {
      if (typeof resolved !== "string") continue;
      const requested = parseRegistrySpecifier(specifier);
      const actual = parseRegistrySpecifier(resolved);
      if (requested && actual) entries.push({
        name: requested.name || actual.name,
        version: actual.range,
        requestedRange: requested.range
      });
    }
  }
  return entries;
}

function parseRegistrySpecifier(value: string): { name: string; range: string } | undefined {
  const cleaned = value.replace(/^(?:npm|jsr):/u, "");
  const match = /^(@[^/]+\/[^@/]+|[^@/]+)@(.+)$/u.exec(cleaned);
  if (!match) return undefined;
  return { name: match[1]!, range: match[2]! };
}

export function parsePubspecYaml(text: string): ParsedTextDependency[] {
  const result: ParsedTextDependency[] = [];
  let section: DependencyType | undefined;
  for (const line of text.split(/\r?\n/u)) {
    const header = /^(dependencies|dev_dependencies):\s*$/u.exec(line);
    if (header) {
      section = header[1] === "dev_dependencies" ? "development" : "production";
      continue;
    }
    if (/^[^\s#][^:]*:/u.test(line) && !header) {
      section = undefined;
    }
    if (!section) continue;
    const match = /^\s{2}([A-Za-z0-9_.-]+):\s*(.*?)\s*$/u.exec(line);
    if (!match) continue;
    const name = match[1]!;
    const value = (match[2] ?? "").replace(/^["']|["']$/gu, "");
    if (value.startsWith("sdk:") || value.startsWith("path:") || value.startsWith("git:")) continue;
    result.push({ name, requestedRange: value || "*", type: section });
  }
  return result;
}

export function parsePubspecLock(text: string): LockfileEntry[] {
  const entries: LockfileEntry[] = [];
  let inPackages = false;
  let currentName: string | undefined;
  for (const line of text.split(/\r?\n/u)) {
    if (/^packages:\s*$/u.test(line)) {
      inPackages = true;
      continue;
    }
    if (inPackages && line && !line.startsWith(" ")) break;
    if (!inPackages) continue;
    const nameMatch = /^  ([A-Za-z0-9_.-]+):\s*$/u.exec(line);
    if (nameMatch) {
      currentName = nameMatch[1];
      continue;
    }
    const versionMatch = /^    version:\s*["']?([^"'\s]+)["']?/u.exec(line);
    if (currentName && versionMatch) {
      entries.push({ name: currentName, version: versionMatch[1]! });
      currentName = undefined;
    }
  }
  return entries;
}

export function parseCargoManifest(text: string): ParsedTextDependency[] {
  const parsed = parseTomlRecord(text);
  const result: ParsedTextDependency[] = [];
  const addTable = (table: unknown, type: DependencyType): void => {
    if (!isRecord(table)) return;
    for (const [name, value] of Object.entries(table)) {
      let requestedRange = "*";
      if (typeof value === "string") requestedRange = value;
      else if (isRecord(value) && typeof value.version === "string") requestedRange = value.version;
      result.push({ name, requestedRange, type });
    }
  };
  addTable(parsed.dependencies, "production");
  addTable(parsed["dev-dependencies"], "development");
  addTable(parsed["build-dependencies"], "build");
  if (isRecord(parsed.target)) {
    for (const target of Object.values(parsed.target)) {
      if (!isRecord(target)) continue;
      addTable(target.dependencies, "production");
      addTable(target["dev-dependencies"], "development");
      addTable(target["build-dependencies"], "build");
    }
  }
  return result;
}



export function parseBazelModule(text: string): ParsedTextDependency[] {
  const result: ParsedTextDependency[] = [];
  const blocks = text.matchAll(/\bbazel_dep\s*\(([\s\S]*?)\)/gu);
  for (const match of blocks) {
    const block = match[1] ?? "";
    const name = /\bname\s*=\s*["']([^"']+)["']/u.exec(block)?.[1];
    if (!name) continue;
    const version = /\bversion\s*=\s*["']([^"']+)["']/u.exec(block)?.[1] ?? "*";
    const development = /\bdev_dependency\s*=\s*(?:True|true)/u.test(block);
    result.push({ name, requestedRange: version, type: development ? "development" : "production" });
  }
  return result;
}

export function parseBazelLock(text: string): LockfileEntry[] {
  const parsed = parseJson(text);
  if (!isRecord(parsed.moduleDepGraph)) return [];
  const entries: LockfileEntry[] = [];
  for (const moduleKey of Object.keys(parsed.moduleDepGraph)) {
    const separator = moduleKey.lastIndexOf("@");
    if (separator <= 0 || separator === moduleKey.length - 1) continue;
    entries.push({ name: moduleKey.slice(0, separator), version: moduleKey.slice(separator + 1) });
  }
  return entries;
}

export function parseVcpkgManifest(text: string): ParsedTextDependency[] {
  const parsed = parseJson(text);
  const result: ParsedTextDependency[] = [];
  const dependencies = Array.isArray(parsed.dependencies) ? parsed.dependencies : [];
  for (const item of dependencies) {
    if (typeof item === "string") {
      result.push({ name: item, requestedRange: "*", type: "production" });
      continue;
    }
    if (!isRecord(item)) continue;
    const name = readString(item.name);
    if (!name) continue;
    const minimumVersion = readString(item["version>="]);
    const greaterVersion = readString(item["version>"]);
    const requestedRange = minimumVersion ? `>=${minimumVersion}` :
      greaterVersion ? `>${greaterVersion}` :
      readString(item.version) ?? "*";
    result.push({ name, requestedRange, type: "production" });
  }
  const overrides = Array.isArray(parsed.overrides) ? parsed.overrides : [];
  for (const item of overrides) {
    if (!isRecord(item)) continue;
    const name = readString(item.name);
    const version = readString(item.version);
    if (name && version) result.push({ name, requestedRange: version, type: "production" });
  }
  return result;
}

export function parseVcpkgLock(text: string): LockfileEntry[] {
  const parsed = parseJson(text);
  const dependencies = Array.isArray(parsed.dependencies) ? parsed.dependencies : [];
  const entries: LockfileEntry[] = [];
  for (const item of dependencies) {
    if (!isRecord(item)) continue;
    const name = readString(item.name);
    const version = readString(item.version);
    if (name && version) entries.push({ name, version });
  }
  return entries;
}


export function parseSbtDependencies(text: string): ParsedTextDependency[] {
  const result: ParsedTextDependency[] = [];
  const regex = /["']([^"']+)["']\s*(%%|%)\s*["']([^"']+)["']\s*%\s*["']([^"']+)["'](?:\s*%\s*(Test|Provided))?/gu;
  for (const match of text.matchAll(regex)) {
    result.push({
      name: `${match[1]}:${match[3]}`,
      requestedRange: match[4]!,
      type: match[5] === "Test" ? "development" : match[5] === "Provided" ? "optional" : "production"
    });
  }
  return result;
}

export function parseMixDependencies(text: string): ParsedTextDependency[] {
  const result: ParsedTextDependency[] = [];
  const regex = /\{\s*:([A-Za-z0-9_.-]+)\s*,\s*["']([^"']+)["']([^}]*)\}/gu;
  for (const match of text.matchAll(regex)) {
    const options = match[3] ?? "";
    result.push({
      name: match[1]!,
      requestedRange: match[2]!,
      type: /only\s*:\s*\[[^\]]*(?:dev|test)/iu.test(options) ? "development" : "production"
    });
  }
  return result;
}

export function parseCabalDependencies(text: string): ParsedTextDependency[] {
  const result: ParsedTextDependency[] = [];
  let dependencyType: DependencyType = "production";
  let bufferType: DependencyType = dependencyType;
  let collecting = false;
  let buffer = "";
  const flush = (): void => {
    for (const declaration of buffer.split(",")) {
      const trimmed = declaration.trim();
      const match = /^([A-Za-z0-9][A-Za-z0-9-]*)(?:\s+(.*))?$/u.exec(trimmed);
      if (match) {
        result.push({
          name: match[1]!,
          requestedRange: (match[2] ?? "").trim() || "*",
          type: bufferType
        });
      }
    }
    buffer = "";
  };
  for (const line of text.split(/\r?\n/u)) {
    const trimmedLine = line.trim();
    const section = /^(test-suite|benchmark)\b/iu.exec(trimmedLine);
    if (section) dependencyType = "development";
    else if (/^(library|executable|foreign-library)\b/iu.test(trimmedLine)) dependencyType = "production";

    const field = /^\s*build-depends\s*:\s*(.*)$/iu.exec(line);
    if (field) {
      if (collecting) flush();
      collecting = true;
      bufferType = dependencyType;
      buffer = field[1] ?? "";
      continue;
    }
    if (!collecting) continue;
    if (/^\s+[A-Za-z][A-Za-z0-9-]*\s*:/u.test(line) || /^\S/u.test(line)) {
      flush();
      collecting = false;
      continue;
    }
    const continuation = trimmedLine;
    if (continuation) buffer += " " + continuation;
  }
  if (collecting) flush();
  return result;
}


export function parseNugetCentralPackages(text: string): Record<string, string> {
  const properties = new Map<string, string>();
  const propertyBlocks = text.matchAll(/<PropertyGroup\b[^>]*>([\s\S]*?)<\/PropertyGroup>/giu);
  for (const block of propertyBlocks) {
    for (const match of (block[1] ?? "").matchAll(/<([A-Za-z_][\w.-]*)>\s*([^<]+)\s*<\/\1>/gu)) {
      properties.set(match[1]!, match[2]!.trim());
    }
  }
  const resolveProperties = (value: string): string => {
    let resolved = value.trim();
    for (let pass = 0; pass < 8; pass += 1) {
      const next = resolved.replace(/\$\(([^)]+)\)/gu, (token, name: string) =>
        properties.get(name) ?? token
      );
      if (next === resolved) break;
      resolved = next;
    }
    return resolved;
  };

  const result: Record<string, string> = {};
  for (const match of text.matchAll(/<PackageVersion\b([^>]*?)(?:\/>|>([\s\S]*?)<\/PackageVersion>)/giu)) {
    const attributes = match[1] ?? "";
    const body = match[2] ?? "";
    const name = /\b(?:Include|Update)\s*=\s*["']([^"']+)["']/iu.exec(attributes)?.[1];
    const version = /\bVersion\s*=\s*["']([^"']+)["']/iu.exec(attributes)?.[1] ??
      /<Version>\s*([^<]+)\s*<\/Version>/iu.exec(body)?.[1]?.trim();
    if (!name || !version) continue;
    result[name.toLowerCase()] = resolveProperties(version);
  }
  return result;
}

export function parseNugetProject(text: string): ParsedTextDependency[] {
  const result: ParsedTextDependency[] = [];
  const blocks = text.matchAll(/<PackageReference\b([^>]*?)(?:\/>|>([\s\S]*?)<\/PackageReference>)/giu);
  for (const match of blocks) {
    const attributes = match[1] ?? "";
    const body = match[2] ?? "";
    const name = /\b(?:Include|Update)\s*=\s*["']([^"']+)["']/iu.exec(attributes)?.[1];
    const version = /\bVersion\s*=\s*["']([^"']+)["']/iu.exec(attributes)?.[1] ??
      /<Version>\s*([^<]+)\s*<\/Version>/iu.exec(body)?.[1]?.trim();
    if (name) result.push({ name, requestedRange: version ?? "*", type: "production" });
  }
  return result;
}

export function parseNugetLock(text: string): LockfileEntry[] {
  const parsed = parseJson(text);
  const entries: LockfileEntry[] = [];
  if (!isRecord(parsed.dependencies)) return entries;
  for (const framework of Object.values(parsed.dependencies)) {
    if (!isRecord(framework)) continue;
    for (const [name, value] of Object.entries(framework)) {
      if (!isRecord(value)) continue;
      const version = readString(value.resolved);
      if (version) entries.push({ name, version });
    }
  }
  return entries;
}

export function parseMavenPom(text: string): ParsedTextDependency[] {
  const result: ParsedTextDependency[] = [];
  const properties = new Map<string, string>();
  const propertiesBlock = /<properties\b[^>]*>([\s\S]*?)<\/properties>/iu.exec(text)?.[1] ?? "";
  for (const match of propertiesBlock.matchAll(/<([A-Za-z0-9_.-]+)>\s*([^<]+)\s*<\/\1>/gu)) {
    properties.set(match[1]!, match[2]!.trim());
  }

  const resolveProperties = (value: string): string => {
    let resolved = value;
    for (let pass = 0; pass < 8; pass += 1) {
      const nextValue = resolved.replace(/\$\{([^}]+)\}/gu, (token, name: string) =>
        properties.get(name) ?? token
      );
      if (nextValue === resolved) break;
      resolved = nextValue;
    }
    return resolved;
  };

  for (const match of text.matchAll(/<dependency\b[^>]*>([\s\S]*?)<\/dependency>/giu)) {
    const block = match[1] ?? "";
    const readTag = (tag: string) =>
      new RegExp("<" + tag + ">\\s*([^<]+)\\s*<\\/" + tag + ">", "iu")
        .exec(block)?.[1]?.trim();
    const group = readTag("groupId");
    const artifact = readTag("artifactId");
    const scope = (readTag("scope") ?? "compile").toLowerCase();
    const optional = (readTag("optional") ?? "").toLowerCase() === "true";
    if (!group || !artifact || scope === "import") continue;
    const version = resolveProperties(readTag("version") ?? "*");
    const type: DependencyType = optional || scope === "provided" || scope === "system"
      ? "optional"
      : scope === "test" || scope === "test-compile" || scope === "testcompile"
        ? "development"
        : scope === "runtime"
          ? "runtime"
          : "production";
    result.push({ name: group + ":" + artifact, requestedRange: version, type });
  }
  return result;
}

export interface GradleVersionCatalog {
  libraries: Record<string, ParsedTextDependency>;
  bundles: Record<string, string[]>;
}

export function parseGradleVersionCatalog(text: string): GradleVersionCatalog {
  const parsed = parseTomlRecord(text);
  const versions = isRecord(parsed.versions) ? parsed.versions : {};
  const librariesTable = isRecord(parsed.libraries) ? parsed.libraries : {};
  const bundlesTable = isRecord(parsed.bundles) ? parsed.bundles : {};
  const libraries: Record<string, ParsedTextDependency> = {};

  for (const [alias, definition] of Object.entries(librariesTable)) {
    let module: string | undefined;
    let version = "*";
    if (typeof definition === "string") {
      const coordinates = definition.split(":");
      if (coordinates.length >= 2) {
        module = coordinates.slice(0, 2).join(":");
        version = coordinates[2] ?? "*";
      }
    } else if (isRecord(definition)) {
      module = readString(definition.module);
      if (!module) {
        const group = readString(definition.group);
        const name = readString(definition.name);
        if (group && name) module = group + ":" + name;
      }
      const versionValue = definition.version;
      if (typeof versionValue === "string") {
        version = versionValue;
      } else if (isRecord(versionValue)) {
        const ref = readString(versionValue.ref);
        const strict = readString(versionValue.strictly);
        const required = readString(versionValue.require);
        const preferred = readString(versionValue.prefer);
        version = strict ?? required ?? preferred ?? (ref ? readString(versions[ref]) : undefined) ?? "*";
      }
    }
    if (!module) continue;
    libraries[normalizeGradleCatalogAlias(alias)] = {
      name: module,
      requestedRange: version,
      type: "production"
    };
  }

  const bundles: Record<string, string[]> = {};
  for (const [alias, values] of Object.entries(bundlesTable)) {
    if (Array.isArray(values)) {
      bundles[normalizeGradleCatalogAlias(alias)] = values.filter((item): item is string => typeof item === "string")
        .map(normalizeGradleCatalogAlias);
    }
  }
  return { libraries, bundles };
}

export function parseGradleCatalogReferences(
  text: string,
  catalog: GradleVersionCatalog
): ParsedTextDependency[] {
  const dependencies: ParsedTextDependency[] = [];
  const used = new Set<string>();
  const regex = /\b(implementation|api|compileOnly|runtimeOnly|testImplementation|testRuntimeOnly|annotationProcessor|kapt)\s*(?:\(\s*)?libs\.([A-Za-z0-9_.-]+)/giu;
  const append = (alias: string, configuration: string): void => {
    const key = normalizeGradleCatalogAlias(alias);
    const entry = catalog.libraries[key];
    if (entry && !used.has(key)) {
      dependencies.push({
        ...entry,
        type: gradleDependencyType(configuration)
      });
      used.add(key);
    }
  };
  for (const match of text.matchAll(regex)) {
    const configuration = match[1]!;
    const accessor = match[2]!;
    if (accessor.startsWith("bundles.")) {
      const bundle = catalog.bundles[normalizeGradleCatalogAlias(accessor.slice("bundles.".length))];
      for (const alias of bundle ?? []) append(alias, configuration);
      continue;
    }
    append(accessor, configuration);
  }
  return dependencies;
}

function normalizeGradleCatalogAlias(alias: string): string {
  return alias.replace(/\./gu, "-").replace(/_/gu, "-").toLowerCase();
}

function gradleDependencyType(configuration: string): DependencyType {
  return configuration.toLowerCase().startsWith("test")
    ? "development"
    : configuration === "compileOnly" || configuration === "annotationProcessor" || configuration === "kapt"
      ? "build"
      : "production";
}

export function parseGradleDependencies(text: string): ParsedTextDependency[] {
  const result: ParsedTextDependency[] = [];
  const regex = /\b(implementation|api|compileOnly|runtimeOnly|testImplementation|testRuntimeOnly|annotationProcessor|kapt)\s*(?:\(\s*)?["']([^"'\s]+)["']\s*\)?/giu;
  for (const match of text.matchAll(regex)) {
    const configuration = match[1]!;
    const coordinates = match[2]!.split(":");
    if (coordinates.length < 3) continue;
    const name = coordinates.slice(0, 2).join(":");
    const version = coordinates.slice(2).join(":") || "*";
    result.push({
      name,
      requestedRange: version,
      type: configuration.toLowerCase().startsWith("test") ? "development" :
        configuration === "compileOnly" || configuration === "annotationProcessor" || configuration === "kapt" ? "build" : "production"
    });
  }
  return result;
}

export function parseGradleLock(text: string): LockfileEntry[] {
  const entries: LockfileEntry[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*([^:#\s]+):([^:#\s]+):([^=\s]+)=/u.exec(line);
    if (match) entries.push({ name: match[1] + ":" + match[2], version: match[3]! });
  }
  return entries;
}

export function parseSwiftPackageManifest(text: string): ParsedTextDependency[] {
  const result: ParsedTextDependency[] = [];
  const regex = /\.package\s*\(\s*url\s*:\s*["']([^"']+)["'][\s\S]*?\b(from|exact)\s*:\s*["']([^"']+)["'][\s\S]*?\)/giu;
  for (const match of text.matchAll(regex)) {
    const url = match[1]!;
    const name = url.split(/[\/]/u).pop()!.replace(/\.git$/iu, "");
    const version = match[3]!;
    const requestedRange = match[2] === "from" ? swiftUpToNextMajorRange(version) : version;
    result.push({ name, requestedRange, type: "production" });
  }
  return result;
}

function swiftUpToNextMajorRange(version: string): string {
  const match = /^([0-9]+)\.([0-9]+)\.([0-9]+)(.*)$/u.exec(version);
  if (!match) return version;
  return `>=${version} <${Number(match[1]) + 1}.0.0`;
}

export function parseSwiftResolved(text: string): LockfileEntry[] {
  const parsed = parseJson(text);
  const pins = Array.isArray(parsed.pins) ? parsed.pins : [];
  const entries: LockfileEntry[] = [];
  for (const pin of pins) {
    if (!isRecord(pin)) continue;
    const state = isRecord(pin.state) ? pin.state : {};
    const name = readString(pin.identity) ?? readString(pin.package);
    const version = readString(state.version);
    if (name && version) entries.push({ name, version });
  }
  return entries;
}

function packageNameFromNodeModulesPath(packagePath: string): string | undefined {
  const marker = "node_modules/";
  const index = packagePath.lastIndexOf(marker);
  if (index < 0) {
    return undefined;
  }
  return packagePath.slice(index + marker.length).replace(/\/node_modules\/.+$/u, "");
}

function parseYarnSelector(selector: string): { name: string; requestedRange: string } | undefined {
  const separator = selector.lastIndexOf("@");
  if (separator <= 0) {
    return undefined;
  }
  return {
    name: selector.slice(0, separator),
    requestedRange: selector.slice(separator + 1)
  };
}

function extractVersionFromPackageKey(key: string): string | undefined {
  const separator = key.lastIndexOf("@");
  if (separator <= 0) {
    return undefined;
  }
  return key.slice(separator + 1).split("(")[0];
}
