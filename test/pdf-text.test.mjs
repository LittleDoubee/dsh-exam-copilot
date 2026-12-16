// 带文字层 PDF 抽取：测试里现场拼最小 PDF（FlateDecode 内容流 + 可选 ToUnicode CMap），不依赖样例文件。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';

import { pdfToText, parseCMap } from '../lib/core/pdf-text.js';
import { bytesToText, hintFor } from '../lib/core/doc-read.js';

function obj(n, dict, body) {
	const data = deflateSync(Buffer.from(body, 'latin1'));
	return Buffer.concat([
		Buffer.from(`${n} 0 obj\n<< ${dict} /Filter /FlateDecode /Length ${data.length} >>\nstream\n`, 'latin1'),
		data,
		Buffer.from('\nendstream\nendobj\n', 'latin1'),
	]);
}
const pdf = (...parts) => Buffer.concat([Buffer.from('%PDF-1.7\n', 'latin1'), ...parts, Buffer.from('trailer\n<< >>\n%%EOF\n', 'latin1')]);

test('英文文字层：Tj / TJ / T* 抽出并按行切开', () => {
	const content = 'BT /F1 12 Tf 72 700 Td (1. What is 2+2?) Tj T* [(A. ) -50 (3)] TJ 0 -14 Td (B. 4) Tj ET';
	const text = pdfToText(pdf(obj(4, '', content)));
	assert.match(text, /1\. What is 2\+2\?/);
	assert.match(text, /A\. 3/);
	assert.match(text, /\nB\. 4/);
});

test('字面串转义：括号、反斜杠与八进制', () => {
	const text = pdfToText(pdf(obj(4, '', 'BT (Question \\(one\\) \\101nswer here) Tj ET')));
	assert.equal(text, 'Question (one) Answer here');
});

test('中文：十六进制串经 ToUnicode CMap（bfchar + bfrange）映射', () => {
	const cmap = 'begincmap\n2 beginbfchar\n<0001> <9898>\n<0002> <5E72>\nendbfchar\n1 beginbfrange\n<0010> <0013> <0041>\nendbfrange\nendcmap';
	// 题干 + A B C D
	const content = 'BT /F1 12 Tf <00010002> Tj T* <0010> Tj ( ) Tj <0011> Tj T* <0012> Tj <0013> Tj (xxxxxx) Tj ET';
	const text = pdfToText(pdf(obj(5, '', cmap), obj(4, '', content)));
	assert.match(text, /^题干/);
	assert.match(text, /A/);
	assert.match(text, /CD/);
});

test('parseCMap：码长取自 CMap，bfrange 数组形式也支持', () => {
	const c = parseCMap('beginbfrange\n<0005> <0006> [<4E00> <4E8C>]\nendbfrange');
	assert.equal(c.len, 2);
	assert.equal(c.map.get('\x00\x05'), '一');
	assert.equal(c.map.get('\x00\x06'), '二');
});

test('扫描件 / 无文字层：报 pdf-scan；加密：报 pdf-encrypted；hint 都有下一步', () => {
	assert.throws(() => pdfToText(pdf(obj(4, '/Subtype /Image', 'xxxx'))), (e) => e.userHint === 'pdf-scan');
	assert.throws(() => pdfToText(Buffer.from('%PDF-1.7\ntrailer << /Encrypt 9 0 R >>\n%%EOF')), (e) => e.userHint === 'pdf-encrypted');
	assert.match(hintFor('pdf-scan'), /截图|识别/);
	assert.match(hintFor('pdf-encrypted'), /密码|保护/);
});

test('无 CMap 的 CID 十六进制串不输出乱码，而是报 pdf-scan', () => {
	assert.throws(() => pdfToText(pdf(obj(4, '', 'BT <0123456789abcdef0123456789abcdef> Tj ET'))), (e) => e.userHint === 'pdf-scan');
});

test('bytesToText 走 PDF 分支，可直接交给导入切题', () => {
	const content = 'BT (1. Pick one) Tj T* (A. yes) Tj T* (B. no) Tj T* (Answer: A) Tj ET';
	const r = bytesToText(pdf(obj(4, '', content)), 'a.pdf');
	assert.equal(r.kind, 'pdf');
	assert.match(r.text, /1\. Pick one\nA\. yes\nB\. no\nAnswer: A/);
});
