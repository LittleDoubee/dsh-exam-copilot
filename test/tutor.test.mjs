import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BankStore } from '../lib/core/bank-store.js';
import { gradeAnswer, guardHint, buildHintPrompt, normalizeTutorItem, MistakeBook, mistakeKey, answerModeOf, sameQuestion } from '../lib/core/tutor.js';
import { createTutorHandlers } from '../lib/handlers/tutor.js';
import { splitTextIntoItems } from '../lib/core/importer.js';

const fakeLlm = (reply) => ({ calls: [], listProviders: () => [{ id: 'p' }], listModels: async () => [{ id: 'm' }], stream(req) { this.calls.push(req); return (async function* () { yield { type: 'text-delta', text: reply }; yield { type: 'finish' }; })(); } });
function mk(llm = null) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshec-tutor-'));
	const exam = new BankStore(path.join(dir, 'banks'));
	const deps = { ok: (v) => ({ ok: true, value: v }), fail: (code, message) => ({ ok: false, error: { code, message } }), tutorBankStore: new BankStore(path.join(dir, 'tutor', 'banks')), tutorMistakes: new MistakeBook(path.join(dir, 'tutor', 'mistakes.jsonl')), state: { llm } };
	return { exam, deps, h: createTutorHandlers(deps), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const Q = { stem: '1+1=？', qtype: '单选题', options: [{ letter: 'A', text: '1' }, { letter: 'B', text: '2' }], answer: 'B', explanation: '一加一等于二', knowledge: '加法' };

test('判分：选择/判断/填空（含全角、数值等值）', () => {
	assert.equal(gradeAnswer({ qtype: '多选题', options: [1], answer: 'AC' }, 'c，a').correct, true);
	assert.equal(gradeAnswer({ qtype: '单选题', options: [1], answer: 'B' }, 'A').correct, false);
	assert.equal(gradeAnswer({ qtype: '判断题', answer: '对' }, 'T').correct, true);
	assert.equal(gradeAnswer({ qtype: '填空题', answer: '3.0' }, '３').correct, true);
	assert.equal(gradeAnswer({ qtype: '填空题', answer: '北京' }, ' 北京。').correct, true);
	assert.equal(gradeAnswer({ qtype: '填空题', answer: '北京' }, '').correct, false);
});

test('陪练题目保留解析与知识点', () => {
	const it = normalizeTutorItem(Q);
	assert.equal(it.explanation, '一加一等于二');
	assert.equal(it.knowledge, '加法');
});

test('陪练题库与考试题库互不可见；抽题不带答案和解析', async () => {
	const { exam, h, cleanup } = mk();
	try {
		const bank = (await h['tutor.banks.create']({ name: '陪练' })).value;
		assert.equal((await h['tutor.import']({ bankId: bank.id, items: [Q] })).ok, true);
		assert.equal(exam.list().length, 0, '考试题库里不能出现陪练题库');
		const q = (await h['tutor.draw']({ bankId: bank.id, index: 0 })).value.question;
		assert.equal(q.stem, '1+1=？');
		assert.equal(q.answer, undefined);
		assert.equal(q.explanation, undefined);
	} finally { cleanup(); }
});

test('题库题判错：不回传答案，并记入错题本；判对自动移出', async () => {
	const { deps, h, cleanup } = mk();
	try {
		const bank = (await h['tutor.banks.create']({ name: 'x' })).value;
		await h['tutor.import']({ bankId: bank.id, items: [Q] });
		const wrong = await h['tutor.grade']({ bankId: bank.id, index: 0, answer: 'A' });
		assert.equal(wrong.value.correct, false);
		assert.equal(wrong.value.expected, undefined, '答错时不能直接给答案');
		assert.equal(deps.tutorMistakes.list().length, 1);
		assert.equal((await h['tutor.grade']({ bankId: bank.id, index: 0, answer: 'b' })).value.correct, true);
		assert.equal(deps.tutorMistakes.list().length, 0, '答对后应自动从错题本移出');
		await h['tutor.grade']({ bankId: bank.id, index: 0, answer: 'A' });
		const r = await h['tutor.mistakes.remove']({ id: deps.tutorMistakes.list()[0].id });
		assert.equal(r.value.removed, 1);
		assert.equal(r.value.item.stem, '1+1=？');
	} finally { cleanup(); }
});

test('分级提示：低级别遮掉泄露的答案；第 4 级有解析时直接用题库解析', async () => {
	const llm = fakeLlm('想想加法。答案是B。');
	const { h, cleanup } = mk(llm);
	try {
		const bank = (await h['tutor.banks.create']({ name: 'x' })).value;
		await h['tutor.import']({ bankId: bank.id, items: [Q] });
		const h1 = await h['tutor.hint']({ bankId: bank.id, index: 0, level: 1 });
		assert.doesNotMatch(h1.value.text, /答案是B/);
		assert.match(llm.calls[0].system, /严禁说出最终答案/);
		const h4 = await h['tutor.hint']({ bankId: bank.id, index: 0, level: 4 });
		assert.equal(h4.value.from, 'bank');
		assert.match(h4.value.text, /一加一等于二/);
		assert.equal(llm.calls.length, 1, '第 4 级有解析时不该再调模型');
	} finally { cleanup(); }
});

test('读屏题由模型判分并标注仅供参考；无模型时报错', async () => {
	const one = mk(fakeLlm('{"correct":false,"answer":"B"}'));
	try {
		const res = await one.h['tutor.grade']({ question: { stem: '1+1', options: ['A. 1', 'B. 2'] }, answer: 'A' });
		assert.equal(res.value.correct, false);
		assert.equal(res.value.judgedBy, 'model');
		assert.match(res.value.note, /仅供参考/);
	} finally { one.cleanup(); }
	const none = mk(null);
	try { assert.equal((await none.h['tutor.hint']({ question: { stem: 'x' }, level: 1 })).error.code, 'NO_MODEL'); } finally { none.cleanup(); }
});

test('guardHint 与提示词：第 4 级不过滤，提示词统一称用户', () => {
	assert.equal(guardHint('答案是B', 4, 'B'), '答案是B');
	assert.doesNotMatch(buildHintPrompt({ stem: 'x' }, 2).system + buildHintPrompt({ stem: 'x' }, 2, { studentAnswer: 'A' }).user, /学生|中小学|成人/);
});

test('导入器：识别多行解析与知识点，不拼进题干，「答案解析：」不当答案', () => {
	const { items } = splitTextIntoItems('1. 题干一\nA. 甲\nB. 乙\n答案：B\n答案解析：因为乙\n第二行解析\n知识点：常识\n2. 题干二\nA. 丙\nB. 丁\n答案：A');
	assert.equal(items.length, 2);
	assert.equal(items[0].stem, '题干一');
	assert.equal(items[0].answer, 'B');
	assert.match(items[0].explanation, /因为乙[\s\S]*第二行解析/);
	assert.equal(items[0].knowledge, '常识');
	assert.equal(items[1].stem, '题干二');
	assert.equal(items[1].explanation, undefined, '没有解析的题不带这个字段（考试题库不受影响）');
});

test('陪练导入：粘贴文本先预览（带解析），确认后才入库', async () => {
	const { h, cleanup } = mk();
	try {
		const bank = (await h['tutor.banks.create']({ name: '导入' })).value;
		const text = '1. 二加二等于几？\nA. 3\nB. 4\n答案：B\n解析：二加二等于四\n知识点：加法';
		const pre = await h['tutor.import']({ bankId: bank.id, text });
		assert.equal(pre.value.dryRun, true);
		assert.equal(pre.value.total, 1);
		assert.equal(pre.value.withExplanation, 1);
		assert.equal((await h['tutor.draw']({ bankId: bank.id, index: 0 })).ok, false, '预览不能入库');
		const done = await h['tutor.import']({ bankId: bank.id, text, dryRun: false });
		assert.equal(done.value.added, 1);
	} finally { cleanup(); }
});

test('读屏的题在陪练题库查到时按标准答案判分、用题库解析，不调模型', async () => {
	const llm = fakeLlm('{"correct":true,"answer":"A"}');
	const { h, cleanup } = mk(llm);
	try {
		const bank = (await h['tutor.banks.create']({ name: 'x' })).value;
		await h['tutor.import']({ bankId: bank.id, items: [{ stem: '我国的首都是哪座城市？', qtype: '单选题', options: [{ letter: 'A', text: '上海' }, { letter: 'B', text: '北京' }], answer: 'B', explanation: '北京是首都' }] });
		const screen = { qtype: '单选题', stem: '我国的首都是哪座城市？', opts: [{ letter: 'A', text: '上海' }, { letter: 'B', text: '北京' }] };
		const res = await h['tutor.grade']({ question: screen, answer: 'A' });
		assert.equal(res.value.judgedBy, 'bank');
		assert.equal(res.value.correct, false, '模型说对也不算，以题库为准');
		assert.equal(res.value.matched.bankId, bank.id);
		const h4 = await h['tutor.hint']({ question: screen, level: 4 });
		assert.equal(h4.value.from, 'bank');
		assert.match(h4.value.text, /北京是首都/);
		assert.equal(llm.calls.length, 0, '查到题库就不该调模型');
	} finally { cleanup(); }
});

test('tutor.read：桌面按区域换算后 OCR，网页走结构化读题，读到后匹配练习题库', async () => {
	const { deps, h, cleanup } = mk();
	try {
		const bank = (await h['tutor.banks.create']({ name: 'x' })).value;
		await h['tutor.import']({ bankId: bank.id, items: [{ stem: '我国的首都是哪座城市？', qtype: '单选题', options: [{ letter: 'A', text: '上海' }, { letter: 'B', text: '北京' }], answer: 'B' }] });
		const ocrCalls = [];
		deps.store = { getProfile: (id) => (id === 'p1' ? { window: { title: '考试' }, zones: [{ role: 'question', x: 10, y: 20, w: 300, h: 50 }, { role: 'options', x: 10, y: 80, w: 300, h: 100 }] } : null) };
		deps.ensureEngine = async () => ({ client: { windowRect: async () => ({ ok: false }), ocr: async (a) => { ocrCalls.push(a); return { parsed: { qtype: '单选题', stem: '我国的首都是哪座城市？', opts: [{ letter: 'A', text: '上海' }, { letter: 'B', text: '北京' }] } }; } } });
		const r = await h['tutor.read']({ channel: 'desktop', profileId: 'p1' });
		assert.equal(r.ok, true);
		assert.deepEqual(ocrCalls[0].region, [10, 20, 300, 160], '读题范围是题干与选项区的并集');
		assert.equal(ocrCalls[0].hideWindows, true, 'DSH 面板可能盖在目标窗口上，截图前必须先压下自己（P6 变异目标）');
		assert.equal(r.value.matched.bankId, bank.id);
		assert.equal((await h['tutor.read']({ channel: 'desktop', profileId: 'nope' })).error.code, 'NO_PROFILE');
		deps.dispatch = async (ep, b) => (ep === 'wizard.tryRead' && b.channel === 'web' ? { ok: true, value: { question: { qtype: '单选题', stem: '网页上的新题', opts: [] } } } : { ok: false });
		const w = await h['tutor.read']({ channel: 'web' });
		assert.equal(w.value.question.stem, '网页上的新题');
		assert.equal(w.value.matched, null, '题库里没有就不匹配');
	} finally { cleanup(); }
});

test('answerModeOf：单选/多选/判断/填空分流，无题型无选项为 text，空题为 single', () => {
	assert.equal(answerModeOf({ qtype: '单选题', options: [{ letter: 'A', text: '甲' }] }), 'single');
	assert.equal(answerModeOf({ qtype: '多选题', options: [{ letter: 'A', text: '甲' }] }), 'multi');
	assert.equal(answerModeOf({ qtype: '判断题', options: [] }), 'judge');
	assert.equal(answerModeOf({ qtype: '判断题' }), 'judge');
	assert.equal(answerModeOf({ qtype: '填空题', options: [] }), 'text');
	assert.equal(answerModeOf({ stem: '无题型无选项' }), 'text');
	assert.equal(answerModeOf({ options: ['A. 甲', 'B. 乙'] }), 'single');
	assert.equal(answerModeOf({ qtype: 'Multi Choice' }), 'multi');
	assert.equal(answerModeOf({ qtype: 'judge' }), 'judge');
	assert.equal(answerModeOf(null), 'single');
});

test('sameQuestion：题干与选项归一后比较', () => {
	const a = { stem: '下列哪项正确？', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }] };
	assert.equal(sameQuestion(a, { stem: '下列哪项正确？', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }] }), true);
	assert.equal(sameQuestion(a, { stem: ' 下列哪项正确 ', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }] }), true, '空白与末尾标点差异视为同题');
	assert.equal(sameQuestion(a, { stem: '下列哪项正确。', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }] }), true, '中英文标点差异视为同题');
	assert.equal(sameQuestion(a, { stem: '下列哪项正确？', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '丙' }] }), false, '选项文本不同不是同题');
	assert.equal(sameQuestion(a, { stem: '下列哪项不正确？', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }] }), false, '题干不同不是同题');
	assert.equal(sameQuestion({ stem: '' }, { stem: '' }), false, '空题干不算同题');
});

