// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createTranslator, normalizeLocaleTag, resolveLocale } from "../lib/i18n.ts";

test("resolveLocale honors config -> PIADUCT_LOCALE -> LC_ALL -> LANG -> en", () => {
  assert.equal(normalizeLocaleTag("ru_RU.UTF-8"), "ru");
  assert.equal(normalizeLocaleTag("en-US"), "en");
  assert.equal(normalizeLocaleTag("C"), undefined);

  assert.equal(resolveLocale("ru", { PIADUCT_LOCALE: "en", LANG: "en_US.UTF-8" }), "ru");
  assert.equal(resolveLocale(undefined, { PIADUCT_LOCALE: "ru", LANG: "en_US.UTF-8" }), "ru");
  assert.equal(resolveLocale(undefined, { LC_ALL: "ru_RU.UTF-8", LANG: "en_US.UTF-8" }), "ru");
  assert.equal(resolveLocale(undefined, {}), "en");
});

test("createTranslator formats en, ru, custom extraDir overlays, and missing key fallbacks", () => {
  const en = createTranslator("en");
  assert.equal(en("guard.allow_once"), "Allow once");
  assert.match(en("guard.approve_title", { tool: "Bash" }), /Approve Bash\?/);

  const ru = createTranslator("ru");
  assert.equal(ru("guard.allow_once"), "Разрешить 1 раз");
  assert.match(ru("guard.allow_for_run", { rule: "rm-recursive" }), /Разрешить rm-recursive на этот запуск/);
  assert.equal(ru("nonexistent.key"), "nonexistent.key");

  // Custom external locale file overrides cleanly without touching repo files
  const extraDir = fs.mkdtempSync(path.join(os.tmpdir(), "piaduct-i18n-test-"));
  try {
    fs.writeFileSync(
      path.join(extraDir, "de.json"),
      JSON.stringify({ "guard.allow_once": "Einmal erlauben" }),
      "utf8",
    );
    const de = createTranslator("de", extraDir);
    assert.equal(de("guard.allow_once"), "Einmal erlauben");
    // Unoverridden keys fall back to en
    assert.equal(de("guard.deny"), "Deny");
  } finally {
    fs.rmSync(extraDir, { recursive: true, force: true });
  }
});
