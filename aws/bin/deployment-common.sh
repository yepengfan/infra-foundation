#!/usr/bin/env bash
# Shared CloudFormation plan identity and validation.
stack=InfraFoundation
template=cdk.out/InfraFoundation.template.json

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

require_current_main() {
  [[ "$(gh api "repos/$GITHUB_REPOSITORY/git/ref/heads/main" --jq '.object.sha' 2>/dev/null)" == "$SOURCE_SHA" ]] ||
    fail 'The validated commit must match the current main revision.'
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
    ((.Changes // []) | all(.ResourceChange as $r |
      $template[0].Resources[$r.LogicalResourceId].Type == $r.ResourceType and
      ($r.ResourceType == "AWS::CertificateManager::Certificate" or
       $r.ResourceType == "AWS::Route53::RecordSet" or $r.ResourceType == "AWS::SSM::Parameter") and
      ($r.Action == "Add" or ($operation == "update" and $r.Action == "Modify")) and
      ($r.Replacement == null or $r.Replacement == "False")))
  ' "$plan" > /dev/null
}
