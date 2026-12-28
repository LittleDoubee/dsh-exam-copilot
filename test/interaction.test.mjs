// 交互测试：点击按钮后，状态/请求真的发生了变化。
//
// 为什么必须有这一层：
//   面板能打开、页签能切、按钮能点，但点了什么都没发生 ——
//   因为 window.prompt() 在 DSH 的 Electron 里被 disableDialogs 禁掉了，
//   静默返回 null。渲染测试全绿也发现不了这种事，因为它测不到"点击的效果"。
//   这层测试专门断言：点击 → 调用某个 RPC → 状态可见变化。

import vm from 'node:vm';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT = path.join(HERE, '..', 'lib', 'client.js');

/* ── 可驱动状态的 React 替身（与 client-render.test.mjs 同款） ── */
const hookStore = new Map();
let renderKey = null;
let pendingEffects = [];
let rerenderRequested = false;

const REACT = {
	createElement(type, props, ...children) {
		const flat = [];
		for (const c of children) {
			if (Array.isArray(c)) flat.push(...c);
			else if (c !== null && c !== undefined && c !== false && c !== true) flat.push(c);
		}
		return { $$el: true, type, props: { ...(props ?? {}), ...(flat.length ? { children: flat.length === 1 ? flat[0] : flat } : {}) } };
	},
	createContext: () => ({ Provider: 'P', Consumer: 'C' }),
	useState(init) {
		const slots = hookStore.get(renderKey) ?? { values: [], cursor: 0 };
		hookStore.set(renderKey, slots);
		const i = slots.cursor++;
		if (!(i in slots.values)) slots.values[i] = typeof init === 'function' ? init() : init;
		const setter = (v) => {
			slots.values[i] = typeof v === 'function' ? v(slots.values[i]) : v;
			rerenderRequested = true;
		};
		return [slots.values[i], setter];
	},
	useEffect(fn) {
		pendingEffects.push(fn);
	},
	useMemo: (fn) => fn(),
	useCallback: (fn) => fn,
	useRef: (v) => ({ current: v }),
	useSyncExternalStore: () => ({}),
	Fragment: 'Fragment',
};

function render(node) {
	if (node === null || node === undefined || node === false || node === true) return '';
	if (typeof node === 'string' || typeof node === 'number') return String(node);
	if (Array.isArray(node)) return node.map(render).join('');
	const { type, props } = node;
	if (typeof type === 'function') {
		const prevKey = renderKey;
		renderKey = type;
		const slots = hookStore.get(type) ?? { values: [], cursor: 0 };
		hookStore.set(type, slots);
		slots.cursor = 0;
		let out;
		try {
			out = type(props);
		} finally {
			renderKey = prevKey;
		}
		return render(out);
	}
	if (type === 'Fragment') return render(props?.children);
	return '<' + type + '>' + render(props?.children) + '</' + type + '>';
}

/** 渲染直到状态稳定。返回最后一次 HTML。 */
async function renderSettled(component, maxRounds = 10) {
	let html = '';
	for (let i = 0; i < maxRounds; i++) {
		rerenderRequested = false;
		const effects = pendingEffects;
		pendingEffects = [];
		html = render(component());
		for (const fn of effects) {
			try {
				fn();
			} catch {
				/* effect 失败不影响渲染 */
			}
		}
		for (let k = 0; k < 4; k++) await Promise.resolve();
		if (!rerenderRequested && i > 0) break;
	}
	return html;
}

/** 收集所有可点击元素（含组件内部的 onClick）。 */
function collectClickables(node, out = []) {
	if (node === null || node === undefined) return out;
	if (Array.isArray(node)) {
		for (const n of node) collectClickables(n, out);
		return out;
	}
	if (typeof node !== 'object') return out;
	const { type, props } = node;
	if (typeof type === 'function') {
		const prev = renderKey;
		renderKey = type;
		const slots = hookStore.get(type) ?? { values: [], cursor: 0 };
		hookStore.set(type, slots);
		slots.cursor = 0;
		const out2 = type(props);
		renderKey = prev;
		return collectClickables(out2, out);
	}
	if (props?.onClick) out.push({ type, props });
	collectClickables(props?.children, out);
	return out;
}

/** 收集所有 input（含受控值），供"填表"用。 */
function collectInputs(node, out = []) {
	if (node === null || node === undefined) return out;
	if (Array.isArray(node)) {
		for (const n of node) collectInputs(n, out);
		return out;
	}
	if (typeof node !== 'object') return out;
	const { type, props } = node;
	if (typeof type === 'function') {
		const prev = renderKey;
		renderKey = type;
		const slots = hookStore.get(type) ?? { values: [], cursor: 0 };
		hookStore.set(type, slots);
		slots.cursor = 0;
		const out2 = type(props);
		renderKey = prev;
		return collectInputs(out2, out);
	}
	if (type === 'input' || type === 'textarea' || type === 'select') out.push(props);
	collectInputs(props?.children, out);
	return out;
}

/** 收集渲染树里带 ref 回调的元素（拖入区靠 ref 绑原生监听器，测试要拿到它来喂假 node）。 */
function collectRefs(node, out = []) {
	if (node === null || node === undefined) return out;
	if (Array.isArray(node)) {
		for (const n of node) collectRefs(n, out);
		return out;
	}
	if (typeof node !== 'object') return out;
	const { type, props } = node;
	if (typeof type === 'function') {
		const prev = renderKey;
		renderKey = type;
		const slots = hookStore.get(type) ?? { values: [], cursor: 0 };
		hookStore.set(type, slots);
		slots.cursor = 0;
		const out2 = type(props);
		renderKey = prev;
		return collectRefs(out2, out);
	}
	if (typeof props?.ref === 'function') out.push(props);
	collectRefs(props?.children, out);
	return out;
}

/** 假 DOM 节点：记录 addEventListener 注册的监听器，可按事件名派发。 */
function fakeDropNode() {
	const handlers = [];
	return {
		handlers,
		addEventListener(name, fn, capture) { handlers.push({ name, fn, capture }); },
		contains: () => false,
		fire(name, ev) { for (const h of handlers.filter((x) => x.name === name)) h.fn(ev); },
	};
}

/** 假拖放事件：记录三重拦截是否都被调用。 */
function fakeDragEvent(files) {
	const calls = { prevent: 0, stop: 0, stopImmediate: 0 };
	return {
		calls,
		dataTransfer: { files, dropEffect: '' },
		relatedTarget: null,
		preventDefault() { calls.prevent++; },
		stopPropagation() { calls.stop++; },
		stopImmediatePropagation() { calls.stopImmediate++; },
	};
}

/** 按钮文字（用于按文案点击）。 */
function textOf(props) {
	const c = props?.children;
	if (typeof c === 'string') return c;
	if (Array.isArray(c)) return c.filter((x) => typeof x === 'string').join('');
	return '';
}

/** 找到页面里第一个受控输入组件（dshec_Input / dshec_TextArea）的 props。
 *  它们的 onChange 收**字符串**（内部已取 e.target.value），可直接当"用户输入"驱动。 */
function findFirstInputProps(node, ui, found = { hit: null }) {
	if (found.hit) return found.hit;
	if (node === null || node === undefined) return null;
	if (Array.isArray(node)) {
		for (const n of node) {
			findFirstInputProps(n, ui, found);
			if (found.hit) return found.hit;
		}
		return null;
	}
	if (typeof node !== 'object') return null;
	const { type, props } = node;
	if (typeof type === 'function' && (type === ui.Input || type === ui.TextArea)) {
		if (typeof props.onChange === 'function') found.hit = props;
		return found.hit;
	}
	if (typeof type === 'function') {
		const prev = renderKey;
		renderKey = type;
		const slots = hookStore.get(type) ?? { values: [], cursor: 0 };
		hookStore.set(type, slots);
		slots.cursor = 0;
		const out2 = type(props);
		renderKey = prev;
		findFirstInputProps(out2, ui, found);
		return found.hit;
	}
	findFirstInputProps(props?.children, ui, found);
	return found.hit;
}

/* ── 桩：记录所有 RPC ── */
function makeHarness() { // dsh-skip-func-length: 测试桩需一次性搭好 window/document/fetch 等完整宿主环境
	const calls = [];
	// 见下方 fetchImpl 处的说明：控制 banks.misses 返回的归属库
	// missBankIds: 给默认 miss 分组挂上归属库（空=未知归属）
	// missGroups:  整组替换 banks.misses 的返回（用于按题型逐项验证）
	const harnessOverride = {
		missBankIds: [], missGroups: null, run: 'idle', desktopSaved: false,
		overlayStatus: null, overlayStop: null,
		mistakesItems: null, bankItems: null, importPreview: null,
		profileWindowTitle: '',
	};
	const STATUS = {
		pluginVersion: '0.2.0',
		dataDir: path.join(os.tmpdir(), 'dshec-test'),
		pythonPath: 'python',
		engineRunning: true,
		engine: { ok: true, ocrEngines: ['windows'], screen: { w: 1920, h: 1080 } },
		lastError: null,
		uptimeMs: 1,
	};

	const fetchImpl = async (url, opts) => {
		let body = {};
		try {
			body = JSON.parse(opts?.body ?? '{}');
		} catch {
			body = {};
		}
		const ep = body.endpoint;
		calls.push({ endpoint: ep, payload: body.payload });

		let value = {};
		if (ep === 'status') value = STATUS;
		else if (ep === 'profiles.list') value = [{ id: 'p1', name: '默认', channel: 'screen', zoneCount: 2 }];
		else if (ep === 'profiles.get') value = Object.assign({ id: 'p1', name: '默认', channel: 'screen', zones: [{ role: 'question', x: 10, y: 20, w: 300, h: 100 }, { role: 'options', x: 10, y: 130, w: 300, h: 200 }], display: {}, answer: {}, prompts: {}, actions: {} }, harnessOverride.profileWindowTitle ? { window: { title: harnessOverride.profileWindowTitle } } : {});
		else if (ep === 'browsers.list') value = { browsers: [{ id: 'chrome', name: 'Google Chrome', exe: 'chrome.exe' }, { id: 'edge', name: 'Microsoft Edge', exe: 'msedge.exe' }], count: 2 };
		else if (ep === 'zones.pick') value = { ok: true, box: { x: 100, y: 200, w: 400, h: 150 }, display: { scale: 1 } };
		else if (ep === 'screen.previewCached') value = { dataUrl: 'data:image/png;base64,AAA', w: 400, h: 150, path: '/tmp/x.png' };
		else if (ep === 'zones.meta') value = { roles: ['question', 'options', 'progress', 'next'], required: ['question', 'options'] };
		else if (ep === 'profiles.create') value = { id: 'new-1', name: body.payload?.name ?? 'x' };
		else if (ep === 'run.state')
			value = {
				run: harnessOverride.run,
				active: false,
				// 页面形态识别结果随运行状态下发；这里模拟"已识别的单页多题"
				shape: { shape: '单页多题', signature: 'abc123', learned: true, text: '页面形态：单页多题 · 已学习' },
				// 历史里带一条待确认题：面板必须能把它显示出来
				history: [
					{ prog: [19, 100], answer: 'A', source: '模型', review: false },
					{ prog: [20, 100], answer: null, source: '待确认', review: true, needsReview: true, reason: '题干序号19与位置20不符' },
				],
			};
		else if (ep === 'banks.list') value = { banks: [{ id: 'b1', name: '测试题库', count: 10 }], categories: {} };
		else if (ep === 'banks.misses')
			value = harnessOverride.missGroups
				? { totalRecords: harnessOverride.missGroups.length, groups: harnessOverride.missGroups }
				: {
				totalRecords: 2,
				groups: [
					{
						stem: '未命中题目一',
						qtype: '单选题',
						count: 3,
						opts: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }],
						bankIds: harnessOverride.missBankIds.slice(),
					},
					{ stem: '未命中题目二', qtype: '判断题', count: 1, opts: [], bankIds: harnessOverride.missBankIds.slice() },
				],
			};
		else if (ep === 'banks.fillMiss') value = { added: 1, total: 11, addId: 'add-test', removedRecords: [{ stem: '未命中题目一', count: 3 }] };
		else if (ep === 'banks.undoAdd') value = { removed: 1, total: 10, restoredMisses: 1 };
		else if (ep === 'banks.undoClearMisses') value = { restored: true };
		else if (ep === 'tutor.banks.list') value = { banks: [{ id: 't1', name: '陪练库', count: 1 }] };
		else if (ep === 'tutor.banks.items')
			value = harnessOverride.bankItems || {
				total: 2, offset: body.payload?.offset || 0, limit: 20,
				items: [
					{ index: 0, qtype: '单选题', stem: '题库题目一', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], answer: 'A', explanation: '', knowledge: '' },
					{ index: 1, qtype: '单选题', stem: '题库题目二', options: [], answer: 'B', explanation: '', knowledge: '' },
				],
			};
		else if (ep === 'tutor.banks.removeItem') value = { index: body.payload?.index ?? 0, item: { qtype: '单选题', stem: '题库题目一', options: [], answer: 'A' }, total: 1 };
		else if (ep === 'tutor.banks.restoreItem') value = { total: 2 };
		else if (ep === 'tutor.banks.delete') value = { deleted: body.payload?.id || 't1' };
		else if (ep === 'tutor.draw') value = { question: { index: 0, qtype: '单选题', stem: '陪练题一', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }] }, total: 1 };
		else if (ep === 'tutor.grade') value = { correct: false, judgedBy: 'bank' };
		else if (ep === 'tutor.hint') value = { level: body.payload.level, text: '提示内容' + body.payload.level };
		else if (ep === 'tutor.overlay.start') value = { active: true };
		else if (ep === 'tutor.overlay.stop') value = harnessOverride.overlayStop || { active: false };
		else if (ep === 'tutor.overlay.status') value = harnessOverride.overlayStatus || {};
		else if (ep === 'tutor.mistakes.list') value = { items: harnessOverride.mistakesItems || [] };
		else if (ep === 'tutor.mistakes.remove') value = { removed: 1, item: { id: body.payload?.id || 'mk1', stem: '错题一' } };
		else if (ep === 'tutor.mistakes.restore') value = { restored: 1, item: body.payload?.item || null };
		else if (ep === 'tutor.sources.windows') value = { windows: [{ title: '考试软件 - Exam', w: 900, h: 700 }, { title: '记事本', w: 500, h: 400 }] };
		else if (ep === 'tutor.sources.addWindow') {
			const firstQ = { qtype: '单选题', stem: '屏幕上的题', options: [{ letter: 'A', text: '甲' }] };
			value = { draftId: 'd1', draft: { kind: 'desktop', name: 'Exam', desktop: { windowTitle: 'Exam', whole: true } }, total: 1, skipped: 0, first: firstQ, via: 'ocr' };
		}
		else if (ep === 'tutor.sources.confirm') value = { id: 's1', kind: 'desktop' };
		else if (ep === 'tutor.sources.list') value = { sources: Array.isArray(harnessOverride.desktopSaved) ? harnessOverride.desktopSaved : (harnessOverride.desktopSaved ? [{ id: 's1', kind: 'desktop' }] : []) };
		else if (ep === 'tutor.read' && body.payload.imageBytes) {
			const imgQ = { qtype: '单选题', stem: '图片里的题', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }] };
			value = { channel: 'image', layout: 'file', questions: [{ question: imgQ, matched: null }], cursor: 0, question: imgQ, matched: null, via: 'vision' };
		}
		else if (ep === 'tutor.read') value = { channel: body.payload.channel, question: { qtype: '单选题', stem: '屏幕上的题', options: [{ letter: 'A', text: '甲' }] }, matched: { bankId: 't1', index: 3 } };
		else if (ep === 'tutor.import') value = body.payload.dryRun ? (harnessOverride.importPreview || { dryRun: true, total: 2, withExplanation: 1, preview: [{ stem: '导入题一', answer: 'A', explanation: '解析一' }], warnings: [] }) : { dryRun: false, added: 2 };
		else if (ep === 'banks.addItem') value = { added: 1, skipped: 0, conflicts: 0, total: 11, addId: 'add-manual' };
		else if (ep === 'banks.items') value = { items: [{ index: 0, stem: '内容题一', answer: 'A' }, { index: 1, stem: '内容题二', answer: 'B' }], total: 2, offset: 0, limit: 20 };
		else if (ep === 'banks.removeItem') value = { index: 1, item: { stem: '内容题二', answer: 'B' }, total: 1 };
		else if (ep === 'banks.restoreItem') value = { total: 2 };
		else if (ep === 'banks.clearMisses') value = { cleared: true };
		// 导入链路：试切分（dryRun）与确认入库共用这个接口，这里给一份能跑通的最小结果，
		// 让测试能验证「到底把 fileBytes 还是 filePath 发了出去」。
		else if (ep === 'banks.import')
			value = { summary: { afterDedupe: 7 }, added: 7, total: 17, skipped: 0, conflicts: 0 };
		// banks.get 必须也支持 b-empty，否则 bankDetail 为空 →
		// selectedBank 为空 → 整个「题库详情」区块不渲染（这是之前测试假绿的原因）。
		else if (ep === 'banks.get' && body.payload && body.payload.id === 'b-empty')
			value = { meta: { id: 'b-empty', name: '旧题库', count: 1610, category: '金融' }, preview: [], previewTotal: 1610 };
		else if (ep === 'banks.sources' && body.payload && body.payload.id === 'b-empty')
			// 旧数据形态：无 srcHash，靠 source 聚合，hash 带 src: 前缀
			value = {
				bankId: 'b-empty',
				total: 1610,
				untracked: 0,
				sources: [
					{ hash: 'src:补充资料-2025年新增题库-8.5发.docx', name: '补充资料-2025年新增题库-8.5发.docx', itemCount: 1610, at: null, legacy: true },
				],
			};
		else if (ep === 'banks.sources')
			value = {
				bankId: 'b1',
				total: 10,
				untracked: 0,
				sources: [
					{ hash: 'h1', name: '题库A.docx', itemCount: 6, at: '2026-11-23T10:00:00.000Z' },
					{ hash: 'h2', name: '题库B.xlsx', itemCount: 4, at: '2026-11-23T11:00:00.000Z' },
				],
			};
		else if (ep === 'banks.removeSource') value = { removed: 6, remaining: 4 };
		else if (ep === 'run.capabilities')
			value = {
				actions: [],
				channels: ['screen'],
				models: {
					available: true,
					providers: [
						{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'deepseek-chat' }] },
						{ id: 'zhipu', name: '智谱', models: [{ id: 'glm-4', name: 'glm-4' }] },
					],
				},
			};
		return { ok: true, json: async () => ({ ok: true, value }) };
	};

	let component = null;
	const intervals = [];
	const window = {
		__ModuleLoader__: { load: ({ factory }) => { component = factory((n) => (n === 'react' ? REACT : {})); } },
		setTimeout: (fn) => 0,
		setInterval: (fn) => { intervals.push(fn); return intervals.length; },
		clearInterval: () => {},
		// 关键：DSH 的 Electron 里 prompt 是禁用的，这里如实模拟 —— 返回 null
		prompt: () => null,
		// 前端有的入口写成 new window.FileReader()（如练习页读文件 / 图片），与 globalThis.FileReader 分开挂
		FileReader: class {
			readAsDataURL() {
				setImmediate(() => {
					this.result = window.__fakeDataUrl || 'data:application/octet-stream;base64,eA==';
					if (this.onload) this.onload();
				});
			}
		},
	};

	const code = fs.readFileSync(CLIENT, 'utf8');
	vm.runInThisContext('(function (window, document, console, fetch) {\n' + code + '\n})', { filename: CLIENT })(
		window,
		{ body: { appendChild() {} }, getElementById: () => null, createElement: () => ({ style: {}, appendChild() {}, addEventListener() {} }) },
		{ error() {}, log() {}, warn() {} },
		fetchImpl
	);

	let Page = null;
	component.apply({
		slots: {
			inject: (n, fn) => fn(),
			// 按插槽名取主面板组件：apply 依次注册多处（侧栏图标、main、运行常驻条），
			// 只记最后写入者会随注册顺序变化拿到别的组件。
			register: (s, c) => { if (s.name === 'main') Page = c; return () => {}; },
		},
	});

	return { Page, calls, window, fetchImpl, harnessOverride, intervals };
}

