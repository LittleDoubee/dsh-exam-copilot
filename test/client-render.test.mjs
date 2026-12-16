// 整页渲染验证：用一个能真正驱动 useState 的 React 替身，把「拿到数据后」的
// 完整界面渲染出来并断言内容。
//
// 为什么需要这么麻烦：
//   面板能点开、导航项可见，但内容全白。后端 /status 返回 200 数据齐全，
//   所以问题只在客户端渲染层。两类错误都只在真实渲染路径上暴露：
//     1. 组件被当普通函数裸调 → props.children 为 undefined → 内容全丢
//     2. props 为 null 时容器读 props.gap → 抛异常 → 整棵树渲染失败
//   只断言"首屏加载提示"是不够的 —— 必须先让异步 status 落地，再渲染主界面。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT = path.join(HERE, '..', 'lib', 'client.js');

/* ── 可驱动状态的 React 替身 ───────────────────────────────
 * 维护一个全局 hook 游标；每次渲染同一组件时按调用顺序重放 hooks，
 * setState 把值写回槽位并触发一次重渲染。够用且行为接近真实 React。 */
const hookStore = new Map();
let renderKey = null;

const REACT = {
	createElement(type, props, ...children) {
		const flat = [];
		for (const c of children) {
			if (Array.isArray(c)) flat.push(...c);
			else if (c !== null && c !== undefined && c !== false && c !== true) flat.push(c);
		}
		return {
			$$el: true,
			type,
			props: { ...(props ?? {}), ...(flat.length ? { children: flat.length === 1 ? flat[0] : flat } : {}) },
		};
	},
	createContext: () => ({ Provider: 'P', Consumer: 'C' }),
	useState(init) {
		const key = renderKey;
		const slots = hookStore.get(key) ?? { values: [], cursor: 0 };
		hookStore.set(key, slots);
		const i = slots.cursor++;
		if (!(i in slots.values)) slots.values[i] = typeof init === 'function' ? init() : init;
		const setter = (v) => {
			slots.values[i] = typeof v === 'function' ? v(slots.values[i]) : v;
			scheduleRerender();
		};
		return [slots.values[i], setter];
	},
	useEffect(fn) {
		// 首次渲染后立即执行（不实现依赖比较，够用）
		pendingEffects.push(fn);
	},
	useMemo: (fn) => fn(),
	useCallback: (fn) => fn,
	// 与 useState 共用槽位：真实 React 的 ref 跨渲染是同一个对象，每次新建会让「已恢复」这类标记永远回到初值
	useRef(v) {
		const key = renderKey;
		const slots = hookStore.get(key) ?? { values: [], cursor: 0 };
		hookStore.set(key, slots);
		const i = slots.cursor++;
		if (!(i in slots.values)) slots.values[i] = { current: v };
		return slots.values[i];
	},
	useSyncExternalStore: () => ({}),
	Fragment: 'Fragment',
};

let pendingEffects = [];
let rerenderRequested = false;
function scheduleRerender() {
	rerenderRequested = true;
}

function resetHooks() {
	hookStore.clear();
	renderKey = null;
	pendingEffects = [];
	rerenderRequested = false;
}

/** 渲染元素树为 HTML 字符串。
 *  hooks 槽位按「组件身份 + 每次渲染时的实例序列」区分；
 *  这里用组件函数自身作为 key 就够 —— 测试里每棵树只有一个有状态的 Page 组件。 */
