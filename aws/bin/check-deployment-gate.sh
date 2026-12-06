#!/usr/bin/env bash
set -euo pipefail

exec bash "$(dirname "${BASH_SOURCE[0]}")/../../.github/scripts/check-deployment-source.sh" \
  production-plan production aws/docs/github-actions.md