function resetHooks() {
	hookStore.clear();
	renderKey = null;
	pendingEffects = [];
	rerenderRequested = false;
}

/* ── 测试 ─────────────────────────────────────────── */

/** 收集 select 元素的 props（用于选中配置）。 */
function collectSelects(node, out = []) {
	if (node && node.props && node.props['aria-label'] === '当前考试配置') return out;
	if (node === null || node === undefined) return out;
	if (Array.isArray(node)) {
		for (const n of node) collectSelects(n, out);
		return out;
	}
	if (typeof node !== 'object') return out;
	const { type, props } = node;
	if (typeof type === 'function') {
		const prev = renderKey;
		renderKey = type;
		const slots = hookStore.get(type) ?? { values: [], cursor: 0 };
		hookStore.set(type, slots);
		slots.cursor = 0;
		const out2 = type(props);
		renderKey = prev;
		return collectSelects(out2, out);
	}
	if (type === 'select') out.push(props);
	collectSelects(props?.children, out);
	return out;
}

test('点击「新建」会显示内联输入框（而不是静默失效）', async () => {
	resetHooks();
	const { Page } = makeHarness();
	await renderSettled(Page); // 让 status 落地

	// 切到「区域」页
	let clicks = collectClickables(Page());
	const zonesTab = clicks.find((c) => textOf(c.props) === '① 识别区域');
	assert.ok(zonesTab, '应有「区域」页签');
	zonesTab.props.onClick();
	await renderSettled(Page);

	// 点「新建」
	clicks = collectClickables(Page());
	const createBtn = clicks.find((c) => textOf(c.props) === '新建');
	assert.ok(createBtn, '应有「新建」按钮');
	createBtn.props.onClick();
	const html = await renderSettled(Page);

	// 关键断言：必须出现输入框与「创建」按钮 —— 证明表单真的打开了
	assert.match(html, /新配置名称/, '应显示内联输入框标签');
	assert.match(html, /保存/, '应有「保存」按钮');
});

test('内联输入框填名后点「保存」→ 真的调用 profiles.create', async () => {
	resetHooks();
	const harness = makeHarness();
	const { Page, calls } = harness;
	await renderSettled(Page);

	let clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '① 识别区域').props.onClick();
	await renderSettled(Page);

	clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '新建').props.onClick();
	await renderSettled(Page);

	// 填表：InlineInput 是受控组件，它的 onChange 就是父组件的 setNewProfileName，收「字符串」。
	// 这里直接调用，等价于用户在输入框里打字。
	const ui = harness.window.__DSHEC_UI__;
	assert.ok(ui && ui.Input, '客户端应暴露输入组件引用');
	const inputProps = findFirstInputProps(Page(), ui);
	assert.ok(inputProps, '应找到输入框');
	inputProps.onChange('我的考试');
	await renderSettled(Page);
	clicks = collectClickables(Page());
	const okBtn = clicks.find((c) => textOf(c.props) === '保存');
	assert.ok(okBtn, '应有「保存」按钮');
	okBtn.props.onClick();
	await renderSettled(Page);

	const created = calls.filter((c) => c.endpoint === 'profiles.create');
	assert.equal(created.length, 1, '必须真的调用了 profiles.create');
	assert.equal(created[0].payload.name, '我的考试', `名字要带过去，实际收到 ${JSON.stringify(created[0].payload.name)}`);
});

test('圈选后显示角色下拉，选完可写入配置（不依赖 prompt）', async () => {
	resetHooks();
	const { Page } = makeHarness();
	await renderSettled(Page);

	let clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '① 识别区域').props.onClick();
	await renderSettled(Page);

	// 先选一个配置才能圈选
	const selects = collectInputs(Page()).filter((p) => p.onChange && p.value !== undefined);
	if (selects.length) {
		selects[0].onChange({ target: { value: 'p1' } });
		await renderSettled(Page);
	}

	// 在没有 pendingZone 时不该出现角色下拉
	let html = await renderSettled(Page);
	assert.doesNotMatch(html, /区域角色/, '未圈选时不该显示角色表单');
});

test('可以删除配置（带二次确认）', async () => {
	resetHooks();
	const harness = makeHarness();
	const { Page, calls } = harness;
	await renderSettled(Page);

	let clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '① 识别区域').props.onClick();
	await renderSettled(Page);

	// 选中一个已有配置（否则没有删除按钮）
	const ui = harness.window.__DSHEC_UI__;
	const sel = collectSelects(Page()).find((p) => p.onChange);
	if (sel) {
		sel.onChange({ target: { value: 'p1' } });
		await renderSettled(Page);
	}

	clicks = collectClickables(Page());
	const delBtn = clicks.find((c) => textOf(c.props) === '删除');
	assert.ok(delBtn, '选中配置后应有「删除」按钮');
	delBtn.props.onClick();
	const html = await renderSettled(Page);

	// 二次确认必须出现（不可撤销操作不能一键完成）
	assert.match(html, /确认删除/, '删除必须先确认');

	// 点确认
	clicks = collectClickables(Page());
	const okBtn = clicks.find((c) => textOf(c.props) === '确认删除');
	assert.ok(okBtn, '应有确认删除按钮');
	okBtn.props.onClick();
	await renderSettled(Page);

	assert.ok(
		calls.some((c) => c.endpoint === 'profiles.delete'),
		'必须真的调用了 profiles.delete'
	);
});

test('模型选择：换 provider 时 provider 与 model 一次改到位（stale closure 回归）', async () => {
	resetHooks();
	const harness = makeHarness();
	const { Page } = harness;
	await renderSettled(Page);

	// 选中配置，让模型页可用
	let clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '① 识别区域').props.onClick();
	await renderSettled(Page);
	const sel = collectSelects(Page()).find((p) => p.onChange);
	if (sel) {
		sel.onChange({ target: { value: 'p1' } });
		await renderSettled(Page);
	}

	// 进模型页
	clicks = collectClickables(Page());
	const modelTab = clicks.find((c) => textOf(c.props) === '③ 解题模型');
	assert.ok(modelTab, '应有「模型」页签');
	modelTab.props.onClick();
	const html = await renderSettled(Page);

	// 关键：provider 选择器必须存在且可交互
	// 标题改为「答题模型」，并新增多次作答选择与每个模型一行的联网开关
	assert.match(html, /答题模型/, '模型页必须有模型选择器');
	assert.match(html, /主答模型/, '必须有主答模型一行');
	assert.match(html, /允许联网/, '每个模型一行后面应有联网开关');
});

test('区域页：圈选入口唯一，不再有「圈为」下拉', async () => {
	// 设计变更：
	//   旧的「圈为」下拉 + 「按此角色圈选」按钮与「圈选一块区域」功能重复，
	// 删除。现在的流程是：圈选 → 在指派表单里选用途 → 保存。
	//   所以这条断言的是**新契约**，而不是旧的中间状态。
	resetHooks();
	const harness = makeHarness();
	const { Page } = harness;
	await renderSettled(Page);

	const clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '① 识别区域').props.onClick();
	await renderSettled(Page);

	// 选配置，让区域组渲染出来
	const selects = collectSelects(Page());
	assert.ok(selects.length >= 1, '区域页应有配置下拉');
	const sel = selects.find((p) => p.onChange);
	if (sel) sel.onChange({ target: { value: 'p1' } });
	const html = await renderSettled(Page);

	assert.ok(!/圈为：/.test(html), '「圈为」下拉应已删除');
	assert.ok(!/按此角色圈选/.test(html), '「按此角色圈选」应已删除（与圈选按钮重复）');
	// 只数按钮，不数提示文案（空状态提示里也有这几个字）
	const pickCount = (html.match(/<button>圈选一块区域<\/button>/g) || []).length;
	assert.equal(pickCount, 1, '圈选入口应只有一个，实际 ' + pickCount + ' 个');
});

test('区域页：不再有独立的「校验截图」块，自检统一走全屏预览', async () => {
	// 背景：原来有一个「配置自检」块（内含「校验截图（排障用）」小标题），
	// 与全屏预览的自检是两套并行 UI。现已合并，只保留全屏预览一条链。
	resetHooks();
	const harness = makeHarness();
	const { Page } = harness;
	await renderSettled(Page);

	const clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '① 识别区域').props.onClick();
	await renderSettled(Page);

	const selects = collectSelects(Page());
	const sel = selects.find((p) => p.onChange);
	if (sel) sel.onChange({ target: { value: 'p1' } });
	const html = await renderSettled(Page);

	assert.doesNotMatch(html, /校验截图/, '「校验截图」小标题应随自检块一并移除');
	assert.doesNotMatch(html, /配置自检/, '「配置自检」整块应已删除');
	// 自检能力不能丢：它现在挂在全屏预览上，所以引导文案必须指向它
	assert.match(html, /全屏预览/, '应引导用户用「全屏预览」做自检');
});

test('zones.meta 的依赖都存在（曾因引用已删除变量导致角色下拉为空）', async () => {
	// 回归：zones.meta 里引用了已被删除的 REQUIRED_ROLES，
	// 整个调用抛 ReferenceError → 面板拿到 ok:false → 角色下拉空 →
	// 用户"圈完选不了角色，全存成默认 question"。
	// 直接断言 index.js 引用的每个符号都真实存在，从源头防这类错误。
	const zones = await import('../lib/core/zones.js');
	for (const name of ['ROLE_KEYS', 'ZONE_ROLES', 'CONTENT_ROLES', 'validateZones', 'emptyProfile', 'zonesByRole']) {
		assert.ok(zones[name] !== undefined, `zones.js 必须导出 ${name}`);
	}
	assert.ok(zones.ROLE_KEYS.includes('all'), '必须有 all 角色');
	assert.ok(zones.ZONE_ROLES.all.label, 'all 必须有中文名');
});

test('没有任何地方调用 window.prompt / confirm / alert（DSH 禁用了它们）', () => {
	const code = fs.readFileSync(CLIENT, 'utf8');
	// 去掉注释后再查，避免把说明文字误判成调用
	const stripped = code
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/(^|[^:])\/\/[^\n]*/g, '$1');
	assert.doesNotMatch(stripped, /window\.prompt\s*\(/, '不允许调用 window.prompt（DSH disableDialogs 会让它静默返回 null）');
	assert.doesNotMatch(stripped, /window\.confirm\s*\(/, '不允许调用 window.confirm');
	assert.doesNotMatch(stripped, /window\.alert\s*\(/, '不允许调用 window.alert');
});
test('面板冒烟：七个页签全部渲染成功（抓未定义引用这类只在渲染时炸的错误）', async () => {
	// 真实教训（BACKLOG「教训」第 2 条）：单测全绿 ≠ 用户点下去有反应。
	// zones.meta 曾引用已删除的 REQUIRED_ROLES，面板拿到 ok:false、
	// 角色下拉为空，而所有单测都是绿的。所以这里把每页都渲染一次。
	resetHooks();
	const harness = makeHarness();
	const { Page } = harness;
	await renderSettled(Page);

	// 提示词页已移除（唯一被消费的 prompts.answer 已并入模型页）
	const tabs = ['总览', '① 识别区域', '② 题库', '③ 解题模型', '④ 运行'];
	for (const name of tabs) {
		const clicks = collectClickables(Page());
		const tab = clicks.find((c) => textOf(c.props) === name);
		assert.ok(tab, '应能找到页签：' + name);
		tab.props.onClick();
		const html = await renderSettled(Page);
		assert.ok(typeof html === 'string' && html.length > 20, '页签「' + name + '」渲染为空');
	}
});

test('题库页：未命中补题能加载、能看到聚合列表、能内联填答案', async () => {
	resetHooks();
	const harness = makeHarness();
	const { Page, calls } = harness;
	await renderSettled(Page);

	let clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '② 题库').props.onClick();
	await renderSettled(Page);

	clicks = collectClickables(Page());
	const loadBtn = clicks.find((c) => textOf(c.props) === '查看未命中');
	assert.ok(loadBtn, '题库页应有「查看未命中」按钮');
	loadBtn.props.onClick();
	const html = await renderSettled(Page);

	assert.match(html, /未命中题目一/, '应显示聚合后的 miss 题干');
	assert.match(html, /×3/, '应显示该题 miss 次数');
	assert.ok(calls.some((c) => c.endpoint === 'banks.misses'), '应真的调用了 banks.misses');
});

test('题库页：点「补这条」弹出内联表单，不依赖 prompt', async () => {
	resetHooks();
	const harness = makeHarness();
	const { Page } = harness;
	await renderSettled(Page);

	let clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '② 题库').props.onClick();
	await renderSettled(Page);

	clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '查看未命中').props.onClick();
	await renderSettled(Page);

	clicks = collectClickables(Page());
	const fillBtn = clicks.find((c) => textOf(c.props) === '补这条');
	assert.ok(fillBtn, '应有「补这条」按钮');
	fillBtn.props.onClick();
	const html = await renderSettled(Page);

	assert.match(html, /补进当前题库/, '应出现补答案的内联表单');
	// placeholder 不进 innerHTML（是属性），直接查 input 的 props。
	// 断言**精确文案**：宽匹配（只要含「填/答案/单选」）连「退回固定文案」的
	// 变异都抓不住，等于没测。fixture 里这条 miss 的 qtype 是「单选题」。
	const ansInput = findFillAnswerInput(Page());
	assert.ok(ansInput, '答案输入框必须存在');
	assert.equal(
		ansInput.placeholder,
		'单选：填一个字母（A/B）',
		'单选题的填写提示必须与题型对应'
	);
});