test('题库直答（bankId/index）也带标准答案来源文案', async () => {
	const { h, cleanup } = mk();
	try {
		const bank = (await h['tutor.banks.create']({ name: 'x' })).value;
		await h['tutor.import']({ bankId: bank.id, items: [Q] });
		const res = await h['tutor.grade']({ bankId: bank.id, index: 0, answer: 'A' });
		assert.equal(res.value.judgedBy, 'bank');
		assert.equal(res.value.note, '按练习题库标准答案判分');
		assert.equal(res.value.expected, undefined, '答错时仍不回传 expected');
	} finally { cleanup(); }
});

test('tutor.overlay.stop 返回停止快照 last', async () => {
	const last = { view: { stem: '题' }, meta: { question: { stem: '题' } } };
	const deps = {
		ok: (v) => ({ ok: true, value: v }),
		fail: (code, message) => ({ ok: false, error: { code, message } }),
		stopTutorOverlay: async () => ({ ok: true }),
		tutorLastSnapshot: () => last,
	};
	const h = createTutorHandlers(deps);
	const res = await h['tutor.overlay.stop']({});
	assert.deepEqual(res.value, { active: false, last });
});

/* ── 错题本升级（W2-2） ────────────────────────────────────────── */

function mkBook() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshec-mistake-'));
	const file = path.join(dir, 'mistakes.jsonl');
	return { file, book: new MistakeBook(file), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('mistakeKey：题库题按 bankId/index，其余按题干归一哈希，题干空退回 id', () => {
	assert.equal(mistakeKey({ bankId: 'b1', index: 2, stem: 'x' }), 'b:b1:2');
	const a = mistakeKey({ stem: ' 同一题干？ ' });
	const b = mistakeKey({ stem: '同一题干' });
	assert.equal(a, b);
	assert.match(a, /^q:[0-9a-f]{8}$/);
	assert.equal(mistakeKey({ id: 'm-1' }), 'id:m-1');
	assert.match(mistakeKey({}), /^r:/);
});

test('错题本：同 bankId/index 再答错合并计数、firstAt 保留、given 更新为最新', () => {
	const { book, file, cleanup } = mkBook();
	try {
		const first = book.add({ bankId: 'b1', index: 0, qtype: '单选题', stem: '题一', options: [{ letter: 'A', text: '甲' }], given: 'A', expected: 'B', explanation: '解析', knowledge: '知识点', source: 'bank' });
		const second = book.add({ bankId: 'b1', index: 0, qtype: '单选题', stem: '题一', options: [{ letter: 'A', text: '甲' }], given: 'C', expected: 'B', explanation: '解析', knowledge: '知识点', source: 'bank' });
		assert.equal(second.id, first.id);
		assert.equal(second.count, 2);
		assert.equal(second.firstAt, first.firstAt);
		assert.equal(second.given, 'C');
		assert.ok(second.lastAt >= first.lastAt);
		// 合并时 firstAt 必须保留旧值：先把文件里的 firstAt 改成明显更早的时间再答错一次
		const raw = book.list();
		raw[0].firstAt = '2020-01-01T00:00:00.000Z';
		fs.writeFileSync(file, raw.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');
		const third = book.add({ bankId: 'b1', index: 0, stem: '题一', given: 'D', expected: 'B', source: 'bank' });
		assert.equal(third.count, 3);
		assert.equal(third.firstAt, '2020-01-01T00:00:00.000Z', '合并时 firstAt 不得被覆盖');
		assert.notEqual(third.lastAt, '2020-01-01T00:00:00.000Z');
		const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
		assert.equal(lines.length, 1, '同题只保留一条');
		const stored = JSON.parse(lines[0]);
		assert.equal(stored.count, 3);
		assert.equal(stored.key, 'b:b1:0');
		assert.equal(stored.qtype, '单选题');
		assert.deepEqual(stored.options, [{ letter: 'A', text: '甲' }]);
		assert.equal(stored.expected, 'B');
		book.add({ bankId: 'b1', index: 1, stem: '题二', given: 'A', expected: 'B', source: 'bank' });
		assert.equal(book.list().length, 2, '不同题不合并');
	} finally { cleanup(); }
});

test('错题本：模型题（无 bankId）同题干二次答错合并计数；不同题干分开', () => {
	const { book, cleanup } = mkBook();
	try {
		const a = book.add({ qtype: '单选题', stem: '读屏的题？', options: ['A. 1'], given: 'A', expected: 'B', source: 'model' });
		const b = book.add({ qtype: '单选题', stem: ' 读屏的题 ', options: ['A. 1'], given: 'C', expected: 'B', source: 'model' });
		assert.equal(book.list().length, 1);
		assert.equal(b.id, a.id);
		assert.equal(b.count, 2);
		assert.equal(b.given, 'C');
		book.add({ stem: '另一道读屏题', given: 'A', expected: 'B', source: 'model' });
		assert.equal(book.list().length, 2);
	} finally { cleanup(); }
});

test('错题本：resolveBy 按 {bankId,index}/{stem} 移出并返回条目；removeWithItem 返回被移除条目', () => {
	const { book, file, cleanup } = mkBook();
	try {
		book.add({ bankId: 'b1', index: 3, stem: '题库题', source: 'bank' });
		const got = book.resolveBy({ bankId: 'b1', index: 3, stem: '随便什么' });
		assert.equal(got.stem, '题库题');
		assert.equal(got.key, 'b:b1:3');
		assert.equal(book.list().length, 0);
		assert.equal(book.resolveBy({ bankId: 'b1', index: 3 }), null, '已移出再删返回 null');
		book.add({ stem: '模型题', source: 'model' });
		const byStem = book.resolveBy({ stem: ' 模型题？ ' });
		assert.equal(byStem.stem, '模型题');
		assert.equal(book.list().length, 0);
		book.add({ stem: '待移除', source: 'model' });
		const id = book.list()[0].id;
		const rm = book.removeWithItem(id);
		assert.equal(rm.removed, 1);
		assert.equal(rm.item.id, id);
		assert.equal(fs.readFileSync(file, 'utf8'), '', '删空后文件为空');
		assert.equal(book.removeWithItem(id).removed, 0);
	} finally { cleanup(); }
});

test('错题本：restore 放回原记录且重复 restore 不增；保留 id/firstAt/count/lastAt', () => {
	const { book, cleanup } = mkBook();
	try {
		book.add({ bankId: 'b1', index: 0, stem: '题', source: 'bank' });
		book.add({ bankId: 'b1', index: 0, stem: '题', given: 'B', source: 'bank' });
		const entry = book.resolveBy({ bankId: 'b1', index: 0 });
		assert.equal(entry.count, 2);
		assert.equal(book.list().length, 0);
		assert.equal(book.restore(entry), true);
		const back = book.list()[0];
		assert.equal(back.id, entry.id);
		assert.equal(back.firstAt, entry.firstAt);
		assert.equal(back.count, 2);
		assert.equal(back.lastAt, entry.lastAt);
		assert.equal(book.restore(entry), false, '同 id/key 已存在时不重复加');
		assert.equal(book.list().length, 1);
		assert.equal(book.restore(null), false);
	} finally { cleanup(); }
});

test('错题本：旧格式记录（无 key/count/qtype/options）list 补齐默认字段且不丢原字段，文件仍 JSONL 一行一条', () => {
	const { file, book, cleanup } = mkBook();
	try {
		const legacy = { id: 'm-old-1', at: '2026-01-01T00:00:00.000Z', stem: '旧记录题', given: 'A', expected: 'B', source: 'bank' };
		const legacy2 = { id: 'm-old-2', at: '2026-01-02T00:00:00.000Z', stem: '旧记录二', given: '甲', source: 'model' };
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, JSON.stringify(legacy) + '\n' + JSON.stringify(legacy2) + '\n', 'utf8');
		const all = book.list();
		assert.equal(all.length, 2);
		assert.equal(all[0].key, mistakeKey({ stem: '旧记录题' }));
		assert.equal(all[0].count, 1);
		assert.equal(all[0].firstAt, legacy.at);
		assert.equal(all[0].lastAt, legacy.at);
		assert.equal(all[0].qtype, '');
		assert.deepEqual(all[0].options, []);
		assert.equal(all[0].explanation, '');
		assert.equal(all[0].knowledge, '');
		assert.equal(all[0].source, 'bank');
		assert.equal(all[1].id, 'm-old-2');
		// 再 add 一条后写回仍是每行一条合法 JSON
		book.add({ stem: '新题', source: 'model' });
		const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
		assert.equal(lines.length, 3);
		for (const l of lines) assert.doesNotThrow(() => JSON.parse(l));
	} finally { cleanup(); }
});

test('错题本：add 返回规范化后的记录，旧字段 at 保留', () => {
	const { book, cleanup } = mkBook();
	try {
		const e = book.add({ stem: '题', given: 'A', expected: 'B', source: 'bank', extraField: 'keep' });
		assert.equal(e.extraField, 'keep');
		assert.equal(e.at, e.firstAt);
		assert.equal(e.lastAt, e.firstAt);
		assert.equal(e.count, 1);
		assert.match(e.id, /^m-/);
	} finally { cleanup(); }
});

/* ── 错题本接口（W2-2） ────────────────────────────────────────── */

test('grade 答错写入的错题记录含 qtype/options/expected/解析/知识点；再错 count=2 仍 1 条；答对移出', async () => {
	const { deps, h, cleanup } = mk();
	try {
		const bank = (await h['tutor.banks.create']({ name: 'x' })).value;
		await h['tutor.import']({ bankId: bank.id, items: [Q] });
		await h['tutor.grade']({ bankId: bank.id, index: 0, answer: 'A' });
		let items = deps.tutorMistakes.list();
		assert.equal(items.length, 1);
		assert.equal(items[0].key, `b:${bank.id}:0`);
		assert.equal(items[0].qtype, '单选题');
		assert.deepEqual(items[0].options, Q.options);
		assert.equal(items[0].expected, 'B', '错题本要留正确答案供复习');
		assert.equal(items[0].given, 'A');
		assert.equal(items[0].explanation, '一加一等于二');
		assert.equal(items[0].knowledge, '加法');
		assert.equal(items[0].count, 1);
		await h['tutor.grade']({ bankId: bank.id, index: 0, answer: 'A' });
		items = deps.tutorMistakes.list();
		assert.equal(items.length, 1, '同题再错仍一条');
		assert.equal(items[0].count, 2);
		await h['tutor.grade']({ bankId: bank.id, index: 0, answer: 'B' });
		assert.equal(deps.tutorMistakes.list().length, 0, '答对后自动移出');
		const listed = await h['tutor.mistakes.list']({});
		assert.deepEqual(listed.value.items, []);
	} finally { cleanup(); }
});

test('grade 模型题答错/答对：写入并带模型来源，答对按题干移出错题本', async () => {
	const wrong = mk(fakeLlm('{"correct":false,"answer":"B"}'));
	try {
		const q = { qtype: '单选题', stem: '读屏模型题', options: [{ letter: 'A', text: '甲' }], knowledge: '常识' };
		await wrong.h['tutor.grade']({ question: q, answer: 'A' });
		const items = wrong.deps.tutorMistakes.list();
		assert.equal(items.length, 1);
		assert.equal(items[0].source, 'model');
		assert.equal(items[0].expected, 'B');
		assert.equal(items[0].knowledge, '常识');
		assert.equal(items[0].key, mistakeKey({ stem: '读屏模型题' }));
	} finally { wrong.cleanup(); }
	const right = mk(fakeLlm('{"correct":true,"answer":"A"}'));
	try {
		await right.h['tutor.grade']({ question: { qtype: '单选题', stem: '读屏模型题', options: [] }, answer: 'A' });
		assert.equal(right.deps.tutorMistakes.list().length, 0);
	} finally { right.cleanup(); }
	// 先答错记入，再答对移出
	const flip = mk(fakeLlm('{"correct":false,"answer":"B"}'));
	try {
		const q = { qtype: '单选题', stem: '先错后对', options: [] };
		await flip.h['tutor.grade']({ question: q, answer: 'A' });
		assert.equal(flip.deps.tutorMistakes.list().length, 1);
		flip.deps.state.llm = fakeLlm('{"correct":true,"answer":"B"}');
		await flip.h['tutor.grade']({ question: q, answer: 'B' });
		assert.equal(flip.deps.tutorMistakes.list().length, 0, '同一题干答对后自动移出');
	} finally { flip.cleanup(); }
});

test('tutor.mistakes.remove 返回 item，tutor.mistakes.restore 恢复并按同键不重复', async () => {
	const { h, deps, cleanup } = mk();
	try {
		const bank = (await h['tutor.banks.create']({ name: 'x' })).value;
		await h['tutor.import']({ bankId: bank.id, items: [Q] });
		await h['tutor.grade']({ bankId: bank.id, index: 0, answer: 'A' });
		const id = deps.tutorMistakes.list()[0].id;
		const rm = await h['tutor.mistakes.remove']({ id });
		assert.equal(rm.value.removed, 1);
		assert.equal(rm.value.item.stem, '1+1=？');
		assert.equal(rm.value.item.expected, 'B');
		assert.equal(deps.tutorMistakes.list().length, 0);
		const rs = await h['tutor.mistakes.restore']({ item: rm.value.item });
		assert.equal(rs.value.restored, 1);
		assert.equal(deps.tutorMistakes.list().length, 1);
		const again = await h['tutor.mistakes.restore']({ item: rm.value.item });
		assert.equal(again.value.restored, 0);
		assert.equal(deps.tutorMistakes.list().length, 1, '同 key 已存在不重复加');
		const empty = await h['tutor.mistakes.restore']({});
		assert.equal(empty.ok, false);
		assert.equal(empty.error.code, 'NO_ITEM');
		const missing = await h['tutor.mistakes.remove']({ id: 'nope' });
		assert.equal(missing.value.removed, 0);
		assert.equal(missing.value.item, null);
	} finally { cleanup(); }
});

test('mistakes.list 旧格式记录经接口返回已补齐字段（最新在前）', async () => {
	const { h, deps, cleanup } = mk();
	try {
		const f = deps.tutorMistakes.file;
		fs.mkdirSync(path.dirname(f), { recursive: true });
		fs.writeFileSync(f, JSON.stringify({ id: 'm-a', at: '2026-01-01T00:00:00.000Z', stem: '旧题A', given: 'A', expected: 'B', source: 'bank' }) + '\n', 'utf8');
		const r = await h['tutor.mistakes.list']({});
		assert.equal(r.value.items.length, 1);
		assert.equal(r.value.items[0].key, mistakeKey({ stem: '旧题A' }));
		assert.equal(r.value.items[0].count, 1);
		assert.deepEqual(r.value.items[0].options, []);
		assert.equal(r.value.items[0].qtype, '');
	} finally { cleanup(); }
});

/* ── 题库管理接口（W2-3） ──────────────────────────────────────── */

test('tutor.banks.items：分页返回 total/offset/limit/items，index 与 answer/explanation 原样', async () => {
	const { h, cleanup } = mk();
	try {
		const bank = (await h['tutor.banks.create']({ name: '25题' })).value;
		const items = Array.from({ length: 25 }, (_, i) => ({ stem: `题目${i + 1}`, qtype: '单选题', options: [{ letter: 'A', text: '甲' }], answer: 'A', explanation: `解析${i + 1}`, knowledge: `知识${i + 1}` }));
		await h['tutor.import']({ bankId: bank.id, items });
		const p1 = await h['tutor.banks.items']({ bankId: bank.id, offset: 0 });
		assert.equal(p1.value.total, 25);
		assert.equal(p1.value.offset, 0);
		assert.equal(p1.value.limit, 20);
		assert.equal(p1.value.items.length, 20);
		assert.equal(p1.value.items[0].index, 0);
		assert.equal(p1.value.items[19].index, 19);
		assert.equal(p1.value.items[0].stem, '题目1');
		assert.equal(p1.value.items[0].answer, 'A');
		assert.equal(p1.value.items[0].explanation, '解析1');
		assert.equal(p1.value.items[0].knowledge, '知识1');
		const p2 = await h['tutor.banks.items']({ bankId: bank.id, offset: 20 });
		assert.equal(p2.value.items.length, 5);
		assert.equal(p2.value.items[0].index, 20);
		assert.equal(p2.value.items[0].stem, '题目21');
		assert.equal(p2.value.items[4].index, 24);
		const lim = await h['tutor.banks.items']({ bankId: bank.id, offset: -5, limit: 999 });
		assert.equal(lim.value.offset, 0);
		assert.equal(lim.value.limit, 100);
		const bad = await h['tutor.banks.items']({ bankId: 'nope' });
		assert.equal(bad.ok, false);
	} finally { cleanup(); }
});

test('tutor.banks.removeItem：删除返回 item/total；题干不符 STALE 且条数不变；越界 OUT_OF_RANGE；restoreItem 放回原位', async () => {
	const { h, deps, cleanup } = mk();
	try {
		const bank = (await h['tutor.banks.create']({ name: '管理' })).value;
		await h['tutor.import']({ bankId: bank.id, items: [{ stem: '甲题', answer: 'A' }, { stem: '乙题', answer: 'B' }, { stem: '丙题', answer: 'C' }] });
		const stale = await h['tutor.banks.removeItem']({ bankId: bank.id, index: 1, stem: '不是乙题' });
		assert.equal(stale.ok, false);
		assert.equal(stale.error.code, 'STALE');
		assert.equal(deps.tutorBankStore.loadItems(bank.id).length, 3);
		const oor = await h['tutor.banks.removeItem']({ bankId: bank.id, index: 9, stem: 'x' });
		assert.equal(oor.error.code, 'OUT_OF_RANGE');
		const rm = await h['tutor.banks.removeItem']({ bankId: bank.id, index: 1, stem: '乙题' });
		assert.equal(rm.ok, true);
		assert.equal(rm.value.index, 1);
		assert.equal(rm.value.item.stem, '乙题');
		assert.equal(rm.value.total, 2);
		assert.deepEqual(deps.tutorBankStore.loadItems(bank.id).map((x) => x.stem), ['甲题', '丙题']);
		const rs = await h['tutor.banks.restoreItem']({ bankId: bank.id, index: 1, item: rm.value.item });
		assert.equal(rs.ok, true);
		assert.equal(rs.value.total, 3);
		assert.deepEqual(deps.tutorBankStore.loadItems(bank.id).map((x) => x.stem), ['甲题', '乙题', '丙题']);
		const noItem = await h['tutor.banks.restoreItem']({ bankId: bank.id, index: 1 });
		assert.equal(noItem.error.code, 'NO_ITEM');
		const noBank = await h['tutor.banks.removeItem']({ bankId: 'nope', index: 0, stem: 'x' });
		assert.equal(noBank.ok, false);
	} finally { cleanup(); }
});

test('tutor.banks.delete 删库后列表不再包含该库', async () => {
	const { h, cleanup } = mk();
	try {
		const bank = (await h['tutor.banks.create']({ name: '待删库' })).value;
		await h['tutor.import']({ bankId: bank.id, items: [Q] });
		assert.equal((await h['tutor.banks.list']({})).value.banks.length, 1);
		const del = await h['tutor.banks.delete']({ id: bank.id });
		assert.equal(del.ok, true);
		assert.equal(del.value.deleted, bank.id);
		assert.equal((await h['tutor.banks.list']({})).value.banks.length, 0);
		const gone = await h['tutor.banks.items']({ bankId: bank.id });
		assert.equal(gone.ok, false);
	} finally { cleanup(); }
});

test('tutor.banks.items：limit 边界（0/负数→1、超 100→100、缺省 20），offset 超过总数返回空页', async () => {
	const { h, cleanup } = mk();
	try {
		const bank = (await h['tutor.banks.create']({ name: 'b' })).value;
		await h['tutor.import']({ bankId: bank.id, items: Array.from({ length: 3 }, (_, i) => ({ stem: `题${i}`, answer: 'A' })) });
		const zero = await h['tutor.banks.items']({ bankId: bank.id, limit: 0 });
		assert.equal(zero.value.limit, 20, 'limit 为 0 视为未传，取默认 20');
		assert.equal(zero.value.items.length, 3);
		const neg = await h['tutor.banks.items']({ bankId: bank.id, limit: -3 });
		assert.equal(neg.value.limit, 1);
		const big = await h['tutor.banks.items']({ bankId: bank.id, limit: 500 });
		assert.equal(big.value.limit, 100);
		const empty = await h['tutor.banks.items']({ bankId: bank.id, offset: 10 });
		assert.equal(empty.value.total, 3);
		assert.deepEqual(empty.value.items, []);
	} finally { cleanup(); }
});

test('grade 答错后 tutor.mistakes.list 最新在前；答对移出后列表为空', async () => {
	const { h, cleanup } = mk();
	try {
		const bank = (await h['tutor.banks.create']({ name: 'x' })).value;
		await h['tutor.import']({ bankId: bank.id, items: [Q, { stem: '第二题', qtype: '单选题', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], answer: 'A' }] });
		await h['tutor.grade']({ bankId: bank.id, index: 0, answer: 'A' });
		await h['tutor.grade']({ bankId: bank.id, index: 1, answer: 'B' });
		const list = await h['tutor.mistakes.list']({});
		assert.equal(list.value.items.length, 2);
		assert.equal(list.value.items[0].stem, '第二题', '最新错题在前');
		assert.equal(list.value.items[1].stem, '1+1=？');
		await h['tutor.grade']({ bankId: bank.id, index: 0, answer: 'B' });
		const after = await h['tutor.mistakes.list']({});
		assert.equal(after.value.items.length, 1);
		assert.equal(after.value.items[0].stem, '第二题');
	} finally { cleanup(); }
});

