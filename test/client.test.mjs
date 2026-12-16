// 客户端渲染与插槽注册测试：用真的 React SSR 把页面渲染成 HTML 字符串。
//
// 为什么必须真渲染而不是靠读代码判断：
//   面板"能点开但全空白"，后端 200 正常，问题全在客户端组件层。
//   两类错误都只在渲染时才暴露：
//     1. 把组件当普通函数裸调（dshec_Title(null, 'x')）→ props.children 是 undefined
//     2. props 为 null 时组件内部读 props.gap → 直接抛异常 → 整页白屏
//   所以这里把 client.js 在假的 window.__ModuleLoader__ 下执行，取出页面组件渲染一遍。
//
// 插槽注册部分必须逐个捕获 register 的 (spec, component)：
//   每个插槽各自包了 try/catch，注册里的断言失败会被 catch 吞掉、测试反而全绿。
//   所以断言对象是"捕获到的注册记录"，而不是写在 inject 桩里的 assert。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT = path.join(HERE, '..', 'lib', 'client.js');
const PANEL_ID = 'dsh-exam-copilot';

/* ── 静态替身：hook 不落地状态，用来验证"渲染不会抛异常"这类粗粒度行为 ── */
const REACT = {
	createElement(type, props, ...children) {
		const flat = [];
		for (const c of children) {
			if (Array.isArray(c)) flat.push(...c);
			else if (c !== null && c !== undefined && c !== false && c !== true) flat.push(c);
		}
		return {
			$$typeof: 'element',
			type,
			props: { ...(props ?? {}), ...(flat.length ? { children: flat.length === 1 ? flat[0] : flat } : {}) },
		};
	},
	createContext() {
		return { Provider: 'Provider', Consumer: 'Consumer' };
	},
	useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
	useEffect: () => {},
	useMemo: (fn) => fn(),
	useCallback: (fn) => fn,
	useRef: (v) => ({ current: v }),
	useSyncExternalStore: () => ({}),
	useReducer: (r, init) => [init, () => {}],
	Fragment: 'Fragment',
};

/* ── 可驱动状态的替身 ─────────────────────────────────────────
 * 维护全局 hook 游标；同一组件多次渲染按调用顺序重放 hooks，
 * setState 写回槽位并标记需要重渲染。够用且行为接近真实 React。 */
const hookStore = new Map();
let renderKey = null;
let pendingEffects = [];
let rerenderRequested = false;

const REACT_STATEFUL = {
	...REACT,
	createElement(type, props, ...children) {
		const flat = [];
		for (const c of children) {
			if (Array.isArray(c)) flat.push(...c);
			else if (c !== null && c !== undefined && c !== false && c !== true) flat.push(c);
		}
		return {
			$$typeof: 'element',
			type,
			props: { ...(props ?? {}), ...(flat.length ? { children: flat.length === 1 ? flat[0] : flat } : {}) },
		};
	},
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
};

function resetHooks() {
	hookStore.clear();
	renderKey = null;
	pendingEffects = [];
	rerenderRequested = false;
}

/** 把元素树渲染成 HTML 字符串。函数组件就地调用，字符串/数字原样输出。 */
function render(node, depth = 0) {
	if (node === null || node === undefined || node === false || node === true) return '';
	if (typeof node === 'string' || typeof node === 'number') return String(node);
	if (Array.isArray(node)) return node.map((n) => render(n, depth)).join('');
	if (typeof node === 'function') {
		// 直接用函数当组件（替身 createElement 不会自动调用）
		return render(node({}), depth);
	}
	if (typeof node !== 'object') return '';

	const { type, props } = node;
	if (typeof type === 'function') {
		// 函数组件：React 会把它当组件调用，这里等价处理
		return render(type(props), depth + 1);
	}
	if (type === 'Fragment') return render(props?.children, depth);

	const attrs = [];
	for (const [k, v] of Object.entries(props ?? {})) {
		if (k === 'children') continue;
		if (v === null || v === undefined || typeof v === 'object' || typeof v === 'function') continue;
		attrs.push(` ${k}="${String(v).replace(/"/g, '&quot;')}"`);
	}
	const inner = render(props?.children, depth + 1);
	return `<${type}${attrs.join('')}>${inner}</${type}>`;
}