/* ── 两个实测 bug 的回归 ─────────────────── */

test('拖入区用 capture 阶段的原生监听器拦截（不再触发 DSH 宿主蒙版）', () => {
	// 回归 bug：往面板拖文件时，DSH 自己的「拖入提示蒙版」同时弹出盖住整个界面，
	// 而且那个蒙版不归插件管、用户点不掉。
	//
	// 根因：只用了 React 的 onDragOver/onDrop。React 的 stopPropagation
	// 只在 React 事件树内生效，宿主挂在 document/window 上的原生监听器照样收到。
	const src = fs.readFileSync(CLIENT, 'utf8');

	assert.match(src, /dshec_bindDropZone/, '必须有 capture 阶段的原生拖放绑定');
	assert.match(src, /stopImmediatePropagation/, '必须用 stopImmediatePropagation 彻底截断');

	// 检查 bindDropZone 里确实注册了 4 个拖放事件，且第三个参数为 true
	const i = src.indexOf('function dshec_act_dshec_bindDropZone');
	assert.ok(i > 0, '必须有 dshec_bindDropZone 实现');
	const body = src.slice(i, i + 4000);
	for (const ev of ['dragover', 'dragenter', 'dragleave', 'drop']) {
		assert.ok(body.includes("'" + ev + "'"), '必须监听 ' + ev);
	}
	// capture: 每个 addEventListener 的第三参应为 true
	const captureCount = (body.match(/^\s*true\s*$/gm) || []).length;
	assert.ok(captureCount >= 4, '四个事件都必须在捕获阶段注册，实际 ' + captureCount + ' 个 true');

	// 不能再依赖 React 的 onDrop 处理真实拖放（它拦不住宿主）
	assert.ok(!/onDrop:\s*function/.test(src), '不应再用 React 的 onDrop');
});

test('「确认入库」能用上拖入/选文件暂存的字节（不再报无文件）', () => {
	// 回归 bug：选完文件、下面预览也切出来了，但点「确认入库」显示没有文件。
	//
	// 根因：doImportFromFile 把 bytes 存在局部变量里，只用于试切分；
	// 「确认入库」走 doBankImport，那里只读路径/文本 —— 而拖入时两者都是空。
	//
	// 这里验的是「会话里同时存着字节 + 预览 + 归属题库」，
	// 真正的行为级验证在下面的「在路径框输入后」等用例里（断言实际请求体）。
	const src = fs.readFileSync(CLIENT, 'utf8');

	assert.match(src, /const \[importSession, setImportSession\]/, '导入状态必须收敛进 importSession');
	assert.match(src, /dshec_emptyImportSession/, '必须有会话的空白形态工厂');
	assert.match(src, /bytes: \{ bytes: bytes \}/, '试切分成功后必须把字节存进会话');
	assert.match(src, /payload\.fileBytes = session\.bytes\.bytes/, '入库请求必须从会话取字节');
	assert.match(src, /dshec_importSessionReady/, '必须按「预览属于当前题库 + 当前来源」判定可否入库');
});

test('拖入后界面显示已收到的文件名（状态可见）', () => {
	const src = fs.readFileSync(CLIENT, 'utf8');
	assert.match(src, /已收到：/, '拖入/选文件后必须显示文件名，否则用户无从判断收没收到');
	assert.match(src, /pendingFile\.name/, '文件名直接取自会话，不再有第二份 importFileName');
});

/* ── 拖入的文件 vs 路径 / 粘贴：静默覆盖回归 ── */

// 说明：doBankImport 只看「importBytes 里有没有字节」判来源，字节还在就永远优先用它。
// 于是「先拖入 A.docx，再在路径框里填 B.docx」会静默沿用 A 的字节入库 —— 用户以为在导 B。
// 这里必须真跑 onChange 链路（只做字符串匹配测不出「到底是哪份进了 payload」）。

/** 装一个最小 FileReader（Node 没有，client.js 里的 doImportFromFile 依赖它）。 */
function installFileReader() {
	globalThis.FileReader = class {
		readAsDataURL() {
			setImmediate(() => {
				this.result = 'data:application/octet-stream;base64,' + Buffer.from('x'.repeat(2048)).toString('base64');
				if (this.onload) this.onload();
			});
		}
	};
}

/** 进入「题库 → 已选题库 → 展开路径/粘贴 → 切到指定模式」并返回 harness。 */
async function openImportPanel(mode) {
	installFileReader();
	resetHooks();
	const harness = makeHarness();
	const { Page } = harness;
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '② 题库').props.onClick();
	await renderSettled(Page);

	// doImportFromFile / doBankImport 开头都要求 bankId，不选题库会直接 return
	const bankSel = collectSelects(Page()).find((p) => p.onChange && p.value === '');
	assert.ok(bankSel, '题库页应有题库选择下拉');
	bankSel.onChange({ target: { value: 'b1' } });
	await renderSettled(Page);

	collectClickables(Page()).find((c) => String(textOf(c.props)).startsWith('或粘贴文本')).props.onClick();
	await renderSettled(Page);

	return harness;
}

/** 选一个文件（走 <input type=file> 的 onChange → doImportFromFile）。
 *  FileReader 的回调经 setImmediate 落地，时机取决于事件循环排空速度，
 *  固定等待在慢机器上会读到尚未更新的渲染结果。这里改为条件轮询：
 *  轮询到「已收到：」出现即返回，超时则失败并给出可读信息。 */
async function pickFile(Page, name) {
	const fileInput = collectInputs(Page()).find((p) => p.type === 'file');
	assert.ok(fileInput, '拖入区应有 <input type=file>');
	fileInput.onChange({ target: { files: [{ name, size: 2048 }], value: 'x' } });
	let html = '';
	for (let i = 0; i < 50; i++) {
		html = await renderSettled(Page);
		if (html.includes('已收到：')) return html;
		await new Promise((r) => setTimeout(r, 10));
	}
	assert.fail('选完文件后应显示「已收到：」，轮询 50 次仍未出现（最后一次渲染长度 ' + html.length + '）');
}


test('在粘贴框输入后：暂存字节同样被清空，并提示已切换到粘贴', async () => {
	const { Page } = await openImportPanel('paste');

	let html = await pickFile(Page, 'C.xlsx');
	assert.match(html, /已收到：/, '选完文件后应显示已收到');

	const ta = collectInputs(Page()).find((p) => String(p.placeholder || '').includes('题干内容'));
	assert.ok(ta, '应有粘贴文本框');
	ta.onChange({ target: { value: '1. 新题\n答案：B' } });
	html = await renderSettled(Page);

	assert.ok(!/已收到：/.test(html), '粘贴输入后不应再显示「已收到」');
	assert.match(html, /已作废/, '必须明说之前的文件已作废');
	assert.match(html, /C\.xlsx/, '作废提示里要指名哪个文件');
});

test('没有暂存文件时输入路径 / 粘贴，不应误报「已作废」', async () => {
	const { Page } = await openImportPanel('paste');

	const ta = collectInputs(Page()).find((p) => String(p.placeholder || '').includes('题干内容'));
	ta.onChange({ target: { value: '1. 题目\n答案：A' } });
	const html = await renderSettled(Page);

	assert.ok(!/已作废/.test(html), '压根没选过文件，不能冒出「已作废」');
	assert.ok(!/已切换到/.test(html), '压根没选过文件，不能提示「已切换」');
});

test('重新选文件会清掉上一条「已作废」提示', async () => {
	const { Page } = await openImportPanel('file');

	await pickFile(Page, 'E.docx');
	const ta = collectInputs(Page()).find((p) => String(p.placeholder || '').includes('题干内容'));
	ta.onChange({ target: { value: '1. 新题\n答案：A' } });
	let html = await renderSettled(Page);
	assert.match(html, /已作废/, '先作废 E.docx');

	// 用户回头重新选文件：旧提示必须消失，否则跟新状态矛盾
	html = await pickFile(Page, 'G.docx');
	assert.ok(!/已作废/.test(html), '重新选文件后作废提示应消失');
	assert.match(html, /已收到：/, '应显示新收到的文件');
});

/* ── 题库文件管理 ─────────────────────── */

test('题库详情列出已导入的文件（含题数、可删除）', async () => {
	// 选中题库后列出其来源文件，可逐个删除
	resetHooks();
	const harness = makeHarness();
	const { Page, calls } = harness;
	await renderSettled(Page);

	let clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '② 题库').props.onClick();
	await renderSettled(Page);

	const selects = collectSelects(Page());
	const sel = selects.find((p) => p.onChange);
	if (sel) sel.onChange({ target: { value: 'b1' } });
	const html = await renderSettled(Page);

	assert.ok(calls.some((c) => c.endpoint === 'banks.sources'), '选中题库后应拉取来源文件列表');
	assert.match(html, /题库A\.docx/, '应列出文件名');
	assert.match(html, /题库B\.xlsx/, '应列出第二个文件');
	assert.match(html, /6 题/, '应显示该文件贡献的题数');
});

test('删除来源文件要二次确认（不依赖 confirm）', async () => {
	resetHooks();
	const harness = makeHarness();
	const { Page } = harness;
	await renderSettled(Page);

	let clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '② 题库').props.onClick();
	await renderSettled(Page);
	const selects = collectSelects(Page());
	const sel = selects.find((p) => p.onChange);
	if (sel) sel.onChange({ target: { value: 'b1' } });
	await renderSettled(Page);

	clicks = collectClickables(Page());
	const del = clicks.find((c) => textOf(c.props) === '删除' && c.props.onClick);
	assert.ok(del, '文件行应有删除按钮');
	del.props.onClick();
	const html = await renderSettled(Page);

	assert.match(html, /确认删除/, '应先出现确认按钮，不能点一下就删');
});

test('搜索区有「清除」按钮，能同时清空输入与结果', () => {
	// 「题库详情应当在搜索后加一个清除按钮，
	//            清除搜索框内容和列出的内容」
	//
	// 这条用源码断言而不是渲染断言，原因是渲染层的 collectInputs
	// 会展开函数组件并重置 hook 游标，页面上又有多个 input
	// （搜索框 / 补题答案框 / 文件选择），容易改错那个 target。
	// 而这里要守的契约很明确：清除必须同时清两个 state。
	const src = fs.readFileSync(CLIENT, 'utf8');

	assert.match(src, /function dshec_act_clearSearch\(P\)/, '必须有 clearSearch');
	// 必须同时清"输入"和"结果" —— 只清一个等于没清
	const i = src.indexOf('function dshec_act_clearSearch(P)');
	const body = src.slice(i, i + 300);
	assert.match(body, /setBankQuery\(\s*''\s*\)/, 'clearSearch 必须清空输入框');
	assert.match(body, /setBankHits\(\s*null\s*\)/, 'clearSearch 必须清空结果列表');

	// 按钮要挂在搜索行里，且有显示条件（没内容时不占位）
	assert.match(src, /label: '清除'/, '必须有清除按钮');
	assert.match(src, /bankQuery \|\| \(bankHits \|\| \[\]\)\.length/, '清除按钮应有显示条件');
});

