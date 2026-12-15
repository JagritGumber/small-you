#!/usr/bin/env bash
# Precheck for a PR review automation: start only when an open pull request
# someone else wrote has a commit the review hasn't seen yet.
# Exit 0 starts the agent; exit 1 skips; exit 2 reports an error.
# Needs the GitHub CLI (gh), logged in.
#
# Options:
#   --dry-run, -n             Evaluate (or preview --record) without modifying state.
#   --state-file <path>       Override state file path (or set SMALL_YOU_STATE_FILE).
#   --record "<num> <sha>"    Atomically record a reviewed PR head in sorted, deduplicated form.
#   --help, -h                Show usage and exit 0.
#
# The review playbook records "<number> <head sha>" into .small-you/state/pr-review-heads.txt
# for each pull request it reviews, so the same commit is never reviewed twice.
set -uo pipefail

orig_pwd="$PWD"
dry_run=0
state_override="${SMALL_YOU_STATE_FILE:-}"
record_entry=""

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
    --record)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        printf '%s\n' "error: --record requires \"<number> <sha>\"" >&2
        exit 2
      fi
      record_entry="$2"
      shift 2
      ;;
    --record=*)
      record_entry="${1#*=}"
      if [ -z "$record_entry" ]; then
        printf '%s\n' "error: --record requires \"<number> <sha>\"" >&2
        exit 2
      fi
      shift
      ;;
    --help|-h)
      printf '%s\n' "Usage: precheck-pr-review.sh [--dry-run|-n] [--state-file <path>] [--record \"<num> <sha>\"] [--help|-h]"
      exit 0
      ;;
    *)
      printf '%s\n' "error: unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

cd -- "$(dirname -- "$0")" || exit 2

if [ -n "$state_override" ]; then
  case "$state_override" in
    /*) reviewed="$state_override" ;;
    *) reviewed="$orig_pwd/$state_override" ;;
  esac
else
  reviewed="state/pr-review-heads.txt"
fi

if [ -e "$reviewed" ] && { [ ! -f "$reviewed" ] || [ ! -r "$reviewed" ]; }; then
  exit 2
fi

if [ -n "$record_entry" ]; then
  if ! [[ "$record_entry" =~ ^[1-9][0-9]*[[:space:]]+[0-9a-zA-Z._-]+$ ]]; then
    printf '%s\n' "error: --record expects \"<number> <sha>\"" >&2
    exit 2
  fi
  normalized_entry="$(awk '{ print $1 " " $2 }' <<< "$record_entry")" || exit 2
  if [ "$dry_run" -eq 1 ]; then
    printf 'dry-run: record %s into %s\n' "$normalized_entry" "$reviewed"
    exit 0
  fi
  existing=""
  if [ -f "$reviewed" ]; then
    existing="$(awk 'NF >= 2 { gsub(/\r/, ""); print $1 " " $2 }' "$reviewed")" || exit 2
  fi
  combined="$normalized_entry"
  if [ -n "$existing" ]; then
    combined="$(printf '%s\n%s\n' "$existing" "$normalized_entry")"
  fi
  sorted_entries="$(LC_ALL=C sort -u -k1,1n -k2,2 <<< "$combined")" || exit 2
  state_dir="$(dirname -- "$reviewed")"
  mkdir -p -- "$state_dir" || exit 2
  tmp="$(mktemp "$reviewed.XXXXXX")" || exit 2
  if ! printf '%s\n' "$sorted_entries" > "$tmp" || ! mv -- "$tmp" "$reviewed"; then
    rm -f -- "$tmp"
    exit 2
  fi
  exit 0
fi

limit="${SMALL_YOU_PR_LIMIT:-100}"
if ! [[ "$limit" =~ ^[1-9][0-9]*$ ]]; then
  printf '%s\n' "error: SMALL_YOU_PR_LIMIT must be a positive integer" >&2
  exit 2
fi

me="$(gh api user --jq .login)" || exit 2
[ -n "$me" ] || exit 2
open="$(ME="$me" gh pr list --state open --limit "$limit" --json number,headRefOid,author \
  --jq '.[] | select((.author.login // "") != env.ME) | "\(.number) \(.headRefOid)"')" || exit 2

reviewed_entries=""
if [ -f "$reviewed" ]; then
  reviewed_entries="$(awk 'NF >= 2 { gsub(/\r/, ""); print $1 " " $2 }' "$reviewed")" || exit 2
fi

sorted_open=""
if [ -n "$open" ]; then
  sorted_open="$(awk 'NF >= 2 { gsub(/\r/, ""); print $1 " " $2 }' <<< "$open" | LC_ALL=C sort -u -k1,1n -k2,2)" || exit 2
fi

while IFS= read -r line; do
  [ -n "$line" ] || continue
  if [ -n "$reviewed_entries" ] && grep -qxF -- "$line" <<< "$reviewed_entries"; then
    continue
  fi
  if [ "$dry_run" -eq 1 ]; then
    printf 'dry-run: trigger %s\n' "$line"
  fi
  exit 0
done <<< "$sorted_open"

if [ "$dry_run" -eq 1 ]; then
  printf '%s\n' "dry-run: skip no unreviewed PRs"
fi
exit 1
