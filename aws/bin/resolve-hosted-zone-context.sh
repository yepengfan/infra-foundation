#!/usr/bin/env bash
set -euo pipefail
umask 077

domain=$(jq -er '.domainName' config/foundation.json)
if ! zone_id=$(aws cloudformation describe-stacks --stack-name InfraFoundationGitHubTrust \
  --query "Stacks[0].Outputs[?OutputKey=='HostedZoneId'].OutputValue | [0]" --output text 2>/dev/null) ||
  [[ ! "$zone_id" =~ ^Z[A-Z0-9]+$ ]]; then
  echo 'Apply the InfraFoundationGitHubTrust stack with its HostedZoneId output first (aws/docs/github-actions.md).' >&2
  exit 1
fi

if [[ "${GITHUB_ACTIONS:-}" == true ]]; then
  printf '::add-mask::%s\n' "$zone_id"
fi

key="hosted-zone:account=$AWS_ACCOUNT_ID:domainName=$domain:region=$AWS_REGION"
jq -n --arg key "$key" --arg id "/hostedzone/$zone_id" --arg name "$domain." \
  '{($key): {Id: $id, Name: $name}}' > cdk.context.json
