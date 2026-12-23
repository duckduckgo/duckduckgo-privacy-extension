#!/bin/bash
set -ex

# Usage: scripts/prepare-release-pr.sh [version]
# The version defaults to today's date as YYYY.M.D; bumpVersion.js strips any
# leading zeros and prints the version it set.

# Update version and bundled config
npm run install-ci
npm run bundle-config
VERSION=$(node scripts/bumpVersion.js "$1")

# Create release commit
git checkout -b release/$VERSION
git add browsers/*/manifest.json shared/data/*
git commit -S -m "Release $VERSION [ci release]"
git push --set-upstream origin release/$VERSION -f

# Open Github PR
gh pr create -B main --title "Prepare release $VERSION" --body "Updated version and bundled config."
