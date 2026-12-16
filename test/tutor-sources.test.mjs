// 练习辅助读题来源：容器过滤、选择器生成、来源存储与 URL 匹配。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { filterByContainer, buildSelectors, isUnstableClass, fingerprintMatches, urlKey, TutorSourceStore } from '../lib/core/tutor-sources.js';
import { buildQuestions } from '../lib/core/web-extract.js';

const ctrl = (name, letter, x, y) => ({ name, letter, label: letter + '. 选项' + letter, visible: true, rect: { x, y, w: 16, h: 16 } });
const group = (name, x, y) => ({ key: name, name, type: 'radio', controls: ['A', 'B', 'C', 'D'].map((l, i) => ctrl(name, l, x, y + i * 30)) });

test('filterByContainer 只保留容器内的控件组（容器外的干扰组被剔除）', () => {
	const raw = { scrollY: 0, controlGroups: [group('q1', 100, 200), group('side', 900, 200)], textGroups: [], nextButtonCandidates: [] };
	const out = filterByContainer(raw, { x: 50, y: 150, w: 600, h: 400 });
	assert.deepEqual(out.controlGroups.map((g) => g.name), ['q1']);
	// 变异对照：不过滤时两组都在，证明断言区分得出
	assert.equal(raw.controlGroups.length, 2);
});

test('filterByContainer 按文档坐标比较：滚动后视口外的题仍算容器内', () => {
	// 容器视口 y=-1000（已滚过顶部），高 3000；题在视口 y=500。scrollY=1200
	const raw = { scrollY: 1200, controlGroups: [group('q9', 100, 500)], textGroups: [], nextButtonCandidates: [] };
	const out = filterByContainer(raw, { x: 50, y: -1000, w: 600, h: 3000 });
	assert.equal(out.controlGroups.length, 1);
});

test('filterByContainer 剔除容器外正文组，rect 为 null 的组不入选', () => {
	const raw = {
		scrollY: 0,
		controlGroups: [{ name: 'hidden', controls: [{ letter: 'A', rect: null }, { letter: 'B', rect: null }] }],
		textGroups: [{ visible: true, rect: { x: 100, y: 160, w: 300, h: 20 }, items: [] }, { visible: true, rect: { x: 900, y: 160, w: 300, h: 20 }, items: [] }],
		nextButtonCandidates: [],
	};
	const out = filterByContainer(raw, { x: 50, y: 150, w: 600, h: 400 });
	assert.equal(out.controlGroups.length, 0);
	assert.equal(out.textGroups.length, 1);
});

test('过滤结果可直接交给 buildQuestions（不破坏结构）', () => {
	const raw = { scrollY: 0, controlGroups: [group('q1', 100, 200), group('side', 900, 200)], textGroups: [], nextButtonCandidates: [] };
	const all = buildQuestions(raw, []);
	const inBox = buildQuestions(filterByContainer(raw, { x: 50, y: 150, w: 600, h: 400 }), []);
	assert.ok(inBox.total < all.total, `容器内候选组应少于整页：${inBox.total} vs ${all.total}`);
});

test('选择器：稳定 id 优先，哈希 class 被排除', () => {
	assert.deepEqual(buildSelectors([{ tag: 'DIV', id: 'paper', classes: ['css-1a2b3c'] }]), ['#paper']);
	assert.deepEqual(buildSelectors([{ tag: 'div', id: '', classes: ['question-card', 'sc-AbCd1e'] }]), ['div.question-card']);
	assert.deepEqual(buildSelectors([{ tag: 'div', classes: ['x9f8e7d6'] }, { tag: 'main', id: 'app' }]), ['#app div']);
	assert.equal(isUnstableClass('question-card'), false);
	assert.equal(isUnstableClass('css-1a2b3c'), true);
});

test('fingerprint 识破选择器命中错节点', () => {
	const fp = { tag: 'div', classes: ['question-card'] };
	assert.equal(fingerprintMatches(fp, { tag: 'div', classes: ['question-card', 'active'] }), true);
	assert.equal(fingerprintMatches(fp, { tag: 'div', classes: ['footer'] }), false);
	assert.equal(fingerprintMatches(fp, { tag: 'section', classes: ['question-card'] }), false);
});

test('来源存储：落盘、重载、按 URL 取最具体的路径', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshec-tsrc-'));
	try {
		const file = path.join(dir, 'sources.json');
		const s = new TutorSourceStore(file);
		s.upsert({ kind: 'web', name: '全站', web: { origin: 'https://a.com', pathPattern: '/*', container: { selectors: ['#x'] } } });
		const exam = s.upsert({ kind: 'web', name: '考试', web: { ...urlKey('https://a.com/exam/123'), container: { selectors: ['#paper'] } } });
		const again = new TutorSourceStore(file);
		assert.equal(again.list().length, 2);
		assert.equal(again.matchUrl('https://a.com/exam/456?p=2').id, exam.id);
		assert.equal(again.matchUrl('https://a.com/home').name, '全站');
		assert.equal(again.matchUrl('https://b.com/exam/1'), null);
		assert.equal(again.remove(exam.id), true);
		assert.equal(new TutorSourceStore(file).list().length, 1);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('screenBoxToViewport 是 toScreenPoint 的逆运算（含 dpr 与哨兵 origin）', async () => {
	const { screenBoxToViewport } = await import('../lib/core/tutor-sources.js');
	const { toScreenPoint, saneOrigin } = await import('../lib/core/web-extract.js');
	const raw = { dpr: 1.5, origin: { x: 100, y: 80 } };
	const vp = { x: 200, y: 300, w: 400, h: 200 };
	const c = toScreenPoint(vp, raw); // 屏幕中心点
	const box = { x: (100 + 200) * 1.5, y: (80 + 300) * 1.5, w: 400 * 1.5, h: 200 * 1.5 };
	const back = screenBoxToViewport(box, raw, saneOrigin);
	assert.deepEqual([back.x, back.y, back.w, back.h], [200, 300, 400, 200]);
	assert.equal(Math.round((raw.origin.x + back.point.x) * 1.5), c.sx);
	assert.equal(Math.round((raw.origin.y + back.point.y) * 1.5), c.sy);
	// 哨兵 origin 视为 0，不把框算到页面外
	const s = screenBoxToViewport({ x: 300, y: 300, w: 60, h: 60 }, { dpr: 1, origin: { x: -21333, y: -21333 } }, saneOrigin);
	assert.equal(s.x, 300);
});

test('来源文件损坏按空库处理', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshec-tsrc-'));
	try {
		const file = path.join(dir, 'sources.json');
		fs.writeFileSync(file, '{坏');
		assert.deepEqual(new TutorSourceStore(file).list(), []);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
