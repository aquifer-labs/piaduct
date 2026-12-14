#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail

COPY_MODE=0
if [ "${1:-}" = "--copy" ]; then
  COPY_MODE=1
  shift
fi

if [ "$#" -lt 2 ]; then
  echo "Usage: $0 [--copy] <pstack-skills-dir> <target-skills-dir>" >&2
  exit 2
fi

SRC_DIR="$1"
DST_DIR="$2"

if [ ! -d "$SRC_DIR" ]; then
  echo "sync-pstack-curated: source skills dir not found: $SRC_DIR" >&2
  exit 1
fi

CURATED_SKILLS=(
  architect
  how
  why
  blast-radius
  interrogate
  no-comments
  correct
  tdd
  create-verification-skill
  maintain-verification-skill
  swarm
  arena
  show-me-your-work
  setup-pstack
  reflect
)

mkdir -p "$DST_DIR"

# Remove stale symlinks pointing to pstack skills no longer in curated list
for existing in "$DST_DIR"/*; do
  [ -L "$existing" ] || continue
  base="$(basename "$existing")"
  keep=0
  for s in "${CURATED_SKILLS[@]}"; do
    if [ "$base" = "$s" ]; then
      keep=1
      break
    fi
  done
  if [ "$keep" -eq 0 ]; then
    target="$(readlink "$existing" || true)"
    case "$target" in
      *"$SRC_DIR"*|*pstack*)
        rm -f "$existing"
        ;;
    esac
  fi
done

COUNT=0
for skill in "${CURATED_SKILLS[@]}"; do
  src="$SRC_DIR/$skill"
  dst="$DST_DIR/$skill"
  if [ ! -d "$src" ] || [ ! -f "$src/SKILL.md" ]; then
    echo "sync-pstack-curated: missing skill '$skill' in $SRC_DIR" >&2
    exit 1
  fi
  if [ "$COPY_MODE" -eq 1 ]; then
    rm -rf "$dst"
    cp -R "$src" "$dst"
  else
    rm -rf "$dst"
    ln -s "$src" "$dst"
  fi
  COUNT=$((COUNT + 1))
done

echo "sync-pstack-curated: synced $COUNT curated skills into $DST_DIR"
