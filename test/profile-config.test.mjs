// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { loadProfileConfig, validateProfileEnvBindings } from "../lib/profile-config.ts";

test("isolated and NDA profiles reject undeclared inherited variables without exposing values", () => {
  for (const profileKind of ["isolated", "nda"]) {
    const profile = { profileName: "project", profileKind, envBindings: ["PROJECT_API_KEY"] };
    const env = { PIADUCT_PROFILE: "project", PATH: "/bin", PROJECT_API_KEY: "owned" };
    assert.doesNotThrow(() => validateProfileEnvBindings(profile, env));
    assert.throws(() => validateProfileEnvBindings(profile, { ...env, OTHER_API_KEY: "private-value" }),
      (error) => /OTHER_API_KEY/.test(error.message) && !error.message.includes("private-value"));
    assert.throws(() => validateProfileEnvBindings(profile, { ...env, PIADUCT_PROFILE: "other" }), /selected profile/);
    assert.throws(() => validateProfileEnvBindings({ ...profile, envBindings: ["*"] }, env), /array of environment variable names/);
  }
  assert.doesNotThrow(() => validateProfileEnvBindings({ profileKind: "personal", profileName: "demo" },
    { OTHER_API_KEY: "untouched" }));
});

test("isolated launcher validates its bindings before starting the agent", { skip: process.platform === "win32" }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "piaduct-profile-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configPath = path.join(root, "project.json");
  const otherConfig = path.join(root, "other.json");
  const fakePi = path.join(root, "fake-pi");
  fs.writeFileSync(configPath, JSON.stringify({
    profileKind: "nda", profileName: "project", envBindings: ["PROJECT_API_KEY"],
  }));
  fs.writeFileSync(otherConfig, "{}");
  fs.writeFileSync(fakePi, "#!/bin/sh\nprintf 'launched\\n'\n", { mode: 0o700 });
  const env = {
    PATH: process.env.PATH, HOME: root, NODE_BIN: process.execPath, PI_BIN: fakePi,
    PIADUCT_CONFIG_ROOT: root, PIADUCT_PROFILES_ROOT: path.join(root, "profiles"), PROJECT_API_KEY: "test-key",
  };
  const launch = (extra = {}) => spawnSync("bash", [
    fileURLToPath(new URL("../bin/piaduct", import.meta.url)), "project",
  ], { env: { ...env, ...extra }, encoding: "utf8" });
  assert.equal(loadProfileConfig({ PIADUCT_PROFILE_CONFIG: configPath, PROJECT_API_KEY: "test-key" }).config.profileKind, "nda");
  const rejected = launch({ OTHER_API_KEY: "foreign-value" });
  assert.equal(rejected.status, 2);
  assert.match(rejected.stderr, /OTHER_API_KEY/);
  assert.equal(rejected.stdout, "");
  assert.equal(launch({ PIADUCT_PROFILE_CONFIG: otherConfig }).status, 2);
  const allowed = launch();
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout.trim(), "launched");
});