test('判断题答案存成选项字母时按选项文字归一判分，无选项时仍判错', () => {
	const byLetter = { qtype: '判断题', options: [{ letter: 'A', text: '对' }, { letter: 'B', text: '错' }], answer: 'A' };
	assert.equal(gradeAnswer(byLetter, '对').correct, true);
	assert.equal(gradeAnswer(byLetter, '错').correct, false);
	const wrongLetter = { ...byLetter, answer: 'B' };
	assert.equal(gradeAnswer(wrongLetter, '错').correct, true);
	assert.equal(gradeAnswer(wrongLetter, '对').correct, false);
	// 字符串选项形式
	const strOpts = { qtype: '判断题', options: ['A. 对', 'B. 错'], answer: 'B' };
	assert.equal(gradeAnswer(strOpts, '错').correct, true);
	// 无 options 时字母答案无法归一，保持既有的判错语义
	assert.equal(gradeAnswer({ qtype: '判断题', answer: 'A' }, '对').correct, false);
	// 字母 T/F/X 先按对/错语义映射，不当成选项字母
	assert.equal(gradeAnswer({ qtype: '判断题', answer: 'T' }, '对').correct, true);
	assert.equal(gradeAnswer({ qtype: '判断题', answer: 'F' }, '错').correct, true);
	assert.equal(gradeAnswer({ qtype: '判断题', answer: '对' }, '对').correct, true);
	// 字母答案且选项里找不到对/错文字时，仍判错
	assert.equal(gradeAnswer({ qtype: '判断题', options: [{ letter: 'A', text: '甲' }], answer: 'A' }, '对').correct, false);
});
