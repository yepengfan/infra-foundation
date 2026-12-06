#!/usr/bin/env bash
fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

require_current_main() {
  [[ "$(gh api "repos/$GITHUB_REPOSITORY/git/ref/heads/main" --jq '.object.sha' 2>/dev/null)" == "$SOURCE_SHA" ]] ||
    fail 'The validated commit must match the current main revision.'
}
