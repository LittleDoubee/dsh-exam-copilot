// 桌面来源：窗口挑选、标题稳定化、rel 往返。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickWindowForBox, stableTitle, makeDesktopSpec, resolveDesktopRegion, makeWindowSpec, findWindowByTitle, relocateWindow } from '../lib/core/desktop-source.js';

const W = (title, x, y, w, h) => ({ title, rect: { x, y, w, h } });

test('pickWindowForBox：取能完整包住框的最小窗口', () => {
	const box = { x: 300, y: 200, w: 400, h: 300 };
	const wins = [W('全屏浏览器', 0, 0, 1920, 1080), W('考试软件', 100, 100, 900, 700), W('记事本', 1200, 100, 500, 400)];
	assert.equal(pickWindowForBox(box, wins).title, '考试软件');
});

test('pickWindowForBox：框跨出所有窗口 / 空框 / 无窗口 → null', () => {
	assert.equal(pickWindowForBox({ x: 0, y: 0, w: 5000, h: 5000 }, [W('a', 0, 0, 100, 100)]), null);
	assert.equal(pickWindowForBox({ x: 0, y: 0, w: 0, h: 10 }, [W('a', 0, 0, 100, 100)]), null);
	assert.equal(pickWindowForBox({ x: 1, y: 1, w: 10, h: 10 }, []), null);
});

test('stableTitle：取最后一段应用名；无分隔符保持原样', () => {
	assert.equal(stableTitle('题库.docx - Word'), 'Word');
	assert.equal(stableTitle('考试系统'), '考试系统');
});

test('rel 往返：窗口移动并缩放后，区域仍落在同一相对位置', () => {
	const box = { x: 300, y: 200, w: 400, h: 300 };
	const win = W('考试软件', 100, 100, 900, 700);
	const spec = makeDesktopSpec(box, win);
	assert.deepEqual(resolveDesktopRegion(spec, win.rect), [300, 200, 400, 300]);
	// 窗口平移 (+50,+20)、整体放大 1.5 倍
	assert.deepEqual(resolveDesktopRegion(spec, { x: 150, y: 120, w: 1350, h: 1050 }), [150 + Math.round((200 / 900) * 1350), 120 + Math.round((100 / 700) * 1050), 600, 450]);
	assert.equal(resolveDesktopRegion(spec, { x: 0, y: 0, w: 0, h: 0 }), null);
});

test('makeWindowSpec：整窗 rel 为 0,0,1,1，标题稳定化，且读取区域等于窗口客户区', () => {
	const win = W('题库.docx - Word', 100, 100, 900, 700);
	const spec = makeWindowSpec(win);
	assert.deepEqual(spec.rel, { rx: 0, ry: 0, rw: 1, rh: 1 });
	assert.equal(spec.windowTitle, 'Word');
	assert.equal(spec.fullTitle, '题库.docx - Word');
	assert.equal(spec.whole, true);
	assert.deepEqual(resolveDesktopRegion(spec, win.rect), [100, 100, 900, 700]);
	// 窗口移动并放大后，整窗区域仍等于新的客户区
	assert.deepEqual(resolveDesktopRegion(spec, { x: 0, y: 0, w: 1920, h: 1080 }), [0, 0, 1920, 1080]);
});

test('makeWindowSpec：没有标题或窗口大小异常 → null', () => {
	assert.equal(makeWindowSpec(null), null);
	assert.equal(makeWindowSpec(W('', 0, 0, 100, 100)), null);
	assert.equal(makeWindowSpec(W('x', 0, 0, 0, 100)), null);
});

test('findWindowByTitle：精确优先，其次包含；空标题 / 找不到 → null', () => {
	const wins = [W('Word', 0, 0, 10, 10), W('文档1 - Word', 0, 0, 10, 10), W('记事本', 0, 0, 10, 10)];
	assert.equal(findWindowByTitle('Word', wins).title, 'Word', '精确匹配优先于包含');
	assert.equal(findWindowByTitle('文档1', wins).title, '文档1 - Word');
	assert.equal(findWindowByTitle('', wins), null);
	assert.equal(findWindowByTitle('不存在', wins), null);
	assert.equal(findWindowByTitle('x', null), null);
});

test('relocateWindow：精确 fullTitle 命中优先（P6 变异目标）', () => {
	const wins = [W('题库.docx - Word', 10, 10, 800, 600), W('记事本', 0, 0, 100, 100)];
	const spec = { windowTitle: 'Word', fullTitle: '题库.docx - Word' };
	assert.equal(relocateWindow(spec, wins).title, '题库.docx - Word');
});

test('relocateWindow：标题漂移（如多了"*"号）时精确匹配落空，按稳定前缀重试命中（P6 变异目标）', () => {
	// 原来保存的 fullTitle 是没有星号的版本；窗口标题后来变成带星号（未保存修改）
	const wins = [W('题库.docx * - Word', 10, 10, 800, 600)];
	const spec = { windowTitle: 'Word', fullTitle: '题库.docx - Word' };
	assert.equal(relocateWindow(spec, wins).title, '题库.docx * - Word', '精确匹配落空时应退回稳定前缀匹配，而不是直接判定窗口已关闭');
});

test('relocateWindow：窗口真的不在列表里 → null（不臆造匹配）', () => {
	const wins = [W('记事本', 0, 0, 100, 100)];
	const spec = { windowTitle: 'Word', fullTitle: '题库.docx - Word' };
	assert.equal(relocateWindow(spec, wins), null);
});
