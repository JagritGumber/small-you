#!/usr/bin/env bash
# Precheck for automations that react to merged code, such as a docs check:
# start only when origin/main has moved since the last run started.
# Exit 0 starts the agent; anything else skips the run without a model.
# Needs a remote called origin with a main branch (override with SMALL_YOU_REMOTE / SMALL_YOU_BRANCH).
#
# It records the commit when it says yes, so a run that fails still counts
# as seen. Delete state/last-main.txt to force the next run.
set -uo pipefail
cd -- "$(dirname -- "$0")" || exit 2
remote="${SMALL_YOU_REMOTE:-origin}"
branch="${SMALL_YOU_BRANCH:-main}"
state="state/last-main.txt"
if [ -e "$state" ] && { [ ! -f "$state" ] || [ ! -r "$state" ]; }; then
  exit 2
fi
git fetch --quiet "$remote" "$branch" || exit 2
now="$(git rev-parse --verify "FETCH_HEAD^{commit}")" || exit 2
[ -n "$now" ] || exit 2
if [ -f "$state" ]; then
  prev="$(cat "$state")" || exit 2
  [ "$prev" = "$now" ] && exit 1
fi
mkdir -p state || exit 2
tmp="$(mktemp "$state.XXXXXX")" || exit 2
if ! printf '%s\n' "$now" > "$tmp" || ! mv -- "$tmp" "$state"; then
  rm -f -- "$tmp"
  exit 2
fi
exit 0
