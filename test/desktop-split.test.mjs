// 桌面 / 图像来源的多题切分（纯函数）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitDesktopRows, classifyLine } from '../lib/core/desktop-split.js';

let y = 0;
const row = (text, x = 40, h = 20) => { const r = { text, x, y, w: 300, h }; y += h + 8; return r; };
const reset = () => { y = 0; };

test('classifyLine：题号 / 选项 / 普通行 / 噪声', () => {
	assert.equal(classifyLine('1. 下列正确的是').kind, 'no');
	assert.equal(classifyLine('（3）下列说法').kind, 'no');
	assert.equal(classifyLine('第4题 题干').kind, 'no');
	assert.equal(classifyLine('A. 甲').kind, 'opt');
	assert.equal(classifyLine('B 乙').kind, 'opt');
	assert.equal(classifyLine('Apple 是水果').kind, 'text', '单词开头的 A 不是选项');
	assert.equal(classifyLine('2024年1月').kind, 'text', '无分隔符的数字不是题号');
	assert.equal(classifyLine('下一题').kind, 'noise');
});

test('一屏两道题：按题号切开，选项各归各题', () => {
	reset();
	const q = splitDesktopRows([
		row('1. 第一题题干'), row('A. 甲'), row('B. 乙'), row('C. 丙'),
		row('2. 第二题题干'), row('A. 丁'), row('B. 戊'),
	]);
	assert.equal(q.length, 2);
	assert.equal(q[0].stem, '第一题题干');
	assert.deepEqual(q[0].options.map((o) => o.letter), ['A', 'B', 'C']);
	assert.equal(q[1].options.length, 2);
	assert.equal(q[1].options[1].text, '戊');
});

test('题干多行：续行并入题干，选项多行：缩进续行并入选项', () => {
	reset();
	const q = splitDesktopRows([
		row('1. 题干第一行'), row('题干第二行'), row('A. 选项很长'), row('续行文字', 60), row('B. 乙'),
	]);
	assert.equal(q.length, 1);
	assert.equal(q[0].stem, '题干第一行 题干第二行');
	assert.equal(q[0].options[0].text, '选项很长 续行文字');
});

test('RapidOCR 形态：字母独立成行，与右侧文字合并成选项', () => {
	reset();
	const a = { text: '1. 题干', x: 40, y: 0, w: 200, h: 20 };
	const rows = [
		a,
		{ text: 'A', x: 40, y: 40, w: 14, h: 20 }, { text: '甲甲', x: 120, y: 42, w: 80, h: 20 },
		{ text: 'B', x: 40, y: 80, w: 14, h: 20 }, { text: '乙乙', x: 120, y: 82, w: 80, h: 20 },
	];
	const q = splitDesktopRows(rows);
	assert.equal(q.length, 1);
	assert.deepEqual(q[0].options.map((o) => `${o.letter}:${o.text}`), ['A:甲甲', 'B:乙乙']);
});

test('没有题号：字母回到 A 作为换题信号', () => {
	reset();
	const q = splitDesktopRows([
		row('第一题题干'), row('A. 甲'), row('B. 乙'),
		row('第二题题干'), row('A. 丙'), row('B. 丁'),
	]);
	assert.equal(q.length, 2);
	assert.equal(q[1].stem, '第二题题干');
});

test('没有题号也没有选项的整段文字不算题；倒计时与翻页按钮不进题', () => {
	reset();
	assert.equal(splitDesktopRows([row('随便一段没有题号的文字')]).length, 0);
	reset();
	const q = splitDesktopRows([row('倒计时 44:58'), row('1. 题干'), row('A. 甲'), row('B. 乙'), row('下一题')]);
	assert.equal(q.length, 1);
	assert.equal(q[0].stem, '题干');
});

test('题型词被提取到 qtype，不留在题干里', () => {
	reset();
	const q = splitDesktopRows([row('1. 【单选题】下列正确的是'), row('A. 甲'), row('B. 乙')]);
	assert.equal(q[0].qtype, '单选题');
	assert.equal(q[0].stem, '下列正确的是');
});

test('乱序输入按阅读顺序处理', () => {
	reset();
	const rows = [row('1. 题干'), row('A. 甲'), row('B. 乙')].reverse();
	const q = splitDesktopRows(rows);
	assert.equal(q.length, 1);
	assert.equal(q[0].options.length, 2);
});

test('窗口外壳词（菜单栏/工具栏）判为噪声，不混入题干或选项（P6 变异目标）', () => {
	assert.equal(classifyLine('文件').kind, 'noise');
	assert.equal(classifyLine('编辑').kind, 'noise');
	assert.equal(classifyLine('视图').kind, 'noise');
	assert.equal(classifyLine('最小化').kind, 'noise');
	// 普通题干/选项文字不会被误伤（即便含有形近但非整行相同的词）
	assert.equal(classifyLine('文件管理系统的作用是什么？').kind, 'text', '整行不等于外壳词时不应误判');
});

test('整窗读取混入菜单栏/标题栏文字时，仍能正确切出题（P6 变异目标）', () => {
	reset();
	const q = splitDesktopRows([
		row('文件'), row('编辑'), row('视图'), row('工具'),
		row('1. 第一题题干'), row('A. 甲'), row('B. 乙'), row('C. 丙'),
		row('最小化'), row('还原'),
	]);
	assert.equal(q.length, 1, '菜单栏/窗口按钮文字不应被切成独立的题或混入题干');
	assert.equal(q[0].stem, '第一题题干');
	assert.deepEqual(q[0].options.map((o) => o.letter), ['A', 'B', 'C']);
});
