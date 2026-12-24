<!-- SPDX-License-Identifier: Apache-2.0 -->

# Contributing

These guidelines apply to contributors and to agents working on their behalf.

## Start with one issue

- Check open issues, linked pull requests, and the current `main` branch. A report against an older release can describe a fix that has already shipped. In that case, identify the fixing commit or release and verify the original scenario.
- For a bug, give the version, OS, Node/Pi version, affected profile or extension, minimal steps, expected result, and observed result. Use synthetic inputs and temporary directories. Remove secrets, local paths, and private identifiers from examples.
- For a feature, describe the user problem and an observable acceptance criterion. Ask the maintainer when competing behaviors would change the public contract.

## Fix and verify the behavior

Reproduce the issue or first write a regression test in `test/*.test.mjs` that fails for the reported reason. Fix the cause and run the same check again. Exercise the entry point the reporter used and check adjacent callers that share the changed code.

Run `npm run ci` before submitting. If a check needs an unavailable local service or runtime, record the skipped check and the environment it needs.

## Submit a pull request

Keep each pull request focused on one problem. Give it a short title such as `fix(router): preserve sticky model on retry`. Use `Closes #123` when the entire issue is resolved. For a partial fix, link the issue and name the outstanding behavior.

Fill in **How it was verified** in the [PR template](.github/pull_request_template.md). Include the commands actually run, their results, and any relevant skips. Give a short redacted CLI transcript or test output when it shows the user-visible change. The PR description check flags empty verification sections and runs again after edits. Reviewers assess the evidence itself. Keep unrelated refactors in a separate PR. Recheck affected behavior after addressing review feedback and check CI on the latest revision.

Piaduct uses the Developer Certificate of Origin. Sign off every commit with `git commit -s` to certify that you have the right to submit the contribution under Apache-2.0.

Repositories that use the bot approval and merge workflows must set the
`PIADUCT_MAINTAINER_LOGIN` repository variable to the authorized GitHub login.
