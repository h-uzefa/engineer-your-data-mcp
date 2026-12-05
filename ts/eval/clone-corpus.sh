#!/usr/bin/env bash
# Check out each golden repo at the commit its labels were made against, as a
# shallow clone, so evaluation results can be reproduced anywhere.
#
#   eval/clone-corpus.sh <target-dir> [repo...]
#
# Repos default to every eval/golden/*.json. Existing checkouts at the right
# commit are kept; a checkout at another commit is left alone and reported.
set -euo pipefail

usage="usage: $0 <target-dir> [repo...]"
here="$(cd "$(dirname "$0")" && pwd)"
target="${1:?$usage}"
shift

if [ "$#" -gt 0 ]; then
  repos=("$@")
else
  repos=()
  for golden in "$here"/golden/*.json; do
    name="$(basename "$golden" .json)"
    repos+=("$name")
  done
fi

mkdir -p "$target"
failed=0
for repo in "${repos[@]}"; do
  # The name becomes a path under the target, so keep it to a plain name.
  case "$repo" in
    "" | .* | *[!A-Za-z0-9_.-]*)
      echo "$repo: not a plain repo name" >&2
      failed=1
      continue
      ;;
  esac
  golden="$here/golden/$repo.json"
  if [ ! -f "$golden" ]; then
    echo "$repo: no golden file at $golden" >&2
    failed=1
    continue
  fi
  # Validate with the same checks as run.mjs: url and sha reach git as arguments,
  # and a sha such as --upload-pack=... would be read as an option.
  if ! meta="$(node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { pathToFileURL } from "node:url";
    const [module, file] = process.argv.slice(1);
    const { parseGolden } = await import(pathToFileURL(module).href);
    try {
      const g = parseGolden(JSON.parse(readFileSync(file, "utf8")), file);
      console.log(g.sha, g.url);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  ' "$here/golden.mjs" "$golden")"; then
    echo "$repo: invalid golden file, skipped" >&2
    failed=1
    continue
  fi
  read -r sha url <<<"$meta"
  dir="$target/$repo"

  if [ -e "$dir" ]; then
    current=""
    # Only a checkout of its own: git -C would otherwise report an enclosing repository.
    if [ -e "$dir/.git" ]; then
      current="$(git -C "$dir" rev-parse HEAD 2>/dev/null || true)"
    fi
    if [ "$current" = "$sha" ]; then
      echo "$repo: already at $sha"
    else
      echo "$repo: $dir exists but is not a checkout of $sha (found ${current:-no repository}); remove it or use another target" >&2
      failed=1
    fi
    continue
  fi

  echo "$repo: fetching $sha from $url"
  git init -q "$dir"
  git -C "$dir" remote add origin "$url"
  # GitHub serves any reachable commit by sha, so the branch it was on doesn't matter.
  if git -C "$dir" fetch -q --depth 1 origin "$sha" && git -C "$dir" -c advice.detachedHead=false checkout -q FETCH_HEAD; then
    echo "$repo: checked out"
  else
    echo "$repo: could not fetch $sha; removing the partial checkout" >&2
    rm -rf "$dir"
    failed=1
  fi
done

exit "$failed"