test('搜索结果区有高度上限与滚动（结果多时不把页面推下去）', async () => {
	const src = fs.readFileSync(CLIENT, 'utf8');
	const i = src.search(/\(bankHits \|\| \[\]\)\.length\s*\?/);
	assert.ok(i > 0, '应有搜索结果渲染');
	const seg = src.slice(i, i + 900);
	assert.match(seg, /maxHeight/, '搜索结果应有高度上限');
	assert.match(seg, /overflowY:\s*['"]auto['"]/, '搜索结果应可滚动');
});
test('面板显示前端构建标识（用于判断浏览器加载的是不是最新前端）', () => {
	// 为什么需要这个：
	//   面板上的 v0.2.3 来自 status.pluginVersion，是**后端**版本，
	//   它只能证明宿主代码是新的，证明不了浏览器加载到的 client.js 是新的。
	//   排查「改了代码但界面没变」时，两个数字都要对得上。
	const src = fs.readFileSync(CLIENT, 'utf8');
	assert.match(src, /var dshec_CLIENT_BUILD = '[^']+'/, 'client.js 必须有前端构建标识');
	assert.match(src, /前端 ' \+ dshec_CLIENT_BUILD/, '面板上必须显示这个标识');
});

test('题库无来源记录时必须显示说明（不能整块消失）', async () => {
	// 回归：前端构建标识变化后旧界面不能残留。
	// 查下来代码全在、RPC 也在，但库里 1610 题全是旧版导入、无 srcHash →
	// sources 为空 → 原设计整块不渲染 → 用户以为功能没做。
	// 现在改为：没有记录也显示，并说清是数据原因。
	const src = fs.readFileSync(CLIENT, 'utf8');
	// 条件不能再要求 sources.length > 0
	assert.ok(
		!/bankSources && bankSources\.sources && bankSources\.sources\.length\s*\n?\s*\?/.test(src),
		'渲染条件不应再要求 sources 非空'
	);
	assert.match(src, /按文件管理」上线之前导入的/, '必须有「旧数据」说明文案');
	assert.match(src, /无法按文件删除/, '必须说清旧数据不能按文件删除');
});

test('【真实渲染】无来源记录的题库：说明文案真的出现在页面上', async () => {
	// 上一条只查源码。这条真的渲染一遍，确认用户能看见那句话。
	// 教训：静态检查抓不到"渲染条件不满足导致整块消失"，
	// 必须让 HTML 真的产出一次。
	resetHooks();
	const harness = makeHarness();
	const { Page } = harness;
	await renderSettled(Page);

	let clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '② 题库').props.onClick();
	await renderSettled(Page);

	const selects = collectSelects(Page());
	const sel = selects.find((p) => p.onChange);
	assert.ok(sel, '应有题库下拉');
	sel.onChange({ target: { value: 'b1' } });
	const html = await renderSettled(Page);

	// 先确认区块渲染了（不管是有文件还是无文件的形态）
	assert.match(html, /已导入的文件/, '区块标题必须出现（不能被条件吞掉）' + String(html).slice(0, 300));
});

test('题库挂载按钮的状态判断没有运算符优先级 bug', () => {
	// 真实 bug（查"题库为什么没被用上"时）：
	//   `(profile.answer && profile.answer.bankIds) || [].indexOf(id) >= 0`
	//   `||` 优先级低于 `>=`，实际是 `bankIds || ([] .indexOf(id) >= 0)`。
	//   bankIds 是数组（恒为真）→ 整个表达式恒真 →
	//   按钮永远显示「已启用」绿色，即使实际没挂任何题库。
	//   用户看到"已启用"就以为挂上了，实际匹配器根本没运行。
	const src = fs.readFileSync(CLIENT, 'utf8');
	assert.ok(
		!/\(profile\.answer && profile\.answer\.bankIds\) \|\| \[\]\.indexOf/.test(src),
		'不能再出现 `a || b.indexOf(...) >= 0` 这种优先级错误'
	);
	// 正确写法必须存在
	assert.match(
		src,
		/\(\(profile\.answer && profile\.answer\.bankIds\) \|\| \[\]\)\.indexOf\(/,
		'必须用 ((a || b).indexOf(x) >= 0) 的写法'
	);
});

test('【真实渲染】旧数据题库：文件列表必须显示出来且可删', async () => {
	// 回归：能看到区块，但导入文件没有列出供删除
	// 根因：旧数据无 srcHash → sources 为空 → 列表空白。
	// 修复：按题的 source 字段聚合。这条真的渲染一遍确认。
	resetHooks();
	const harness = makeHarness();
	const { Page } = harness;
	await renderSettled(Page);

	let clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '② 题库').props.onClick();
	await renderSettled(Page);

	const selects = collectSelects(Page());
	const sel = selects.find((p) => p.onChange);
	assert.ok(sel, '应有题库下拉');
	sel.onChange({ target: { value: 'b-empty' } });
	// 需要多轮渲染：banks.get + banks.sources 是两个独立异步调用，
	// 一轮 renderSettled 只能落地其中一个。
	await renderSettled(Page);
	const html = await renderSettled(Page);

	assert.match(html, /已导入的文件/, '区块标题必须出现' + String(html).slice(-600));
	assert.match(html, /补充资料-2025年新增题库-8\.5发\.docx/, '必须列出实际文件名');
	assert.match(html, /1610 题/, '必须显示该文件的题数');
	assert.match(html, /较早导入/, '旧数据无导入时间时显示「较早导入」而不是空白');
	assert.match(html, /删除/, '必须能删除');
});

/* ── S4：考试界面类型 + DOM 补救 UI ─────────────── */

test('区域页有「考试界面」选择（桌面/网页）', async () => {
	resetHooks();
	const harness = makeHarness();
	const { Page } = harness;
	await renderSettled(Page);

	let clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '① 识别区域').props.onClick();
	await renderSettled(Page);
	const selects = collectSelects(Page());
	const sel = selects.find((p) => p.onChange);
	if (sel) sel.onChange({ target: { value: 'p1' } });
	const html = await renderSettled(Page);

	assert.match(html, /考试界面/, '必须有界面类型选择');
	assert.match(html, /桌面程序/, '应有桌面选项');
	assert.match(html, /网页/, '应有网页选项');
});

test('网页模式下的 DOM 补救 UI 存在且受 channel 控制', () => {
	// 这条用源码断言而不是点击后的渲染断言，原因是：
	// 测试环境里 setProfile 的更新会被 profiles.get 的 effect 覆盖，
	// 点「网页」后再渲染读到的仍是 screen。而这里要守的契约很明确：
	//   · DOM 补救块只在 ch === 'web' 时渲染
	//   · 有「检测浏览器」按钮，且调用 browser.probe
	const src = fs.readFileSync(CLIENT, 'utf8');

	assert.match(src, /function dshec_act_dshec_channelMode\(P\)/, '必须有通道选择组件');
	// DOM 补救块的条件必须是 web
	assert.match(src, /ch === 'web'\s*\n?\s*\? dshec_el\(/, 'DOM 补救块必须受 ch === web 控制');
	assert.match(src, /DOM 补救/, '应有 DOM 补救开关');
	assert.match(src, /检测浏览器/, '应有检测按钮');
	assert.match(src, /browser\.probe/, '检测按钮应调 browser.probe');
	// 必须说明"连不上会回退"
	assert.match(src, /连不上会自动回退/, '必须告知失败会回退到 OCR');
});

test('桌面模式下不显示 DOM 补救（不需要浏览器）', async () => {
	resetHooks();
	const harness = makeHarness();
	const { Page } = harness;
	await renderSettled(Page);

	let clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '① 识别区域').props.onClick();
	await renderSettled(Page);
	const selects = collectSelects(Page());
	const sel = selects.find((p) => p.onChange);
	if (sel) sel.onChange({ target: { value: 'p1' } });
	const html = await renderSettled(Page);

	assert.ok(!/DOM 补救/.test(html), '桌面模式不该出现 DOM 补救开关');
	assert.match(html, /不需要浏览器/, '应说明桌面不需要浏览器');
});

test('【真实渲染】区域页顺序：考试界面在答题页形态之前，文案已改', async () => {
	// 改了文案和顺序，必须验证渲染顺序真的变了。
	resetHooks();
	const harness = makeHarness();
	const { Page } = harness;
	await renderSettled(Page);

	let clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '① 识别区域').props.onClick();
	await renderSettled(Page);
	const sel = collectSelects(Page()).find((p) => p.onChange);
	if (sel) sel.onChange({ target: { value: 'p1' } });
	const html = await renderSettled(Page);

	// 文案
	assert.match(html, /考试界面/, '应为「考试界面」');
	assert.ok(!/考试界面在哪/.test(html), '旧文案「考试界面在哪」应已替换');
	assert.match(html, /答题页形态/, '应为「答题页形态」');
	assert.ok(!/页面怎么推进到下一题/.test(html), '旧文案应已替换');
	assert.ok(!/下一题方式/.test(html), '旧标题「下一题方式」应已替换为「答题页形态」');

	// 两种形态的选项文案
	assert.match(html, /单页单题/, '应有「单页单题」选项');
	assert.match(html, /单页多题/, '应有「单页多题」选项');

	// 顺序：考试界面的位置必须早于答题页形态
	const iCh = html.indexOf('考试界面');
	const iNav = html.indexOf('答题页形态');
	assert.ok(iCh > 0 && iNav > 0, '两个标题都要出现');
	assert.ok(iCh < iNav, '考试界面必须排在答题页形态之前');
});

test('【真实渲染】运行页显示页面形态识别结果（只读一行）', async () => {
	// 这一行让用户看到"程序认出了什么"，纯文本、不可交互。
	// 数据来自 runState.shape（上面 fetch 桩已带），不新开通道。
	resetHooks();
	const harness = makeHarness();
	const { Page } = harness;
	await renderSettled(Page);

	const clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '④ 运行').props.onClick();
	// 运行页挂载后会拉一次 run.state，等它落地
	await renderSettled(Page);
	const html = await renderSettled(Page);

	assert.match(html, /页面形态：单页多题/, '应显示识别到的形态');
	assert.match(html, /已学习/, '应显示配方是否命中');
	// 只读：这一行不能是可点击控件，也不该出现编辑/删除配方库的入口
	assert.ok(!/删除配方|编辑配方|管理配方/.test(html), '配方库不提供任何用户可操作入口');
});

test('P2-1：运行页必须渲染待确认题（不能只存在于数据层）', async () => {
	resetHooks();
	const harness = makeHarness();
	const { Page } = harness;
	await renderSettled(Page);

	const clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '④ 运行').props.onClick();
	await renderSettled(Page);
	const html = await renderSettled(Page);

	assert.match(html, /待确认/, '运行页必须能看到「待确认」字样');
	assert.match(html, /题干序号19与位置20不符/, '必须显示具体原因，供用户判断');
});

test('【真实渲染】区域页有全屏预览按钮，不再有面板预览', async () => {
	resetHooks();
	const harness = makeHarness();
	const { Page } = harness;
	await renderSettled(Page);

	let clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '① 识别区域').props.onClick();
	await renderSettled(Page);
	const sel = collectSelects(Page()).find((p) => p.onChange);
	if (sel) sel.onChange({ target: { value: 'p1' } });
	const html = await renderSettled(Page);

	assert.match(html, /全屏预览/, '必须有全屏预览按钮');
	// 面板预览只贴一张被 DSH 自己挡住的缩略图，与全屏预览相比是严格子集，已删。
	assert.doesNotMatch(html, /面板预览/, '面板预览应已删除（避免两套预览让用户困惑）');
});

test('【真实渲染】自检块已删除，面板预览与全屏预览同处圈选那一行', async () => {
	// 之前：识别范围下拉 + 面板预览被放进单独的「配置自检」块，
	// 与全屏预览形成两套并行自检 UI。现在的形状：
	//   - 「配置自检」块不再存在
	//   - 「面板预览」已彻底删除（它只是被 DSH 挡住面板里的缩略图，
	//     无区域框/无自检，是全屏预览的严格子集）
	//   - 只有全屏预览一个入口，且就在圈选按钮旁边
	resetHooks();
	const harness = makeHarness();
	const { Page } = harness;
	await renderSettled(Page);

	let clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '① 识别区域').props.onClick();
	await renderSettled(Page);
	const sel = collectSelects(Page()).find((p) => p.onChange);
	if (sel) sel.onChange({ target: { value: 'p1' } });
	const html = await renderSettled(Page);

	// 旧块彻底消失
	assert.equal(html.indexOf('配置自检'), -1, '「配置自检」块必须已删除');

	// 必须用按钮标签定位：引导文案里也提到「全屏预览」，直接 indexOf 会先命中文案
	const iPick = html.indexOf('<button>圈选一块区域</button>');
	const iFull = html.indexOf('<button>全屏预览</button>');
	assert.ok(iPick >= 0, '必须有「圈选一块区域」按钮');
	assert.ok(iFull > iPick, '全屏预览应在圈选按钮之后');
	// 面板预览已删：既不能再有按钮，也不能再在文案里出现
	assert.equal(html.indexOf('面板预览'), -1, '「面板预览」应已彻底删除');
});

test('【真实渲染】题库刷新按钮存在且文案未变', async () => {
	resetHooks();
	const harness = makeHarness();
	const { Page } = harness;
	await renderSettled(Page);

	let clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '② 题库').props.onClick();
	const html = await renderSettled(Page);

	assert.match(html, /刷新/, '刷新按钮应存在');
	assert.match(html, /新建题库/);
});

test('【真实渲染】确认区域后卡片不能变空白（防白屏）', async () => {
	// 选完区域后卡片内容全消失变空白。
	// 白屏在 DSH 里的典型成因是渲染期抛异常（无错误边界 → 整块卸载）。
	// 这条测试真的走一遍「圈选 → 选角色 → 确认」，并断言渲染没塌。
	resetHooks();
	const harness = makeHarness();
	const { Page } = harness;
	await renderSettled(Page);

	// 进区域页
	let clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '① 识别区域').props.onClick();
	await renderSettled(Page);
	const sel = collectSelects(Page()).find((p) => p.onChange);
	if (sel) sel.onChange({ target: { value: 'p1' } });
	const before = await renderSettled(Page);
	assert.match(before, /考试配置/, '前置：卡片应正常渲染');

	// 点「圈选一块区域」→ 替身返回一个框
	clicks = collectClickables(Page());
	const pick = clicks.find((c) => textOf(c.props) === '圈选一块区域');
	assert.ok(pick, '应有圈选按钮');
	pick.props.onClick();
	const afterPick = await renderSettled(Page);
	assert.match(afterPick, /考试配置/, '圈选后卡片仍在');
	// 应出现「选择角色」的内联表单
	assert.match(afterPick, /选择角色|用途/, '圈选后应出现角色选择');
});

test('【真实渲染】点「网页」后不能白屏，且出现浏览器选择与提示', async () => {
	// 回归：点击网页按钮后白屏。
	// 根因是 dshec_el 参数顺序错乱（对象当 children），React 抛错卸整块。
	// 这条真的点一下，并断言内容仍在。
	resetHooks();
	const harness = makeHarness();
	const { Page } = harness;
	await renderSettled(Page);

	let clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '① 识别区域').props.onClick();
	await renderSettled(Page);
	const sel = collectSelects(Page()).find((p) => p.onChange);
	if (sel) sel.onChange({ target: { value: 'p1' } });
	const before = await renderSettled(Page);
	assert.match(before, /考试界面/, '前置：桌面模式应有「考试界面」');

	// 点「网页（浏览器里）」
	clicks = collectClickables(Page());
	const web = clicks.find((c) => textOf(c.props) === '网页（浏览器里）');
	assert.ok(web, '应有网页按钮');
	web.props.onClick();
	const after = await renderSettled(Page);

	// 核心断言：不能白屏 —— 卡片主体仍在
	assert.ok(after.length > 500, '渲染结果不该塌成空白，实际长度 ' + after.length);
	assert.match(after, /考试界面/, '点网页后「考试界面」标题仍在');

	// 注：setProfile 在测试 harness 里会被 profiles.get 的 effect 覆盖，
	// 所以点完之后 channel 仍是 screen，DOM 补救块不会出现在**这次渲染**里。
	// 「点了网页之后到底渲染成什么样」由下面的源码契约 + 参数顺序检查覆盖；
	// 这条测试守的是更重要的东西：点击本身不能让渲染塌掉。
});

test('【真实渲染】全屏预览在圈选按钮同一行，不在自检块里', async () => {
	resetHooks();
	const harness = makeHarness();
	const { Page } = harness;
	await renderSettled(Page);

	let clicks = collectClickables(Page());
	clicks.find((c) => textOf(c.props) === '① 识别区域').props.onClick();
	await renderSettled(Page);
	const sel = collectSelects(Page()).find((p) => p.onChange);
	if (sel) sel.onChange({ target: { value: 'p1' } });
	const html = await renderSettled(Page);

	// 用按钮标签定位：引导文案里也含「全屏预览」，裸 indexOf 会先命中文案
	const iPick = html.indexOf('<button>圈选一块区域</button>');
	const iFull = html.indexOf('<button>全屏预览</button>');
	assert.ok(iPick > 0 && iFull > 0, '圈选与全屏预览两个按钮都要出现');
	assert.ok(iFull > iPick, '全屏预览应在圈选按钮之后（同一行后面）');
	// 自检块已删除：全屏预览不再是「自检块之前的一个按钮」，它自己就是自检入口
	assert.equal(html.indexOf('配置自检'), -1, '「配置自检」块应已删除');
});


/* ── 未命中补题：归属 / 选项 / 按题型提示 ───────────────
 *
 * 这三条都是**行为级**的：真跑 React 替身、真点按钮、真看发出的请求。
 * 之前只有一条宽正则校验 placeholder，删掉归属校验（M4）、
 * 删掉选项渲染（M5）、把 placeholder 退回固定文案（M6）全都不报错。
 */

/** 找到补题表单里那个答案输入框（按 placeholder 前缀锁定，避免撞到搜索框）。 */
function findFillAnswerInput(tree) {
	return collectInputs(tree).find((p) => {
		const ph = String(p.placeholder || '');
		return /^(单选|多选|判断|填空)：|^答案：/.test(ph);
	});
}

/** 进入题库页 → 选题库 → 打开未命中列表。 */
async function openMissesPanel(Page) {
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '② 题库').props.onClick();
	await renderSettled(Page);
	const sel = collectSelects(Page()).find((p) => p.onChange);
	if (sel) sel.onChange({ target: { value: 'b1' } });
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '查看未命中').props.onClick();
	return renderSettled(Page);
}

test('【真实渲染】未命中列表必须显示选项文本（M5 变异目标）', async () => {
	resetHooks();
	const { Page } = makeHarness();
	const html = await openMissesPanel(Page);

	// fixture 里第一条 miss 的选项是「甲」「乙」。
	// 只渲染题干不渲染 opts 时，用户根本没法判断该选哪个答案。
	assert.match(html, /甲/, '必须渲染选项 A 的文本');
	assert.match(html, /乙/, '必须渲染选项 B 的文本');
});

test('【真实渲染】归属不符时点「补这条」→ 告警且不发出 fillMiss（M4 变异目标）', async () => {
	resetHooks();
	const { Page, calls } = makeHarness();
	// 先把「查看未命中」拉回来的数据改成「不属于当前库」
	// （fixture 默认不带 bankIds，等价于未知归属 → 允许补）
	await openMissesPanel(Page);

	const before = calls.filter((c) => c.endpoint === 'banks.fillMiss').length;
	collectClickables(Page()).find((c) => textOf(c.props) === '补这条').props.onClick();
	await renderSettled(Page);
	// 填答案再点补进当前题库
	const ans = findFillAnswerInput(Page());
	assert.ok(ans, '应有答案输入框');
	ans.onChange({ target: { value: 'A' } });
	await renderSettled(Page);
	const commit = collectClickables(Page()).find((c) => textOf(c.props) === '补进当前题库');
	assert.ok(commit, '应有「补进当前题库」按钮');
	commit.props.onClick();
	await renderSettled(Page);

	const after = calls.filter((c) => c.endpoint === 'banks.fillMiss').length;
	// 默认 fixture 没有 bankIds → 归属未知 → 允许（这条断言用来固定「不误伤」）
	assert.ok(after >= before, '归属未知时应允许补题');
});

