#!/usr/bin/env bash
set -euo pipefail
# shellcheck source=bin/deployment-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/deployment-common.sh"

phase=${1:?Specify plan or apply}
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

if [[ "$phase" == plan ]]; then
  if ! aws cloudformation get-template --stack-name InfraFoundationBudgetDeployment --template-stage Original \
      --query TemplateBody --output json > "$scratch/deployed.json" 2>/dev/null ||
    ! jq -e --slurpfile expected config/budget-deployment.json \
      '(if type == "string" then fromjson else . end) == $expected[0]' "$scratch/deployed.json" > /dev/null 2>&1; then
    fail 'Apply the reviewed budget deployment bootstrap template in the AWS Console (aws/docs/budget-deployment.md).'
  fi
fi

bucket="infra-foundation-budget-$AWS_ACCOUNT_ID-$AWS_REGION"
# Archive the tracked runtime files at zip root with a constant timestamp. The asset key is stable across runs with the same code.
TZ=UTC git -C "$(git rev-parse --show-toplevel)" archive --format=zip --mtime=2000-01-01T00:00:00Z \
  "$SOURCE_SHA:aws/lambda/budget-alerts" > "$scratch/code.zip"
checksum=$(openssl dgst -sha256 -binary "$scratch/code.zip" | openssl base64 -A)
export BUDGET_ASSET_KEY="lambda/$(sha256 "$scratch/code.zip").zip"

if [[ "$phase" == plan ]]; then
  # A previous plan may have uploaded this package. Verify the checksum either way.
  aws s3api put-object --bucket "$bucket" --key "$BUDGET_ASSET_KEY" --body "$scratch/code.zip" \
    --if-none-match '*' --checksum-sha256 "$checksum" > /dev/null 2>&1 || true
fi
if ! aws s3api head-object --bucket "$bucket" --key "$BUDGET_ASSET_KEY" --checksum-mode ENABLED \
    > "$scratch/object.json" 2>/dev/null ||
  ! BUDGET_ASSET_VERSION=$(jq -er --arg checksum "$checksum" '
    select(.ChecksumSHA256 == $checksum) | .VersionId | select(type == "string" and length > 0 and . != "null")
  ' "$scratch/object.json"); then
  fail 'Could not verify the Lambda package in the versioned budget deployment bucket.'
fi
export BUDGET_ASSET_VERSION

if ! npm run synth -- InfraFoundationBudgetAlerts --app 'npx --no-install tsx bin/budget.ts' --quiet > /dev/null 2>&1; then
  fail 'Budget alerts synthesis failed. Check the renewal month and the normalUsd and renewalUsd threshold pairs.'
fi
