import { parse as parseToml } from "smol-toml";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import type { LockfileEntry } from "./types.js";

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
