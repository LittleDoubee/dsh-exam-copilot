#!/usr/bin/env bash
# 变异验证：证明新增用例真的锁住了那两条判据。
#
# 为什么必须做：
#   「用例全绿」不能证明用例有效 —— 一条断言写在恒真的地方也全绿。
#   唯一能证明有效的办法是**故意把被测逻辑改坏**，看用例是否变红。
#   变红 = 断言抓得住；改回 = 恢复全绿。
#
# 为什么在副本上做变异（而不是改 engine/server.py 本体）：
#   同一仓库里可能有别人同时在改这个文件（并行开发）。
#   在本体上改再还原，有覆盖掉别人改动的风险。
#   所以这里把 engine/ 整个复制到临时目录，在副本上变异，
#   跑完即删 —— 本体一个字节都不动。
#
# 用法：bash test/run-selfcheck-mutation.sh

set -u
cd "$(dirname "$0")/.." || exit 1

ROOT="$(pwd)"
TMP=".testdata/mutation-run"
SERVER_REL="engine/server.py"

rm -rf "$TMP"
mkdir -p "$TMP"
# 只复制变异跑测试所需的最小集合：engine/ 全部 + test/test_selfcheck.py
cp -r engine "$TMP/engine"
mkdir -p "$TMP/test"
cp test/test_selfcheck.py "$TMP/test/test_selfcheck.py"

cleanup() {
	rm -rf "$TMP"
}
trap cleanup EXIT

run_tests() {
	( cd "$TMP" && python test/test_selfcheck.py 2>&1 )
}

failed_names() {
	run_tests | grep -E "^(FAIL|ERROR): " \
		| sed -E 's/^(FAIL|ERROR): ([a-zA-Z0-9_]+).*/\2/' | sort -u
}

is_green() {
	run_tests | tail -3 | grep -q "^OK"
}

echo "=== 变异前基线（副本）==="
if is_green; then
	echo "基线: PASS"
else
	echo "基线: FAIL"
	run_tests | tail -20
	exit 1
fi

overall=0

# ── 变异 1：引擎名硬编码 'fake' ────────────────────────────────
echo
echo "=== 变异 1：_selfcheck_meta_lines 的引擎名改成硬编码 'fake' ==="
python - "$TMP/$SERVER_REL" <<'PY'
import io, sys
p = sys.argv[1]
s = io.open(p, encoding="utf-8").read()
old = 'out.append(f"引擎: {used}  {int(round(ms))}ms" if ms is not None else f"引擎: {used}")'
new = 'out.append(f"引擎: fake  {int(round(ms))}ms" if ms is not None else f"引擎: fake")'
assert old in s, "没找到变异点 1"
io.open(p, "w", encoding="utf-8", newline="").write(s.replace(old, new, 1))
print("  injected: engine name -> 'fake'")
PY
if is_green; then
	echo "  结果: 仍然全绿 —— 断言没咬住"
	overall=1
else
	echo "  结果: 变红 OK（用例抓得住）"
	echo "  变红的用例: $(failed_names | tr '\n' ' ')"
fi

# ── 变异 2：题干长度阈值 6 -> 1 ──────────────────────────────
echo
echo "=== 变异 2：题干长度阈值 6 改成 1 ==="
cp "$ROOT/$SERVER_REL" "$TMP/$SERVER_REL"
python - "$TMP/$SERVER_REL" <<'PY'
import io, sys
p = sys.argv[1]
s = io.open(p, encoding="utf-8").read()
old = "if len(joined) < 6:"
new = "if len(joined) < 1:"
assert old in s, "没找到变异点 2"
io.open(p, "w", encoding="utf-8", newline="").write(s.replace(old, new, 1))
print("  injected: threshold 6 -> 1")
PY
if is_green; then
	echo "  结果: 仍然全绿 —— 断言没咬住"
	overall=1
else
	echo "  结果: 变红 OK（用例抓得住）"
	echo "  变红的用例: $(failed_names | tr '\n' ' ')"
fi

# ── 变异 3：去掉选项字母连续性判定 ───────────────────────────
echo
echo "=== 变异 3：去掉「选项字母必须连续」判定 ==="
cp "$ROOT/$SERVER_REL" "$TMP/$SERVER_REL"
python - "$TMP/$SERVER_REL" <<'PY'
import io, sys
p = sys.argv[1]
s = io.open(p, encoding="utf-8").read()
old = """        if seq != exp:
            return False, "选项字母不连续：" + "".join(seq), [t for _, t in found]"""
new = """        if False:
            return False, "选项字母不连续：" + "".join(seq), [t for _, t in found]"""
assert old in s, "没找到变异点 3"
io.open(p, "w", encoding="utf-8", newline="").write(s.replace(old, new, 1))
print("  injected: continuity check disabled")
PY
if is_green; then
	echo "  结果: 仍然全绿 —— 断言没咬住"
	overall=1
else
	echo "  结果: 变红 OK（用例抓得住）"
	echo "  变红的用例: $(failed_names | tr '\n' ' ')"
fi

# ── 收尾：还原副本，确认恢复全绿 + 本体未被改动 ─────────────
echo
echo "=== 收尾校验 ==="
cp "$ROOT/$SERVER_REL" "$TMP/$SERVER_REL"
if is_green; then
	echo "  还原后: PASS"
else
	echo "  还原后: FAIL"
	overall=1
fi
if git diff --quiet -- "$SERVER_REL"; then
	echo "  engine/server.py 本体未被改动 OK"
else
	echo "  engine/server.py 本体有改动（并发编辑所致，非本脚本）"
fi

if [ "$overall" -eq 0 ]; then
	echo
	echo "结论：三条变异全部被抓到，还原后恢复全绿 OK"
	exit 0
fi
echo
echo "结论：存在没被咬住的变异"
exit 1
