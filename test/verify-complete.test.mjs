// 题目完整性门禁里「按题型的最小选项数」这一档的专项测试。
//
// 这一档是长题被截断时唯一能拦住"看起来像完整单选/判断题"的判据：
// 字母仍然连续、正文仍有内容、题干也读全了，只有选项条数少了一条。
// 少一条选项不会引发任何异常，只会让下游给出一个"合理"的错答案。
//
// 三种题型的下限来自题目结构本身：
//   · 判断题只有「对 / 错」两项，少于此数必然是漏读；
//   · 单选题的选项是互斥的若干候选，两个候选不构成单选题；
//   · 多选题要求"多选"，两项同样不成立。
// 题型未知时退回"只有 1 个选项"这一更保守的判据，避免误伤未知题型。

import assert from 'node:assert/strict';
import test from 'node:test';

import { checkQuestionComplete } from '../lib/core/verify.js';

// 题干刻意选一句完整、不以连接词或引导词结尾的问句：
// 让这些用例只可能因为「选项数不足」失败，不被题干未完结的判据污染。
const STEM = '下列关于该事项的说法中，正确的是哪一项';

/** 造 n 个字母连续、正文非空的选项。 */
function opts(n) {
	return Array.from({ length: n }, (_, i) => ({
		letter: 'ABCDEFG'[i],
		text: `第${i + 1}个选项的完整陈述`,
	}));
}

function check(qtype, n, extra = {}) {
	return checkQuestionComplete({ qtype, stem: STEM, opts: opts(n), ...extra });
}

/** 断言 reasons 里有且仅有一条命中该片段的消息，并返回它。 */
function findReason(r, fragment) {
	const hits = r.reasons.filter((x) => x.includes(fragment));
	assert.equal(hits.length, 1, `reasons 里应恰好一条含「${fragment}」，实际：${JSON.stringify(r.reasons)}`);
	return hits[0];
}

test('判断题只有 1 个选项 → 判为不完整，理由指明题型下限', () => {
	const r = check('判断题', 1);
	assert.equal(r.complete, false, '判断题只有 1 个选项必须判不完整');
	const msg = findReason(r, '判断题至少 2 个选项');
	assert.equal(msg, '判断题至少 2 个选项，只有 1 个');
	assert.equal(r.suggestScroll, true, '缺选项应建议滚动重读');
});

test('判断题有 2 个选项（对/错）→ 完整，不误拦', () => {
	const r = checkQuestionComplete({
		qtype: '判断题',
		stem: STEM,
		opts: [
			{ letter: 'A', text: '正确' },
			{ letter: 'B', text: '错误' },
		],
	});
	assert.equal(r.complete, true, `2 项判断题不应被拦，实际：${JSON.stringify(r.reasons)}`);
	assert.deepEqual(r.reasons, []);
});

test('题型文案为「判断」（无「题」字）时下限仍生效', () => {
	// 下限匹配用的是 includes，题型文案可能是「判断」「判断题」「判断题（对错）」
	// 等任意写法，不能只认其中一种。
	const r = check('判断', 1);
	assert.equal(r.complete, false, '「判断」也必须命中下限');
	findReason(r, '判断至少 2 个选项');
});

test('单选题只有 2 个选项 → 判为不完整，理由指明至少 3 个', () => {
	const r = check('单选', 2);
	assert.equal(r.complete, false, '单选题 2 个选项必须判不完整');
	const msg = findReason(r, '至少 3 个选项');
	assert.equal(msg, '单选至少 3 个选项，只有 2 个');
	assert.equal(r.suggestScroll, true, '缺选项应建议滚动重读');
});

test('单选题 3 个选项 → 完整，下限不误伤合法的三选一', () => {
	const r = check('单选', 3);
	assert.equal(r.complete, true, `3 选项单选题不应被拦，实际：${JSON.stringify(r.reasons)}`);
});

test('多选题只有 2 个选项 → 判为不完整', () => {
	const r = check('多选', 2);
	assert.equal(r.complete, false, '多选题 2 个选项必须判不完整');
	const msg = findReason(r, '多选至少 3 个选项');
	assert.equal(msg, '多选至少 3 个选项，只有 2 个');
});

test('多选题 3 个选项 → 完整', () => {
	const r = check('多选', 3);
	assert.equal(r.complete, true, `3 选项多选题不应被拦，实际：${JSON.stringify(r.reasons)}`);
});

test('题型未知且只有 1 个选项 → 判为不完整（保守兜底）', () => {
	const r = check('', 1);
	assert.equal(r.complete, false, '题型未知 + 1 个选项必须判不完整');
	const msg = findReason(r, '只有 1 个选项');
	assert.equal(msg, '只有 1 个选项，题目可能被截断');
});

test('题型未知且 2 个选项 → 不按题型下限拦（避免误伤未知题型）', () => {
	// 题型读不到时无法判断"2 项"是否合理（判断题恰好 2 项），
	// 所以这一档只兜底 1 个选项的情况，不能推广到 2 项。
	const r = check('', 2);
	assert.equal(r.complete, true, `题型未知 + 2 个选项不应按下限拦，实际：${JSON.stringify(r.reasons)}`);
});

test('T-3 边界：字母连续、引擎未报 _letter_gap，只靠选项数也能拦下', () => {
	// 原始缺陷形态：第二行选项没被读出来，剩下的选项字母仍然连续
	// （A 一项或 A/B 两项），引擎也没有报 _letter_gap。
	// 此时断号判据不响、_letter_gap 判据不响，只有"按题型的最小选项数"能拦。
	const r = check('判断题', 1, { _letter_gap: [] });
	assert.equal(r.complete, false, '字母连续但选项不足时仍必须判不完整');
	findReason(r, '判断题至少 2 个选项');
	// 前提复核：本夹具确实没有触发断号与 _letter_gap 这两条更优先的判据，
	// 否则这条用例就证明不了"只靠选项数也能拦"。
	assert.ok(
		!r.reasons.some((x) => x.includes('断号')),
		`夹具应无断号，实际：${JSON.stringify(r.reasons)}`,
	);
	assert.ok(
		!r.reasons.some((x) => x.includes('跳过')),
		`夹具应无 _letter_gap，实际：${JSON.stringify(r.reasons)}`,
	);
});

test('T-3 边界：单选只读到 2 项且字母连续时，也由选项数判据拦下', () => {
	const r = check('单选', 2, { _letter_gap: [] });
	assert.equal(r.complete, false);
	findReason(r, '单选至少 3 个选项');
	assert.ok(!r.reasons.some((x) => x.includes('断号')), '字母连续时不应报断号');
	assert.ok(!r.reasons.some((x) => x.includes('跳过')), '未报 _letter_gap 时不应报跳过');
});

test('零选项优先报「没有选项」，不叠加按题型的下限消息', () => {
	// 下限判据带 opts.length > 0 前置条件：一个选项都没有时，
	// 「没有选项」已经说清问题，再补一条「至少 N 个选项，只有 0 个」只会刷屏。
	const r = check('判断题', 0);
	assert.equal(r.complete, false);
	findReason(r, '没有选项');
	assert.ok(
		!r.reasons.some((x) => x.includes('至少 2 个选项')),
		`零选项时不应叠加题型下限消息，实际：${JSON.stringify(r.reasons)}`,
	);
});
