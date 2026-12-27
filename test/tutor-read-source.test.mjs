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
	const state = { browser: true, found: true, raw: page(), node: { tag: 'div', id: 'paper', classes: ['question-card'] }, exprs: [], ocrRows: [] };
	const deps = {
		ok, fail,
		tutorSources: new TutorSourceStore(''),
		tutorBankStore: { list: () => [], loadItems: () => [], getMeta: () => null },
		tutorMistakes: { add() {}, list: () => [], remove: () => false },
		tutorCdp: fakeCdp(state),
		engineClient: async () => ({
			pickZones: async () => ({ ok: true, box: { x: 60, y: 160, w: 580, h: 480 } }),
			// OCR 兜底：默认空（结构化失败场景下 state.ocrRows 由各测试自行设置来模拟"OCR 读到了/没读到"）
			ocr: async ({ region }) => { state.ocrRegions = state.ocrRegions || []; state.ocrRegions.push(region); return { ok: true, rows: state.ocrRows }; },
			shotDataUrl: async () => ({ dataUrl: '' }), // 没有真实截图：视觉兜底也走不通，模拟"没配视觉模型/截不到图"
		}),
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

test('确认时模板记下 signature/optionCount；结构变了读题报 TEMPLATE_STALE', async () => {
	const { state, deps, h } = setup();
	const p = await h['tutor.sources.pick']({});
	const c = await h['tutor.sources.confirm']({ draftId: p.value.draftId });
	assert.equal(c.ok, true);
	assert.ok(Array.isArray(c.value.template.signature) && c.value.template.signature.length > 0);
	assert.equal(c.value.template.optionCount, 4);
	assert.equal('sig' in c.value, false, '草稿内部字段不落盘');
	deps.tutorSources.upsert({ id: c.value.id, template: { ...c.value.template, signature: ['single:7'] } });
	const r = await h['tutor.read']({});
	assert.equal(r.ok, false);
	assert.equal(r.error.code, 'TEMPLATE_STALE');
	void state;
});

test('部分题目结构不符：照常返回，tutor.read 透传 stale=partial', async () => {
	const { state, deps, h } = setup();
	const p = await h['tutor.sources.pick']({});
	const c = await h['tutor.sources.confirm']({ draftId: p.value.draftId });
	const real = c.value.template.signature;
	deps.tutorSources.upsert({ id: c.value.id, template: { ...c.value.template, signature: [...real, 'judge:2'] } });
	const ok1 = await h['tutor.read']({});
	assert.equal(ok1.ok, true, JSON.stringify(ok1));
	assert.equal(ok1.value.stale, null);
	// 第二题改成 2 个选项：一题符合模板、一题不符 → partial
	deps.tutorSources.upsert({ id: c.value.id, template: { ...c.value.template, signature: real } });
	const g2 = state.raw.controlGroups[1];
	g2.controls = g2.controls.slice(0, 2);
	state.raw.textGroups[1].items = state.raw.textGroups[1].items.slice(0, 2);
	const r = await h['tutor.read']({});
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(r.value.stale, 'partial');
});

test('旧模板没有 signature：首次读成功后补上', async () => {
	const { deps, h } = setup();
	const p = await h['tutor.sources.pick']({});
	const c = await h['tutor.sources.confirm']({ draftId: p.value.draftId });
	deps.tutorSources.upsert({ id: c.value.id, template: { version: 1, confirmedAt: Date.now() } });
	const r = await h['tutor.read']({});
	assert.equal(r.ok, true, JSON.stringify(r));
	const saved = deps.tutorSources.get(c.value.id);
	assert.ok(Array.isArray(saved.template.signature) && saved.template.signature.length > 0);
	assert.equal(saved.template.optionCount, 4);
});

test('自动找答题区域：不框选、注入 auto 定位，预览含容器内的题且确认后可读', async () => {
	const { state, deps, h } = setup();
	let picked = 0;
	deps.engineClient = async () => ({ pickZones: async () => { picked++; return { ok: false }; } });
	const p = await h['tutor.sources.auto']({});
	assert.equal(p.ok, true, JSON.stringify(p));
	assert.equal(picked, 0, '自动找不弹框选');
	assert.equal(p.value.total, 2);
	assert.ok(state.exprs.some((e) => e.includes('"auto":true')));
	assert.ok(['paged', 'scroll'].includes(p.value.draft.layout));
	const c = await h['tutor.sources.confirm']({ draftId: p.value.draftId });
	assert.equal(c.ok, true);
	const r = await h['tutor.read']({});
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(r.value.questions.length, 2);
});

test('自动找不到控件：提示改用框选', async () => {
	const { state, h } = setup();
	state.found = false;
	const r = await h['tutor.sources.auto']({});
	assert.equal(r.error.code, 'CONTAINER_LOST');
	assert.match(r.error.message, /框选答题区域/);
});

test('文件来源：txt 字节一次读出全部题，不下发答案，layout=file', async () => {
	const { h } = setup();
	const txt = '1. 第一题\nA. 甲\nB. 乙\n答案：A\n\n2. 第二题\nA. 丙\nB. 丁\nC. 戊\n答案：C\n';
	const r = await h['tutor.read']({ fileBytes: Buffer.from(txt, 'utf8').toString('base64'), fileName: 'a.txt' });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(r.value.layout, 'file');
	assert.equal(r.value.questions.length, 2);
	assert.match(r.value.questions[0].question.stem, /第一题/);
	assert.equal(r.value.questions[1].question.options.length, 3);
	assert.equal(JSON.stringify(r.value).includes('答案'), false, '答案不下发');
	assert.equal('answer' in r.value.questions[0].question, false);
});

test('文件来源：切不出题给出可操作提示', async () => {
	const { h } = setup();
	const r = await h['tutor.read']({ fileBytes: Buffer.from('随便一段没有题号的文字', 'utf8').toString('base64'), fileName: 'a.txt' });
	assert.equal(r.ok, false);
	assert.ok(['READ_FAILED', 'EMPTY', 'PARSE_FAILED'].includes(r.error.code), r.error.code);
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

test('框选范围里没有控件：结构化与 OCR 都读不到时，提示两者都试过了', async () => {
	const { state, h } = setup();
	state.found = false;
	// state.ocrRows 默认 []：OCR 兜底也读不到，符合"页面真的没有任何可读内容"的场景
	const r = await h['tutor.sources.pick']({});
	assert.equal(r.error.code, 'CONTAINER_LOST');
	assert.match(r.error.message, /OCR/);
});

test('框选范围里没有选择题控件（纯 div + 点击的自定义选项）：自动退 OCR 读出题，存成 web-ocr 来源', async () => {
	const { state, h, deps } = setup();
	state.found = false; // 页面全程零 radio/checkbox：locateContainer 无论框哪里都 found:false
	let y = 0;
	const row = (text) => { const r = { text, x: 40, y, w: 300, h: 20 }; y += 28; return r; };
	state.ocrRows = [row('1. OCR 读到的题'), row('A. 甲'), row('B. 乙')];
	const p = await h['tutor.sources.pick']({});
	assert.equal(p.ok, true, JSON.stringify(p));
	assert.equal(p.value.draft.kind, 'web-ocr');
	assert.equal(p.value.via, 'ocr');
	assert.match(p.value.first.stem, /OCR 读到的题/);
	const c = await h['tutor.sources.confirm']({ draftId: p.value.draftId });
	assert.equal(c.ok, true);
	assert.equal(deps.tutorSources.get(c.value.id).kind, 'web-ocr');
});

test('web-ocr 来源重读：换算当前屏幕坐标后仍走 OCR，不碰结构化解析', async () => {
	const { state, h, deps } = setup();
	state.found = false;
	let y = 0;
	const row = (text) => { const r = { text, x: 40, y, w: 300, h: 20 }; y += 28; return r; };
	state.ocrRows = [row('1. 第一题'), row('A. 甲'), row('B. 乙')];
	const p = await h['tutor.sources.pick']({});
	const c = await h['tutor.sources.confirm']({ draftId: p.value.draftId });
	assert.equal(c.ok, true);
	state.exprs.length = 0;
	state.ocrRows = [row('1. 重读后的题'), row('A. 丙'), row('B. 丁')];
	const r = await h['tutor.read']({});
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(r.value.via, 'ocr');
	assert.match(r.value.question.stem, /重读后的题/);
	assert.equal(deps.tutorSources.get(c.value.id).hits, 1);
	// web-ocr 来源不需要结构化解析的结果——即便 locateContainer 被白跑了一次（自动按 URL
	// 命中来源时，kind 要等 collectPage 跑完才知道），也必须返回 OCR 的题，不能被那次
	// 必然落空的结构化尝试带偏。
});

test('已保存的 web 来源：容器还在但结构化读到 0 题（页面改成纯 div 选项），自动退 OCR', async () => {
	const { state, deps, h } = setup();
	const p = await h['tutor.sources.pick']({});
	const c = await h['tutor.sources.confirm']({ draftId: p.value.draftId });
	assert.equal(c.ok, true);
	// 容器还在（locateContainer 仍 found:true、fingerprint 仍对得上），
	// 但页面把选项换成了纯 div + 点击，结构化解析读到 0 题
	state.raw = { ...page(), controlGroups: [], textGroups: [] };
	let y = 0;
	const row = (text) => { const r = { text, x: 40, y, w: 300, h: 20 }; y += 28; return r; };
	state.ocrRows = [row('1. OCR 兜底读到的题'), row('A. 甲'), row('B. 乙')];
	const r = await h['tutor.read']({});
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(r.value.via, 'ocr');
	assert.match(r.value.question.stem, /OCR 兜底读到的题/);
});

test('已保存的 web 来源：结构化 0 题且 OCR 也没读到，报 TEMPLATE_STALE 并说明两者都试过', async () => {
	const { state, h } = setup();
	const p = await h['tutor.sources.pick']({});
	const c = await h['tutor.sources.confirm']({ draftId: p.value.draftId });
	assert.equal(c.ok, true);
	state.raw = { ...page(), controlGroups: [], textGroups: [] };
	// state.ocrRows 默认 []
	const r = await h['tutor.read']({});
	assert.equal(r.ok, false);
	assert.equal(r.error.code, 'TEMPLATE_STALE');
	assert.match(r.error.message, /OCR/);
});

test('真实访问层用插件浏览器的端口（cdpCandidates），而非默认候选', async () => {
	const fs = await import('node:fs');
	const src = fs.readFileSync(new URL('../lib/handlers/tutor-sources.js', import.meta.url), 'utf8');
	assert.match(src, /findCdpTab\(await cdpCandidates\(deps\.browserLauncher\)\)/);
});