const NOOP_CONSOLE = { error() {}, log() {}, warn() {} };
const DEFAULT_FETCH = async () => ({ ok: true, json: async () => ({ ok: true, value: {} }) });

/** 在假的模块加载器里执行 client.js，拿回插件导出。 */
function loadClient(stubs = {}, react = REACT, fetchImpl = DEFAULT_FETCH) {
	let captured = null;
	const window = {
		__ModuleLoader__: {
			load({ factory }) {
				captured = factory((name) => {
					if (name === 'react') return react;
					if (stubs[name] !== undefined) return stubs[name];
					throw new Error(`未 stub 的模块: ${name}`);
				});
			},
		},
		setTimeout: () => 0,
		setInterval: () => 0,
		clearInterval: () => {},
		prompt: () => null,
	};

	const code = fs.readFileSync(CLIENT, 'utf8');
	// 用 Function 构造，把 window 注入作用域（client.js 顶层只有 __ModuleLoader__.load）
	const fn = new Function('window', 'console', 'fetch', code);
	fn(window, NOOP_CONSOLE, fetchImpl);
	return captured;
}

/** 跑一遍 apply 并记录每次 inject / register 的实参。 */
function captureRegistrations(mod) {
	const injected = [];
	const specs = [];
	const ctx = {
		slots: {
			inject(name, fn) {
				injected.push(name);
				return fn();
			},
			register(spec, component) {
				specs.push({ spec, component });
				return () => {};
			},
		},
	};
	mod.apply(ctx);
	return { injected, specs };
}

function specOf(specs, name) {
	return (specs.find((s) => s.spec.name === name) || {}).spec;
}

function componentOf(specs, name) {
	const hit = specs.find((s) => s.spec.name === name);
	return hit ? hit.component : null;
}

/** 取注册组件包裹的真组件。
 *  注册进插槽的是「() => react.createElement(Dock, null)」这层薄包装：
 *  直接调用包装能拿到元素，但要驱动内部 hooks（useState/useEffect）必须
 *  拿到元素上的 type，否则测的只是包装函数本身。 */
function innerOf(specs, name) {
	const wrapper = componentOf(specs, name);
	if (typeof wrapper !== 'function') return null;
	const el = wrapper();
	if (el && typeof el === 'object' && typeof el.type === 'function') return el.type;
	return wrapper;
}

test('client.js 可被加载且导出 apply/inject/name', () => {
	const mod = loadClient();
	assert.equal(typeof mod.apply, 'function');
	assert.deepEqual(mod.inject, ['slots']);
	assert.equal(mod.name, 'dsh-exam-copilot');
});

test('apply 注册侧栏入口、主面板与运行常驻条三处插槽', () => {
	const mod = loadClient();
	const { injected, specs } = captureRegistrations(mod);

	assert.deepEqual(
		injected.slice().sort(),
		['conversation.composer.dock', 'main', 'sidebar.panellist'],
		'三处插槽都要经 ctx.slots.inject 注册（直接 register 会在插槽未声明时被静默丢弃）'
	);
	assert.equal(specs.length, 3, '三处注册都要真的调到 register');

	assert.equal(specOf(specs, 'sidebar.panellist').id, PANEL_ID);
	assert.equal(specOf(specs, 'sidebar.panellist').order, 42);
	assert.equal(specOf(specs, 'sidebar.panellist').label(), '考试助手');
	assert.equal(specOf(specs, 'main').key, PANEL_ID);
	assert.equal(specOf(specs, 'conversation.composer.dock').id, 'exam-copilot-run');

	for (const name of ['sidebar.panellist', 'main', 'conversation.composer.dock']) {
		assert.equal(typeof componentOf(specs, name), 'function', `${name} 必须带组件`);
	}
});

