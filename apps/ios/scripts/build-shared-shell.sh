#!/bin/sh
set -eu
if command -v bun >/dev/null 2>&1; then
  WORKA_BUN_EXECUTABLE="$(command -v bun)"
elif [ -x "$HOME/.bun/bin/bun" ]; then
  WORKA_BUN_EXECUTABLE="$HOME/.bun/bin/bun"
else
  echo "error: Bun is required to build Worka's shared Web shell." >&2
  exit 1
fi
exec "$WORKA_BUN_EXECUTABLE" "$SRCROOT/scripts/build-shared-shell.ts"