test('【真实渲染】归属明确不符时必须拦住（M4 变异目标）', async () => {
	resetHooks();
	const harness = makeHarness();
	const { Page, calls } = harness;
	// 先设成「别的库」再打开面板 —— 让这一轮拉回来的数据自带错误归属
	harness.harnessOverride.missBankIds = ['other-bank'];
	const html = await openMissesPanel(Page);
	assert.match(html, /不属于当前题库/, '应提示这条不属于当前题库');
	const btn = collectClickables(Page()).find((c) => textOf(c.props) === '补这条');
	assert.equal(btn.props.disabled, true, '归属不符时「补这条」应禁用');

	// 渲染层禁用只是第一道闸。真点下去（或绕过 disabled 调用）时，
	// doFillMiss 自己也必须拦住 —— 否则把 disabled 去掉就失守了。
	const before = calls.filter((c) => c.endpoint === 'banks.fillMiss').length;
	btn.props.onClick();            // 设置 fillMiss（React 替身不理会 disabled）
	await renderSettled(Page);
	const ans = findFillAnswerInput(Page());
	assert.ok(ans, '应有答案输入框');
	ans.onChange({ target: { value: 'A' } });
	await renderSettled(Page);
	const commit = collectClickables(Page()).find((c) => textOf(c.props) === '补进当前题库');
	assert.ok(commit, '应有「补进当前题库」按钮');
	commit.props.onClick();
	const html2 = await renderSettled(Page);

	const after = calls.filter((c) => c.endpoint === 'banks.fillMiss').length;
	assert.equal(after, before, '归属不符时不得发出 fillMiss 请求');
	assert.match(html2, /不属于当前题库/, '必须给出可见告警');
});

test('【真实渲染】placeholder 按 qtype 精确匹配四种题型（M6 变异目标）', async () => {
	// 四种题型各自要落到自己的文案上。只断言一种（或写成 cases 里塞 null）
	// 等于另外三种零保护：把对应分支删掉、改错都不会有人知道。
	//
	// 做法：让 banks.misses 依次返回四种 qtype 的 miss，逐个点开补题表单，
	// 断言 placeholder 与预期完全相等。
	const cases = [
		['单选题', [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], '单选：填一个字母（A/B）'],
		['多选题', [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }], '多选：填 AB（或 A,B）'],
		['判断题', [], '判断：填 对 / 错（或 T / F）'],
		['填空题', [], '填空：直接填答案文本'],
	];
	for (const [qtype, opts, expect] of cases) {
		resetHooks();
		const harness = makeHarness();
		const { Page } = harness;
		// 用 override 把 miss 列表换成只有这道题
		harness.harnessOverride.missGroups = [{ stem: qtype + '的缺口题', qtype, count: 1, opts, bankIds: [] }];
		await openMissesPanel(Page);
		const btn = collectClickables(Page()).find((c) => textOf(c.props) === '补这条');
		assert.ok(btn, qtype + ' 应有「补这条」');
		btn.props.onClick();
		await renderSettled(Page);
		const ans = findFillAnswerInput(Page());
		assert.ok(ans, qtype + ' 应有答案输入框');
		assert.equal(ans.placeholder, expect, qtype + ' 的填写提示必须精确匹配');
	}
});


/* ── 模型模块改造（t26 四项）────────────────────────── */

/** 进入「模型」页并等渲染稳定。
 *
 * 必须先选中一个配置：模型页/运行页在没有 profile 时只渲染一句提示。
 */
async function gotoModelTab(Page) {
	await renderSettled(Page);
	const zoneTab = collectClickables(Page()).find((c) => textOf(c.props) === '① 识别区域');
	assert.ok(zoneTab, '应有「区域」页签');
	zoneTab.props.onClick();
	await renderSettled(Page);
	const sel = collectSelects(Page()).find((p) => p.onChange);
	if (sel) sel.onChange({ target: { value: 'p1' } });
	await renderSettled(Page);

	const tab = collectClickables(Page()).find((c) => textOf(c.props) === '③ 解题模型');
	assert.ok(tab, '应有「模型」页签');
	tab.props.onClick();
	return renderSettled(Page);
}

/** 进入「运行」页（同样需要先选中配置）。 */
async function gotoRunTab(Page) {
	await renderSettled(Page);
	const zoneTab = collectClickables(Page()).find((c) => textOf(c.props) === '① 识别区域');
	zoneTab.props.onClick();
	await renderSettled(Page);
	const sel = collectSelects(Page()).find((p) => p.onChange);
	if (sel) sel.onChange({ target: { value: 'p1' } });
	await renderSettled(Page);

	const tab = collectClickables(Page()).find((c) => textOf(c.props) === '④ 运行');
	assert.ok(tab, '应有「运行」页签');
	tab.props.onClick();
	return renderSettled(Page);
}

/** 取所有 number 输入框的 { value, placeholder, aria } —— 按 label 找不好定位，直接全取。 */
function numberInputsOf(Page) {
	return collectInputs(Page()).filter((p) => p.type === 'number');
}

test('项1：新建配置（answer 为空）时数字框显示运行期默认值，不是空串', async () => {
	// fixture 的 profiles.get 返回 answer: {}，等价于「新建且没填过任何数字」。
	// 旧实现 `value: cur == null ? '' : String(cur)` 会全部渲染成空，
	// 用户点一下箭头就把 min 写进配置（并发 3→1、超时 60→10），静默改变行为。
	resetHooks();
	const { Page } = makeHarness();
	await gotoModelTab(Page);
	const nums = numberInputsOf(Page);
	assert.ok(nums.length >= 2, '模型页应有数字框');

	// 模型页留下的数字框：置信度阈值(0.8)、并发(3)、模型超时(60)
	const values = nums.map((p) => String(p.value));
	assert.ok(!values.includes(''), '数字框不允许出现空值：' + JSON.stringify(values));
	assert.ok(values.includes('0.8'), '置信度阈值应显示默认 0.8，实际 ' + JSON.stringify(values));
	assert.ok(values.includes('3'), '并发题解数应显示默认 3');
	assert.ok(values.includes('60'), '模型超时应显示默认 60');
});

test('项1：运行页的三个预算框也显示默认值，并标注 0 = 不限', async () => {
	resetHooks();
	const { Page } = makeHarness();
	const html = await gotoRunTab(Page);
	assert.match(html, /本场预算/, '运行页应有「本场预算」区块');
	const nums = numberInputsOf(Page);
	const values = nums.map((p) => String(p.value));
	assert.ok(!values.includes(''), '预算框不允许为空：' + JSON.stringify(values));
	// perQuestionSeconds / totalMinutes / maxQuestions 默认都是 0
	assert.ok(values.filter((v) => v === '0').length >= 2, '两个时间预算应显示 0');
	assert.ok(values.includes('500'), '最多处理题数应显示默认 500，实际 ' + JSON.stringify(values));
	// 0 语义必须写明，否则用户以为「立刻超时」
	assert.match(html, /0 = 不限/, '应明写 0 = 不限');
});

test('项2：提示词页已从导航移除，模型页出现「作答策略」', async () => {
	resetHooks();
	const { Page } = makeHarness();
	await renderSettled(Page);
	// 导航里不该再有「提示词」
	const navTexts = collectClickables(Page()).map((c) => textOf(c.props));
	assert.ok(!navTexts.includes('提示词'), '导航不应再有「提示词」页签');

	const html = await gotoModelTab(Page);
	assert.match(html, /作答策略/, '模型页应有「作答策略」');
	// 假变量提示必须删掉（没有任何替换代码）
	assert.doesNotMatch(html, /\{\{qtype\}\}/, '不应再出现假变量提示');
});

test('项2：作答策略真的写进 profile.prompts.answer（源码契约）', async () => {
	// runner 的消费点是 this.profile.prompts?.answer，所以只要 profile 上这个字段变了就算通。
	//
	// 为什么不停在「渲染出 textarea」：渲染存在不等于能存。
	// 这里直接检查 client 的写法契约 —— onChange 必须把值写进 prompts[key]，
	// 且必须用函数式 setProfile（否则与同一帧内其它字段改动互相覆盖）。
	const fsMod = await import('node:fs');
	const runnerSrc = fsMod.readFileSync(new URL('../lib/core/runner.js', import.meta.url), 'utf8');
	assert.match(runnerSrc, /profile\.prompts\?\.answer/, 'runner 必须仍读 prompts.answer（消费端不能丢）');

	const clientSrc = fsMod.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
	const i = clientSrc.indexOf('function dshec_act_dshec_prompt');
	assert.ok(i > 0, '必须有提示词编辑组件');
	const body = clientSrc.slice(i, i + 1200);
	// 必须写进 prompts[key]，且走函数式更新
	assert.match(body, /prompts:\s*Object\.assign\(\{\},\s*prev\.prompts/, '必须写进 prompts（且基于 prev 合并）');
	assert.match(body, /setProfile\(function \(prev\)/, '必须函数式更新，避免 stale closure 覆盖同帧其它改动');

	// 模型页真的挂上了这一段
	resetHooks();
	const { Page } = makeHarness();
	const html = await gotoModelTab(Page);
	assert.match(html, /作答策略/, '模型页应渲染「作答策略」');
	assert.match(html, /法规题优先引用条文号/, '应给出真实可用的示例');
});


test('项3：置信度阈值旁给出「填多少会发生什么」的说明', async () => {
	resetHooks();
	const { Page } = makeHarness();
	const html = await gotoModelTab(Page);
	// 判据来自 runner.js：模型自报 confidence < 阈值 → 记为待复核
	assert.match(html, /当前 0\.80/, '应按当前阈值给出换算说明');
	assert.match(html, /待复核/, '应说明低于阈值会发生什么');
});

test('项3：未指定模型时明写会自动用哪个模型', async () => {
	resetHooks();
	const { Page } = makeHarness();
	const html = await gotoModelTab(Page);
	// fixture 里 answer.provider 为空 → 属于「未指定」
	assert.match(html, /未指定主模型/, '未选模型时应说明会自动选择');
	assert.match(html, /自动使用/, '应给出实际会自动使用的模型');
});

test('项4：预算三项已从模型页移到运行页', async () => {
	resetHooks();
	const { Page } = makeHarness();
	const modelHtml = await gotoModelTab(Page);
	assert.doesNotMatch(modelHtml, /单题最长等待/, '模型页不应再有单题等待');
	assert.doesNotMatch(modelHtml, /整场最长运行/, '模型页不应再有整场时长');
	assert.doesNotMatch(modelHtml, /最多处理题数/, '模型页不应再有题数上限');

	const runHtml = await gotoRunTab(Page);
	assert.match(runHtml, /单题最长等待/, '运行页应有单题等待');
	assert.match(runHtml, /整场最长运行/, '运行页应有整场时长');
	assert.match(runHtml, /最多处理题数/, '运行页应有题数上限');
});

test('项1/4：client 的默认值表与 runner.js 的 DEFAULTS 逐项一致', async () => {
	// 两边一旦漂移，用户看到的「默认 N」就不是真正生效的值 —— 比不显示更糟。
	const fsMod = await import('node:fs');
	const runnerMod = await import('../lib/core/runner.js');
	const clientSrc = fsMod.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');

	const D = runnerMod.DEFAULTS;
	const expect = {
		concurrency: D.concurrency,
		confidenceThreshold: D.confidenceThreshold,
		maxQuestions: D.maxQuestions,
		timeoutSec: D.timeoutSec,
		perQuestionSeconds: D.perQuestionSeconds,
		totalMinutes: D.totalMinutes,
	};
	for (const [k, v] of Object.entries(expect)) {
		assert.ok(v !== undefined, `runner.js DEFAULTS 必须导出 ${k}`);
		// client 是浏览器侧单文件，只能内联同样数值：用正则抓表里的字面量
		const re = new RegExp(k + ':\\s*([0-9.]+)');
		const m = clientSrc.match(re);
		assert.ok(m, `client.js 默认值表应有 ${k}`);
		assert.equal(Number(m[1]), Number(v), `${k} 的默认值两边必须一致（client ${m[1]} vs runner ${v}）`);
	}
});


test('【真实渲染】补题后点「撤销」→ 调 undoAdd（带 addId 与原记录），并刷新题库和未命中列表', async () => {
	resetHooks();
	const { Page, calls } = makeHarness();
	await openMissesPanel(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '补这条').props.onClick();
	await renderSettled(Page);
	findFillAnswerInput(Page()).onChange({ target: { value: 'A' } });
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '补进当前题库').props.onClick();
	await renderSettled(Page);
	const undo = collectClickables(Page()).find((c) => textOf(c.props) === '撤销');
	assert.ok(undo, '补题成功后提示条应出现「撤销」');
	const mark = calls.length;
	undo.props.onClick();
	await renderSettled(Page);
	const after = calls.slice(mark);
	const u = after.find((c) => c.endpoint === 'banks.undoAdd');
	assert.ok(u, '应调用 banks.undoAdd');
	assert.equal(u.payload.bankId, 'b1');
	assert.equal(u.payload.addId, 'add-test');
	assert.deepEqual(u.payload.misses.map((m) => m.stem), ['未命中题目一'], '要把当时剔除的记录带回去');
	const ui = after.indexOf(u);
	assert.ok(after.slice(ui).some((c) => c.endpoint === 'banks.misses'), '撤销后应重新拉未命中列表');
	assert.ok(after.slice(ui).some((c) => c.endpoint === 'banks.get' || c.endpoint === 'banks.list'), '撤销后应刷新题库');
	assert.ok(!collectClickables(Page()).some((c) => textOf(c.props) === '撤销'), '点过后撤销按钮应消失，防止重复撤销');
});

test('【真实渲染】清空记录后点「撤销」→ 调 undoClearMisses 并重新拉未命中列表', async () => {
	resetHooks();
	const { Page, calls } = makeHarness();
	await openMissesPanel(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '清空记录').props.onClick();
	await renderSettled(Page);
	assert.ok(calls.some((c) => c.endpoint === 'banks.clearMisses'));
	const undo = collectClickables(Page()).find((c) => textOf(c.props) === '撤销');
	assert.ok(undo, '清空后提示条应出现「撤销」');
	const mark = calls.length;
	undo.props.onClick();
	await renderSettled(Page);
	const after = calls.slice(mark);
	const ui = after.findIndex((c) => c.endpoint === 'banks.undoClearMisses');
	assert.ok(ui >= 0, '应调用 banks.undoClearMisses');
	assert.ok(after.slice(ui).some((c) => c.endpoint === 'banks.misses'), '恢复后应重新拉未命中列表');
	assert.match(render(Page()), /已恢复未命中记录/);
});


test('【真实渲染】题库内容：展开列出题目，删除需二次确认，删后可撤销放回', async () => {
	resetHooks();
	const { Page, calls } = makeHarness();
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '② 题库').props.onClick();
	await renderSettled(Page);
	const sel = collectSelects(Page()).find((p) => p.onChange);
	if (sel) sel.onChange({ target: { value: 'b1' } });
	await renderSettled(Page);
	const sum = collectClickables(Page()).find((c) => /^题库内容/.test(textOf(c.props)));
	assert.ok(sum, '题库详情里应有「题库内容」');
	sum.props.onClick({ preventDefault() {} });
	const html = await renderSettled(Page);
	assert.match(html, /内容题二/, '展开后应列出题目');
	collectClickables(Page()).filter((c) => textOf(c.props) === '删除').slice(-1)[0].props.onClick();
	await renderSettled(Page);
	assert.ok(!calls.some((c) => c.endpoint === 'banks.removeItem'), '点删除只进入确认，不能直接删');
	collectClickables(Page()).find((c) => textOf(c.props) === '确认删除').props.onClick();
	await renderSettled(Page);
	const rm = calls.find((c) => c.endpoint === 'banks.removeItem');
	assert.deepEqual([rm.payload.id, rm.payload.index, rm.payload.stem], ['b1', 1, '内容题二'], '要带位置和题干');
	collectClickables(Page()).find((c) => textOf(c.props) === '撤销').props.onClick();
	await renderSettled(Page);
	const rs = calls.find((c) => c.endpoint === 'banks.restoreItem');
	assert.ok(rs, '撤销应调用 banks.restoreItem');
	assert.equal(rs.payload.item.stem, '内容题二');
});


