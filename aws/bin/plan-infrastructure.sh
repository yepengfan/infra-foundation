#!/usr/bin/env bash
set -euo pipefail
umask 077
# shellcheck source=bin/deployment-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/deployment-common.sh"

manifest=${1:?Provide the public plan output path}
scratch=$(mktemp -d)
trap 'release_aws_deployment_lock "$?" "$scratch"' EXIT

recipient_pattern='^[^\s@]+@[^\s@]+\.[^\s@]+$'
recipient_error="Set a valid BUDGET_ALERT_EMAIL secret in ${AWS_DEPLOYMENT_ENVIRONMENT_PREFIX:-}production-plan."
if [[ "${VERIFY_PREFIXED_ENVIRONMENTS:-false}" == true ]]; then
  jq -en --arg pattern "$recipient_pattern" 'env.BUDGET_ALERT_EMAIL | test($pattern)' > /dev/null 2>&1 ||
    fail "$recipient_error"
fi

validate_template
expected_template_digest=$(template_digest)
acquire_aws_deployment_lock plan "$scratch"
require_current_aws_source

if aws cloudformation describe-stacks --stack-name "$stack" > "$scratch/stack.json" 2> "$scratch/stack.error"; then
  case "$(jq -r '.Stacks[0].StackStatus' "$scratch/stack.json")" in
    REVIEW_IN_PROGRESS) operation=create ;;
    CREATE_COMPLETE|UPDATE_COMPLETE|UPDATE_ROLLBACK_COMPLETE) operation=update ;;
    *) fail "$stack is in an unsupported stack state. Inspect it in CloudFormation before retrying." ;;
  esac
elif grep -Fq '(ValidationError)' "$scratch/stack.error" &&
     grep -Fq "Stack with id $stack does not exist" "$scratch/stack.error"; then
  operation=create
else
  fail "Could not inspect $stack. Check the plan role and CloudFormation status."
fi

name="$prefix-$operation-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
arn_prefix="arn:aws:cloudformation:$AWS_REGION:$AWS_ACCOUNT_ID:changeSet/"
case "$operation" in
  create) change_set_type=CREATE ;;
  update) change_set_type=UPDATE ;;
esac

month=$(jq -er '.Parameters.DomainRenewalMonth.Default' "$template")
# The existing foundation predates this parameter. Detect whether CloudFormation has a prior value.
if [[ "$operation" == update ]] && jq -e '
  any(.Stacks[0].Parameters[]?; .ParameterKey == "BudgetAlertEmail")
' "$scratch/stack.json" > /dev/null; then
  jq -n --arg month "$month" '[{ParameterKey: "BudgetAlertEmail", UsePreviousValue: true},
    {ParameterKey: "DomainRenewalMonth", ParameterValue: $month}]' > "$scratch/parameters.json"
else
  # Only the private parameters file is passed to the AWS CLI. CloudFormation masks the parameter.
  jq -en --arg month "$month" --arg pattern "$recipient_pattern" '
    env.BUDGET_ALERT_EMAIL | select(test($pattern)) |
    [{ParameterKey: "BudgetAlertEmail", ParameterValue: .},
     {ParameterKey: "DomainRenewalMonth", ParameterValue: $month}]
  ' > "$scratch/parameters.json" 2>/dev/null ||
    fail "$recipient_error"
fi
unset BUDGET_ALERT_EMAIL
arn=$(aws cloudformation create-change-set \
  --stack-name "$stack" --change-set-name "$name" --change-set-type "$change_set_type" \
  --client-token "$name" \
  --description "$(change_set_description "$operation")" --template-body "file://$template" \
  --role-arn "$EXECUTION_ROLE" --capabilities CAPABILITY_NAMED_IAM --parameters "file://$scratch/parameters.json" --query Id --output text 2>/dev/null) ||
  fail "Could not create the $stack change set. Inspect CloudFormation and the plan role."
[[ "$arn" == "$arn_prefix$name/"* ]] || fail 'CloudFormation returned an unexpected change set identifier.'

plan="$scratch/change-set.json"
if aws cloudformation wait change-set-create-complete --change-set-name "$arn" 2>/dev/null; then
  waited=true
else
  waited=false
fi
aws cloudformation describe-change-set --change-set-name "$arn" > "$plan" 2>/dev/null ||
  fail "Could not read the $stack change set."
if [[ "$waited" == false ]]; then
  if [[ "$operation" == update ]] && jq -e '
    .Status == "FAILED" and ((.StatusReason // "") |
      startswith("The submitted information didn\u0027t contain changes.") or startswith("No updates are to be performed"))
  ' "$plan" > /dev/null; then
    printf '## Infrastructure plan\n\n%s has no changes.\n' "$stack" >> "$GITHUB_STEP_SUMMARY"
    echo 'has_changes=false' >> "$GITHUB_OUTPUT"
    exit 0
  fi
  fail "The $stack change set failed. Inspect its status in CloudFormation."
fi
change_set_ready "$plan" "$arn" "$operation" ||
  fail 'The change set is unavailable or contains an unsupported resource change, removal, or replacement.'
require_current_aws_source

jq -n --arg sha "$SOURCE_SHA" --arg repo "$GITHUB_REPOSITORY_ID" --arg run "$GITHUB_RUN_ID" \
  --arg stack "$stack" --arg operation "$operation" --arg changeSet "${arn#"$arn_prefix"}" --arg templateDigest "$expected_template_digest" \
  '{schemaVersion: 1, sourceSha: $sha, repositoryId: $repo, runId: $run, operation: $operation,
    stack: $stack, changeSet: $changeSet, templateDigest: $templateDigest}' > "$manifest"
digest=$(sha256 "$manifest")

{
  printf '## Infrastructure plan\n\n'
  printf -- '- Commit: %s\n- Stack: %s (%s)\n- Change set: %s\n- Plan SHA-256: %s\n\n' \
    "$SOURCE_SHA" "$stack" "$operation" "$name" "$digest"
  echo '| Action | Logical resource | Type | Replacement |'
  echo '| --- | --- | --- | --- |'
  jq -r '
    if (.Changes // [] | length) == 0 then "| Template or outputs only | | | |"
    else .Changes[].ResourceChange | "| \(.Action) | \(.LogicalResourceId) | \(.ResourceType) | \(.Replacement // "n/a") |"
    end
  ' "$plan"
  printf '\nApply waits for production approval. Review this named change set in CloudFormation before approving.\n'
  jq -r '
    def usd: split(",") | map(("00" + .) | "\(.[0:-2] | tonumber).\(.[-2:])") | join(", $");
    (.Resources[] | select(.Type == "AWS::Lambda::Function") | .Properties.Environment.Variables) as $vars |
    "\nUTC renewal month: \(.Parameters.DomainRenewalMonth.Default)\n\nNormal thresholds: $\($vars.NORMAL_THRESHOLDS_CENTS | usd)\n\nRenewal thresholds: $\($vars.RENEWAL_THRESHOLDS_CENTS | usd)"
  ' "$template"
  if [[ "$operation" == create ]]; then
    printf '\n> **CREATE:** Leave existing DNS records in place. [Post-deploy checks and recovery](https://github.com/%s/blob/%s/aws/docs/recovery.md)\n' \
      "$GITHUB_REPOSITORY" "$SOURCE_SHA"
  fi
} >> "$GITHUB_STEP_SUMMARY"

printf 'plan_digest=%s\nhas_changes=true\n' "$digest" >> "$GITHUB_OUTPUT"
