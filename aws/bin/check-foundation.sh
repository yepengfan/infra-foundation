#!/usr/bin/env bash
set -euo pipefail

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

if ! npx --no-install cdk synth InfraFoundationGitHubTrust \
  --app 'npx --no-install tsx bin/github.ts' --output "$scratch" --no-lookups --quiet > /dev/null 2>&1; then
  echo 'Could not synthesize the expected IAM foundation. Check the AWS settings and hosted zone context.' >&2
  exit 1
fi

if ! aws cloudformation get-template --stack-name InfraFoundationGitHubTrust --template-stage Original \
    --query TemplateBody --output json > "$scratch/deployed.json" 2>/dev/null ||
  ! jq -e --slurpfile expected "$scratch/InfraFoundationGitHubTrust.template.json" \
    '(if type == "string" then fromjson else . end) == $expected[0]' "$scratch/deployed.json" > /dev/null 2>&1; then
  echo 'Apply the IAM foundation for this revision before planning (aws/docs/github-actions.md).' >&2
  exit 1
fi
