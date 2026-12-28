// 练习界面的展示逻辑：来源标签、进度、下一步按钮。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeSource, nextAction, isBatchOrigin, emptyHint, ORIGINS } from '../lib/core/tutor-view.js';

const q3 = (cursor) => ({ list: [1, 2, 3], cursor });

test('isBatchOrigin：文件 / 图片 / 粘贴是整批，网页 / 桌面 / 题库不是；未知按实时处理', () => {
	for (const o of ['file', 'image', 'paste', 'mistake']) assert.equal(isBatchOrigin(o), true, o);
	for (const o of ['web', 'desktop', 'bank', undefined, 'x']) assert.equal(isBatchOrigin(o), false, String(o));
});

test('describeSource：来源标签、文件名、进度；没有题返回空', () => {
	assert.deepEqual(describeSource(null, null), { label: '', detail: '', progress: '' });
	assert.deepEqual(describeSource({ origin: 'file', fileName: 'q.docx' }, q3(1)), { label: '文件', detail: 'q.docx', progress: '第 2 / 3 题' });
	assert.equal(describeSource({ origin: 'web' }, null).label, '网页');
	assert.equal(describeSource({ origin: 'web' }, { list: [1], cursor: 0 }).progress, '', '只有一题不显示进度');
	assert.equal(describeSource({}, null).label, ORIGINS.bank.label, '没有 origin 的题（题库抽题）按练习题库');
});

test('nextAction：队列中间有上一题和下一题，且不出现收尾动作', () => {
	const a = nextAction({ origin: 'image' }, q3(1));
	assert.equal(a.prev, true);
	assert.deepEqual(a.next, { label: '下一题（3 / 3）', to: 2 });
	assert.equal(a.tail, null);
});

test('nextAction：队列走完 → 整批来源提示换来源；网页 / 桌面给「读下一题」；题库给「下一题」抽题', () => {
	assert.equal(nextAction({ origin: 'image' }, q3(2)).tail.kind, 'done');
	assert.match(nextAction({ origin: 'file' }, q3(2)).tail.text, /这批题已做完/);
	assert.match(nextAction({ origin: 'paste' }, null).tail.text, /这道题做完了/);
	assert.equal(nextAction({ origin: 'web' }, q3(2)).tail.kind, 'read');
	assert.equal(nextAction({ origin: 'desktop' }, null).tail.kind, 'read');
	assert.deepEqual(nextAction({ origin: 'bank', bankId: 'b1', index: 0 }, null).tail, { kind: 'draw', label: '下一题' });
});

test('nextAction：整批来源在任何情况下都不会给「读下一题」（回归：图片读题答完连回网页）', () => {
	for (const origin of ['file', 'image', 'paste']) {
		for (const queue of [null, q3(0), q3(2)]) {
			const a = nextAction({ origin }, queue);
			assert.notEqual(a.tail?.kind, 'read', `${origin} ${queue ? 'cursor ' + queue.cursor : '无队列'}`);
		}
	}
});

test('nextAction：题库里匹配到的读屏题（matchedRead）按来源走，不当成抽题', () => {
	assert.equal(nextAction({ origin: 'web', bankId: 'b1', matchedRead: true }, null).tail.kind, 'read');
	assert.equal(nextAction({ origin: 'image', bankId: 'b1', matchedRead: true }, null).tail.kind, 'done');
});

test('ORIGINS：错题本来源标签为「错题本」且属于整批；无 bankId 走 done', () => {
	assert.equal(ORIGINS.mistake.label, '错题本');
	assert.equal(isBatchOrigin('mistake'), true);
	assert.equal(nextAction({ origin: 'mistake', bankId: null }, null).tail.kind, 'done');
	assert.equal(describeSource({ origin: 'mistake' }, null).label, '错题本');
});

// ---- 前端内联版本与模块版本的一致性（前端是单文件注入，不能 import，只能这样防两份漂移）----
import fs from 'node:fs';
import vm from 'node:vm';

function loadFrontendView() {
	const src = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
	const a = src.indexOf('var dshec_TUTOR_ORIGINS');
	const b = src.indexOf('function dshec_Tutor(props)');
	assert.ok(a > 0 && b > a, '前端应有内联的展示逻辑块');
	const ctx = vm.createContext({});
	vm.runInContext(src.slice(a, b) + '\nthis.api = { dshec_tutorIsBatch, dshec_tutorDescribeSource, dshec_tutorNextAction, dshec_tutorEmptyHint };', ctx);
	return ctx.api;
}

test('前端内联实现与 tutor-view.js 对同样的输入给出同样的结果（防两份漂移）', () => {
	const fe = loadFrontendView();
	const origins = ['web', 'desktop', 'file', 'image', 'paste', 'bank', 'mistake', undefined, 'unknown'];
	const queues = [null, { list: [1], cursor: 0 }, q3(0), q3(1), q3(2)];
	const extras = [{}, { bankId: 'b1' }, { bankId: 'b1', matchedRead: true }, { fileName: 'q.docx' }];
	let n = 0;
	for (const origin of origins) for (const queue of queues) for (const ex of extras) {
		const cur = Object.assign({ origin }, ex);
		assert.deepEqual(JSON.parse(JSON.stringify(fe.dshec_tutorDescribeSource(cur, queue))), describeSource(cur, queue), 'describeSource ' + JSON.stringify([cur, queue]));
		assert.deepEqual(JSON.parse(JSON.stringify(fe.dshec_tutorNextAction(cur, queue))), nextAction(cur, queue), 'nextAction ' + JSON.stringify([cur, queue]));
		n++;
	}
	for (const o of origins) assert.equal(fe.dshec_tutorIsBatch(o), isBatchOrigin(o), 'isBatch ' + o);
	assert.equal(fe.dshec_tutorEmptyHint(true), emptyHint({ hasBank: true }));
	assert.equal(fe.dshec_tutorEmptyHint(false), emptyHint({ hasBank: false }));
	assert.ok(n > 100, '应覆盖足够多的组合，实际 ' + n);
});

test('emptyHint：有无题库给不同引导', () => {
	assert.match(emptyHint({ hasBank: true }), /直接从练习题库抽/);
	assert.match(emptyHint({ hasBank: false }), /建库并导入/);
});
