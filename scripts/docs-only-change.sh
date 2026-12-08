#!/usr/bin/env bash

is_docs_only_path() {
  case "$1" in
    *.md|LICENSE|*.png|*.jpg|*.jpeg|*.gif|*.svg|*.webp|*.ico|*.avif) return 0 ;;
    *) return 1 ;;
  esac
}

is_docs_only_change() {
  local path found=1

  while IFS= read -r path || [ -n "$path" ]; do
    found=0
    is_docs_only_path "$path" || return 1
  done

  [ "$found" -eq 0 ]
}
