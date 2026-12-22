#!/bin/sh
# Releases this package in two steps, each run from an up-to-date main:
#
#   scripts/release.sh prepare [patch|minor|major]   (default patch)
#     Raises any @kazamap/* dependency to its latest version on npm, raises this package's version, and opens a pull
#     request "Release vX.Y.Z" with that change. CI runs on it; merge it (rebase) when it passes.
#
#   scripts/release.sh publish
#     After that pull request is merged: checks that CI passed on main's commit and pushes the tag vX.Y.Z. The tag
#     starts the Release workflow (.github/workflows/release.yml), which runs CI on it and stages the version on npm.
#     Approve it on npmjs.com (2FA), then run this again: it creates the GitHub release (which deploys the demo, where
#     there is one). Each step is skipped when it is already done, so the same command goes on from where it stopped.
#
# Needs git, npm and gh (logged in with write access to the repository).
set -eu

cd "$(dirname "$0")/.."

Fail() {
  echo "release: $*" >&2
  exit 1
}

# Every step starts from main as it is on GitHub, with nothing uncommitted
OnMain() {
  [ "$(git branch --show-current)" = "main" ] || Fail "switch to main first"
  [ -z "$(git status --porcelain)" ] || Fail "there are uncommitted changes"
  git fetch --quiet origin main
  [ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || Fail "main is not the same as origin/main (pull or push first)"
}

Field() {
  node -p "require('./package.json').$1"
}

Prepare() {
  part="${1:-patch}"
  case "$part" in
    patch | minor | major) ;;
    *) Fail "the part to raise is patch, minor or major, not \"$part\"" ;;
  esac
  OnMain

  for dep in $(node -p "Object.keys(require('./package.json').dependencies ?? {}).filter((d) => d.startsWith('@kazamap/')).join(' ')"); do
    latest="$(npm view "$dep" version)"
    if [ "$(node -p "require('./package.json').dependencies['$dep']")" != "^$latest" ]; then
      echo "$dep: raised to ^$latest"
      npm install --save "$dep@^$latest"
    fi
  done

  next="$(npm version "$part" --no-git-tag-version)"
  branch="release/$next"
  git switch --quiet -c "$branch"
  git add package.json package-lock.json
  git commit --quiet -m "Release $next"
  git push --quiet -u origin "$branch"
  gh pr create --base main --head "$branch" --title "Release $next" \
    --body "Raises $(Field name) to ${next#v}. After this is merged, run \`scripts/release.sh publish\` on main."
}

Publish() {
  name="$(Field name)"
  version="$(Field version)"
  tag="v$version"

  git fetch --quiet origin "refs/tags/$tag:refs/tags/$tag" 2>/dev/null || true
  if git rev-parse --quiet --verify "refs/tags/$tag" >/dev/null; then
    commit="$(git rev-list -n 1 "$tag")"
    git fetch --quiet origin main
    git merge-base --is-ancestor "$commit" origin/main || Fail "$tag is on $commit, which is not on main: do not approve it on npm"
    echo "$tag: already tagged ($(echo "$commit" | cut -c 1-12), on main)"
  else
    OnMain
    head="$(git rev-parse HEAD)"
    ci="$(gh run list --workflow ci.yml --commit "$head" --json conclusion --jq '.[0].conclusion // "none"')"
    [ "$ci" = "success" ] || Fail "CI on $head is \"$ci\", not success: wait for it or fix it"
    git tag -a "$tag" -m "$tag"
  fi
  # Pushing the tag starts the Release workflow (release.yml), which stages the version on npm
  git push --quiet origin "refs/tags/$tag"

  if [ -z "$(npm view "$name@$version" version 2>/dev/null)" ]; then
    run="$(gh run list --workflow release.yml --branch "$tag" --json status,conclusion,url --jq '.[0] // empty | "\(.status)\(if (.conclusion // "") != "" then " " + .conclusion else "" end) \(.url)"' 2>/dev/null || true)"
    echo "release: $name@$version is not public yet. The Release workflow stages it on npm${run:+ (now: $run)}."
    echo "release: once it is staged, approve it on npmjs.com (the package's Staged Packages tab, with 2FA), then run"
    echo "release: scripts/release.sh publish again to create the GitHub release"
    exit 0
  fi
  echo "$name@$version: on npm"

  if gh release view "$tag" >/dev/null 2>&1; then
    echo "$tag: the GitHub release already exists"
  else
    gh release create "$tag" --verify-tag --title "$tag" --generate-notes
  fi
  echo "release: $name@$version is out"
}

case "${1:-}" in
  prepare) Prepare "${2:-}" ;;
  publish) Publish ;;
  *) Fail "usage: scripts/release.sh prepare [patch|minor|major] | publish" ;;
esac
