#!/bin/sh
# Runs the same git steps as workbench-git's partial commit in a throwaway repo.
# Exits non-zero if a file that was not checked ends up in the commit.
set -eu

dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
cd "$dir"

git init -q
git config user.name check
git config user.email check@example.invalid

echo base > 'a[1].txt'; echo base > a1.txt; echo base > b.txt
git add -A
git commit -q -m base

echo changed > 'a[1].txt'; echo changed > a1.txt; echo changed > b.txt
git add b.txt # staged before the commit: must stay out of it

git --literal-pathspecs add -A -- 'a[1].txt'
git --literal-pathspecs commit -q -m partial --only -- 'a[1].txt'

committed=$(git show --name-only --format= HEAD)
if [ "$committed" != 'a[1].txt' ]; then
  echo "FAIL: commit has: $committed" >&2
  exit 1
fi

left=$(git status --short | LC_ALL=C sort | tr '\n' '|')
if [ "$left" != ' M a1.txt|M  b.txt|' ]; then
  echo "FAIL: unexpected leftovers: $left" >&2
  exit 1
fi
echo "ok: only a[1].txt was committed, b.txt stayed staged, a1.txt stayed modified"
