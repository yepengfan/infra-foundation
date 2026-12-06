#!/usr/bin/env bash
set -euo pipefail

fail() {
  printf '%s\n' "$1" >&2
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    printf '### Deployment source check failed\n\n%s\n' "$1" >> "$GITHUB_STEP_SUMMARY"
  fi
  exit 1
}

mode=$1
platform=$2
case "$platform" in
  aws|gcp) ;;
  *) fail 'Unknown deployment platform.' ;;
esac
[[ "$GITHUB_REF" == refs/heads/main ]] || fail 'Run the deployment from main.'
[[ "$SOURCE_SHA" =~ ^[a-f0-9]{40}$ ]] || fail 'Invalid validated deployment revision.'

platform_diff() {
  git diff --quiet --no-ext-diff --no-renames "$1" "$2" -- \
    "$platform/" ".github/workflows/deploy-$platform.yml" ".github/workflows/validate-$platform.yml" \
    .github/scripts/deployment-source.sh ":(exclude,glob)$platform/**/*.md"
}

case "$mode" in
  scope)
    deploy=true
    case "$GITHUB_EVENT_NAME" in
      push)
        [[ "$BEFORE_SHA" =~ ^[a-f0-9]{40}$ ]] || fail 'Invalid preceding main revision.'
        if [[ "$BEFORE_SHA" != 0000000000000000000000000000000000000000 ]]; then
          if platform_diff "$BEFORE_SHA" "$SOURCE_SHA"; then
            deploy=false
          elif [[ $? != 1 ]]; then
            fail 'Could not determine the deployment scope for this push.'
          fi
        fi
        ;;
      workflow_dispatch) ;;
      *) fail 'Unsupported deployment event.' ;;
    esac
    printf 'deploy=%s\n' "$deploy" >> "$GITHUB_OUTPUT"
    if [[ "$deploy" == false ]]; then
      printf 'No %s deployment inputs changed in this push.\n' "$platform" >> "$GITHUB_STEP_SUMMARY"
    fi
    ;;
  current)
    case "$GITHUB_EVENT_NAME" in
      push|workflow_dispatch) ;;
      *) fail 'Unsupported deployment event.' ;;
    esac
    main=$(gh api "repos/$GITHUB_REPOSITORY/git/ref/heads/main" --jq '.object.sha' 2>/dev/null) &&
      [[ "$main" =~ ^[a-f0-9]{40}$ ]] || fail 'Could not verify the current main revision.'
    if [[ "$main" != "$SOURCE_SHA" ]]; then
      git -c credential.helper= -c 'credential.helper=!gh auth git-credential' \
        fetch --quiet --no-tags origin "$main" >/dev/null 2>&1 || fail 'Could not verify the current main revision.'
      platform_diff "$SOURCE_SHA" "$main" || fail 'The platform deployment inputs differ from the current main revision.'
    fi
    latest=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/deploy-$platform.yml/runs?branch=main&per_page=1" \
      --jq '.workflow_runs[0] | [.id, .run_attempt, .head_sha] | @tsv' 2>/dev/null) ||
      fail 'Could not verify the latest platform deployment run.'
    [[ "$latest" == "$GITHUB_RUN_ID"$'\t'"$GITHUB_RUN_ATTEMPT"$'\t'"$SOURCE_SHA" ]] ||
      fail 'A newer platform deployment run or attempt superseded this one. Review the latest run.'
    ;;
  *) fail 'Unknown deployment source check.' ;;
esac