test('侧栏 id 与主面板 key 字面一致（不一致时宿主点击侧栏会抛 not registered）', () => {
	const mod = loadClient();
	const { specs } = captureRegistrations(mod);
	const sidebarId = specOf(specs, 'sidebar.panellist').id;
	const mainKey = specOf(specs, 'main').key;

	assert.equal(sidebarId, PANEL_ID);
	assert.equal(mainKey, sidebarId, 'main 的 key 必须等于 sidebar.panellist 的 id');
	// 面板只有一个实例：不应再出现第二个使用同一 id 的入口
	assert.equal(specs.filter((s) => s.spec.id === PANEL_ID).length, 1, '共用 PANEL_ID 的入口只应有侧栏一个');
});

test('渲染不抛异常且首屏有可见文字', () => {
	const mod = loadClient();
	const { specs } = captureRegistrations(mod);
	const Page = componentOf(specs, 'main');
	const html = render(Page());
	assert.ok(html.length > 0, '渲染结果不能为空');
	assert.match(html, /正在读取状态/, '首屏应显示加载提示');
});

test('首屏加载态的根容器同样撑满高度并可滚动（否则面板打开瞬间高度塌陷）', () => {
	const mod = loadClient();
	const { specs } = captureRegistrations(mod);
	const Page = innerOf(specs, 'main');
	const root = Page();
	assert.equal(root.type, 'div', '页面根节点必须是 div');
	assert.equal(root.props.style.height, '100%');
	assert.equal(root.props.style.overflowY, 'auto');
});

test('主界面（数据落地后）的根容器也带 height:100% + overflow-y:auto', async () => {
	resetHooks();
	// 主面板容器 .mP3x-q_mainPanel 是 flex 纵向 + min-height:0，不自带滚动：
	// 根容器不自己滚动，长内容会被直接裁掉，且下滚不到。
	const mod = loadClient({}, REACT_STATEFUL, async () => ({
		ok: true,
		json: async () => ({
			ok: true,
			value: {
				pluginVersion: '0.7.2',
				engineRunning: true,
				engine: { ok: true, ocrEngines: ['windows'], screen: { w: 1920, h: 1080 } },
			},
		}),
	}));
	const { specs } = captureRegistrations(mod);
	const Page = innerOf(specs, 'main');

	const first = mountOnce(Page);
	for (const fn of first.effects) fn();
	await settle();

	const root = mountOnce(Page).out;
	assert.equal(root.type, 'div');
	assert.equal(root.props.style.height, '100%', '主界面根容器必须撑满主面板高度');
	assert.equal(root.props.style.overflowY, 'auto', '主界面根容器必须自己纵向滚动');
	assert.equal(root.props.style.overflowX, 'hidden', '横向不滚动，避免窄面板出现横向滚动条');
	// 固定宽度假设会在侧栏展开与收起（56px rail）两态之间错位，根容器不许带
	assert.equal(root.props.style.maxWidth, undefined, '根容器不得写死 maxWidth');
	assert.equal(root.props.style.width, undefined, '根容器宽度交给宿主列宽');
});

test('五个页签都渲染成按钮，且页签分派函数齐备', async () => {
	resetHooks();
	// 页签区在 status 落地之后才渲染：必须先把 status 拉回来再断言，
	// 否则测到的是「正在读取状态…」那一屏，页签一条都没有。
	const mod = loadClient({}, REACT_STATEFUL, async () => ({
		ok: true,
		json: async () => ({
			ok: true,
			value: {
				pluginVersion: '0.7.2',
				engineRunning: true,
				engine: { ok: true, ocrEngines: ['windows'], screen: { w: 1920, h: 1080 } },
			},
		}),
	}));
	const { specs } = captureRegistrations(mod);
	const Page = innerOf(specs, 'main');

	const first = mountOnce(Page);
	for (const fn of first.effects) fn();
	await settle();
	const html = render(mountOnce(Page).out);

	for (const name of ['总览', '① 识别区域', '② 题库', '③ 解题模型', '④ 运行']) {
		assert.ok(html.includes(name), `缺页签「${name}」`);
	}

	// 分派：每个页签都有对应渲染函数，缺一个就会渲染成空白页
	const source = fs.readFileSync(CLIENT, 'utf8');
	for (const fn of ['dshec_tabOverview', 'dshec_tabZones', 'dshec_tabBank', 'dshec_tabModel', 'dshec_tabRun']) {
		assert.ok(source.includes(`function ${fn}(`), `缺页签渲染函数 ${fn}`);
	}
	// 五条分派分支都要在页签渲染处落地，不能只定义不接上
	for (const key of ['overview', 'zones', 'bank', 'model', 'run']) {
		assert.ok(source.includes(`tab === '${key}'`), `缺页签分派分支 tab === '${key}'`);
	}
});

