#!/usr/bin/env bash
set -euo pipefail
# shellcheck source=bin/deployment-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/deployment-common.sh"

[[ "$(git rev-parse HEAD)" == "$SOURCE_SHA" ]] || fail 'The checked-out commit differs from the validated revision.'
require_current_aws_source

environment_ready() {
  local name=$1 endpoint settings policies
  endpoint="repos/$GITHUB_REPOSITORY/environments/$name"
  settings=$(gh api "$endpoint" 2>/dev/null) || return 1
  policies=$(gh api "$endpoint/deployment-branch-policies?per_page=100" 2>/dev/null) || return 1
  jq -e '.deployment_branch_policy.custom_branch_policies == true' <<< "$settings" > /dev/null &&
    jq -e '.total_count == 1 and [.branch_policies[] | {name, type}] == [{"name":"main","type":"branch"}]' <<< "$policies" > /dev/null &&
    { [[ "$name" == aws-production-plan ]] ||
      jq -e --arg owner "$GITHUB_REPOSITORY_OWNER" '
        .can_admins_bypass == false and
        [.protection_rules[] | select(.type == "required_reviewers") | .reviewers[] |
          {type, login: .reviewer.login}] == [{"type":"User","login":$owner}]
      ' <<< "$settings" > /dev/null; }
}

if ! environment_ready aws-production-plan || ! environment_ready aws-production; then
  fail 'Configure aws-production-plan and aws-production for main and set yepengfan as the sole aws-production reviewer with administrator bypass disabled (aws/docs/github-actions.md).'
fi
