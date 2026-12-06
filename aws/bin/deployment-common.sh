#!/usr/bin/env bash
# Shared CloudFormation plan identity and validation.
fail() {
  printf '%s\n' "$1" >&2
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    printf '### AWS deployment failed\n\n%s\n' "$1" >> "$GITHUB_STEP_SUMMARY"
  fi
  exit 1
}

stack=InfraFoundation
prefix=infra-foundation
template="cdk.out/$stack.template.json"

require_current_aws_source() {
  bash "$(dirname "${BASH_SOURCE[0]}")/../../.github/scripts/deployment-source.sh" current aws
}

acquire_aws_deployment_lock() {
  local phase=$1 directory=$2 deadline=$((SECONDS + 2100))
  lock_bucket="infra-foundation-assets-$AWS_ACCOUNT_ID-$AWS_REGION"
  lock_key="locks/$prefix"
  printf '%s %s/%s %s\n' "$phase" "$GITHUB_RUN_ID" "$GITHUB_RUN_ATTEMPT" "$(openssl rand -hex 16)" > "$directory/lock"
  until lock_etag=$(aws s3api put-object --bucket "$lock_bucket" --key "$lock_key" \
    --expected-bucket-owner "$AWS_ACCOUNT_ID" --if-none-match '*' --body "$directory/lock" \
    --query ETag --output text 2> "$directory/lock.error"); do
    grep -Eq '\((PreconditionFailed|ConditionalRequestConflict)\)' "$directory/lock.error" ||
      fail 'Could not acquire the AWS deployment lock.'
    (( SECONDS < deadline )) || fail 'The AWS deployment lock is busy. Check the executing run before retrying.'
    sleep 5
  done
  [[ "$lock_etag" =~ ^\"[[:xdigit:]]{32}\"$ ]] || fail 'Could not verify the acquired AWS deployment lock.'
}

release_aws_deployment_lock() {
  local status=$1 directory=$2
  if [[ -n "${lock_etag:-}" ]]; then
    if [[ "${keep_aws_deployment_lock:-false}" == true ]]; then
      printf '%s\n' 'AWS deployment lock retained because the operation outcome is uncertain.' >&2
    elif ! aws s3api delete-object --bucket "$lock_bucket" --key "$lock_key" \
        --expected-bucket-owner "$AWS_ACCOUNT_ID" --if-match "$lock_etag" >/dev/null 2>&1; then
      printf '%s\n' 'Could not release the AWS deployment lock. Check the completed run before recovery.' >&2
      status=1
    fi
  fi
  rm -rf "$directory"
  return "$status"
}

sha256() {
  if command -v sha256sum > /dev/null; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

template_digest() {
  jq -cS . "$template" | sha256 -
}

validate_template() {
  # IAM capabilities and CloudFormation ResourceTypes are mutually exclusive.
  jq -e '
    [
      "AWS::Budgets::Budget", "AWS::CertificateManager::Certificate", "AWS::DynamoDB::Table",
      "AWS::Events::Rule", "AWS::IAM::Role", "AWS::Lambda::Function", "AWS::Lambda::Permission",
      "AWS::Logs::LogGroup", "AWS::Route53::RecordSet", "AWS::SNS::Subscription",
      "AWS::SNS::Topic", "AWS::SSM::Parameter"
    ] as $allowed |
    (has("Transform") | not) and (.Resources | length > 0) and
    all(.Resources[]; .Type as $type | $allowed | index($type) != null)
  ' "$template" > /dev/null || fail 'The synthesized foundation template contains unsupported resources or transforms.'
}

change_set_description() {
  printf 'repo=%s sha=%s run=%s operation=%s' "$GITHUB_REPOSITORY_ID" "$SOURCE_SHA" "$GITHUB_RUN_ID" "$1"
}

change_set_ready() {
  local plan=$1 arn=$2 operation=$3
  jq -e --arg arn "$arn" --arg description "$(change_set_description "$operation")" \
    --arg stack "arn:aws:cloudformation:$AWS_REGION:$AWS_ACCOUNT_ID:stack/$stack/" \
    --arg operation "$operation" --slurpfile template "$template" '
    .ChangeSetId == $arn and .Status == "CREATE_COMPLETE" and .ExecutionStatus == "AVAILABLE" and
    .Description == $description and (.StackId | startswith($stack)) and
    ([.Parameters[]? | select(.ParameterKey == "DomainRenewalMonth") | .ParameterValue] ==
      [$template[0].Parameters.DomainRenewalMonth.Default]) and
    ((.Changes // []) | all(.ResourceChange as $r |
      $template[0].Resources[$r.LogicalResourceId].Type == $r.ResourceType and
      ($r.Action == "Add" or ($operation == "update" and $r.Action == "Modify")) and
      ($r.Replacement == null or $r.Replacement == "False")))
  ' "$plan" > /dev/null
}
