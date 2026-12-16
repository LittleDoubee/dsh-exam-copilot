// 手动添加一题：按题型校验、去重写入。
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildManualItem, hBanksAddItem } from '../lib/handlers/banks.js';

test('单选：选项按顺序编字母，答案规范为大写单字母', () => {
	const { item, error } = buildManualItem({ qtype: 'single', stem: '1+1=?', options: ['1', '2', '', '3'], answer: 'b' });
	assert.equal(error, undefined);
	assert.deepEqual(item.options.map((o) => o.letter + o.text), ['A1', 'B2', 'C3']);
	assert.equal(item.answer, 'B');
	assert.equal(item.qtype, '单选题');
	assert.equal(item.source, 'manual');
});

test('多选：答案去重排序；单选多答、多选单答、字母越界都报错', () => {
	assert.equal(buildManualItem({ qtype: 'multi', stem: '选两个', options: ['a', 'b', 'c'], answer: 'C,a' }).item.answer, 'AC');
	assert.match(buildManualItem({ qtype: 'single', stem: 'x', options: ['a', 'b'], answer: 'AB' }).error, /只能有 1 个/);
	assert.match(buildManualItem({ qtype: 'multi', stem: 'x', options: ['a', 'b'], answer: 'A' }).error, /至少 2 个答案/);
	assert.match(buildManualItem({ qtype: 'single', stem: 'x', options: ['a', 'b'], answer: 'D' }).error, /超出/);
	assert.match(buildManualItem({ qtype: 'single', stem: 'x', options: ['a'], answer: 'A' }).error, /2 个选项/);
});

test('判断与填空：判断归一为对/错，填空保留原文大小写', () => {
	assert.equal(buildManualItem({ qtype: 'judge', stem: '地球是圆的', answer: '√' }).item.answer, '对');
	assert.equal(buildManualItem({ qtype: 'judge', stem: 'x', answer: 'false' }).item.answer, '错');
	assert.match(buildManualItem({ qtype: 'judge', stem: 'x', answer: '也许' }).error, /对.*错/);
	const t = buildManualItem({ qtype: 'text', stem: '水的化学式', answer: 'H2o' }).item;
	assert.equal(t.answer, 'H2o');
	assert.deepEqual(t.options, []);
	assert.match(buildManualItem({ qtype: '', stem: 'x', answer: 'A' }).error, /题型/);
	assert.match(buildManualItem({ qtype: 'text', stem: ' ', answer: 'A' }).error, /题干/);
});

test('banks.addItem：写入走去重，题库不存在或校验失败时报错', async () => {
	const appended = [];
	let cleared = 0;
	const d = {
		bankStore: { getMeta: (id) => (id === 'b1' ? { id } : null), appendItemsDedup: (id, items) => { appended.push(...items); return { added: 1, skipped: 0, conflicts: 0, total: 1 }; } },
		bankIndexCache: { clear: () => { cleared += 1; } },
		ok: (v) => ({ ok: true, value: v }),
		fail: (code, message) => ({ ok: false, error: { code, message } }),
	};
	const r = await hBanksAddItem(d, { bankId: 'b1', qtype: 'single', stem: 'q', options: ['a', 'b'], answer: 'A' });
	assert.equal(r.ok, true);
	assert.equal(appended.length, 1);
	assert.equal(cleared, 1);
	assert.equal((await hBanksAddItem(d, { bankId: 'nope', qtype: 'text', stem: 'q', answer: 'x' })).error.code, 'NOT_FOUND');
	assert.equal((await hBanksAddItem(d, { qtype: 'text', stem: 'q', answer: 'x' })).error.code, 'NO_BANK');
	assert.equal((await hBanksAddItem(d, { bankId: 'b1', qtype: 'single', stem: 'q', options: ['a'], answer: 'A' })).error.code, 'INVALID');
});