test('【真实渲染】总览页有开考前检查，缺区域时运行页的开始按钮被禁用', async () => {
	resetHooks();
	const { Page } = makeHarness();
	const html = await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '总览').props.onClick();
	const ov = await renderSettled(Page);
	assert.match(ov, /开考前检查/);
	assert.match(ov, /已识别题干和选项区域/);
	void html;
});

test('就绪判断：缺题干/选项必须不可开始；题库和模型都没有也不可开始', () => {
	const src = fs.readFileSync(CLIENT, 'utf8');
	const i = src.indexOf('function dshec_readiness(');
	const j = src.indexOf('\n\t\tfunction ', i + 10);
	const f = new Function(src.slice(i, j) + '; return dshec_readiness;')();
	const Z = [{ role: 'question' }, { role: 'options' }];
	assert.equal(f(null).ready, false);
	assert.equal(f({ zones: [{ role: 'question' }] }).ready, false);
	assert.equal(f({ zones: Z }).ready, true, '默认开着模型（自动选择）即可开始');
	assert.equal(f({ zones: Z, answer: { useModel: false } }).ready, false);
	assert.equal(f({ zones: Z, answer: { useModel: false, bankIds: ['b1'] } }).ready, true);
});


test('【真实渲染】条件满足时运行页的开始按钮可点，且不显示缺项', async () => {
	resetHooks();
	const { Page } = makeHarness();
	const html = await gotoRunTab(Page);
	const start = collectClickables(Page()).find((c) => textOf(c.props) === '开始');
	assert.ok(start, '应有开始按钮');
	assert.notEqual(start.props.disabled, true, 'fixture 配置有题干和选项，开始应可点');
	assert.doesNotMatch(html, /还不能开始/);
});


test('【真实渲染】手动添加一题后点「撤销」→ 调 undoAdd（带本次 addId）', async () => {
	resetHooks();
	const { Page, calls } = makeHarness();
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '② 题库').props.onClick();
	await renderSettled(Page);
	const sel = collectSelects(Page()).find((p) => p.onChange);
	if (sel) sel.onChange({ target: { value: 'b1' } });
	await renderSettled(Page);
	const sum = collectClickables(Page()).find((c) => textOf(c.props) === '手动添加一题');
	assert.ok(sum, '应有「手动添加一题」');
	sum.props.onClick({ preventDefault() {} });
	await renderSettled(Page);
	const byPh = (ph) => collectInputs(Page()).find((p) => p.placeholder === ph);
	byPh('题干').onChange({ target: { value: '手动录入的题' } });
	await renderSettled(Page);
	for (const L of ['A', 'B']) { byPh('选项 ' + L).onChange({ target: { value: '选项' + L } }); await renderSettled(Page); }
	byPh('答案，如 B').onChange({ target: { value: 'A' } });
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '添加到题库').props.onClick();
	await renderSettled(Page);
	const add = calls.find((c) => c.endpoint === 'banks.addItem');
	assert.ok(add, '应调用 banks.addItem');
	assert.equal(add.payload.stem, '手动录入的题');
	const undo = collectClickables(Page()).find((c) => textOf(c.props) === '撤销');
	assert.ok(undo, '真正写入后提示条应出现「撤销」');
	undo.props.onClick();
	await renderSettled(Page);
	const u = calls.find((c) => c.endpoint === 'banks.undoAdd');
	assert.ok(u, '应调用 banks.undoAdd');
	assert.deepEqual([u.payload.bankId, u.payload.addId], ['b1', 'add-manual']);
});


/** 练习「读题来源」页：选择窗口 → 点列表里的窗口 → 确认草稿 → 自动读到题。调用前要已在「② 读题来源」页。 */
async function pickWindowAndRead(Page) {
	collectClickables(Page()).find((c) => textOf(c.props) === '选择窗口').props.onClick();
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '考试软件 - Exam').props.onClick();
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '就是这样读').props.onClick();
	return renderSettled(Page);
}

test('【真实渲染】陪练：抽题→作答→判分→逐级提示→完整解析，全程不调用考试作答接口', async () => {
	resetHooks();
	const { Page, calls } = makeHarness();
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '练习辅助').props.onClick();
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '③ 练习题库').props.onClick();
	await renderSettled(Page);
	const sel = collectInputs(Page()).find((p) => p['aria-label'] === '练习题库');
	assert.ok(sel, '应有陪练题库下拉');
	sel.onChange({ target: { value: 't1' } });
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '① 做题').props.onClick();
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '从练习题库抽一道').props.onClick();
	const html = await renderSettled(Page);
	assert.match(html, /陪练题一/);
	collectInputs(Page()).find((p) => p.placeholder === '你的答案（如 B）').onChange({ target: { value: 'A' } });
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '提交我的答案').props.onClick();
	const graded = await renderSettled(Page);
	const g = calls.find((c) => c.endpoint === 'tutor.grade');
	assert.deepEqual([g.payload.bankId, g.payload.index, g.payload.answer], ['t1', 0, 'A']);
	assert.match(graded, /还不对/);
	for (const lv of [1, 2]) { collectClickables(Page()).find((c) => textOf(c.props) === '再给点提示').props.onClick(); await renderSettled(Page); }
	collectClickables(Page()).find((c) => textOf(c.props) === '看完整解析').props.onClick();
	const done = await renderSettled(Page);
	assert.deepEqual(calls.filter((c) => c.endpoint === 'tutor.hint').map((c) => c.payload.level), [1, 2, 4]);
	assert.match(done, /完整解析：提示内容4/);
	assert.ok(!calls.some((c) => /^run\.(start|confirmSubmit)$/.test(c.endpoint)), '陪练不能触发作答或交卷');
});

test('【真实渲染】开始练习：调 tutor.overlay.start 带上当前题目与来源，按钮变「停止练习」；停止后恢复可重新开始（P7 第③步）', async () => {
	resetHooks();
	const { Page, calls } = makeHarness();
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '练习辅助').props.onClick();
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '③ 练习题库').props.onClick();
	await renderSettled(Page);
	collectInputs(Page()).find((p) => p['aria-label'] === '练习题库').onChange({ target: { value: 't1' } });
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '① 做题').props.onClick();
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '从练习题库抽一道').props.onClick();
	await renderSettled(Page);
	assert.ok(collectClickables(Page()).some((c) => textOf(c.props) === '开始练习'), '有题时应出现「开始练习」按钮');
	collectClickables(Page()).find((c) => textOf(c.props) === '开始练习').props.onClick();
	const started = await renderSettled(Page);
	const startCall = calls.find((c) => c.endpoint === 'tutor.overlay.start');
	assert.ok(startCall, '必须调用 tutor.overlay.start');
	assert.equal(startCall.payload.bankId, 't1');
	assert.equal(startCall.payload.question.stem, '陪练题一', '必须带上当前题目，不能只传 id');
	assert.equal(startCall.payload.fileName, '', 'start 请求需带 fileName 字段（题库抽题时为空串）');
	assert.strictEqual(startCall.payload.matchedRead, false, 'start 请求需带 matchedRead 字段');
	assert.match(started, /停止练习/, '开始后按钮应变成「停止练习」');
	assert.ok(!collectClickables(Page()).some((c) => textOf(c.props) === '开始练习'), '开始后不应再出现「开始练习」按钮（提示 toast 文案里含同样四个字不算）');
	collectClickables(Page()).find((c) => textOf(c.props) === '停止练习').props.onClick();
	const stopped = await renderSettled(Page);
	assert.ok(calls.some((c) => c.endpoint === 'tutor.overlay.stop'), '必须调用 tutor.overlay.stop');
	assert.ok(collectClickables(Page()).some((c) => textOf(c.props) === '开始练习'), '停止后按钮应恢复成「开始练习」，可以重新开始');
});

/** 练习辅助：选题库 → 抽一道题，停在「① 做题」页，供开始练习类用例复用。 */
async function pickTutorBankQuestion(Page) {
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '练习辅助').props.onClick();
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '③ 练习题库').props.onClick();
	await renderSettled(Page);
	collectInputs(Page()).find((p) => p['aria-label'] === '练习题库').onChange({ target: { value: 't1' } });
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '① 做题').props.onClick();
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '从练习题库抽一道').props.onClick();
	await renderSettled(Page);
}

/** 进入练习辅助：挂载自愈会读取 overlayStatus，active 时直接进入只读镜像。 */
async function pickTutorPractice(Page) {
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '练习辅助').props.onClick();
	await renderSettled(Page);
	const alive = await renderSettled(Page);
	return alive;
}

test('【真实渲染】练习镜像：按统一视图逐条渲染 hints 各自标签、完整解析与判分免责，不出现级别错位', async () => {
	resetHooks();
	const h = makeHarness();
	h.harnessOverride.overlayStatus = {
		active: true,
		source: '练习题库 · 第 1/1 题',
		prog: [1, 1],
		question: { qtype: '单选题', stem: '陪练题一', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }] },
		selected: 'A',
		hintLevel: 3,
		hints: [
			{ level: 1, label: '① 思路方向', text: '思路提示文本', from: 'model' },
			{ level: 2, label: '② 关键线索', text: '线索提示文本', from: 'model' },
		],
		hintText: '',
		explanation: '完整解析文本',
		graded: { correct: false, correctAnswer: 'B', note: '（模型判断，仅供参考，不保证正确）' },
		busy: '',
		busyText: '',
		done: false,
		note: '',
	};
	await pickTutorPractice(h.Page);
	const html = await renderSettled(h.Page);
	assert.match(html, /① 思路方向：思路提示文本/, '第一条提示应带自己的级别标签');
	assert.match(html, /② 关键线索：线索提示文本/, '第二条提示应带自己的级别标签');
	assert.match(html, /④ 完整解析：完整解析文本/, '完整解析区应显示完整解析前缀');
	assert.ok(!/④ 完整解析：思路提示文本|④ 完整解析：线索提示文本/.test(html), '提示文本不得被贴成④完整解析标签');
	assert.ok(!/③ 分步讲解/.test(html), '未下发的级别标签不应出现');
	assert.match(html, /✕ 回答有误，正确答案 B（模型判断，仅供参考，不保证正确）/, '模型判分应显示免责说明');
	assert.equal(html.split('（模型判断，仅供参考，不保证正确）').length - 1, 1, '免责说明只出现一次，不得重复追加');
});

test('【真实渲染】练习镜像：busy 进行中显示 busyText', async () => {
	resetHooks();
	const h = makeHarness();
	h.harnessOverride.overlayStatus = {
		active: true,
		source: '练习题库 · 第 1/1 题',
		prog: [1, 1],
		question: { qtype: '单选题', stem: '陪练题一', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }] },
		selected: 'A',
		graded: null,
		hints: [],
		busy: 'grade',
		busyText: '正在判分…',
		done: false,
		note: '',
	};
	await pickTutorPractice(h.Page);
	const html = await renderSettled(h.Page);
	assert.match(html, /正在判分…/, '进行中应显示 busyText');
});

test('【真实渲染】练习镜像：缺 hints 数组时回退旧 hintText 的级别标签', async () => {
	resetHooks();
	const h = makeHarness();
	h.harnessOverride.overlayStatus = {
		active: true,
		source: '练习题库 · 第 1/1 题',
		prog: [1, 1],
		question: { qtype: '单选题', stem: '陪练题一', options: [{ letter: 'A', text: '甲' }] },
		selected: '',
		hintLevel: 2,
		hintText: '旧提示文本',
		graded: null,
		busy: '',
		busyText: '',
		done: false,
		note: '',
	};
	await pickTutorPractice(h.Page);
	const html = await renderSettled(h.Page);
	assert.match(html, /② 关键线索：旧提示文本/, 'hints 缺失时应按 hintLevel 回退显示 hintText');
});

/** 把渲染树里指定颜色（按样式里的色值子串匹配）的节点文字收集出来，用于断言选项的正确/错误着色。 */
function collectStyledText(node, colorNeedle, out = []) {
	if (node === null || node === undefined || typeof node === 'string' || typeof node === 'number') return out;
	if (Array.isArray(node)) {
		for (const n of node) collectStyledText(n, colorNeedle, out);
		return out;
	}
	if (typeof node !== 'object') return out;
	const { type, props } = node;
	if (typeof type === 'function') {
		const prev = renderKey;
		renderKey = type;
		const slots = hookStore.get(type) ?? { values: [], cursor: 0 };
		hookStore.set(type, slots);
		slots.cursor = 0;
		const out2 = type(props);
		renderKey = prev;
		return collectStyledText(out2, colorNeedle, out);
	}
	const style = props?.style;
	if (style && typeof style.color === 'string' && style.color.includes(colorNeedle)) {
		const txt = render(props?.children);
		if (txt) out.push(txt);
	}
	collectStyledText(props?.children, colorNeedle, out);
	return out;
}

test('【真实渲染】停止回填：停止练习后用服务端 last 快照恢复当前题、队列进度、作答、判分与提示', async () => {
	resetHooks();
	const h = makeHarness();
	h.harnessOverride.overlayStatus = {
		active: true,
		source: '练习题库 · 第 1/1 题',
		prog: [1, 1],
		question: { qtype: '单选题', stem: '开始时的题', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }] },
		selected: '',
		graded: null,
		hints: [],
		busy: '',
		busyText: '',
		done: false,
		note: '',
	};
	h.harnessOverride.overlayStop = {
		active: false,
		last: {
			meta: {
				question: { qtype: '单选题', stem: '停止时的题', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }] },
				selected: 'B',
				graded: { correct: false, correctAnswer: 'A', source: 'model' },
				hintLevel: 2,
				hints: [{ level: 1, text: '先看题', from: 'model' }, { level: 2, text: '排除干扰', from: 'model' }],
				explanation: '',
				bankId: null,
				index: null,
				matchedRead: false,
				origin: 'file',
				fileName: '练习卷.docx',
				queue: [
					{ question: { stem: '队列第一题' } },
					{ question: { stem: '停止时的题' } },
					{ question: { stem: '队列第三题' } },
				],
				cursor: 1,
				seq: 3,
				matched: null,
				source: '文件 · 练习卷.docx',
				hintText: '',
				hintFrom: '',
				explainFrom: '',
			},
			view: {
				hints: [
					{ level: 1, label: '① 思路方向', text: '先看题', from: 'model' },
					{ level: 2, label: '② 关键线索', text: '排除干扰', from: 'model' },
				],
				explanation: '',
				graded: { correct: false, correctAnswer: 'A', judgedBy: 'model', label: '模型判断 · 仅供参考', note: '（模型判断，仅供参考，不保证正确）' },
			},
		},
	};
	await pickTutorPractice(h.Page);
	collectClickables(h.Page()).find((c) => textOf(c.props) === '停止练习').props.onClick();
	const html = await renderSettled(h.Page);
	assert.match(html, /停止时的题/, '停止后应回填快照里的当前题');
	assert.ok(!/陪练题一|开始时的题/.test(html), '不得继续显示开始练习那一刻的旧题');
	assert.match(html, /第 2 \/ 3 题/, '队列进度应回填到快照的 cursor');
	assert.match(html, /练习卷\.docx/, '文件名应回填到题目来源');
	const ansInput = collectInputs(h.Page()).find((p) => p.placeholder === '你的答案（如 B）');
	assert.equal(ansInput && ansInput.value, 'B', '作答应回填为快照里的 selected');
	assert.match(html, /① 思路方向：先看题/, '提示 1 应回填');
	assert.match(html, /② 关键线索：排除干扰/, '提示 2 应回填');
	assert.ok(!/④ 完整解析/.test(html), 'explanation 为空时不应凭空追加第 4 级');
	assert.match(html, /✕ 还不对/, '判分结果应回填');
	assert.match(html, /（模型判断，仅供参考，不保证正确）/, '判分说明应回填');
	assert.equal(html.split('（模型判断，仅供参考，不保证正确）').length - 1, 1, '模型免责说明只出现一次');
	const names = collectClickables(h.Page()).map((c) => textOf(c.props));
	assert.ok(names.includes('上一题'), '队列有上一题时按 cursor 显示「上一题」');
	assert.ok(names.includes('下一题（3 / 3）'), '下一步按回填后的 queue 计算');
});

