#!/usr/bin/env bash

assert_safe_archive_members() {
  local archive=$1
  local max_uncompressed_bytes=${2:-536870912}

  gzip -t "$archive"
  if ! tar -tzf "$archive" | awk '
    /^\// || $0 == ".." || /^\.\.\// || /\/\.\.(\/|$)/ || $0 == ".git" || /^\.git\// { exit 1 }
    seen[$0]++ { exit 1 }
  '; then
    echo "Archive contains an unsafe or duplicate path." >&2
    return 1
  fi
  if ! tar --numeric-owner -tvzf "$archive" | awk -v max_bytes="$max_uncompressed_bytes" '
    {
      type = substr($1, 1, 1)
      if (type != "-" && type != "d") bad = 1
      if (substr($1, 4, 1) ~ /[sS]/ || substr($1, 7, 1) ~ /[sS]/) bad = 1
      size = ($2 ~ /^[0-9]+\/[0-9]+$/) ? $3 : $5
      if (type == "-") total += size
    }
    END { exit (bad || total > max_bytes) ? 1 : 0 }
  '; then
    echo "Archive contains unsafe member types, permissions, or excessive content." >&2
    return 1
  fi
}

verify_release_archive() {
  local archive=$1
  local commit_file=$2
  local destination=$3
  local max_uncompressed_bytes=${4:-536870912}
  local release_sha release_commit_sha expected_tree actual_tree provenance_git

  release_sha="$(gzip -dc "$archive" | git get-tar-commit-id || true)"
  if [[ ! "$release_sha" =~ ^[0-9a-f]{40}$ ]]; then
    echo "Release archive has no valid Git commit identity." >&2
    return 1
  fi
  if [[ ! -f "$commit_file" || -L "$commit_file" ]]; then
    echo "Release commit provenance must be a regular file." >&2
    return 1
  fi
  release_commit_sha="$(git hash-object -t commit "$commit_file")"
  if [[ "$release_commit_sha" != "$release_sha" ]]; then
    echo "Release commit identity does not match its provenance object." >&2
    return 1
  fi
  expected_tree="$(awk 'NR == 1 { if ($1 != "tree" || $2 !~ /^[0-9a-f]{40}$/) exit 1; print $2 }' "$commit_file")"
  if [[ ! "$expected_tree" =~ ^[0-9a-f]{40}$ ]]; then
    echo "Release commit has no valid tree identity." >&2
    return 1
  fi
  assert_safe_archive_members "$archive" "$max_uncompressed_bytes" || return 1

  tar --no-same-owner --no-same-permissions -xzf "$archive" -C "$destination"
  provenance_git="$(mktemp -d)"
  git --git-dir="$provenance_git" --work-tree="$destination" init --quiet
  git --git-dir="$provenance_git" --work-tree="$destination" add -fA
  actual_tree="$(git --git-dir="$provenance_git" --work-tree="$destination" write-tree)"
  rm -rf "$provenance_git"
  if [[ "$actual_tree" != "$expected_tree" ]]; then
    echo "Release contents do not match their commit tree." >&2
    return 1
  fi
}
