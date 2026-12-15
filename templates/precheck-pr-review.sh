#!/usr/bin/env bash
# Precheck for a PR review automation: start only when an open pull request
# someone else wrote has a commit the review hasn't seen yet.
# Exit 0 starts the agent; anything else skips the run without a model.
# Needs the GitHub CLI (gh), logged in.
#
# The review playbook appends "<number> <head sha>" to .small-you/state/pr-review-heads.txt
# for each pull request it reviews, so the same commit is never reviewed twice.
set -uo pipefail
cd -- "$(dirname -- "$0")" || exit 2
reviewed="state/pr-review-heads.txt"
limit="${SMALL_YOU_PR_LIMIT:-100}"
if [ -e "$reviewed" ] && { [ ! -f "$reviewed" ] || [ ! -r "$reviewed" ]; }; then
  exit 2
fi
me="$(gh api user --jq .login)" || exit 2
[ -n "$me" ] || exit 2
open="$(ME="$me" gh pr list --state open --limit "$limit" --json number,headRefOid,author \
  --jq '.[] | select((.author.login // "") != env.ME) | "\(.number) \(.headRefOid)"')" || exit 2
while IFS= read -r line; do
  [ -n "$line" ] || continue
  if [ -f "$reviewed" ]; then
    grep -qxF -- "$line" "$reviewed" && continue
    rc=$?
    [ "$rc" -eq 1 ] || exit 2
  fi
  exit 0
done <<< "$open"
exit 1
