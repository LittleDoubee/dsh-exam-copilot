// 按来源读题的整条链路：框选 → 预览 → 确认 → 自动命中读题。浏览器用假实现（deps.tutorCdp），不连真机。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTutorSourceHandlers } from '../lib/handlers/tutor-sources.js';
import { createTutorHandlers } from '../lib/handlers/tutor.js';
import { TutorSourceStore } from '../lib/core/tutor-sources.js';

const ok = (value) => ({ ok: true, value });
const fail = (code, message) => ({ ok: false, error: { code, message } });

const ctrl = (name, letter, x, y) => ({ name, letter, label: letter + '. 选项' + letter + name, visible: true, rect: { x, y, w: 16, h: 16 } });
const group = (name, x, y) => ({ key: name, name, type: 'radio', controls: ['A', 'B', 'C', 'D'].map((l, i) => ctrl(name, l, x, y + i * 30)) });
// 与 collectPage 的正文组同构：stem 为题干，items 为带字母头的选项行
const text = (stem, x, y) => ({
	visible: true, stem, rect: { x, y, w: 400, h: 20 },
	items: ['A', 'B', 'C', 'D'].map((l, i) => ({ text: l + '. ' + stem.slice(3) + '选项' + l, visible: true, rect: { x: x + 24, y: y + 30 + i * 30, w: 300, h: 16 } })),
});

function page(url = 'https://exam.test/paper/1') {
	return {
		url, dpr: 1, origin: { x: 0, y: 0 }, scrollY: 0,
		controlGroups: [group('q1', 100, 220), group('q2', 100, 420), group('ad', 900, 220)],
		textGroups: [text('1. 第一题题干', 100, 190), text('2. 第二题题干', 100, 390), text('3. 广告', 900, 190)],
		headings: [], progressTexts: [], nextButtonCandidates: [],
	};
}

/** 假浏览器：按注入的函数名分派，记下每次注入的表达式。 */
function fakeCdp(state) {
	return {
		find: async () => (state.browser ? { tab: { webSocketDebuggerUrl: 'ws://fake', url: state.raw.url } } : null),
		evaluate: async (_ws, expr) => {
			state.exprs.push(expr);
			if (expr.includes('function collectPage(')) return JSON.stringify(state.raw);
			if (expr.includes('function locateContainer(')) return JSON.stringify(state.found ? { found: true, via: 'x', rect: { x: 50, y: 150, w: 600, h: 500 }, chain: [state.node], controls: 8, scrollY: 0 } : { found: false });
			return '';
		},
	};
}

function setup() {
	const state = { browser: true, found: true, raw: page(), node: { tag: 'div', id: 'paper', classes: ['question-card'] }, exprs: [] };
	const deps = {
		ok, fail,
		tutorSources: new TutorSourceStore(''),
		tutorBankStore: { list: () => [], loadItems: () => [], getMeta: () => null },
		tutorMistakes: { add() {}, list: () => [], remove: () => false },
		tutorCdp: fakeCdp(state),
		engineClient: async () => ({ pickZones: async () => ({ ok: true, box: { x: 60, y: 160, w: 580, h: 480 } }) }),
	};
	const h = { ...createTutorHandlers(deps), ...createTutorSourceHandlers(deps) };
	return { state, deps, h };
}

test('框选 → 预览只含容器内的题，确认前不保存', async () => {
	const { deps, h } = setup();
	const r = await h['tutor.sources.pick']({});
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(r.value.total, 2, '容器外的 ad 组不应计入');
	assert.match(r.value.first.stem, /第一题/);
	assert.deepEqual(r.value.draft.web.container.selectors[0], '#paper');
	assert.equal(deps.tutorSources.list().length, 0, '确认前不落库');
});

test('确认后 tutor.read 按网址自动命中来源，一次返回多题并用保存的选择器定位', async () => {
	const { state, deps, h } = setup();
	const p = await h['tutor.sources.pick']({});
	const c = await h['tutor.sources.confirm']({ draftId: p.value.draftId });
	assert.equal(c.ok, true);
	state.exprs.length = 0;
	state.raw = page('https://exam.test/paper/99');
	const r = await h['tutor.read']({});
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(r.value.sourceId, c.value.id);
	assert.equal(r.value.questions.length, 2);
	assert.match(r.value.question.stem, /第一题/);
	assert.ok(state.exprs.some((e) => e.includes('function locateContainer(') && e.includes('#paper')), '应把保存的选择器传给页面');
	assert.equal(deps.tutorSources.get(c.value.id).hits, 1);
});

test('容器节点变了（fingerprint 不符）报 CONTAINER_LOST，不静默读错', async () => {
	const { state, h } = setup();
	const p = await h['tutor.sources.pick']({});
	await h['tutor.sources.confirm']({ draftId: p.value.draftId });
	state.node = { tag: 'div', id: 'paper', classes: ['footer'] };
	const r = await h['tutor.read']({});
	assert.equal(r.ok, false);
	assert.equal(r.error.code, 'CONTAINER_LOST');
});

test('其他站点没有来源时回退旧逻辑（不报来源错误）', async () => {
	const { state, h } = setup();
	const p = await h['tutor.sources.pick']({});
	await h['tutor.sources.confirm']({ draftId: p.value.draftId });
	state.raw = page('https://other.test/x');
	const r = await h['tutor.read']({});
	assert.equal(r.ok, false);
	assert.equal(r.error.code, 'NO_PROFILE', '应走旧的桌面逻辑');
});

test('框选时没有答题浏览器：明确提示，且说明桌面软件暂不支持', async () => {
	const { state, h } = setup();
	state.browser = false;
	const r = await h['tutor.sources.pick']({});
	assert.equal(r.error.code, 'NO_BROWSER');
	assert.match(r.error.message, /桌面软件暂不支持/);
});

test('框选前连不上浏览器：由插件启动答题浏览器，并提示在新窗口打开题目页', async () => {
	const { state, h, deps } = setup();
	state.browser = false;
	let ensured = 0;
	deps.browserLauncher = { port: null, ensure: async () => { ensured++; return { ok: true, port: 9222 }; } };
	const r = await h['tutor.sources.pick']({});
	assert.equal(ensured, 1);
	assert.equal(r.error.code, 'NO_BROWSER');
	assert.match(r.error.message, /已打开答题浏览器/);
});

test('框选范围里没有控件：给出框整张答题卡的提示', async () => {
	const { state, h } = setup();
	state.found = false;
	const r = await h['tutor.sources.pick']({});
	assert.equal(r.error.code, 'CONTAINER_LOST');
	assert.match(r.error.message, /整张答题卡/);
});

test('真实访问层用插件浏览器的端口（cdpCandidates），而非默认候选', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(new URL('../lib/handlers/tutor-sources.js', import.meta.url), 'utf8');
	assert.match(src, /findCdpTab\(await cdpCandidates\(deps\.browserLauncher\)\)/);
});
