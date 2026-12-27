import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BankStore } from '../lib/core/bank-store.js';
import { gradeAnswer, guardHint, buildHintPrompt, normalizeTutorItem, MistakeBook } from '../lib/core/tutor.js';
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

test('题库题判错：不回传答案，并记入错题本；判对不记', async () => {
	const { deps, h, cleanup } = mk();
	try {
		const bank = (await h['tutor.banks.create']({ name: 'x' })).value;
		await h['tutor.import']({ bankId: bank.id, items: [Q] });
		const wrong = await h['tutor.grade']({ bankId: bank.id, index: 0, answer: 'A' });
		assert.equal(wrong.value.correct, false);
		assert.equal(wrong.value.expected, undefined, '答错时不能直接给答案');
		assert.equal(deps.tutorMistakes.list().length, 1);
		assert.equal((await h['tutor.grade']({ bankId: bank.id, index: 0, answer: 'b' })).value.correct, true);
		assert.equal(deps.tutorMistakes.list().length, 1);
		const id = deps.tutorMistakes.list()[0].id;
		assert.equal((await h['tutor.mistakes.remove']({ id })).value.removed, 1);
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