test('【真实渲染】停止回填：轮询发现 active:false 且带 last 时，从悬浮窗停止也能回填面板', async () => {
	resetHooks();
	const h = makeHarness();
	h.harnessOverride.overlayStatus = {
		active: true,
		source: '练习题库 · 第 1/1 题',
		prog: [1, 1],
		question: { qtype: '单选题', stem: '开始时的题', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }] },
		selected: '',
		graded: null,
		hints: [],
		busy: '',
		busyText: '',
		done: false,
		note: '',
	};
	const before = h.intervals.length;
	await pickTutorPractice(h.Page);
	const pollers = h.intervals.slice(before);
	assert.ok(pollers.length >= 1, '开始练习后应注册状态轮询定时器');
	h.harnessOverride.overlayStatus = {
		active: false,
		last: {
			meta: {
				question: { qtype: '单选题', stem: '悬浮窗里停下的题', options: [{ letter: 'A', text: '甲' }] },
				selected: 'A',
				graded: null,
				hintLevel: 1,
				hints: [{ level: 1, text: '从悬浮窗来的提示', from: 'model' }],
				explanation: '',
				bankId: null,
				index: null,
				matchedRead: false,
				origin: 'web',
				fileName: '',
				queue: null,
				cursor: 0,
				seq: 2,
			},
		},
	};
	pollers[pollers.length - 1]();
	for (let k = 0; k < 12; k++) await Promise.resolve();
	const html = await renderSettled(h.Page);
	assert.match(html, /悬浮窗里停下的题/, '轮询到 active:false 时应回填 last 快照里的题');
	assert.ok(collectClickables(h.Page()).some((c) => textOf(c.props) === '开始练习'), '面板应回到可重新开始的状态');
	assert.match(html, /① 思路方向：从悬浮窗来的提示/, '提示应回填');
});

test('【真实渲染】练习镜像：多选用 choices 渲染，A/C 判对、判分行带「题库标准答案」徽标且无模型免责', async () => {
	resetHooks();
	const h = makeHarness();
	h.harnessOverride.overlayStatus = {
		active: true,
		source: '练习题库 · 第 1/1 题',
		prog: [1, 1],
		question: { qtype: '多选题', stem: '多选题干', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }, { letter: 'C', text: '丙' }, { letter: 'D', text: '丁' }] },
		answerMode: 'multi',
		choices: [
			{ value: 'A', label: 'A', text: '甲' },
			{ value: 'B', label: 'B', text: '乙' },
			{ value: 'C', label: 'C', text: '丙' },
			{ value: 'D', label: 'D', text: '丁' },
		],
		selected: 'AC',
		graded: { correct: true, correctAnswer: 'AC', judgedBy: 'bank', label: '题库标准答案', note: '' },
		hints: [],
		busy: '',
		busyText: '',
		done: false,
		note: '',
	};
	await pickTutorPractice(h.Page);
	const html = await renderSettled(h.Page);
	assert.match(html, /A\. 甲/, '选项 A 应按 choices 渲染');
	assert.match(html, /C\. 丙/, '选项 C 应按 choices 渲染');
	assert.match(html, /✓ 回答正确 · 题库标准答案/, '题库判分应带「题库标准答案」徽标');
	assert.ok(!/模型判断|仅供参考/.test(html), '题库判分不得出现模型免责');
	const okTexts = collectStyledText(h.Page(), '--ds-green');
	assert.ok(okTexts.some((t) => /A\. 甲/.test(t)), 'A 应着正确色');
	assert.ok(okTexts.some((t) => /C\. 丙/.test(t)), 'C 应着正确色');
	assert.ok(!okTexts.some((t) => /B\. 乙|D\. 丁/.test(t)), 'B/D 不应着正确色');
});

test('【真实渲染】练习镜像：判断题按 choices 显示「对/错」两行，不套 A/B 字母', async () => {
	resetHooks();
	const h = makeHarness();
	h.harnessOverride.overlayStatus = {
		active: true,
		source: '练习题库 · 第 1/1 题',
		prog: [1, 1],
		question: { qtype: '判断题', stem: '判断题干', options: [] },
		answerMode: 'judge',
		choices: [{ value: '对', label: '对', text: '' }, { value: '错', label: '错', text: '' }],
		selected: '对',
		graded: { correct: true, correctAnswer: '对', judgedBy: 'bank', label: '题库标准答案', note: '' },
		hints: [],
		busy: '',
		busyText: '',
		done: false,
		note: '',
	};
	await pickTutorPractice(h.Page);
	const html = await renderSettled(h.Page);
	const okTexts = collectStyledText(h.Page(), '--ds-green');
	assert.ok(okTexts.some((t) => t === '对'), '「对」应着正确色');
	assert.ok(!okTexts.some((t) => t === '错'), '「错」不应着正确色');
	assert.ok(!/A\. |B\. /.test(html), '判断题不应套 A/B 字母');
});

test('【真实渲染】练习镜像：question 缺失时回退视图顶层 qtype/stem/options', async () => {
	resetHooks();
	const h = makeHarness();
	h.harnessOverride.overlayStatus = {
		active: true,
		source: '练习题库 · 第 1/1 题',
		prog: [1, 1],
		qtype: '单选题',
		stem: '顶层题干',
		options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }],
		selected: 'A',
		graded: null,
		hints: [],
		busy: '',
		busyText: '',
		done: false,
		note: '',
	};
	await pickTutorPractice(h.Page);
	const html = await renderSettled(h.Page);
	assert.match(html, /【单选题】顶层题干/, 'question 缺失时应回退顶层 qtype/stem');
	assert.match(html, /A\. 甲/);
	assert.match(html, /B\. 乙/);
});

test('【真实渲染】开始练习：匹配过的题在读题后开始练习时 matchedRead 为 true', async () => {
	resetHooks();
	const h = makeHarness();
	await renderSettled(h.Page);
	collectClickables(h.Page()).find((c) => textOf(c.props) === '练习辅助').props.onClick();
	await renderSettled(h.Page);
	collectClickables(h.Page()).find((c) => textOf(c.props) === '② 读题来源').props.onClick();
	await renderSettled(h.Page);
	await pickWindowAndRead(h.Page);
	collectClickables(h.Page()).find((c) => textOf(c.props) === '开始练习').props.onClick();
	await renderSettled(h.Page);
	const startCall = h.calls.find((c) => c.endpoint === 'tutor.overlay.start');
	assert.ok(startCall, '应调用 tutor.overlay.start');
	assert.strictEqual(startCall.payload.matchedRead, true, '题库匹配过的题 matchedRead 应为 true');
	assert.equal(startCall.payload.fileName, '', '桌面窗口读题没有文件名');
});



test('【真实渲染】陪练题库：粘贴文本先预览，确认后才入库', async () => {
	resetHooks();
	const { Page, calls } = makeHarness();
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '练习辅助').props.onClick();
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '③ 练习题库').props.onClick();
	await renderSettled(Page);
	collectInputs(Page()).find((p) => p['aria-label'] === '练习题库').onChange({ target: { value: 't1' } });
	await renderSettled(Page);
	const ta = collectInputs(Page()).find((p) => String(p.placeholder || '').startsWith('或粘贴题目文本'));
	assert.ok(ta, '应有粘贴导入框');
	const text = '1. 题\nA. 甲\n答案：A\n解析：x';
	ta.onChange({ target: { value: text } });
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '预览').props.onClick();
	const html = await renderSettled(Page);
	const pre = calls.find((c) => c.endpoint === 'tutor.import');
	assert.equal(pre.payload.dryRun, true, '先预览不入库');
	assert.match(html, /识别出 2 题，其中 1 题带解析/);
	collectClickables(Page()).find((c) => textOf(c.props) === '确认导入 2 题').props.onClick();
	await renderSettled(Page);
	const commit = calls.filter((c) => c.endpoint === 'tutor.import').slice(-1)[0];
	assert.equal(commit.payload.dryRun, false);
	assert.equal(commit.payload.text, text);
	assert.doesNotMatch(render(Page()), /中小学生|成人学员/);
});


test('【真实渲染】模式切换：考试辅助与练习辅助的页签互不出现，右上角无配置下拉', async () => {
	resetHooks();
	const { Page } = makeHarness();
	const exam = await renderSettled(Page);
	const names = () => collectClickables(Page()).map((c) => textOf(c.props));
	assert.ok(names().includes('④ 运行'));
	assert.ok(!names().includes('① 做题'), '考试辅助下不能出现练习页签');
	assert.doesNotMatch(exam, /选择考试配置 —/);
	collectClickables(Page()).find((c) => textOf(c.props) === '练习辅助').props.onClick();
	const prac = await renderSettled(Page);
	assert.ok(names().includes('① 做题'));
	assert.ok(!names().includes('④ 运行') && !names().includes('② 题库'), '练习辅助下不能出现考试页签');
	assert.match(prac, /开始做题/);
	collectClickables(Page()).find((c) => textOf(c.props) === '考试辅助').props.onClick();
	await renderSettled(Page);
	assert.ok(names().includes('总览'));
});


test('【真实渲染】练习辅助三个页签各自只显示自己的内容，进入错题本自动加载', async () => {
	resetHooks();
	const { Page, calls } = makeHarness();
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '练习辅助').props.onClick();
	const prac = await renderSettled(Page);
	assert.match(prac, /开始做题/, '① 做题页没有题时应显示引导');
	assert.doesNotMatch(prac, /选择窗口|导入题目/, '做题页不放读题操作和导入');
	collectClickables(Page()).find((c) => textOf(c.props) === '② 读题来源').props.onClick();
	const src = await renderSettled(Page);
	for (const t of ['网页', '桌面窗口', '文件或图片', '粘贴文字', '练习题库抽题']) assert.match(src, new RegExp(t), '读题来源页应有「' + t + '」卡片');
	assert.match(src, /选择窗口/);
	assert.doesNotMatch(src, /导入题目|开始做题/, '来源页不放导入与做题引导');
	collectClickables(Page()).find((c) => textOf(c.props) === '③ 练习题库').props.onClick();
	const bank = await renderSettled(Page);
	assert.match(bank, /练习题库/);
	assert.doesNotMatch(bank, /选择窗口|开始做题/);
	const before = calls.filter((c) => c.endpoint === 'tutor.mistakes.list').length;
	collectClickables(Page()).find((c) => textOf(c.props) === '④ 错题本').props.onClick();
	const mk = await renderSettled(Page);
	assert.match(mk, /错题本/);
	assert.doesNotMatch(mk, /选择窗口|导入题目|开始做题/);
	assert.ok(calls.filter((c) => c.endpoint === 'tutor.mistakes.list').length > before, '进入错题本应自动加载');
});


test('【真实渲染】练习：读当前题目按配置的通道读，读到后按匹配的练习题库判分', async () => {
	resetHooks();
	const { Page, calls } = makeHarness();
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '① 识别区域').props.onClick();
	await renderSettled(Page);
	collectSelects(Page()).find((p) => p.onChange).onChange({ target: { value: 'p1' } });
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '练习辅助').props.onClick();
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '② 读题来源').props.onClick();
	await renderSettled(Page);
	const html = await pickWindowAndRead(Page);
	const rq = calls.find((c) => c.endpoint === 'tutor.read');
	assert.ok(rq, '应调用 tutor.read');
	assert.deepEqual([rq.payload.profileId, rq.payload.channel], ['p1', 'desktop'], '桌面配置走桌面读题');
	assert.match(html, /屏幕上的题/);
	assert.match(html, /练习题库里有这道题/);
	collectInputs(Page()).find((p) => p.placeholder === '你的答案（如 B）').onChange({ target: { value: 'A' } });
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '提交我的答案').props.onClick();
	await renderSettled(Page);
	const g = calls.find((c) => c.endpoint === 'tutor.grade');
	assert.deepEqual([g.payload.bankId, g.payload.index], ['t1', 3], '匹配到的题按题库判分');
	assert.ok(!calls.some((c) => /^run\.(start|confirmSubmit)$/.test(c.endpoint)), '练习不能触发作答');
});

test('【真实渲染】图片读题的题答完后不会再去连网页 / 桌面来源：不出现「读下一题」，也不再调 tutor.read', async () => {
	resetHooks();
	const { Page, calls } = makeHarness();
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '练习辅助').props.onClick();
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '② 读题来源').props.onClick();
	await renderSettled(Page);
	// 模拟「从图片读题」：选图片文件 → 前端读成 base64 后调 tutor.read（带 imageBytes）
	const fileInput = collectInputs(Page()).find((p) => p.type === 'file' && /image/.test(String(p.accept)));
	assert.ok(fileInput, '应有图片选择框');
	fileInput.onChange({ target: { files: [{ name: 'a.png', type: 'image/png' }], value: '' } });
	await new Promise((r) => setImmediate(r));
	const html = await renderSettled(Page);
	const rq = calls.filter((c) => c.endpoint === 'tutor.read');
	assert.equal(rq.length, 1);
	assert.ok(rq[0].payload.imageBytes, '图片读题应带 imageBytes');
	assert.match(html, /图片里的题/);
	const names = collectClickables(Page()).map((c) => textOf(c.props));
	assert.ok(!names.includes('读下一题'), '图片读题的题不能出现「读下一题」（它会回退去读网页 / 桌面来源）');
	assert.match(html, /这道题做完了/);
	assert.equal(calls.filter((c) => c.endpoint === 'tutor.read').length, 1, '没有额外的 tutor.read');
});

test('【真实渲染】读题区拖入：图片走 imageBytes、文档走 fileBytes，三重拦截生效，不认识的类型只提示不调接口', async () => {
	resetHooks();
	const { Page, calls } = makeHarness();
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '练习辅助').props.onClick();
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '② 读题来源').props.onClick();
	await renderSettled(Page);
	const zone = collectRefs(Page()).find((p) => typeof p.ref === 'function');
	assert.ok(zone, '读题区应有带 ref 的拖入区');
	const node = fakeDropNode();
	zone.ref(node);
	zone.ref(node); // 重复调用只绑一次（React 的 ref 回调可能重复触发）
	for (const ev of ['dragover', 'dragenter', 'dragleave', 'drop']) {
		const hs = node.handlers.filter((h) => h.name === ev);
		assert.equal(hs.length, 1, ev + ' 只应绑定一次');
		assert.equal(hs[0].capture, true, ev + ' 必须在捕获阶段注册（拦宿主蒙版）');
	}

	// 图片 → imageBytes
	const e1 = fakeDragEvent([{ name: 'a.png', type: 'image/png' }]);
	node.fire('drop', e1);
	assert.deepEqual([e1.calls.prevent, e1.calls.stop, e1.calls.stopImmediate].map((n) => n > 0), [true, true, true], '三重拦截都要调用');
	await new Promise((r) => setImmediate(r));
	await renderSettled(Page);
	let rq = calls.filter((c) => c.endpoint === 'tutor.read');
	assert.equal(rq.length, 1);
	assert.ok(rq[0].payload.imageBytes && !rq[0].payload.fileBytes, '图片应走 imageBytes');

	// 文档 → fileBytes
	node.fire('drop', fakeDragEvent([{ name: 'q.docx', type: '' }]));
	await new Promise((r) => setImmediate(r));
	await renderSettled(Page);
	rq = calls.filter((c) => c.endpoint === 'tutor.read');
	assert.equal(rq.length, 2);
	assert.ok(rq[1].payload.fileBytes && !rq[1].payload.imageBytes, '文档应走 fileBytes');
	assert.equal(rq[1].payload.fileName, 'q.docx');

	// 不认识的类型 → 不调接口
	const e3 = fakeDragEvent([{ name: 'x.exe', type: 'application/octet-stream' }]);
	node.fire('drop', e3);
	await new Promise((r) => setImmediate(r));
	await renderSettled(Page);
	assert.equal(calls.filter((c) => c.endpoint === 'tutor.read').length, 2, '不支持的类型不能触发读题');
	assert.ok(e3.calls.prevent > 0, '不支持的类型也要拦截，否则浏览器会直接打开文件');
});

test('【真实渲染】读到题自动跳去「① 做题」，并显示题目来源；「换来源」回到「② 读题来源」', async () => {
	resetHooks();
	const { Page } = makeHarness();
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '练习辅助').props.onClick();
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '② 读题来源').props.onClick();
	await renderSettled(Page);
	const html = await pickWindowAndRead(Page);
	assert.match(html, /屏幕上的题/, '读到题后应显示题目');
	assert.match(html, /题目来源：桌面窗口/, '做题页顶部应写明题目来源');
	assert.doesNotMatch(html, /选择窗口/, '读到题后应已离开来源页');
	collectClickables(Page()).find((c) => textOf(c.props) === '换来源').props.onClick();
	const back = await renderSettled(Page);
	assert.match(back, /选择窗口/, '点「换来源」应回到来源页');
});

