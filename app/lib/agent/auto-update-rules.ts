/** Pure auto-update rules, shared by the server and the sites board. */
import type { UpdateLevel } from "./update-level";

export type AutoUpdateLevel = "patch" | "minor" | "all";

export function levelAllowed(allowed: AutoUpdateLevel, level: UpdateLevel): boolean {
  if (allowed === "all") return true;
  if (allowed === "minor") return level !== "major";
  return level === "patch";
}

export function parseSkip(raw: string | null | undefined): string[] {
  try {
    const v = raw ? JSON.parse(raw) : [];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

