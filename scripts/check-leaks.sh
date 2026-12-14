#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

FAILED=0

# Scan tracked files (or all repo files before initial commit)
if git rev-parse --is-inside-work-tree >/dev/null 2>&1 && [ -n "$(git ls-files)" ]; then
  FILES="$(git ls-files)"
else
  FILES="$(find . -maxdepth 4 -type f ! -path './.git/*' | sed 's|^\./||')"
fi

# 1. Generic credential, private key, and hardcoded personal home path patterns
PATTERN='(sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z\-_]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|/Users/[a-z0-9._-]+/|Bearer [A-Za-z0-9._\-]{16,})'

while IFS= read -r f; do
  [ -f "$f" ] || continue
  # Skip this script itself
  [ "$f" = "scripts/check-leaks.sh" ] && continue
  if grep -nE "$PATTERN" "$f" >/dev/null 2>&1; then
    echo "LEAK CHECK FAILED in $f:" >&2
    grep -nE "$PATTERN" "$f" >&2
    FAILED=1
  fi
done <<< "$FILES"

# 2. Optional local private blocklist (kept outside git, e.g. .git/piaduct-deny-strings)
BLOCKLIST_FILE="${PIADUCT_LEAK_PATTERNS_FILE:-.git/piaduct-deny-strings}"
if [ -f "$BLOCKLIST_FILE" ]; then
  while IFS= read -r term; do
    [ -z "$term" ] && continue
    while IFS= read -r f; do
      [ -f "$f" ] || continue
      if grep -niF "$term" "$f" >/dev/null 2>&1; then
        echo "PRIVATE TERM CHECK FAILED in $f (matched blocklist term)" >&2
        FAILED=1
      fi
    done <<< "$FILES"
  done < "$BLOCKLIST_FILE"
fi

if [ "$FAILED" -ne 0 ]; then
  exit 1
fi

echo "check-leaks: clean"
