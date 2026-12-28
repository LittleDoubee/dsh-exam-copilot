// OCR 纠错词典的端到端测试（Python 侧）。
//
// 为什么必须有这一组：
//   OCR 常把词读出偏旁拆字错误（例：「材米斗」→材料、「氵㐬程」→流程）。
//   这些错字把题干相似度压到 0.4~0.5，题库匹配不到，
//   本该秒答的题被迫退到模型或转人工。
//
//   词典命中后相似度回升、匹配通过 —— 修的是识别，不是放宽阈值。
//
// 另一个必须守的点：**词典不能误伤正常文本**。
//   例如 "三年" 不该被改成别的，"50%" 不该受影响。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SEED = path.join(ROOT, 'engine', 'corrections.seed.json');

/** 找一个能跑 Python 的解释器。找不到就 skip（不假装通过）。 */
function findPython() {
	const cands = [
		process.env.DSH_PYTHON,
		process.env.EXAM_PYTHON,
		'python',
		'python3',
	].filter(Boolean);
	for (const c of cands) {
		try {
			execFileSync(c, ['-c', 'import PIL'], { stdio: 'ignore', timeout: 20000 });
			return c;
		} catch {
			continue;
		}
	}
	return null;
}

const PY = findPython();

test('纠错词典：seed 文件结构合法（键值都是非空字符串）', () => {
	const raw = JSON.parse(fs.readFileSync(SEED, 'utf8'));
	const pairs = Object.entries(raw).filter(([k]) => !k.startsWith('_'));
	assert.ok(pairs.length >= 15, `词典条目太少（${pairs.length}），可能被误删`);
	for (const [bad, good] of pairs) {
		assert.ok(bad && bad.length > 0, `空键: ${JSON.stringify(bad)}`);
		assert.ok(good && good.length > 0, `空值: ${bad} → ${JSON.stringify(good)}`);
		assert.notEqual(bad, good, `自映射没有意义: ${bad}`);
		// 1 字键风险高（会把正常词也改掉），必须显式说明理由
		if (bad.length === 1) {
			assert.ok(/^[A-Za-z]$|^[^\u4e00-\u9fa5]$/.test(bad), `单字中文键风险太高: ${bad}`);
		}
	}
});

test('纠错词典：能修好实测错字（这是它存在的理由）', (t) => {
	if (!PY) return t.skip('没有可用的 Python');
	const cases = [
		// [输入, 期望包含, 说明]
		['3·请看下面的氵㐬程示意', '流程', '氵㐬程→流程'],
		['7·本项材米斗核对需要准备什么', '材料', '材米斗→材料 / 核对'],
		['9·下列哪项不属于核马佥的范围', '核验', '核马佥→核验'],
		['讠正明与亻吏用说明', '证明', '讠正明→证明 / 亻吏用→使用'],
		['请按夫见则处理该事项', '规则', '夫见则→规则'],
	];
	const script = `
import sys, json
sys.stdout.reconfigure(encoding='utf-8', errors='replace')
sys.path.insert(0, r'${path.join(ROOT, 'engine', 'vendor').replace(/\\/g, '\\\\')}')
import ocr_engine as O, os
os.environ['EXAM_CORRECTIONS'] = r'${SEED.replace(/\\/g, '\\\\')}'
O._USER_FIXES_CACHE.update({'path': None, 'mtime': None, 'data': {}})
cases = json.loads(sys.argv[1])
out = []
for s in cases:
    out.append(O.fix_text(s))
print('@@' + json.dumps(out, ensure_ascii=False))
`;
	const inputs = cases.map(([s]) => s);
	const raw = execFileSync(PY, ['-c', script, JSON.stringify(inputs)], {
		encoding: 'utf8',
		timeout: 60000,
	});
	const line = raw.split('\n').find((l) => l.startsWith('@@'));
	assert.ok(line, `Python 没返回结果: ${raw.slice(0, 300)}`);
	const outs = JSON.parse(line.slice(2));

	for (let i = 0; i < cases.length; i++) {
		const [input, expect, why] = cases[i];
		const got = outs[i];
		assert.notEqual(got, input, `${why}：没有改动（输入 ${input}）`);
		assert.ok(got.includes(expect), `${why}：期望包含「${expect}」，实际「${got}」`);
	}
});

test('纠错词典：不能误伤正常文本', (t) => {
	if (!PY) return t.skip('没有可用的 Python');
	// 这些是"看起来像错字但不能动"的正常文本
	const safe = [
		'该项证明的有效期一般为三年',
		'罚款五十元',
		'正确率 50%',
		'材料核对说明',
		'使用记录检查',
	];
	const script = `
import sys, json, os
sys.stdout.reconfigure(encoding='utf-8', errors='replace')
sys.path.insert(0, r'${path.join(ROOT, 'engine', 'vendor').replace(/\\/g, '\\\\')}')
import ocr_engine as O
os.environ['EXAM_CORRECTIONS'] = r'${SEED.replace(/\\/g, '\\\\')}'
O._USER_FIXES_CACHE.update({'path': None, 'mtime': None, 'data': {}})
cases = json.loads(sys.argv[1])
print('@@' + json.dumps([O.fix_text(s) for s in cases], ensure_ascii=False))
`;
	const raw = execFileSync(PY, ['-c', script, JSON.stringify(safe)], { encoding: 'utf8', timeout: 60000 });
	const line = raw.split('\n').find((l) => l.startsWith('@@'));
	assert.ok(line, 'Python 没返回结果');
	const outs = JSON.parse(line.slice(2));
	for (let i = 0; i < safe.length; i++) {
		assert.equal(outs[i], safe[i], `正常文本被改动了：「${safe[i]}」→「${outs[i]}」`);
	}
});
