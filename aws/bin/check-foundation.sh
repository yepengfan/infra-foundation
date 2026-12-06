#!/usr/bin/env bash
set -euo pipefail
# shellcheck source=bin/deployment-common.sh
source "$(dirname "${BASH_SOURCE[0]}")/deployment-common.sh"

mode=${1:-require-match}
[[ "$mode" == preflight || "$mode" == require-match ]] || fail 'Select preflight or require-match.'
umask 077
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

synthesize_trust() {
  if ! npx --no-install cdk synth InfraFoundationGitHubTrust \
    --app 'npx --no-install tsx bin/github.ts' --output "$scratch" --no-lookups --quiet "$@" > /dev/null 2>&1; then
    fail 'Could not synthesize the expected IAM foundation. Check the AWS settings and trust configuration.'
  fi
}
synthesize_trust

if ! aws cloudformation get-template --stack-name InfraFoundationGitHubTrust --template-stage Original \
    --query TemplateBody --output json > "$scratch/deployed.json" 2>/dev/null; then
  fail 'Could not read the deployed IAM foundation template. Check the AWS session and stack permissions (aws/docs/github-actions.md).'
fi

compare_trust() {
  jq -ers --slurpfile expected "$scratch/InfraFoundationGitHubTrust.template.json" '
  def trust_template:
    type == "object" and (.Resources | type == "object" and length > 0 and
      all(.[]; type == "object" and (.Type | type == "string" and length > 0)));
  if length != 1 or ($expected | length != 1) then error("expected one template per input") else
    (.[0] | if type == "string" then fromjson else . end) as $deployed |
    if ($deployed | trust_template) and ($expected[0] | trust_template) then
      if $deployed == $expected[0] then "match" else "stale" end
    else error("expected CloudFormation JSON templates") end
  end
' "$scratch/deployed.json" 2>/dev/null ||
    fail 'Could not compare the deployed and reviewed IAM foundation templates. Check the stack template format and trust configuration.'
}
trust_status=$(compare_trust)
# Legacy jobs can continue against the exact preceding trust policy while
# operators provision the new environments and review the trust stack update.
if [[ "$trust_status" == stale && -z "${AWS_DEPLOYMENT_ENVIRONMENT_PREFIX:-}" ]]; then
  synthesize_trust -c legacyEnvironmentTrust=true
  trust_status=$(compare_trust)
fi

if [[ "$mode" == require-match ]]; then
  [[ "$trust_status" == match ]] ||
    fail 'Apply the IAM foundation for this revision before continuing (aws/docs/github-actions.md).'
  exit 0
fi

if [[ "$trust_status" == stale ]]; then
  [[ "${VALIDATE_RUN_ID:-}" =~ ^[1-9][0-9]*$ ]] ||
    fail 'Could not identify the AWS validation run for the reviewed revision.'
  repo_url="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY"
  {
    printf '## Deployment skipped\n\n'
    printf 'The deployed InfraFoundationGitHubTrust template differs from the reviewed revision. Plan and apply were skipped.\n\n'
    printf '1. Download **InfraFoundationGitHubTrust-template** from the [run that validated this revision](%s/actions/runs/%s#artifacts).\n' "$repo_url" "$VALIDATE_RUN_ID"
    printf '2. Have an AWS administrator follow the [trust stack update instructions](%s/blob/%s/aws/docs/github-actions.md#update-the-trust-stack-in-the-aws-console).\n' "$repo_url" "$SOURCE_SHA"
    printf '3. After the stack update completes, [rerun all jobs](%s/actions/runs/%s) while this revision is current, or [start a new Deploy AWS run on main](%s/actions/workflows/deploy-aws.yml).\n' "$repo_url" "$GITHUB_RUN_ID" "$repo_url"
  } >> "$GITHUB_STEP_SUMMARY"
else
  printf 'The deployed AWS trust template matches the reviewed revision.\n' >> "$GITHUB_STEP_SUMMARY"
fi
printf 'trust_status=%s\n' "$trust_status" >> "$GITHUB_OUTPUT"
