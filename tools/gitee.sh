#!/bin/sh
set -eu
repo=laurentwu/open-exercises-dataset
url=https://gitee.com/$repo.git
token=${GITEE_TOKEN_FILE:-$HOME/.config/gitee/token}
test -s "$token" || { echo "No Gitee token in $token" >&2; exit 1; }
export GIT_TERMINAL_PROMPT=0
git fetch --quiet --tags origin +refs/heads/main:refs/remotes/origin/main
if test "${1-}" = --check; then
    git push --dry-run --quiet "$url" refs/remotes/origin/main:refs/heads/main
    gh auth token > /dev/null
    echo "Gitee check passed"
    exit 0
fi
git push --tags "$url" refs/remotes/origin/main:refs/heads/main
GITHUB_REPOSITORY=$repo GITHUB_TOKEN=$(gh auth token) GITEE_REPO=$repo GITEE_TOKEN=$(cat "$token") \
    node "$(dirname "$0")/gitee-sync.mjs"