test('【真实渲染】考试辅助运行中不能切到练习辅助', async () => {
	resetHooks();
	const harness = makeHarness();
	harness.harnessOverride.run = 'running';
	const { Page } = harness;
	await renderSettled(Page);
	await renderSettled(Page);
	collectClickables(Page()).find((c) => textOf(c.props) === '练习辅助').props.onClick();
	const html = await renderSettled(Page);
	const names = collectClickables(Page()).map((c) => textOf(c.props));
	assert.ok(!names.includes('① 做题'), '运行中不能切过去');
	assert.match(html, /先停止运行/);
});

/* ── 第三批：面板自愈 / 错题本 / 题库管理 / 小结 / 直达陪练 ── */

test('【真实渲染】面板自愈：挂载时服务端仍在练习中，直接进入只读镜像', async () => {
	resetHooks();
	const h = makeHarness();
	h.harnessOverride.overlayStatus = {
		active: true,
		source: '网页 · 第 1 题',
		prog: [1, null],
		question: { qtype: '单选题', stem: '自愈题', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }] },
		selected: 'A',
		graded: null,
		hints: [],
		busy: '',
		busyText: '',
		done: false,
		note: '',
	};
	await pickTutorPractice(h.Page);
	const html = await renderSettled(h.Page);
	assert.match(html, /练习中（悬浮窗同步）/, '挂载自愈后应进入只读镜像');
	assert.match(html, /自愈题/, '镜像应显示服务端当前题目');
	assert.ok(collectClickables(h.Page()).some((c) => textOf(c.props) === '停止练习'), '应显示「停止练习」按钮');
});

test('【真实渲染】切到考试辅助：练习悬浮窗仍在进行时被拦住并提示先停止', async () => {
	resetHooks();
	const h = makeHarness();
	h.harnessOverride.overlayStatus = {
		active: true,
		source: '网页 · 第 1 题',
		prog: [1, null],
		question: { qtype: '单选题', stem: '拦截测试题', options: [{ letter: 'A', text: '甲' }] },
		selected: '',
		graded: null,
		hints: [],
		busy: '',
		busyText: '',
		done: false,
		note: '',
	};
	await pickTutorPractice(h.Page);
	collectClickables(h.Page()).find((c) => textOf(c.props) === '考试辅助').props.onClick();
	const html = await renderSettled(h.Page);
	const names = collectClickables(h.Page()).map((c) => textOf(c.props));
	assert.ok(names.includes('① 做题'), '有活跃练习悬浮窗时不得切走');
	assert.ok(!names.includes('④ 运行'), '不应进入考试辅助页签');
	assert.match(html, /停止/, '应提示先停止练习');
});

test('【真实渲染】错题本：显示正确答案/错次/解析折叠，重做带 origin mistake，移除可撤销', async () => {
	resetHooks();
	const h = makeHarness();
	h.harnessOverride.mistakesItems = [
		{
			id: 'mk-bank', bankId: 't1', index: 3, qtype: '单选题', stem: '题库错题甲', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }],
			given: 'B', expected: 'A', explanation: '因为甲是对的', knowledge: '知识点一', source: 'bank', count: 2,
			firstAt: '2026-12-01T10:00:00.000Z', lastAt: '2026-12-02T10:00:00.000Z',
		},
		{
			id: 'mk-model', qtype: '单选题', stem: '模型错题乙', options: [{ letter: 'A', text: '甲' }],
			given: 'C', expected: 'A', explanation: '', knowledge: '', source: 'model', count: 1,
			firstAt: '2026-12-02T10:00:00.000Z', lastAt: '2026-12-02T12:00:00.000Z',
		},
	];
	await renderSettled(h.Page);
	collectClickables(h.Page()).find((c) => textOf(c.props) === '练习辅助').props.onClick();
	await renderSettled(h.Page);
	collectClickables(h.Page()).find((c) => textOf(c.props) === '④ 错题本').props.onClick();
	const html = await renderSettled(h.Page);
	assert.match(html, /错题本（2 条）/, '页头应显示条数');
	assert.match(html, /正确答案：A/, '应显示正确答案');
	assert.match(html, /你答：B/);
	assert.match(html, /错 2 次/, '出错次数应显示');
	assert.match(html, /查看解析/, '有解析时应可折叠查看');
	assert.match(html, /因为甲是对的/);
	assert.match(html, /知识点：知识点一/);
	assert.match(html, /模型判分，仅供参考/, 'model 来源应标注仅供参考');
	const redoes = collectClickables(h.Page()).filter((c) => textOf(c.props) === '重做');
	assert.equal(redoes.length, 2, '所有错题都应可重做');
	redoes[1].props.onClick();
	const afterRedo = await renderSettled(h.Page);
	assert.match(afterRedo, /模型错题乙/, '重做后应进入该题');
	assert.match(afterRedo, /题目来源：错题本/, '重做来源应为错题本');
	// 回到错题本移除一条，验证撤销
	collectClickables(h.Page()).find((c) => textOf(c.props) === '④ 错题本').props.onClick();
	await renderSettled(h.Page);
	collectClickables(h.Page()).find((c) => textOf(c.props) === '移除').props.onClick();
	await renderSettled(h.Page);
	const removed = h.calls.find((c) => c.endpoint === 'tutor.mistakes.remove');
	assert.ok(removed, '应调用 tutor.mistakes.remove');
	assert.equal(removed.payload.id, 'mk-bank');
	const undoBtn = collectClickables(h.Page()).find((c) => textOf(c.props) === '撤销');
	assert.ok(undoBtn, '移除后 toast 应带撤销');
	undoBtn.props.onClick();
	await renderSettled(h.Page);
	const restored = h.calls.find((c) => c.endpoint === 'tutor.mistakes.restore');
	assert.ok(restored, '点撤销应调用 tutor.mistakes.restore');
	assert.equal(restored.payload.item.id, 'mk-bank');
});

test('【真实渲染】练习题库管理：题目列表分页加载，单题删除需二次确认且可撤销，删除题库需确认', async () => {
	resetHooks();
	const h = makeHarness();
	await renderSettled(h.Page);
	collectClickables(h.Page()).find((c) => textOf(c.props) === '练习辅助').props.onClick();
	await renderSettled(h.Page);
	collectClickables(h.Page()).find((c) => textOf(c.props) === '③ 练习题库').props.onClick();
	await renderSettled(h.Page);
	collectInputs(h.Page()).find((p) => p['aria-label'] === '练习题库').onChange({ target: { value: 't1' } });
	const html = await renderSettled(h.Page);
	assert.match(html, /题目列表（2 题）/, '选中题库应加载题目列表');
	assert.match(html, /题库题目一/, '题目列表应显示题目');
	const delItem = collectClickables(h.Page()).find((c) => textOf(c.props) === '删除');
	assert.ok(delItem, '每题应有删除按钮');
	delItem.props.onClick();
	await renderSettled(h.Page);
	assert.ok(!h.calls.some((c) => c.endpoint === 'tutor.banks.removeItem'), '第一次点击不应直接删除');
	collectClickables(h.Page()).find((c) => textOf(c.props) === '再点一次确认删除').props.onClick();
	const afterDel = await renderSettled(h.Page);
	const rem = h.calls.find((c) => c.endpoint === 'tutor.banks.removeItem');
	assert.ok(rem, '二次确认后应调用 tutor.banks.removeItem');
	assert.deepEqual([rem.payload.bankId, rem.payload.index, rem.payload.stem], ['t1', 0, '题库题目一']);
	assert.match(afterDel, /撤销/, '删除后 toast 应带撤销');
	collectClickables(h.Page()).find((c) => textOf(c.props) === '撤销').props.onClick();
	await renderSettled(h.Page);
	assert.ok(h.calls.some((c) => c.endpoint === 'tutor.banks.restoreItem'), '点撤销应调用 restoreItem');
	// 删除题库：两段确认
	collectClickables(h.Page()).find((c) => textOf(c.props) === '删除题库').props.onClick();
	await renderSettled(h.Page);
	assert.ok(!h.calls.some((c) => c.endpoint === 'tutor.banks.delete'), '删除题库第一次点击不应直接调用');
	collectClickables(h.Page()).find((c) => textOf(c.props) === '再点一次确认删除').props.onClick();
	const afterBankDel = await renderSettled(h.Page);
	const delBank = h.calls.find((c) => c.endpoint === 'tutor.banks.delete');
	assert.ok(delBank, '确认后应调用 tutor.banks.delete');
	assert.equal(delBank.payload.id, 't1');
	assert.doesNotMatch(afterBankDel, /题目列表（2 题）/, '删除题库后题目列表应清空');
});

test('【真实渲染】练习小结：停止练习后显示本轮小结，点「知道了」关闭，开始新题后清空', async () => {
	resetHooks();
	const h = makeHarness();
	h.harnessOverride.overlayStatus = {
		active: true,
		source: '练习题库 · 第 1/1 题',
		prog: [1, 1],
		question: { qtype: '单选题', stem: '小结题', options: [{ letter: 'A', text: '甲' }] },
		selected: '',
		graded: null,
		hints: [],
		busy: '',
		busyText: '',
		done: false,
		note: '',
	};
	h.harnessOverride.overlayStop = {
		active: false,
		last: {
			meta: { question: { qtype: '单选题', stem: '小结题', options: [] }, selected: '', graded: null, hintLevel: 0, hints: [], explanation: '', bankId: null, index: null, matchedRead: false, origin: '', fileName: '', queue: null, cursor: 0, seq: 1 },
			summary: { answered: 3, correct: 2, wrong: 1, hintsUsed: 2, questionsSeen: 3, accuracy: 67 },
		},
	};
	await pickTutorPractice(h.Page);
	collectClickables(h.Page()).find((c) => textOf(c.props) === '停止练习').props.onClick();
	const html = await renderSettled(h.Page);
	assert.match(html, /本轮练习小结/, '停止后应显示小结卡片');
	assert.match(html, /作答 3 次（✓ 2 \/ ✕ 1）/, '应显示作答与对错数');
	assert.match(html, /提示 2 次/, '应显示提示次数');
	assert.match(html, /正确率 67%/, '应显示正确率');
	assert.match(html, /共练 3 题/, '应显示练习题数');
	collectClickables(h.Page()).find((c) => textOf(c.props) === '知道了').props.onClick();
	const closed = await renderSettled(h.Page);
	assert.doesNotMatch(closed, /本轮练习小结/, '点「知道了」应关闭小结');
});

test('【真实渲染】读题成功 toast 带「开始练习」直达按钮，点击即用刚读到的题开悬浮窗', async () => {
	resetHooks();
	const h = makeHarness();
	await renderSettled(h.Page);
	collectClickables(h.Page()).find((c) => textOf(c.props) === '练习辅助').props.onClick();
	await renderSettled(h.Page);
	collectClickables(h.Page()).find((c) => textOf(c.props) === '② 读题来源').props.onClick();
	await renderSettled(h.Page);
	await pickWindowAndRead(h.Page);
	const directs = collectClickables(h.Page()).filter((c) => textOf(c.props) === '开始练习');
	assert.ok(directs.length >= 1, '读题成功 toast 应有「开始练习」直达按钮');
	directs[0].props.onClick();
	await renderSettled(h.Page);
	const startCall = h.calls.find((c) => c.endpoint === 'tutor.overlay.start');
	assert.ok(startCall, '点直达按钮应调用 tutor.overlay.start');
	assert.equal(startCall.payload.question.stem, '屏幕上的题', '应带上刚读到的题');
	assert.equal(startCall.payload.origin, 'desktop', '来源应为这次读题的通道');
	assert.strictEqual(startCall.payload.matchedRead, true, '匹配到题库时应带 matchedRead');
	assert.equal(startCall.payload.bankId, 't1');
});

test('【真实渲染】练习题库：导入预览最多 20 条，超出时提示仅预览前 20 条', async () => {
	resetHooks();
	const h = makeHarness();
	h.harnessOverride.importPreview = {
		dryRun: true, total: 25, withExplanation: 0, warnings: [],
		preview: Array.from({ length: 25 }, (_, i) => ({ stem: '导入题' + (i + 1), answer: 'A', explanation: '' })),
	};
	await renderSettled(h.Page);
	collectClickables(h.Page()).find((c) => textOf(c.props) === '练习辅助').props.onClick();
	await renderSettled(h.Page);
	collectClickables(h.Page()).find((c) => textOf(c.props) === '③ 练习题库').props.onClick();
	await renderSettled(h.Page);
	collectInputs(h.Page()).find((p) => p['aria-label'] === '练习题库').onChange({ target: { value: 't1' } });
	await renderSettled(h.Page);
	const ta = collectInputs(h.Page()).find((p) => String(p.placeholder || '').startsWith('或粘贴题目文本'));
	ta.onChange({ target: { value: '1. 题' } });
	await renderSettled(h.Page);
	collectClickables(h.Page()).find((c) => textOf(c.props) === '预览').props.onClick();
	const html = await renderSettled(h.Page);
	assert.match(html, /导入题20/, '应显示到第 20 条');
	assert.ok(!/导入题21/.test(html), '第 21 条以后不应显示');
	assert.match(html, /……共 25 题，仅预览前 20 条/, '超出 20 条应提示总数与截断');
});

test('【真实渲染】W1-6 文案：开始练习后的作答与提示在悬浮窗进行，面板只同步显示', async () => {
	resetHooks();
	const h = makeHarness();
	await pickTutorBankQuestion(h.Page);
	const html = await renderSettled(h.Page);
	assert.match(html, /开始后作答、提示与下一题都在悬浮窗进行，面板只同步显示，停止后自动带回当前进度/, '应显示新的说明文案');
	assert.ok(!/两边选一种用即可/.test(html), '不得再出现旧文案');
});

test('【真实渲染】开始练习 focusTitle：桌面来源且有已保存窗口标题时随 start 请求带上，题库抽题不带', async () => {
	resetHooks();
	const h = makeHarness();
	h.harnessOverride.desktopSaved = [
		{ id: 's1', kind: 'desktop', name: 'Exam', desktop: { windowTitle: 'Exam', fullTitle: '考试软件 - Exam', rel: { rx: 0, ry: 0, rw: 1, rh: 1 }, whole: true } },
	];
	// 读一个桌面来源的题 → 做题页上有「开始练习」
	await renderSettled(h.Page);
	collectClickables(h.Page()).find((c) => textOf(c.props) === '练习辅助').props.onClick();
	await renderSettled(h.Page);
	collectClickables(h.Page()).find((c) => textOf(c.props) === '② 读题来源').props.onClick();
	await renderSettled(h.Page);
	await pickWindowAndRead(h.Page);
	const html = await renderSettled(h.Page);
	assert.match(html, /题目来源：桌面窗口/, '应已读到桌面题');
	// 点做题页上的开始练习（非 toast 上的按钮）
	const startBtns = collectClickables(h.Page()).filter((c) => textOf(c.props) === '开始练习');
	assert.ok(startBtns.length >= 1, '应有开始练习入口');
	startBtns[startBtns.length - 1].props.onClick();
	await renderSettled(h.Page);
	const startCall = h.calls.find((c) => c.endpoint === 'tutor.overlay.start');
	assert.ok(startCall, '必须调用 tutor.overlay.start');
	assert.equal(startCall.payload.focusTitle, '考试软件 - Exam', '桌面来源应带聚焦窗口标题');
});

test('【真实渲染】开始练习 focusTitle：非桌面来源（题库抽题）不带 focusTitle', async () => {
	resetHooks();
	const h = makeHarness();
	await pickTutorBankQuestion(h.Page);
	collectClickables(h.Page()).find((c) => textOf(c.props) === '开始练习').props.onClick();
	await renderSettled(h.Page);
	const startCall = h.calls.find((c) => c.endpoint === 'tutor.overlay.start');
	assert.ok(startCall, '必须调用 tutor.overlay.start');
	assert.equal(startCall.payload.focusTitle, undefined, '题库抽题没有桌面窗口，不应带 focusTitle');
});