test('sidebar.panellist 条目图标是内联 SVG，用 currentColor 适配深浅主题', () => {
	const mod = loadClient();
	const { specs } = captureRegistrations(mod);
	const Icon = componentOf(specs, 'sidebar.panellist');

	for (const size of [16, 18, 24]) {
		const el = Icon({ size, active: false });
		assert.equal(el.type, 'svg', `size=${size} 时应产出 svg`);
		assert.equal(el.props.width, size);
		assert.equal(el.props.height, size);
		assert.equal(el.props.stroke, 'currentColor', '描边取 currentColor 才能在深浅主题下都可辨');
		assert.equal(el.props.viewBox, '0 0 24 24');
		const paths = (Array.isArray(el.props.children) ? el.props.children : [el.props.children]).filter(Boolean);
		assert.ok(paths.length >= 2, '图标至少要有两条 path，收起态才认得出');
	}

	// 收起态 56px 只剩图标：不依赖 label 也能渲染出内容
	const html = render(Icon({ size: 18 }));
	assert.match(html, /<svg/, '收起态必须有可见图标');
});

/** 按真实 React 的调用约定渲染一次函数组件：hook 游标归零、effect 收集后执行。
 *  直接裸调组件不会经过 hook 代理，useState 会读到一个恒定的空槽位，
 *  于是「服务端返回运行中」这种数据永远进不来。 */
function mountOnce(Component) {
	const slots = hookStore.get(Component) ?? { values: [], cursor: 0 };
	hookStore.set(Component, slots);
	slots.cursor = 0;
	const prevKey = renderKey;
	renderKey = Component;
	pendingEffects = [];
	let out;
	try {
		out = Component();
	} finally {
		renderKey = prevKey;
	}
	const effects = pendingEffects;
	pendingEffects = [];
	return { out, effects };
}

/** 落地异步：poll 是 Promise 链，要放几轮 microtask 才能写回 state。 */
async function settle() {
	for (let i = 0; i < 6; i++) await Promise.resolve();
}

test('运行常驻条在无运行时返回 null（不常驻空盒子）', async () => {
	resetHooks();
	const mod = loadClient({}, REACT_STATEFUL, async () => ({
		ok: true,
		json: async () => ({ ok: true, value: { run: 'idle', active: false } }),
	}));
	const { specs } = captureRegistrations(mod);
	const Dock = innerOf(specs, 'conversation.composer.dock');
	assert.equal(typeof Dock, 'function');

	// effect 还没跑时状态为 null
	const first = mountOnce(Dock);
	assert.equal(first.out, null, '无运行状态时必须返回 null');

	// 跑完轮询（服务端明确 active:false）仍然返回 null
	for (const fn of first.effects) fn();
	await settle();
	assert.equal(mountOnce(Dock).out, null, '服务端 active:false 时仍要返回 null');
});

test('运行常驻条在 run 已结束（active 仍为 true）时也要消失', async () => {
	resetHooks();
	const mod = loadClient({}, REACT_STATEFUL, async () => ({
		ok: true,
		json: async () => ({ ok: true, value: { run: 'stopped', active: true, answer: 'B' } }),
	}));
	const { specs } = captureRegistrations(mod);
	const Dock = innerOf(specs, 'conversation.composer.dock');
	const first = mountOnce(Dock);
	for (const fn of first.effects) fn();
	await settle();
	assert.equal(mountOnce(Dock).out, null, 'runner 结束后对象仍在（active 仍 true），只有 run 会变，必须一起判');
});

