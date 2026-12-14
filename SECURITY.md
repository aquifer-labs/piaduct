<!-- SPDX-License-Identifier: Apache-2.0 -->

# Security Policy

Piaduct is early-stage software. Please report suspected security issues privately instead of opening a public issue.

## Supported Versions

No stable release is supported yet. Security fixes land on `main` until the first release line exists.

## Reporting a Vulnerability

Send a private report to the maintainers with:

- affected component;
- reproduction steps;
- expected impact;
- whether any secret or private data is involved.

Do not include real secrets, private hostnames, personal home paths, or private infrastructure identifiers in reports.

## Security Design Notes

- Secrets and credentials must never be committed to git (`npm run check:leaks` enforces baseline hygiene).
- Profile isolation (`bin/piaduct <profile>`) separates agent config, session directories, Artesian configuration, and policy overlays so personal and corporate contours never cross-contaminate.
- Deterministic `tool_call` guardrails (`extensions/guardrails.ts`) enforce protected paths, route-pinning invariants, provider allowlists/blocklists, and external deny overlays independently of model prompts.
- The `judge` tier (`gpt-6.3-astra`) is manual-only and must never be auto-dispatched by virtual routing or subagent delegation.