function render(node) {
	if (node === null || node === undefined || node === false || node === true) return '';
	if (typeof node === 'string' || typeof node === 'number') return String(node);
	if (Array.isArray(node)) return node.map(render).join('');
	const { type, props } = node;
	if (typeof type === 'function') {
		const prevKey = renderKey;
		const prevCursor = hookStore.get(type)?.cursor ?? 0;
		renderKey = type;
		// 每次进入组件重置该组件的游标，保证 hook 顺序稳定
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
	const inner = render(props?.children);
	const extras = [];
	for (const k of ['value', 'placeholder']) {
		const v = props?.[k];
		if (typeof v === 'string' && v) extras.push(v);
	}
	return '<' + type + '>' + extras.join(' ') + inner + '</' + type + '>';
}

/** 递归找出树里所有 onClick 处理器（模拟点击用）。 */
function collectHandlers(node, out = []) {
	if (node === null || node === undefined) return out;
	if (Array.isArray(node)) {
		for (const n of node) collectHandlers(n, out);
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
		return collectHandlers(out2, out);
	}
	if (props?.onClick) out.push({ props, node });
	collectHandlers(props?.children, out);
	return out;
}

/** 找到文本匹配某关键字的按钮并"点击"它。 */
async function clickByText(component, keyword) {
	// 反复读当前 UI，找含关键字的可点击元素
	const tree = component();
	const handlers = collectHandlers(tree);
	for (const h of handlers) {
		const kids = h.props.children;
		const text = typeof kids === 'string' ? kids : Array.isArray(kids) ? kids.filter((k) => typeof k === 'string').join('') : '';
		if (text.includes(keyword)) {
			// 补齐真实事件对象常用的方法（<a> 链接的处理器会调 preventDefault）
			h.props.onClick({ target: { value: '' }, preventDefault() {}, stopPropagation() {} });
			return true;
		}
	}
	return false;
}
async function renderSettled(component, maxRounds = 12) {
	let html = '';
	for (let i = 0; i < maxRounds; i++) {
		rerenderRequested = false;
		const effects = pendingEffects;
		pendingEffects = [];
		html = render(component());
		// 执行 effect（其中可能有 fetch → setState）
		for (const fn of effects) {
			try {
				fn();
			} catch {
				/* effect 失败不该影响渲染断言 */
			}
		}
		// 让 microtask 落地（fetch 桩是 Promise）
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();
		if (!rerenderRequested && i > 0) break;
	}
	return html;
}

/* ── 桩数据（形状必须与 lib/index.js 的 status 一致） ── */
const STATUS = {
	pluginVersion: '0.1.0',
	dataDir: 'data',
	pythonPath: 'python',
	pythonProbe: { python: 'python', ok: true },
	engineRunning: true,
	engine: { ok: true, version: '0.1.0', paused: true, ocrEngines: ['windows', 'rapid'], screen: { w: 1920, h: 1080 } },
	lastError: null,
	uptimeMs: 1000,
};

const PROFILES = [{ id: 'p1', name: '默认配置', channel: 'screen', zoneCount: 3, updatedAt: null }];

const PROFILE = {
	id: 'p1',
	name: '默认配置',
	channel: 'screen',
	display: { w: 1920, h: 1080, dpiScale: 1 },
	zones: [
		{ role: 'question', x: 10, y: 20, w: 300, h: 200 },
		{ role: 'options', x: 10, y: 240, w: 300, h: 180 },
		{ role: 'progress', x: 10, y: 430, w: 80, h: 30 },
	],
};

/** over：按接口名覆盖返回值（值或 (body) => 值）；calls：记录每次请求，供断言入参。 */
function makeFetch(over = {}, calls = []) {
	return async (url, opts) => {
		let body = {};
		try {
			body = JSON.parse(opts?.body ?? '{}');
		} catch {
			body = {};
		}
		const ep = body.endpoint;
		calls.push({ ep, body });
		let value = {};
		if (Object.prototype.hasOwnProperty.call(over, ep)) value = typeof over[ep] === 'function' ? over[ep](body) : over[ep];
		else if (ep === 'status') value = STATUS;
		else if (ep === 'profiles.list') value = PROFILES;
		else if (ep === 'profiles.get') value = PROFILE;
		else if (ep === 'zones.meta') value = { roles: ['question', 'options', 'progress'], required: ['question', 'options'] };
		return { ok: true, json: async () => ({ ok: true, value }) };
	};
}

function loadComponent(over, calls) {
	let captured = null;
	const window = {
		__ModuleLoader__: { load: ({ factory }) => { captured = factory((n) => (n === 'react' ? REACT : {})); } },
		setTimeout: () => 0,
		prompt: () => 'x',
	};
	const code = fs.readFileSync(CLIENT, 'utf8');
	new Function('window', 'console', 'fetch', code)(window, { error() {}, log() {}, warn() {} }, makeFetch(over, calls));

	let component = null;
	captured.apply({
		slots: {
			inject: (n, fn) => fn(),
			// 按插槽名取主面板组件：apply 依次注册三处（侧栏图标、main、运行常驻条），
			// 只记最后写入者会随注册顺序变化拿到别的组件。
			register: (s, c) => { if (s.name === 'main') component = c; return () => {}; },
		},
	});
	return component;
}

test('首屏渲染可见加载提示（不是空白）', async () => {
	resetHooks();
	const Page = loadComponent();
	// 首屏：effect 还没跑完，status 为 null
	const html = render(Page());
	assert.ok(html.length > 0, '不能渲染出空字符串');
	assert.match(html, /正在读取状态/, '应显示加载提示');
});

test('数据落地后渲染出完整主界面（白屏故障的正面回归）', async () => {
	resetHooks();
	const Page = loadComponent();
	const html = await renderSettled(Page);

	assert.ok(html.length > 0, '主界面不能是空壳');
	// 标题与页签必须在
	assert.match(html, /考试助手/, '缺标题');
	assert.match(html, /总览/, '缺总览页签');
	assert.match(html, /区域/, '缺区域页签');
	assert.match(html, /题库/, '缺题库页签');
	// 引擎状态与按钮必须在
	assert.match(html, /引擎运行中/, '缺引擎状态');
	assert.match(html, /启动引擎/, '缺启动按钮');
	assert.match(html, /停止引擎/, '缺停止按钮');
	// 从 status 来的动态数据必须显示
	assert.match(html, /1920×1080/, '缺屏幕尺寸');
	assert.match(html, /windows\+rapid/, '缺 OCR 引擎列表');
});

test('渲染全程不抛异常', async () => {
	resetHooks();
	const Page = loadComponent();
	await assert.doesNotReject(async () => {
		await renderSettled(Page);
	});
});

/** 逐个页签真实渲染：点一下页签，渲染，断言关键控件存在。
 *
 *  这是 S2 新增运行页的正面回归 —— 上次白屏就是因为没有测"渲染出来的内容"。 */
	test('逐个页签渲染：每个页签都有内容', async () => {
	resetHooks();
	const component = loadComponent();
	await renderSettled(component); // 先让 status 落地

	// 提示词页已移除（唯一被消费的 prompts.answer 已并入模型页）
	const tabs = ['总览', '① 识别区域', '② 题库', '③ 解题模型', '④ 运行'];

	for (const name of tabs) {
		const clicked = await clickByText(component, name);
		assert.equal(clicked, true, `应能点到页签「${name}」`);
		rerenderRequested = false;
		const html = await renderSettled(component, 4);
		assert.ok(html.length > 0, `页签「${name}」渲染为空`);
	}

	// 最后停在「运行」页：提交闸门已迁到这里
	const runHtml = await renderSettled(component, 4);
	assert.match(runHtml, /提交/, '运行页必须有提交闸门区块');
	assert.match(runHtml, /误交卷不可撤销/, '提交区块必须带高危提示');
	assert.doesNotMatch(runHtml, /急停与提交/, '「急停与提交」这一块的标题已改为「提交」');

	// 安全页整个移除：截图留存与急停方式说明不再存在于任何页签
	assert.doesNotMatch(runHtml, /截图留存/, '截图留存随安全页一并移除');
	assert.doesNotMatch(runHtml, /急停方式/, '急停方式说明随安全页一并移除');
});

/* ── 新手向导 ─────────────────────────────────────────────
 * 异步处理器里是 fetch → json → setState 的多级 Promise，renderSettled 的三次
 * microtask 不一定够，点击后先用 setImmediate 把宏任务队列排空再渲染。 */
async function flush() {
	for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}
async function clickAndRender(component, text) {
	const clicked = await clickByText(component, text);
	assert.equal(clicked, true, `应能点到「${text}」`);
	await flush();
	return renderSettled(component, 6);
}
const ENV_READY = {
	pythonOk: true,
	packages: [{ key: 'pillow', installed: true, required: true }],
	missing: [],
	installCommand: '',
	ready: true,
};
const TRY_OK = { ok: true, channel: 'web', question: { qtype: '单选', stem: '1+1=?', opts: [{ letter: 'A', text: '2' }] } };
/** 有状态的设置桩：settings.save 的 patch 会被后续 settings.get 读到（桩 hooks 每次渲染都重跑 effect，与真实后端行为对齐）。 */
function statefulSettings() {
	let settings = {};
	return {
		'settings.get': () => settings,
		'settings.save': (body) => {
			// dshec_call 发的是 { endpoint, payload }，patch 在 payload 里
			const patch = body?.payload?.patch ?? {};
			settings = { ...settings, ...patch, onboarding: { ...(settings.onboarding ?? {}), ...(patch.onboarding ?? {}) } };
			return settings;
		},
	};
}
function saves(calls, ep) {
	return calls.filter((c) => c.ep === ep).map((c) => JSON.stringify(c.body));
}

test('向导：未完成时总览页显示「第一次使用？」提示，完成后不显示', async () => {
	resetHooks();
	let html = await renderSettled(loadComponent({ 'settings.get': {} }, []));
	await flush();
	assert.match(html, /第一次使用/, '未完成向导应显示提示');
	assert.match(html, /开始向导/);
	assert.match(html, /启动引擎/, '提示不得挤掉总览原内容');

	resetHooks();
	const done = loadComponent({ 'settings.get': { onboarding: { wizardDone: true } } }, []);
	await renderSettled(done);
	await flush();
	html = await renderSettled(done, 4);
	assert.doesNotMatch(html, /第一次使用/, '已完成向导不应再提示');
});

test('向导：开始 → 环境检查 → 下一步 → 上一步', async () => {
	resetHooks();
	const c = loadComponent({ 'settings.get': {}, 'env.check': ENV_READY }, []);
	await renderSettled(c);
	await flush();
	let html = await clickAndRender(c, '开始向导');
	assert.match(html, /第 1 步：检查运行环境/);
	html = await clickAndRender(c, '开始检查');
	assert.match(html, /环境就绪/);
	html = await clickAndRender(c, '下一步');
	assert.match(html, /第 2 步/);
	assert.match(html, /网页考试/);
	assert.match(html, /稳妥/);
	html = await clickAndRender(c, '上一步');
	assert.match(html, /第 1 步/);
});

test('向导：走完全程后「完成并开始」写入 wizardDone 与稳妥档预设', async () => {
	resetHooks();
	const calls = [];
	const c = loadComponent({ 'settings.get': {}, 'env.check': ENV_READY, 'wizard.tryRead': TRY_OK, 'settings.save': {}, 'profiles.save': {} }, calls);
	await renderSettled(c);
	await flush();
	await clickAndRender(c, '开始向导');
	await clickAndRender(c, '开始检查');
	await clickAndRender(c, '下一步');
	let html = await clickAndRender(c, '下一步');
	assert.match(html, /第 3 步：试读一题/);
	html = await clickAndRender(c, '试读');
	assert.match(html, /1\+1=\?/, '应显示试读到的题干');
	assert.match(html, /读到了/);
	html = await clickAndRender(c, '下一步');
	assert.match(html, /第 4 步：完成/);
	await clickAndRender(c, '完成并开始');

	const s = saves(calls, 'settings.save');
	assert.ok(s.some((b) => /"wizardDone":true/.test(b) && /"preset":"safe"/.test(b) && /"channel":"web"/.test(b)), `settings.save 入参不对：${s.join(' | ')}`);
	const p = saves(calls, 'profiles.save');
	for (const b of p) assert.match(b, /"lowConfidenceMode":"pause"/, '稳妥档应写 lowConfidenceMode=pause');
});

test('向导：「不再提示」与「跳过向导」都记为 skipped', async () => {
	resetHooks();
	let calls = [];
	let c = loadComponent(statefulSettings(), calls);
	await renderSettled(c);
	await flush();
	let html = await clickAndRender(c, '不再提示');
	assert.doesNotMatch(html, /第一次使用/, '点「不再提示」后提示应立即消失');
	assert.ok(saves(calls, 'settings.save').some((b) => /"skipped":true/.test(b) && /"wizardDone":true/.test(b)));

	resetHooks();
	calls = [];
	c = loadComponent(statefulSettings(), calls);
	await renderSettled(c);
	await flush();
	await clickAndRender(c, '开始向导');
	html = await clickAndRender(c, '跳过向导');
	assert.match(html, /启动引擎/, '跳过后应回到总览');
	assert.ok(saves(calls, 'settings.save').some((b) => /"skipped":true/.test(b)));
});

test('记住选择：重新打开时恢复上次的配置与页签', async () => {
	resetHooks();
	const calls = [];
	const c = loadComponent({ 'settings.get': { onboarding: { wizardDone: true }, ui: { activeId: 'p-remember', tab: 'zones' } } }, calls);
	await renderSettled(c);
	await flush();
	const html = await renderSettled(c, 6);
	assert.ok(calls.some((x) => x.ep === 'profiles.get' && x.body?.payload?.id === 'p-remember'), '应按记住的 id 拉配置');
	assert.match(html, /考试配置/, '应直接回到区域页');
});

test('记住选择：记住的配置已被删除时当作没选，不报错', async () => {
	resetHooks();
	const calls = [];
	const c = loadComponent({ 'settings.get': { onboarding: { wizardDone: true }, ui: { activeId: 'gone', tab: 'zones' } }, 'profiles.get': null }, calls);
	await renderSettled(c);
	await flush();
	await renderSettled(c, 6);
	await flush();
	assert.ok(saves(calls, 'settings.save').some((b) => /"activeId":""/.test(b)), '应把失效的 activeId 清空');
});

test('记住选择：切换页签会写入设置', async () => {
	resetHooks();
	const calls = [];
	const c = loadComponent({ 'settings.get': { onboarding: { wizardDone: true } } }, calls);
	await renderSettled(c);
	await flush();
	await clickAndRender(c, '② 题库');
	await flush();
	assert.ok(saves(calls, 'settings.save').some((b) => /"tab":"bank"/.test(b)), '切到题库后应记住 tab=bank');
});

test('题库页：手动添加一题表单可展开，提交走 banks.addItem', async () => {
	resetHooks();
	const calls = [];
	const c = loadComponent({ 'settings.get': { onboarding: { wizardDone: true }, ui: { tab: 'bank' } }, 'banks.list': { banks: [{ id: 'b1', name: '库1', count: 0 }] }, 'banks.addItem': { added: 1 } }, calls);
	await renderSettled(c);
	await flush();
	let html = await renderSettled(c, 6);
	assert.match(html, /手动添加一题/, '题库页应有手动添加入口');
	html = await clickAndRender(c, '手动添加一题');
	assert.match(html, /填空\/问答/, '展开后应能选题型');
	assert.match(html, /添加到题库/);
});