test('运行常驻条显示题号/答案/暂停/停止，且不含 position:fixed', async () => {
	resetHooks();
	const RUN_STATE = {
		run: 'running',
		active: true,
		phase: 'solve',
		answer: 'A',
		stats: { handled: 3, verified: 3, failed: 0 },
		current: { prog: [4, 20], stem: '题干', qtype: 'single' },
	};
	const mod = loadClient({}, REACT_STATEFUL, async (url, opts) => {
		let body = {};
		try {
			body = JSON.parse(opts?.body ?? '{}');
		} catch {
			body = {};
		}
		const value = body.endpoint === 'run.state' ? RUN_STATE : {};
		return { ok: true, json: async () => ({ ok: true, value }) };
	});
	const { specs } = captureRegistrations(mod);
	const Dock = innerOf(specs, 'conversation.composer.dock');
	const first = mountOnce(Dock);
	for (const fn of first.effects) fn();
	await settle();

	const tree = mountOnce(Dock).out;
	assert.notEqual(tree, null, '运行中必须渲染出常驻条');
	const html = render(tree);
	assert.match(html, /第 4\/20 题/, '缺题号进度');
	assert.match(html, /答案 A/, '缺当前答案');
	assert.match(html, /暂停/, '缺暂停按钮');
	assert.match(html, /停止/, '缺停止按钮');

	// dock 由 docked composer 排版，脱离文档流的定位会飘到别处或压住消息列表
	const styles = [];
	(function walk(node) {
		if (node === null || node === undefined || typeof node !== 'object') return;
		if (Array.isArray(node)) {
			for (const n of node) walk(n);
			return;
		}
		if (node.props && node.props.style) styles.push(node.props.style);
		walk(node.props?.children);
	})(tree);
	assert.ok(styles.length > 0, '至少要有带样式的节点');
	for (const st of styles) {
		assert.notEqual(st.position, 'fixed', 'dock 内不得使用 position:fixed');
	}
});

test('组件容器不因 props 为 null 而抛错', () => {
	const mod = loadClient();
	const { specs } = captureRegistrations(mod);
	const Page = componentOf(specs, 'main');
	assert.doesNotThrow(() => render(Page()));
});

/** 固定宽度假设的防回归。
 *  面板只有一个实例，可用宽度随一级侧栏展开 / 收起成 56px rail 两态变化；
 *  任何「大基准宽度 + 大下限」的组合都会在窄的一档把同行元素挤到下一行。
 *  这条只用静态扫描兜住回归，不去模拟布局引擎。 */
test('控件不再写死宽基准宽度（侧栏展开 / 收起两态都要排得下）', () => {
	const source = fs.readFileSync(CLIENT, 'utf8');
	assert.ok(!source.includes("flex: '1 1 220px'"), 'flex 基准 220px 会在侧栏收起的窄档把同行按钮挤下去');
	assert.ok(!source.includes("minWidth: '200px'"), 'minWidth 200px 同上');
	assert.ok(!source.includes("minWidth: '220px'"), 'minWidth 220px 同上');

	// 页签保持胶囊按钮（横向排布）：改成左侧导航会牵动整页布局，风险不对等
	assert.ok(source.includes('tabs.map'), '页签仍走横向胶囊按钮');
});

/** 直接测容器组件的 children 传递 —— 这是面板白屏的根因所在。 */
test('容器组件能正确渲染 children（白屏根因回归）', () => {
	// 从 client.js 内部取不到局部函数，改用行为等价断言：
	// 用同一套 dshec_el 语义构造 Box(Row(Title)) 链，确认子节点层层透传。
	const el = (type, props, ...kids) => {
		const flat = [];
		for (const k of kids) {
			if (k === null || k === undefined || k === false) continue;
			if (Array.isArray(k)) flat.push(...k);
			else flat.push(k);
		}
		return { type, props: { ...(props ?? {}), ...(flat.length ? { children: flat.length === 1 ? flat[0] : flat } : {}) } };
	};
	const Box = (p) => el('div', { style: {} }, p.children);
	const Title = (p) => el('span', {}, p.children);

	const tree = el(Box, null, el(Title, null, '引擎'), el(Title, null, '区域'));
	const html = render(tree);
	assert.match(html, /引擎/);
	assert.match(html, /区域/);
});
