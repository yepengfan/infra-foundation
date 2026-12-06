#!/usr/bin/env bash
set -euo pipefail
# shellcheck source=bin/deployment-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/deployment-common.sh"

manifest=${1:?Provide the reviewed plan manifest path}
[[ "$(sha256 "$manifest")" == "$PLAN_DIGEST" ]] || fail 'Reviewed plan digest mismatch.'
jq -e --arg sha "$SOURCE_SHA" --arg repo "$GITHUB_REPOSITORY_ID" --arg run "$GITHUB_RUN_ID" --arg attempt "$GITHUB_RUN_ATTEMPT" \
  --arg stack "$stack" --arg prefix "$prefix" '
  .schemaVersion == 1 and .sourceSha == $sha and .repositoryId == $repo and .runId == $run and .stack == $stack and
  (.operation == "create" or .operation == "update") and
  (.changeSet | test("^" + $prefix + "-(create|update)-" + $run + "-" + $attempt + "/[a-zA-Z0-9-]+$")) and
  (.templateDigest | test("^[a-f0-9]{64}$"))
' "$manifest" > /dev/null || fail 'Reviewed plan does not match this deployment run.'

operation=$(jq -r '.operation' "$manifest")
change_set=$(jq -r '.changeSet' "$manifest")
[[ "$change_set" == "$prefix-$operation-$GITHUB_RUN_ID-"* ]] ||
  fail 'Reviewed change set does not match this operation or run.'
local_digest=$(template_digest)
[[ "$local_digest" == "$(jq -r '.templateDigest' "$manifest")" ]] ||
  fail 'Synthesized template differs from the reviewed plan.'
validate_template

arn="arn:aws:cloudformation:$AWS_REGION:$AWS_ACCOUNT_ID:changeSet/$change_set"
scratch=$(mktemp -d)
trap 'release_aws_deployment_lock "$?" "$scratch"' EXIT
acquire_aws_deployment_lock apply "$scratch"
require_current_aws_source

if ! aws cloudformation describe-change-set --change-set-name "$arn" > "$scratch/change-set.json" 2>/dev/null ||
  ! change_set_ready "$scratch/change-set.json" "$arn" "$operation"; then
  fail 'The reviewed change set is no longer available or no longer matches the plan.'
fi

if ! aws cloudformation get-template --change-set-name "$arn" --template-stage Original \
      --query TemplateBody --output json > "$scratch/template.json" 2>/dev/null ||
  ! jq -e --slurpfile expected "$template" '(if type == "string" then fromjson else . end) == $expected[0]' \
    "$scratch/template.json" > /dev/null 2>&1; then
  fail 'CloudFormation template differs from the reviewed plan.'
fi

require_current_aws_source

aws cloudformation update-termination-protection --enable-termination-protection --stack-name "$stack" > /dev/null 2>&1 ||
  fail 'Could not enable termination protection. No change set was executed.'
keep_aws_deployment_lock=true
# A rejection on a single request proves no earlier retry could have started execution.
if ! AWS_MAX_ATTEMPTS=1 AWS_CLI_ERROR_FORMAT=json aws cloudformation execute-change-set --change-set-name "$arn" \
    --client-request-token "${change_set%%/*}" >/dev/null 2> "$scratch/execute.error"; then
  if ! rejection=$(jq -er '.Code | strings' "$scratch/execute.error" 2>/dev/null); then
    # Older AWS CLI versions ignore the error format setting.
    rejection=$(sed -nE 's/^(aws: \[ERROR\]: )?An error occurred \(([[:alnum:]]+)\) when calling the ExecuteChangeSet operation( \(reached max retries: 0\))?:.*/\2/p' \
      "$scratch/execute.error")
  fi
  case "$rejection" in
    InvalidChangeSetStatus|ChangeSetNotFound|ValidationError|ValidationException|InsufficientCapabilities|\
    InsufficientCapabilitiesException|AccessDenied|AccessDeniedException|ExpiredToken|ExpiredTokenException|\
    InvalidClientTokenId|UnrecognizedClientException|SignatureDoesNotMatch|MissingAuthenticationToken|\
    Throttling|ThrottlingException|RequestLimitExceeded|RequestThrottled|RequestThrottledException|TooManyRequestsException)
      keep_aws_deployment_lock=false
      ;;
  esac
  fail 'CloudFormation could not execute the reviewed change set. Inspect its status before retrying.'
fi
aws cloudformation wait "stack-$operation-complete" --stack-name "$stack" > /dev/null 2>&1 ||
  fail 'CloudFormation did not report success. Inspect the stack events before retrying.'
keep_aws_deployment_lock=false
[[ "$(aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0].EnableTerminationProtection' --output text 2>/dev/null)" == True ]] ||
  fail 'The deployment finished, but termination protection could not be verified.'

printf 'Applied the reviewed %s change set for %s with termination protection enabled.\n' "$operation" "$stack" >> "$GITHUB_STEP_SUMMARY"
