// 练习读题的多题库匹配：多个库都有这道题时，取匹配最准的库，而不是排在前面的库。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTutorHandlers } from '../lib/handlers/tutor.js';

const ok = (value) => ({ ok: true, value });
const fail = (code, message) => ({ ok: false, error: { code, message } });

const opts = [{ letter: 'A', text: '国务院' }, { letter: 'B', text: '全国人大' }, { letter: 'C', text: '最高法' }, { letter: 'D', text: '最高检' }];
const item = (stem, answer, options = opts) => ({ qtype: '单选题', stem, options, answer });

/** 假题库存储：banks = { id: items[] }，按插入顺序列出。 */
function setup(banks) {
	const deps = {
		ok, fail,
		tutorBankStore: {
			list: () => Object.keys(banks).map((id) => ({ id, name: id })),
			loadItems: (id) => banks[id],
			getMeta: (id) => (banks[id] ? { id } : null),
		},
		tutorMistakes: { add() {}, list: () => [], remove: () => false },
		tutorSources: { list: () => [] },
		state: {}, ctx: {},
	};
	return createTutorHandlers(deps);
}

const question = { qtype: '单选题', stem: '行政法规由哪个机关制定并公布实施', options: opts };

test('两个库都有这道题：取匹配最准的库，不是排在前面的库', async () => {
	const h = setup({
		// 前一个库：题干有错字（只是近似），选项完全一致
		A库: [item('行政法规由哪个机关制定并公布实旋', 'A')],
		// 后一个库：题干完全一致
		B库: [item('行政法规由哪个机关制定并公布实施', 'A')],
	});
	const r = await h['tutor.read']({ fileBytes: Buffer.from('1. 行政法规由哪个机关制定并公布实施\nA. 国务院\nB. 全国人大\nC. 最高法\nD. 最高检\n', 'utf8').toString('base64'), fileName: 'q.txt' });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(r.value.matched.bankId, 'B库', '题干完全一致的库应胜出');
});

test('只有一个库命中：照常返回；都没有：matched 为 null', async () => {
	const h1 = setup({ A库: [item('完全无关的题干内容在这里', 'A')], B库: [item('行政法规由哪个机关制定并公布实施', 'A')] });
	const txt = Buffer.from('1. 行政法规由哪个机关制定并公布实施\nA. 国务院\nB. 全国人大\nC. 最高法\nD. 最高检\n', 'utf8').toString('base64');
	assert.equal((await h1['tutor.read']({ fileBytes: txt, fileName: 'q.txt' })).value.matched.bankId, 'B库');
	const h2 = setup({ A库: [item('完全无关的题干内容在这里', 'A')] });
	assert.equal((await h2['tutor.read']({ fileBytes: txt, fileName: 'q.txt' })).value.matched, null);
});

test('排序规则与考试辅助共用：置信等级优先于题干相似度', async () => {
	const { compareMatches } = await import('../lib/core/multi-bank.js');
	const a = { confidence: 'medium', scores: { stem: 0.99, options: 0.5 } };
	const b = { confidence: 'medium-high', scores: { stem: 0.7, options: 1 } };
	assert.ok(compareMatches(a, b) > 0, 'medium-high 应排在 medium 前面，即使 medium 的题干分更高');
	assert.deepEqual([a, b].sort(compareMatches), [b, a]);
});
