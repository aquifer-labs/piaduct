// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const BUILTIN_LOCALES_DIR = path.resolve(MODULE_DIR, "..", "locales");

export type TranslateFn = (key: string, vars?: Record<string, string | number | undefined>) => string;

/** Normalize a locale tag like `ru_RU.UTF-8` or `en-US` into its primary subtag (`ru`, `en`). */
export function normalizeLocaleTag(raw: string | undefined): string | undefined {
  const cleaned = (raw || "").trim().replace(/\..*$/, "");
  if (!cleaned || cleaned.toUpperCase() === "C" || cleaned.toUpperCase() === "POSIX") {
    return undefined;
  }
  const primary = cleaned.split(/[-_]/)[0]?.trim().toLowerCase();
  return primary && /^[a-z]{2,3}$/.test(primary) ? primary : undefined;
}

/** Resolve effective UI locale (`configLocale` -> `PIADUCT_LOCALE` -> `LC_ALL`/`LC_MESSAGES`/`LANG` -> `"en"`). */
export function resolveLocale(
  configLocale?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  for (const cand of [
    configLocale,
    env.PIADUCT_LOCALE,
    env.LC_ALL,
    env.LC_MESSAGES,
    env.LANG,
  ]) {
    const tag = normalizeLocaleTag(cand);
    if (tag) return tag;
  }
  return "en";
}

function readLocaleFile(filePath: string): Record<string, string> {
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** Load built-in English base catalog merged with `<locale>.json` and optional custom `extraDir`. */
export function loadLocaleCatalog(locale: string, extraDir?: string): Record<string, string> {
  const norm = normalizeLocaleTag(locale) || "en";
  const enBase = readLocaleFile(path.join(BUILTIN_LOCALES_DIR, "en.json"));
  const builtinOverlay = norm === "en" ? {} : readLocaleFile(path.join(BUILTIN_LOCALES_DIR, `${norm}.json`));
  const customEn = extraDir ? readLocaleFile(path.join(extraDir, "en.json")) : {};
  const customOverlay =
    extraDir && norm !== "en" ? readLocaleFile(path.join(extraDir, `${norm}.json`)) : {};

  return {
    ...enBase,
    ...builtinOverlay,
    ...customEn,
    ...customOverlay,
  };
}

/** Create a lightweight translator `(key, vars) => string` with `{var}` interpolation. */
export function createTranslator(locale: string, extraDir?: string): TranslateFn {
  const catalog = loadLocaleCatalog(locale, extraDir);
  return (key: string, vars?: Record<string, string | number | undefined>): string => {
    const template = catalog[key] ?? key;
    if (!vars) return template;
    return template.replace(/\{([a-zA-Z0-9_.-]+)\}/g, (full, name) => {
      const val = vars[name];
      return val === undefined ? full : String(val);
    });
  };
}
