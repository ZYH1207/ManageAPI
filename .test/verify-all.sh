#!/usr/bin/env bash
# 端到端回归（历史脚本，保留备用）。
#
# 离线/纯函数检查已由 `node .test/run-offline.mjs`（npm test）统一接管；
# 本脚本只剩需要手动编排 mock 上游 + daemon 的三组端到端验证。
#   bash .test/verify-all.sh
#
# 临时数据目录用 mktemp 新建；不删除任何已有目录（不碰 rm -rf）。
# 输出最后一行 SUMMARY 给出每组退出码。

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)" || exit 1
cd "$ROOT" || exit 1

TMPBASE="$(mktemp -d "${TMPDIR:-/tmp}/ma-verify.XXXXXX")" || exit 1
echo "临时目录 $TMPBASE"
SUMMARY=""
FAILED=0

cycle() {
  local name=$1
  local script=$2
  shift 2

  local home="$TMPBASE/$name"
  mkdir -p "$home"
  MANAGE_API_HOME="$home" node daemon/index.js --port 4399 >"$TMPBASE/d-$name.log" 2>&1 &
  local dp=$!
  sleep 3

  local pids=()
  local spec mode port
  for spec in "$@"; do
    mode=${spec%%:*}
    port=${spec##*:}
    MODE="$mode" PORT="$port" node .test/mock-upstream.mjs >"$TMPBASE/m-$name-$port.log" 2>&1 &
    pids+=($!)
  done
  sleep 1

  timeout 180 node "$script" >"$TMPBASE/t-$name.log" 2>&1
  local rc=$?

  kill "${pids[@]}" 2>/dev/null
  kill "$dp" 2>/dev/null
  wait "$dp" 2>/dev/null

  printf '%-12s exit=%s\n' "$name" "$rc"
  [ "$rc" -ne 0 ] && FAILED=1
  SUMMARY="$SUMMARY$name:$rc "
}

## 纯函数自检：脚本自己建临时数据目录，不需要 daemon 与 mock 上游。
## 放在最前面跑，是因为它最快、失败信息最直接——口径类的问题先在这里炸出来。
unit() {
  local name=$1
  local script=$2

  timeout 120 node "$script" >"$TMPBASE/t-$name.log" 2>&1
  local rc=$?

  printf '%-12s exit=%s\n' "$name" "$rc"
  [ "$rc" -ne 0 ] && FAILED=1
  SUMMARY="$SUMMARY$name:$rc "
}

unit currency .test/check-currency.mjs
unit responses .test/check-responses.mjs

cycle e2e        .test/run-e2e.mjs         good:5101 degraded:5102 truncated:5103
cycle gateway    .test/run-gateway.mjs     good:5101 good:5102 fail:5103
cycle commitgate .test/run-commit-gate.mjs good:5101 good:5102 roleonly:5104

echo "SUMMARY $SUMMARY"
if [ "$FAILED" -ne 0 ]; then
  echo "verify-all: 有分组失败"
  exit 1
fi
