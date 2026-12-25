// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  DEFAULT_ARTESIAN_CORE_EAGER_TOOLS,
  defaultProfileConfig,
  isArtesianLifecycleEnabled,
  loadProfileConfig,
  validateProfileEnvBindings,
} from "../lib/profile-config.ts";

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

test("artesian v0.8+/v1.0 defaults, legacy profiles, and example overlays load cleanly", () => {
  const defaults = defaultProfileConfig("personal", "personal");
  assert.deepEqual(defaults.artesian?.coreEagerTools, [
    "memory.context",
    "memory.store",
    "memory.revise",
    "memory.find",
  ]);
  assert.deepEqual(defaults.artesian?.coreEagerTools, [...DEFAULT_ARTESIAN_CORE_EAGER_TOOLS]);
  assert.equal(defaults.artesian?.telemetryV2, true);
  assert.equal(defaults.artesian?.lifecycleHooks, true);
  assert.equal(defaults.artesian?.autonomyProfile, "assisted");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "piaduct-artesian-legacy-"));
  try {
    const legacyPath = path.join(root, "legacy.json");
    fs.writeFileSync(legacyPath, JSON.stringify({
      profileName: "legacy",
      profileKind: "personal",
      artesian: {
        enabled: true,
        binary: "artesian",
        anchorOnCompact: true,
        dreamOnCompact: false,
      },
    }));
    const legacy = loadProfileConfig({ PIADUCT_PROFILE_CONFIG: legacyPath });
    assert.deepEqual(legacy.warnings, []);
    assert.deepEqual(legacy.config.artesian?.coreEagerTools, [...DEFAULT_ARTESIAN_CORE_EAGER_TOOLS]);
    assert.equal(legacy.config.artesian?.telemetryV2, true);
    assert.equal(legacy.config.artesian?.lifecycleHooks, true);
    assert.equal(legacy.config.artesian?.autonomyProfile, "assisted");

    const customPath = path.join(root, "custom.json");
    fs.writeFileSync(customPath, JSON.stringify({
      profileName: "custom",
      profileKind: "corporate",
      artesian: {
        coreEagerTools: ["memory.find", "memory.store"],
        telemetryV2: false,
        lifecycleHooks: false,
        autonomyProfile: "autonomous",
        candidateQueuePath: "~/state/artesian/candidates.jsonl",
      },
    }));
    const custom = loadProfileConfig({
      HOME: root,
      PIADUCT_PROFILE_CONFIG: customPath,
    });
    assert.deepEqual(custom.config.artesian?.coreEagerTools, ["memory.find", "memory.store"]);
    assert.equal(custom.config.artesian?.telemetryV2, false);
    assert.equal(custom.config.artesian?.lifecycleHooks, false);
    assert.equal(custom.config.artesian?.autonomyProfile, "autonomous");
    assert.equal(
      custom.config.artesian?.candidateQueuePath,
      path.join(root, "state/artesian/candidates.jsonl"),
    );

    const personalExample = fileURLToPath(new URL("../profiles/personal.example.json", import.meta.url));
    const corpExample = fileURLToPath(new URL("../profiles/corp.example.json", import.meta.url));
    assert.equal(
      loadProfileConfig({ PIADUCT_PROFILE_CONFIG: personalExample }).config.artesian?.autonomyProfile,
      "assisted",
    );
    assert.equal(
      loadProfileConfig({ PIADUCT_PROFILE_CONFIG: corpExample }).config.artesian?.autonomyProfile,
      "advisory",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ARTESIAN_PI_LIFECYCLE=0 disables lifecycleHooks even when profile enables them", () => {
  const withoutConfig = loadProfileConfig({ ARTESIAN_PI_LIFECYCLE: "0" });
  assert.equal(withoutConfig.config.artesian?.lifecycleHooks, false);
  assert.equal(isArtesianLifecycleEnabled(withoutConfig.config, {}), false);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "piaduct-artesian-lifecycle-"));
  try {
    const enabledPath = path.join(root, "enabled.json");
    fs.writeFileSync(enabledPath, JSON.stringify({
      profileName: "openbot",
      profileKind: "personal",
      artesian: { enabled: true, lifecycleHooks: true },
    }));
    for (const val of ["0", "false", "no"]) {
      const loaded = loadProfileConfig({
        PIADUCT_PROFILE_CONFIG: enabledPath,
        ARTESIAN_PI_LIFECYCLE: val,
      });
      assert.equal(loaded.config.artesian?.lifecycleHooks, false);
      assert.equal(isArtesianLifecycleEnabled(loaded.config, { ARTESIAN_PI_LIFECYCLE: val }), false);
    }

    const disabledPath = path.join(root, "disabled.json");
    fs.writeFileSync(disabledPath, JSON.stringify({
      profileName: "openbot-off",
      profileKind: "personal",
      artesian: { enabled: true, lifecycleHooks: false },
    }));
    const stayDisabled = loadProfileConfig({
      PIADUCT_PROFILE_CONFIG: disabledPath,
      ARTESIAN_PI_LIFECYCLE: "1",
    });
    assert.equal(stayDisabled.config.artesian?.lifecycleHooks, false);
    assert.equal(isArtesianLifecycleEnabled(stayDisabled.config, { ARTESIAN_PI_LIFECYCLE: "1" }), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("invalid artesian profile fields are rejected", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "piaduct-artesian-invalid-"));
  try {
    const write = (name, artesian) => {
      const p = path.join(root, `${name}.json`);
      fs.writeFileSync(p, JSON.stringify({ profileName: name, profileKind: "personal", artesian }));
      return p;
    };
    assert.throws(
      () => loadProfileConfig({ PIADUCT_PROFILE_CONFIG: write("bad-autonomy", { autonomyProfile: "full-auto" }) }),
      /artesian\.autonomyProfile/,
    );
    assert.throws(
      () => loadProfileConfig({ PIADUCT_PROFILE_CONFIG: write("bad-telemetry", { telemetryV2: "yes" }) }),
      /artesian\.telemetryV2/,
    );
    assert.throws(
      () => loadProfileConfig({ PIADUCT_PROFILE_CONFIG: write("bad-lifecycle", { lifecycleHooks: 1 }) }),
      /artesian\.lifecycleHooks/,
    );
    assert.throws(
      () => loadProfileConfig({ PIADUCT_PROFILE_CONFIG: write("bad-tools", { coreEagerTools: ["memory.find", ""] }) }),
      /artesian\.coreEagerTools/,
    );
    assert.throws(
      () => loadProfileConfig({ PIADUCT_PROFILE_CONFIG: write("bad-queue", { candidateQueuePath: "   " }) }),
      /artesian\.candidateQueuePath/,
    );
    assert.throws(
      () => loadProfileConfig({ PIADUCT_PROFILE_CONFIG: write("bad-shape", ["not-an-object"]) }),
      /artesian config must be an object/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
