#!/usr/bin/env bash
set -euo pipefail
# shellcheck source=bin/deployment-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/deployment-common.sh"

[[ "$(git rev-parse HEAD)" == "$SOURCE_SHA" ]] || fail 'The checked-out commit differs from the validated revision.'
require_current_main

if [[ "${GITHUB_EVENT_NAME:-}" == workflow_dispatch ]]; then
  [[ "$GITHUB_EVENT_NAME" == workflow_dispatch && "$GITHUB_REF" == refs/heads/main ]] ||
    fail 'Run the deployment workflow manually from main.'
  gh api -X GET "repos/$GITHUB_REPOSITORY/actions/workflows/validate.yml/runs" \
    -f branch=main -f event=push -f head_sha="$SOURCE_SHA" -f per_page=1 2>/dev/null |
    jq -e --arg sha "$SOURCE_SHA" '.workflow_runs[0] | .head_sha == $sha and .conclusion == "success"' > /dev/null ||
    fail 'Wait for validate to succeed on the current main revision, then start a new deployment run.'
fi

environment_ready() {
  local name=$1 endpoint settings policies
  endpoint="repos/$GITHUB_REPOSITORY/environments/$name"
  settings=$(gh api "$endpoint" 2>/dev/null) || return 1
  policies=$(gh api "$endpoint/deployment-branch-policies?per_page=100" 2>/dev/null) || return 1
  jq -e '.deployment_branch_policy.custom_branch_policies == true' <<< "$settings" > /dev/null &&
    jq -e '.total_count == 1 and [.branch_policies[] | {name, type}] == [{"name":"main","type":"branch"}]' <<< "$policies" > /dev/null &&
    { [[ "$name" == production-plan ]] ||
      jq -e --arg owner "$GITHUB_REPOSITORY_OWNER" '
        .can_admins_bypass == false and
        [.protection_rules[] | select(.type == "required_reviewers") | .reviewers[] |
          {type, login: .reviewer.login}] == [{"type":"User","login":$owner}]
      ' <<< "$settings" > /dev/null; }
}

if ! environment_ready production-plan || ! environment_ready production; then
  fail 'Configure both deployment environments for main and set yepengfan as the sole production reviewer with administrator bypass disabled (aws/docs/github-actions.md).'
fi
