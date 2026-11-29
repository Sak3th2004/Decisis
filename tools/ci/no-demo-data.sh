#!/usr/bin/env bash
# CI gate: product code (src/, static/) must not contain demo data, mocks, hard-coded keys/IDs or model IDs.
# Usage: no-demo-data.sh [root-dir]   (defaults to the repo root)
set -euo pipefail
cd "${1:-$(dirname "$0")/../..}"

paths=(src static)
existing=()
for p in "${paths[@]}"; do [[ -d "$p" ]] && existing+=("$p"); done
[[ ${#existing[@]} -eq 0 ]] && { echo "no-demo-data: nothing to scan"; exit 0; }

grep_opts=(-rnIE --exclude-dir=node_modules --exclude-dir=dist)
fail=0
check() {
  local label="$1" pattern="$2" hits
  hits=$(grep "${grep_opts[@]}" "$pattern" "${existing[@]}" | grep -vE "${3:-^$}" || true)
  if [[ -n "$hits" ]]; then echo "✗ $label"; echo "$hits"; fail=1; fi
}

check "demo/mock markers" '\b(isDemo|demoMode|MOCK_[A-Z_]+|fakeData)\b'
check "hard-coded decision ids" '\bDEC-[0-9]+\b'
# Jira issue keys; standard identifiers that share the shape are allowed.
check "hard-coded issue keys" '\b[A-Z]{2,10}-[0-9]+\b' '\b(UTF-8|SHA-[0-9]+|ISO-[0-9]+|ES-?20[0-9]{2})\b'
check "model id literals" 'claude-(haiku|sonnet|opus)'

[[ $fail -eq 0 ]] && echo "no-demo-data: clean"
exit $fail
