#!/usr/bin/env bash
# 题库导入「来源切换」回归：对同一套断言跑两遍 —— 修复前 vs 修复后。
#
# 为什么需要这个脚本：
#   回归用例光「全绿」说明不了问题 —— 必须证明它**抓得住**那个 bug。
#   本脚本把同一份测试分别对着两份 client.js 跑：
#     ① 基线（修复前）：必须红 —— 红了才说明断言真的在检查那个行为
#     ② 当前（修复后）：必须绿 —— 绿了才说明修复真的生效
#   两头都对了，才叫「验证过修复」。
#
# 用法：
#   bash test/run-import-regression.sh [基线ref]
#   基线ref 默认 HEAD（修复尚未提交时，HEAD 就是修复前）。
#   修复提交之后，用修复那个提交的父提交当基线：
#     bash test/run-import-regression.sh HEAD~1
#
# 退出码：
#   0 = 基线红 + 当前绿（符合预期）
#   1 = 断言没区分出修复前后（测试本身失效）—— 这是最需要警惕的结果

set -u
cd "$(dirname "$0")/.." || exit 1

REF="${1:-HEAD}"
BASE=".testdata/client-prefix-baseline.js"
CURRENT="lib/client.js"

mkdir -p .testdata
if ! git show "${REF}:lib/client.js" > "$BASE" 2>/dev/null; then
	echo "无法从 ref '${REF}' 取出 lib/client.js" >&2
	exit 1
fi

echo "=== 基线（${REF}）==="
if grep -q "changeImportPath" "$BASE"; then
	echo "警告：基线里已经含修复代码（changeImportPath），对比无意义" >&2
fi

DSHEC_CLIENT="$BASE" node --test test/import-source-switch.test.mjs
BASE_RC=$?

echo
echo "=== 当前（工作区）==="
node --test test/import-source-switch.test.mjs
CUR_RC=$?

echo
echo "=== 判定 ==="
if [ "$BASE_RC" -eq 0 ]; then
	echo "失败：基线全绿 —— 这些断言抓不住 bug，测试本身无效"
	exit 1
fi
if [ "$CUR_RC" -ne 0 ]; then
	echo "失败：当前版本有失败用例 —— 修复未生效，或引入了新问题"
	exit 1
fi
echo "通过：基线红（${BASE_RC}）/ 当前绿 —— 断言既抓得住 bug，又确认修复生效"
exit 0
