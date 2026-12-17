// 桌面来源：窗口挑选、标题稳定化、rel 往返。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickWindowForBox, stableTitle, makeDesktopSpec, resolveDesktopRegion } from '../lib/core/desktop-source.js';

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
