<!-- SPDX-License-Identifier: Apache-2.0 -->

# Retry and failover policy

`compaction_livelock` is terminal. It takes precedence over transient transport
retry, provider stream recovery, and quota or rate-limit failover, even when
their signals appear in the same error. The router reports the terminal code to
Pi so embedded provider text cannot trigger native retry or compaction.

Transient transport failures can retry within the configured same-model limit.
Provider stream failures and quota or rate-limit errors prefer another
authenticated provider permitted by the active profile and turn policy.

Change the policy, implementation, and regression coverage together.

- [Retry policy implementation](../lib/retry-policy.ts)
- [Retry policy tests](../test/retry-policy.test.mjs) exercise mixed errors and
  deliberately reverse the classifier precedence to verify the check rejects it.
