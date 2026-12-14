<!-- SPDX-License-Identifier: Apache-2.0 -->

# AGENTS.md

These instructions apply to the entire repository.

## Working an issue

Follow [CONTRIBUTING.md](CONTRIBUTING.md) for issue triage, regression evidence, and pull requests. Look at current `main`, linked changes, and existing tests before starting. Reproduce the reported behavior with a small fixture through the affected CLI, launcher, or extension. Preserve a regression test that fails for the original reason and passes with the fix. Check adjacent callers that share the cause.

## Language

All code, documentation, commit messages, plans, and handoff notes in this repository must be written in English.

## Boundaries

- Keep the repository universal and anonymized.
- Do not commit secrets, machine-local paths, corporate or private infrastructure names, runtime logs, or generated build output.
- Keep module boundaries clear: profile launcher in `bin/`, shared config in `lib/`, runtime extensions in `extensions/`, example overlays in `profiles/`, and hygiene/sync tools in `scripts/`.
- Add SPDX license headers (`SPDX-License-Identifier: Apache-2.0`) to all new source, docs, manifests, and workflow files.
- Do not push unless a maintainer explicitly asks.

## Runtime & Verification

- Piaduct targets Node.js 24+ with zero external runtime dependencies.
- Run `npm run ci` before marking work complete.
- Write tests under `test/*.test.mjs` for every implemented behavior.

## Contribution Hygiene

All commits must use DCO sign-off (`git commit -s`):

```text
Signed-off-by: Your Name <you@example.com>
```

Keep changes focused. Do not mix unrelated refactors into feature work.
