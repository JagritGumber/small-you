#!/usr/bin/env bash
# Precheck for automations that react to merged code, such as a docs check:
# start only when origin/main has moved since the last run started.
# Exit 0 starts the agent; exit 1 skips; exit 2 reports an error.
# Needs a remote called origin with a main branch (override with SMALL_YOU_REMOTE / SMALL_YOU_BRANCH).
#
# Options:
#   --dry-run, -n             Evaluate without creating or modifying the state file.
#   --state-file <path>       Override state file path (or set SMALL_YOU_STATE_FILE).
#   --help, -h                Show usage and exit 0.
#
# It records the commit when it says yes, so a run that fails still counts
# as seen. Delete state/last-main.txt to force the next run.
set -uo pipefail

orig_pwd="$PWD"
dry_run=0
state_override="${SMALL_YOU_STATE_FILE:-}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run|-n)
      dry_run=1
      shift
      ;;
    --state-file)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        printf '%s\n' "error: --state-file requires a non-empty path" >&2
        exit 2
      fi
      state_override="$2"
      shift 2
      ;;
    --state-file=*)
      state_override="${1#*=}"
      if [ -z "$state_override" ]; then
        printf '%s\n' "error: --state-file requires a non-empty path" >&2
        exit 2
      fi
      shift
      ;;
    --help|-h)
      printf '%s\n' "Usage: precheck-main-moved.sh [--dry-run|-n] [--state-file <path>] [--help|-h]"
      exit 0
      ;;
    *)
      printf '%s\n' "error: unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

cd -- "$(dirname -- "$0")" || exit 2
remote="${SMALL_YOU_REMOTE:-origin}"
branch="${SMALL_YOU_BRANCH:-main}"

if [ -n "$state_override" ]; then
  case "$state_override" in
    /*) state="$state_override" ;;
    *) state="$orig_pwd/$state_override" ;;
  esac
else
  state="state/last-main.txt"
fi

if [ -e "$state" ] && { [ ! -f "$state" ] || [ ! -r "$state" ]; }; then
  exit 2
fi

git fetch --quiet -- "$remote" "$branch" || exit 2
now="$(git rev-parse --verify "FETCH_HEAD^{commit}")" || exit 2
[ -n "$now" ] || exit 2

if [ -f "$state" ]; then
  prev="$(awk 'NF { gsub(/\r/, ""); print $1; exit }' "$state")" || exit 2
  if [ "$prev" = "$now" ]; then
    if [ "$dry_run" -eq 1 ]; then
      printf 'dry-run: skip %s/%s unchanged at %s\n' "$remote" "$branch" "$now"
    fi
    exit 1
  fi
fi

if [ "$dry_run" -eq 1 ]; then
  printf 'dry-run: trigger %s/%s moved to %s\n' "$remote" "$branch" "$now"
  exit 0
fi

state_dir="$(dirname -- "$state")"
mkdir -p -- "$state_dir" || exit 2
tmp="$(mktemp "$state.XXXXXX")" || exit 2
if ! printf '%s\n' "$now" > "$tmp" || ! mv -- "$tmp" "$state"; then
  rm -f -- "$tmp"
  exit 2
fi
exit 0
