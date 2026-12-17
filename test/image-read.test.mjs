// 图像读题：模型 JSON 的容错解析与归一化（纯函数）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractJson, normalizeVisionQuestions, parseVisionReply, noVisionHint } from '../lib/core/image-read.js';

test('extractJson：去代码围栏、跳过前后废话、字符串里的括号不干扰', () => {
	assert.deepEqual(extractJson('```json\n[{"stem":"a"}]\n```'), [{ stem: 'a' }]);
	assert.deepEqual(extractJson('好的，结果如下：[{"stem":"含]括号"}] 以上。'), [{ stem: '含]括号' }]);
	assert.equal(extractJson('没有 JSON'), null);
	assert.equal(extractJson('[{"stem": 坏了'), null);
});

test('normalizeVisionQuestions：对象选项 / 字符串选项都归一；字母大写', () => {
	const q = normalizeVisionQuestions([
		{ no: 1, qtype: '单选题', stem: ' 第一题 ', options: [{ letter: 'a', text: '甲' }, { letter: 'b', text: '乙' }] },
		{ stem: '第二题', options: ['A. 丙', 'B、丁', '戊'] },
	]);
	assert.equal(q.length, 2);
	assert.equal(q[0].stem, '第一题');
	assert.deepEqual(q[0].options.map((o) => o.letter), ['A', 'B']);
	assert.deepEqual(q[1].options.map((o) => `${o.letter}:${o.text}`), ['A:丙', 'B:丁', 'C:戊']);
});

test('normalizeVisionQuestions：无题干、选项不足的丢弃；判断题允许无选项；单个对象与 {questions} 包装都收', () => {
	assert.equal(normalizeVisionQuestions([{ stem: '', options: ['A. x', 'B. y'] }]).length, 0);
	assert.equal(normalizeVisionQuestions([{ stem: '只有题干', options: ['A. x'] }]).length, 0);
	assert.equal(normalizeVisionQuestions([{ qtype: '判断题', stem: '地球是圆的', options: [] }]).length, 1);
	assert.equal(normalizeVisionQuestions({ stem: '单个', options: ['A. x', 'B. y'] }).length, 1);
	assert.equal(normalizeVisionQuestions({ questions: [{ stem: '包装', options: ['A. x', 'B. y'] }] }).length, 1);
	assert.equal(normalizeVisionQuestions(null).length, 0);
});

test('parseVisionReply：端到端；解析不出返回 []', () => {
	assert.equal(parseVisionReply('```json\n[{"stem":"题","options":[{"letter":"A","text":"x"},{"letter":"B","text":"y"}]}]\n```').length, 1);
	assert.deepEqual(parseVisionReply('抱歉，我看不清'), []);
	assert.deepEqual(parseVisionReply('[]'), []);
});

test('noVisionHint：每种原因都有可操作的提示', () => {
	for (const r of ['no-llm', 'no-attachments', 'empty']) assert.ok(noVisionHint(r).length > 12, r);
	assert.match(noVisionHint('网络超时'), /网络超时/, '未知原因要把原因带出来');
	assert.match(noVisionHint(''), /未知原因/);
});
