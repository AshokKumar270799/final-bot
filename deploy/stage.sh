#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
stage=$(mktemp -d)
git archive HEAD src public package.json package-lock.json tsconfig.json next.config.ts data/nifty500.json | tar -xf - -C "$stage"
echo "$stage"
