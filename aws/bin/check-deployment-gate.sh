#!/usr/bin/env bash
set -euo pipefail
# shellcheck source=bin/deployment-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/deployment-common.sh"

[[ "$(git rev-parse HEAD)" == "$SOURCE_SHA" ]] || fail 'The checked-out commit differs from the validated revision.'
require_current_aws_source

environment_prefix=${AWS_DEPLOYMENT_ENVIRONMENT_PREFIX:-}
[[ -z "$environment_prefix" || "$environment_prefix" == aws- ]] || fail 'Invalid AWS deployment environment prefix.'
plan_environment="${environment_prefix}production-plan"
apply_environment="${environment_prefix}production"

environment_ready() {
  local name=$1 endpoint settings policies
  endpoint="repos/$GITHUB_REPOSITORY/environments/$name"
  settings=$(gh api "$endpoint" 2>/dev/null) || return 1
  policies=$(gh api "$endpoint/deployment-branch-policies?per_page=100" 2>/dev/null) || return 1
  jq -e '.deployment_branch_policy.custom_branch_policies == true' <<< "$settings" > /dev/null &&
    jq -e '.total_count == 1 and [.branch_policies[] | {name, type}] == [{"name":"main","type":"branch"}]' <<< "$policies" > /dev/null &&
    { [[ "$name" == "$plan_environment" ]] ||
      jq -e --arg owner "$GITHUB_REPOSITORY_OWNER" '
        .can_admins_bypass == false and
        [.protection_rules[] | select(.type == "required_reviewers") | .reviewers[] |
          {type, login: .reviewer.login}] == [{"type":"User","login":$owner}]
      ' <<< "$settings" > /dev/null; }
}

if ! environment_ready "$plan_environment" || ! environment_ready "$apply_environment"; then
  fail "Configure $plan_environment and $apply_environment for main and set yepengfan as the sole reviewer of $apply_environment with administrator bypass disabled (aws/docs/github-actions.md)."
fi

if [[ "${1:-}" == --emit-environments ]]; then
  printf 'plan_environment=%s\napply_environment=%s\n' "$plan_environment" "$apply_environment" >> "$GITHUB_OUTPUT"
fi
