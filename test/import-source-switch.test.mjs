// 回归：题库导入的「来源切换」——拖入文件 / 填路径 / 粘贴文本 三者互斥时，
// 入库请求必须用用户最后一次输入的那个来源，绝不能静默沿用上一次的拖入字节。
//
// 为什么要有这一层：
//   doBankImport 判定来源的顺序是「暂存字节 → 路径 → 文本」。
//   拖入文件会把字节暂存在 state 里；用户随后在路径框/粘贴框里输入时，
//   若那份字节没被清掉，判定顺序会让**旧字节**继续胜出 ——
//   界面看着是新填的路径，实际入库的却是刚才那个文件，而且没有任何报错。
//   纯源码正则断言挡不住这类回归：它只看代码里"有没有清空"，
//   不看真实交互链路上"清空之后请求里还剩什么"。
//   所以这里跑完整链路：拖入 → 改输入 → 试切分 → 确认入库，
//   断言最终发给 banks.import 的 payload 里到底带了哪个来源。
//
// 三类场景各覆盖一遍：
//   A. 拖入文件 → 改填路径 → 确认入库
//   B. 拖入文件 → 改粘贴文本 → 确认入库
//   C. 单一来源：纯路径 / 纯粘贴 / 纯拖入

import vm from 'node:vm';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 允许指向别的 client.js：回归验证时要用同一套断言跑「修复前」和「修复后」两份代码，
// 证明这些断言确实能抓到那个 bug（而不是恒绿）。
const CLIENT = process.env.DSHEC_CLIENT || path.join(HERE, '..', 'lib', 'client.js');

/* ── 可驱动状态的 React 替身 ─────────────────────────────── */
const hookStore = new Map();
let renderKey = null;
let pendingEffects = [];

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
		};
		return [slots.values[i], setter];
	},
	useEffect(fn) {
		pendingEffects.push(fn);
	},
	useMemo: (fn) => fn(),
	useCallback: (fn) => fn,
	// useRef 必须像真 React 一样跨渲染保持同一个对象。
	// 如果每次渲染都新建 { current: v }，依赖 ref 的逻辑（比如导入请求序号）
	// 就会永远从初始值重新开始，序号守卫在测试里形同不存在 ——
	// 而真实环境里它是生效的。这种替身偏差会让回归测试假绿。
	useRef(init) {
		const slots = hookStore.get(renderKey) ?? { values: [], cursor: 0, refs: [] };
		hookStore.set(renderKey, slots);
		if (!slots.refs) slots.refs = [];
		const ri = slots.refCursor ?? 0;
		slots.refCursor = ri + 1;
		if (!(ri in slots.refs)) slots.refs[ri] = { current: init };
		return slots.refs[ri];
	},
	useSyncExternalStore: () => ({}),
	Fragment: 'Fragment',
};

function renderTree(node) {
	if (node === null || node === undefined || node === false || node === true) return '';
	if (typeof node === 'string' || typeof node === 'number') return String(node);
	if (Array.isArray(node)) return node.map(renderTree).join('');
	const { type, props } = node;
	if (typeof type === 'function') {
		const prevKey = renderKey;
		renderKey = type;
		const slots = hookStore.get(type) ?? { values: [], cursor: 0 };
		hookStore.set(type, slots);
		slots.cursor = 0;
		slots.refCursor = 0;
		let out;
		try {
			out = type(props);
		} finally {
			renderKey = prevKey;
		}
		return renderTree(out);
	}
	return '<' + type + '>' + renderTree(props?.children) + '</' + type + '>';
}

/** 遍历树时把函数组件展开一层（与 renderTree 同款，但只用于"找东西"）。 */
function walk(node, visit, out = []) {
	if (node === null || node === undefined) return out;
	if (Array.isArray(node)) {
		for (const n of node) walk(n, visit, out);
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
		slots.refCursor = 0;
		const out2 = type(props);
		renderKey = prev;
		return walk(out2, visit, out);
	}
	visit(node, props, out);
	walk(props?.children, visit, out);
	return out;
}

function collectClickables(node, out = []) {
	return walk(node, (n, props) => {
		if (props?.onClick) out.push({ type: n.type, props });
	}, out);
}

function collectSelects(node, out = []) {
	return walk(node, (n, props) => {
		if (n.type === 'select') out.push(props);
	}, out);
}

function textOf(props) {
	const c = props?.children;
	if (typeof c === 'string') return c;
	if (Array.isArray(c)) return c.filter((x) => typeof x === 'string').join('');
	return '';
}

/** select 里是否有某个值的 option。 */
function hasOptionValue(selectProps, value) {
	const kids = selectProps?.children;
	if (!Array.isArray(kids)) return false;
	return kids.some((k) => k && k.type === 'option' && k.props && k.props.value === value);
}

/** 按 placeholder 找到 dshec_Input / dshec_TextArea 的 props。
 *  必须在**展开组件之前**匹配：dshec_Input 展开后就是一个普通 input，
 *  它的 onChange 收的是事件对象（内部已取 e.target.value）；
 *  而组件本身的 onChange 收字符串，是"用户输入"的语义。
 *  两者混用会静默丢值 —— 所以这里直接拿组件层的 props。 */
function findInputByPlaceholder(tree, ui, needle) {
	let hit = null;
	const walkRaw = (node) => {
		if (hit || node === null || node === undefined) return;
		if (Array.isArray(node)) {
			for (const n of node) walkRaw(n);
			return;
		}
		if (typeof node !== 'object') return;
		const { type, props } = node;
		if (typeof type === 'function' && (type === ui.Input || type === ui.TextArea)) {
			if (typeof props.placeholder === 'string' && props.placeholder.includes(needle)) {
				hit = props;
				return;
			}
		}
		if (typeof type === 'function') {
			const prev = renderKey;
			renderKey = type;
			const slots = hookStore.get(type) ?? { values: [], cursor: 0 };
			hookStore.set(type, slots);
			slots.cursor = 0;
			slots.refCursor = 0;
			const out = type(props);
			renderKey = prev;
			walkRaw(out);
			return;
		}
		walkRaw(props?.children);
	};
	walkRaw(tree);
	return hit;
}

/** 找到带函数 ref 的元素（拖入区靠它挂原生 drop 监听）。 */
function findRefElement(tree) {
	let hit = null;
	walk(tree, (n, props) => {
		if (!hit && typeof props?.ref === 'function') hit = { type: n.type, props };
	});
	return hit;
}

/* ── 宿主环境桩 ─────────────────────────────────────────── */

const DOCUMENT = {
	body: { appendChild() {} },
	getElementById: () => null,
	createElement: () => ({ style: {}, appendChild() {}, addEventListener() {}, setAttribute() {}, classList: { add() {} } }),
	querySelector: () => null,
	activeElement: null,
};

/** FileReader 桩：真实实现是异步的，这里同样异步（微任务），避免掩盖竞态。 */
class FakeFileReader {
	readAsDataURL(file) {
		this.result = file.__dataUrl;
		Promise.resolve().then(() => {
			if (this.onload) this.onload({ target: this });
		});
	}
}

function makeFakeFile(name, content) {
	return {
		name,
		size: Buffer.byteLength(content, 'utf8'),
		__dataUrl: 'data:application/octet-stream;base64,' + Buffer.from(content, 'utf8').toString('base64'),
	};
}

const BANK_ID = 'b1';
const FILE_ONE = makeFakeFile('拖入的题库.txt', 'FILE-ONE-CONTENT');
const FILE_ONE_B64 = Buffer.from('FILE-ONE-CONTENT', 'utf8').toString('base64');
const TARGET_PATH = 'D:\\期末复习\\新题库.txt';
const TARGET_TEXT = '1. 这是粘贴进来的题目\nA. 甲\nB. 乙\n答案：A';

function makeHarness() {
	const calls = [];
	// h 先建好再给 fetchImpl 用：失败注入开关就挂在 h 上。
	const h = { Page: null, calls, window: null, failImportFor: '', delayImportFor: {}, holdImport: new Map() };
	const STATUS = {
		pluginVersion: '0.7.2',
		dataDir: 'data',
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
		const payload = body.payload || {};
		calls.push({ endpoint: ep, payload });

		let value = {};
		if (ep === 'status') value = STATUS;
		else if (ep === 'profiles.list') value = [];
		else if (ep === 'banks.list') value = { banks: [{ id: BANK_ID, name: '测试题库', count: 10 }], categories: {} };
		else if (ep === 'banks.get') value = { meta: { id: BANK_ID, name: '测试题库', count: 10 }, preview: [], previewTotal: 10 };
		else if (ep === 'banks.sources') value = { bankId: BANK_ID, total: 10, untracked: 0, sources: [] };
		else if (ep === 'banks.import') {
			// 失败注入：让指定文件名的导入失败，用来验证「新文件失败后旧状态是否清干净」。
			if (h.failImportFor && payload.fileName === h.failImportFor) {
				return {
					ok: true,
					json: async () => ({ ok: false, error: { code: 'PARSE_FAILED', message: '解析失败：' + payload.fileName } }),
				};
			}
			// 延迟注入：用于 F6 竞态（慢的旧请求 vs 快的新请求）。
			// holdImport 里放的是「等它 resolve 才继续」的闸门，由测试手动开。
			if (h.holdImport.has(payload.fileName)) {
				const gate = h.holdImport.get(payload.fileName);
				h.holdImport.delete(payload.fileName);
				await gate;
			}
			// 真实后端按来源归一（fileBytes / filePath / text 三选一），
			// 这里原样回显，测试只看**请求里带了什么**。
			value = {
				dryRun: !!payload.dryRun,
				summary: {
					rawCount: 1,
					normalizedCount: 1,
					afterDedupe: 1,
					dropped: 0,
					withAnswer: 1,
					answerIssueCount: 0,
					answerIssueSamples: [],
					warnings: [],
				},
				preview: [{ stem: '样题', answer: 'A', answerKind: 'choice', qtype: '单选题', options: [{ letter: 'A', text: '甲' }] }],
				all: 1,
				added: payload.dryRun ? 0 : 1,
				total: 11,
				skipped: 0,
				conflicts: 0,
				bankId: payload.bankId,
				fromBlob: !!payload.fileBytes,
				sourceName: payload.fileName || payload.filePath || '粘贴文本',
				alreadyImported: false,
			};
		}
		return { ok: true, json: async () => ({ ok: true, value }) };
	};

	let component = null;
	const window = {
		__ModuleLoader__: { load: ({ factory }) => { component = factory((n) => (n === 'react' ? REACT : {})); } },
		setTimeout: () => 0,
		setInterval: () => 1,
		clearInterval: () => {},
		prompt: () => null,
	};

	const code = fs.readFileSync(CLIENT, 'utf8');
	vm.runInThisContext('(function (window, document, console, fetch, FileReader) {\n' + code + '\n})', { filename: CLIENT })(
		window,
		DOCUMENT,
		{ error() {}, log() {}, warn() {} },
		fetchImpl,
		FakeFileReader
	);

	let Page = null;
	component.apply({
		slots: {
			inject: (n, fn) => fn(),
			// 按插槽名取主面板组件：apply 依次注册三处（侧栏图标、main、运行常驻条），
			// 只记最后写入者会随注册顺序变化拿到别的组件。
			register: (s, c) => { if (s.name === 'main') Page = c; return () => {}; },
		},
	});

	h.Page = Page;
	h.window = window;
	return h;
}

function resetHooks() {
	hookStore.clear();
	renderKey = null;
	pendingEffects = [];
}

/** 渲染 → 跑 pending effect → 让所有 promise 链落地。
 *  渲染必须在跑 effect 之前：react.useEffect 是渲染期登记的，
 *  不先渲染就永远没有 effect 可跑，status 永远不落地。 */
async function settle(h, rounds = 8) {
	for (let i = 0; i < rounds; i++) {
		renderTree(h.Page());
		const effects = pendingEffects;
		pendingEffects = [];
		for (const fn of effects) {
			try {
				fn();
			} catch {
				/* effect 失败不该影响断言 */
			}
		}
		await new Promise((r) => setTimeout(r, 0));
	}
}

function html(h) {
	return renderTree(h.Page());
}

/** 进入题库页并选中一个题库（导入动作的前置条件）。 */
async function gotoBank(h) {
	await settle(h);
	const tab = collectClickables(h.Page()).find((c) => textOf(c.props) === '题库');
	assert.ok(tab, '应有「题库」页签');
	tab.props.onClick();
	await settle(h);

	const sel = collectSelects(h.Page()).find((p) => hasOptionValue(p, BANK_ID));
	assert.ok(sel, '应有题库下拉框');
	sel.onChange({ target: { value: BANK_ID } });
	await settle(h);
}

/** 展开「或：直接填路径 / 粘贴文本」。 */
async function openAdvanced(h) {
	const toggle = collectClickables(h.Page()).find((c) => textOf(c.props).includes('直接填路径') || textOf(c.props).includes('收起'));
	assert.ok(toggle, '应有展开高级输入区的开关');
	toggle.props.onClick();
	await settle(h);
}

/** 切换「粘贴文本 / 文件路径」下拉。 */
async function setImportMode(h, mode) {
	const sel = collectSelects(h.Page()).find((p) => hasOptionValue(p, 'file') && hasOptionValue(p, 'paste'));
	assert.ok(sel, '应有导入方式下拉框');
	sel.onChange({ target: { value: mode } });
	await settle(h);
}

/** 模拟真实拖放：走拖入区的原生 drop 监听。 */
async function dropFile(h, file) {
	const holder = findRefElement(h.Page());
	assert.ok(holder, '拖入区应通过 ref 绑定原生监听');
	const listeners = {};
	const node = {
		__dshecDropBound: false,
		addEventListener(type, handler) {
			(listeners[type] ||= []).push(handler);
		},
		contains() {
			return false;
		},
	};
	holder.props.ref(node);
	assert.ok(listeners.drop && listeners.drop.length, '拖入区必须注册 drop 监听');
	const ev = {
		preventDefault() {},
		stopPropagation() {},
		stopImmediatePropagation() {},
		dataTransfer: { files: [file] },
	};
	for (const handler of listeners.drop) handler(ev);
	await settle(h);
}

/** 模拟「选择文件」：走 <input type=file> 的 onChange。 */
async function pickFile(h, file) {
	let input = null;
	walk(h.Page(), (n, props) => {
		if (!input && n.type === 'input' && props?.type === 'file') input = props;
	});
	assert.ok(input, '应有文件选择框');
	input.onChange({ target: { files: [file], value: '' } });
	await settle(h);
}

function importCalls(h) {
	return h.calls.filter((c) => c.endpoint === 'banks.import');
}

/** 点一个按钮，并先确认它不是 disabled（真实浏览器里 disabled 按钮点不动）。 */
function clickButton(h, needle) {
	const btn = collectClickables(h.Page()).find((c) => textOf(c.props).includes(needle));
	assert.ok(btn, '应有按钮：' + needle);
	assert.notEqual(btn.props.disabled, true, `按钮「${needle}」当前是禁用状态，用户点不动`);
	btn.props.onClick();
}

/* ── 场景 A：拖入文件 → 改填路径 → 确认入库 ───────────────── */

test('场景A：拖入文件后改填路径，入库请求用新路径，不再带旧拖入字节', async () => {
	resetHooks();
	const h = makeHarness();
	await gotoBank(h);

	// 1) 拖入文件
	await dropFile(h, FILE_ONE);
	let view = html(h);
	assert.match(view, /已收到：/, '拖入后应显示已收到的文件名');
	assert.match(view, /拖入的题库\.txt/, '应显示拖入的文件名');

	const afterDrop = importCalls(h);
	assert.equal(afterDrop.length, 1, '拖入应触发一次试切分');
	assert.equal(afterDrop[0].payload.fileBytes, FILE_ONE_B64, '拖入的试切分必须带文件字节');

	// 2) 展开高级区、切到「文件路径」、填新路径
	await openAdvanced(h);
	await setImportMode(h, 'file');
	const pathInput = findInputByPlaceholder(h.Page(), h.window.__DSHEC_UI__, '题库文件的完整路径');
	assert.ok(pathInput, '应有路径输入框');
	pathInput.onChange(TARGET_PATH);
	await settle(h);

	// 2b) 来源一变，旧预览必须失效 —— 否则「确认入库」点下去提交的是上一份内容的预览。
	const commitBtn = collectClickables(h.Page()).find((c) => textOf(c.props).includes('确认入库'));
	assert.ok(commitBtn, '应有「确认入库」按钮');
	assert.equal(commitBtn.props.disabled, true, '来源改了之后旧预览必须失效，「确认入库」应禁用直到重新试切分');

	// 3) 核心断言：试切分的请求必须走新填的路径，不能再带上一次拖入的字节。
	//    这条放在最前面 —— 它才是那个 bug 的本体：
	//    界面上用户已经改了路径，但请求里静默塞的仍是旧文件的字节。
	clickButton(h, '试切分');
	await settle(h);
	const dryCalls = importCalls(h);
	const dry = dryCalls[dryCalls.length - 1];
	assert.equal(dry.payload.dryRun, true, '试切分请求');
	assert.equal(dry.payload.fileBytes, undefined, '试切分不得再带上一次拖入的字节（静默用旧 importBytes）');
	assert.equal(dry.payload.filePath, TARGET_PATH, '试切分必须用新填的路径');
	assert.equal(dry.payload.text, undefined, '试切分不应带粘贴文本');

	// 4) 确认入库：请求同样必须走路径
	clickButton(h, '确认入库');
	await settle(h);
	const all = importCalls(h);
	const commit = all[all.length - 1];
	assert.equal(commit.payload.dryRun, false, '确认入库请求');
	assert.equal(commit.payload.fileBytes, undefined, '确认入库不得再带上一次拖入的字节（静默用旧 importBytes）');
	assert.equal(commit.payload.filePath, TARGET_PATH, '确认入库必须用新填的路径');
	assert.equal(commit.payload.text, undefined, '确认入库不应带粘贴文本');
	assert.equal(commit.payload.bankId, BANK_ID, '必须入库到当前题库');

	// 5) 界面同步：暂存的拖入文件必须显示为已失效，不能让人以为它还在生效
	view = html(h);
	assert.doesNotMatch(view, /已收到：/, '改填路径后，拖入的文件必须失效，不能再显示为已收到');
});

/* ── 场景 B：拖入文件 → 改粘贴文本 → 确认入库 ─────────────── */

test('场景B：拖入文件后改粘贴文本，入库请求用新文本，不再带旧拖入字节', async () => {
	resetHooks();
	const h = makeHarness();
	await gotoBank(h);

	// 1) 用「选择文件」拖入（与拖放同一条 doImportFromFile 通道）
	await pickFile(h, FILE_ONE);
	let view = html(h);
	assert.match(view, /已收到：/, '选完文件应显示已收到的文件名');
	// 2) 展开高级区、切到「粘贴文本」、填新文本
	await openAdvanced(h);
	await setImportMode(h, 'paste');
	const textArea = findInputByPlaceholder(h.Page(), h.window.__DSHEC_UI__, '题干内容');
	assert.ok(textArea, '应有粘贴文本框');
	textArea.onChange(TARGET_TEXT);
	await settle(h);

	// 3) 核心断言：试切分与入库的请求都必须走新粘贴的文本。
	//    界面上用户已经改了文本，但请求里静默塞的仍是旧文件的字节 ——
	//    这才是那个 bug 的本体，界面文案只是它的表征。
	clickButton(h, '试切分');
	await settle(h);
	const dryCalls = importCalls(h);
	const dry = dryCalls[dryCalls.length - 1];
	assert.equal(dry.payload.fileBytes, undefined, '试切分不得再带上一次拖入的字节（静默用旧 importBytes）');
	assert.equal(dry.payload.text, TARGET_TEXT, '试切分必须用新粘贴的文本');
	assert.equal(dry.payload.filePath, undefined, '试切分不应带路径');

	clickButton(h, '确认入库');
	await settle(h);
	const all = importCalls(h);
	const commit = all[all.length - 1];
	assert.equal(commit.payload.fileBytes, undefined, '确认入库不得再带上一次拖入的字节（静默用旧 importBytes）');
	assert.equal(commit.payload.text, TARGET_TEXT, '确认入库必须用新粘贴的文本');
	assert.equal(commit.payload.filePath, undefined, '确认入库不应带路径');

	// 4) 界面同步：暂存的拖入文件必须显示为已失效
	view = html(h);
	assert.doesNotMatch(view, /已收到：/, '改粘贴文本后，拖入的文件必须失效');
});

/* ── 场景 C：单一来源 ───────────────────────────────────── */

test('场景C1：纯路径导入 —— 请求只带 filePath', async () => {
	resetHooks();
	const h = makeHarness();
	await gotoBank(h);

	await openAdvanced(h);
	await setImportMode(h, 'file');
	const pathInput = findInputByPlaceholder(h.Page(), h.window.__DSHEC_UI__, '题库文件的完整路径');
	assert.ok(pathInput, '应有路径输入框');
	pathInput.onChange(TARGET_PATH);
	await settle(h);

	clickButton(h, '试切分');
	await settle(h);
	const calls = importCalls(h);
	const p = calls[calls.length - 1].payload;
	assert.equal(p.filePath, TARGET_PATH);
	assert.equal(p.fileBytes, undefined, '纯路径不该带字节');
	assert.equal(p.text, undefined, '纯路径不该带文本');
});

test('场景C2：纯粘贴导入 —— 请求只带 text', async () => {
	resetHooks();
	const h = makeHarness();
	await gotoBank(h);

	await openAdvanced(h);
	await setImportMode(h, 'paste');
	const textArea = findInputByPlaceholder(h.Page(), h.window.__DSHEC_UI__, '题干内容');
	assert.ok(textArea, '应有粘贴文本框');
	textArea.onChange(TARGET_TEXT);
	await settle(h);

	clickButton(h, '试切分');
	await settle(h);
	const calls = importCalls(h);
	const p = calls[calls.length - 1].payload;
	assert.equal(p.text, TARGET_TEXT);
	assert.equal(p.fileBytes, undefined, '纯粘贴不该带字节');
	assert.equal(p.filePath, undefined, '纯粘贴不该带路径');
});

test('场景C3：纯拖入导入 —— 请求只带 fileBytes/fileName', async () => {
	resetHooks();
	const h = makeHarness();
	await gotoBank(h);

	await dropFile(h, FILE_ONE);
	await settle(h);

	clickButton(h, '确认入库');
	await settle(h);
	const calls = importCalls(h);
	const commit = calls[calls.length - 1];
	assert.equal(commit.payload.dryRun, false, '应是入库请求');
	assert.equal(commit.payload.fileBytes, FILE_ONE_B64, '纯拖入必须带文件字节');
	assert.equal(commit.payload.fileName, '拖入的题库.txt', '纯拖入必须带文件名');
	assert.equal(commit.payload.filePath, undefined, '纯拖入不该带路径');
	assert.equal(commit.payload.text, undefined, '纯拖入不该带文本');

	// 入库成功后暂存必须清空，下一次导入不受上一次的残留影响
	const view = html(h);
	assert.doesNotMatch(view, /已收到：/, '入库成功后不该还显示已收到文件');
});

test('场景C3b：纯拖入后若再改路径，来源必须切到路径（拖入 → 路径 的最小切换）', async () => {
	resetHooks();
	const h = makeHarness();
	await gotoBank(h);

	await dropFile(h, FILE_ONE);
	await openAdvanced(h);
	await setImportMode(h, 'file');
	const pathInput = findInputByPlaceholder(h.Page(), h.window.__DSHEC_UI__, '题库文件的完整路径');
	assert.ok(pathInput, '应有路径输入框');
	pathInput.onChange(TARGET_PATH);
	await settle(h);

	clickButton(h, '试切分');
	await settle(h);
	const calls = importCalls(h);
	const p = calls[calls.length - 1].payload;
	assert.equal(p.filePath, TARGET_PATH, '改路径后必须走路径');
	assert.equal(p.fileBytes, undefined, '改路径后不得再带拖入字节');
});

/* ── 场景 D：来源切换的其它方向 ─────────────────────────── */

test('场景D1：路径 → 粘贴 切换，入库请求用文本，不再带路径', async () => {
	resetHooks();
	const h = makeHarness();
	await gotoBank(h);

	await openAdvanced(h);
	await setImportMode(h, 'file');
	const pathInput = findInputByPlaceholder(h.Page(), h.window.__DSHEC_UI__, '题库文件的完整路径');
	assert.ok(pathInput, '应有路径输入框');
	pathInput.onChange(TARGET_PATH);
	await settle(h);

	// 切到粘贴模式并输入文本
	await setImportMode(h, 'paste');
	const textArea = findInputByPlaceholder(h.Page(), h.window.__DSHEC_UI__, '题干内容');
	assert.ok(textArea, '应有粘贴文本框');
	textArea.onChange(TARGET_TEXT);
	await settle(h);

	clickButton(h, '试切分');
	await settle(h);
	const calls = importCalls(h);
	const p = calls[calls.length - 1].payload;
	assert.equal(p.text, TARGET_TEXT, '切到粘贴后必须走文本');
	assert.equal(p.filePath, undefined, '切到粘贴后不得再带路径');
	assert.equal(p.fileBytes, undefined, '不应带拖入字节');
});

test('场景D2：拖入 → 改路径 → 重新拖入，来源必须回到新拖入的文件', async () => {
	resetHooks();
	const h = makeHarness();
	await gotoBank(h);

	await dropFile(h, FILE_ONE);
	await openAdvanced(h);
	await setImportMode(h, 'file');
	const pathInput = findInputByPlaceholder(h.Page(), h.window.__DSHEC_UI__, '题库文件的完整路径');
	assert.ok(pathInput, '应有路径输入框');
	pathInput.onChange(TARGET_PATH);
	await settle(h);

	// 再拖一个文件进来：新的文件应当成为生效来源
	const fileTwo = makeFakeFile('第二个题库.txt', 'FILE-TWO-CONTENT');
	const fileTwoB64 = Buffer.from('FILE-TWO-CONTENT', 'utf8').toString('base64');
	await dropFile(h, fileTwo);

	clickButton(h, '确认入库');
	await settle(h);
	const calls = importCalls(h);
	const commit = calls[calls.length - 1];
	assert.equal(commit.payload.fileBytes, fileTwoB64, '重新拖入后必须用新文件的字节');
	assert.equal(commit.payload.fileName, '第二个题库.txt', '重新拖入后必须用新文件名');
	assert.equal(commit.payload.filePath, undefined, '重新拖入后不得再带之前填的路径');
});

test('场景D3：拖入 → 改路径 → 把路径清空，入库不得静默回退到旧字节', async () => {
	// 这条是「静默」的精确刻画：用户改过路径之后又把它清空，
	// 此时**不应该**回退到之前那个文件 —— 要么按当前（空）输入明确报错，
	// 要么按用户显式重选的文件。绝不能悄悄拿旧字节顶上。
	resetHooks();
	const h = makeHarness();
	await gotoBank(h);

	await dropFile(h, FILE_ONE);
	await openAdvanced(h);
	await setImportMode(h, 'file');
	const pathInput = findInputByPlaceholder(h.Page(), h.window.__DSHEC_UI__, '题库文件的完整路径');
	assert.ok(pathInput, '应有路径输入框');
	pathInput.onChange(TARGET_PATH);
	await settle(h);
	pathInput.onChange('');
	await settle(h);

	// 路径已清空 —— 此时「确认入库」不该还能带着旧字节点下去。
	const before = importCalls(h).length;
	clickButton(h, '试切分');
	await settle(h);
	const after = importCalls(h);

	// 允许两种合法结局：① 明确拒绝（不再发请求）；② 发了请求但绝不带旧字节。
	// 绝不允许的是：发了请求且带的是那次拖入的旧字节。
	for (const c of after.slice(before)) {
		assert.notEqual(c.payload.fileBytes, FILE_ONE_B64, '路径清空后不得回退到旧拖入字节');
		assert.equal(c.payload.fileBytes, undefined, '路径清空后不得再带拖入字节');
	}
});

/* ── 场景 E：新文件导入失败后，旧文件的暂存字节不得顶上来 ──
 * 这也是「静默使用旧 importBytes」的一种形态：
 * 面板报的是「新文件解析失败」，但「确认入库」仍可点，点下去导进去的是上一个文件。
 *
 * 现状：F2 已由导入会话重构修复（新文件入口即换会话，失败分支不再保留旧字节/旧预览）。
 * 这两条现在转为正式断言，不再是 todo。 */

test('场景E1：新文件解析失败后，不得再用旧文件的字节入库', async () => {
	resetHooks();
	const h = makeHarness();
	await gotoBank(h);

	// 1) 先成功拖入 A
	await dropFile(h, FILE_ONE);
	let view = html(h);
	assert.match(view, /已收到：/, 'A 应已收到');

	// 2) 再拖入 B，但让后端解析失败
	const fileTwo = makeFakeFile('会失败的文件.txt', 'FILE-TWO-CONTENT');
	h.failImportFor = '会失败的文件.txt';
	await dropFile(h, fileTwo);
	await settle(h);

	// 3) 此时「确认入库」不该还能带着 A 的字节点下去
	const before = importCalls(h).length;
	const btn = collectClickables(h.Page()).find((c) => textOf(c.props).includes('确认入库'));
	assert.ok(btn, '应有「确认入库」按钮');
	if (btn.props.disabled !== true) {
		btn.props.onClick();
		await settle(h);
	}
	const after = importCalls(h);
	for (const c of after.slice(before)) {
		assert.notEqual(c.payload.fileBytes, FILE_ONE_B64, '新文件失败后不得再入库旧文件 A 的字节');
		assert.notEqual(c.payload.fileName, '拖入的题库.txt', '新文件失败后不得再入库旧文件 A');
	}
});

test('场景E2：新文件解析失败后，界面不得还显示「已收到」旧文件', async () => {
	resetHooks();
	const h = makeHarness();
	await gotoBank(h);

	await dropFile(h, FILE_ONE);
	const fileTwo = makeFakeFile('会失败的文件.txt', 'FILE-TWO-CONTENT');
	h.failImportFor = '会失败的文件.txt';
	await dropFile(h, fileTwo);
	await settle(h);

	const view = html(h);
	assert.doesNotMatch(view, /已收到：拖入的题库\.txt/, '新文件失败后不得还显示旧文件为「已收到」');
});

/* ── 场景 F：旧预览在换来源 / 换题库后必须失效（F3 / F4） ── */

test('场景F1：改来源内容后旧预览失效，「确认入库」重新禁用', async () => {
	resetHooks();
	const h = makeHarness();
	await gotoBank(h);

	// 先粘贴并试切分，拿到预览
	await openAdvanced(h);
	await pickFile(h, FILE_ONE);
	await settle(h);

	const commitBefore = collectClickables(h.Page()).find((c) => textOf(c.props).includes('确认入库'));
	assert.ok(commitBefore, '应有「确认入库」按钮');
	assert.notEqual(commitBefore.props.disabled, true, '试切分后应可入库');

	// 改粘贴文本（换来源）→ 预览作废
	await setImportMode(h, 'paste');
	const ta = findInputByPlaceholder(h.Page(), h.window.__DSHEC_UI__, '题干内容');
	assert.ok(ta, '应粘贴文本框');
	ta.onChange('1. 全新题目\n答案：C');
	await settle(h);

	const commitAfter = collectClickables(h.Page()).find((c) => textOf(c.props).includes('确认入库'));
	assert.equal(commitAfter.props.disabled, true, '来源内容变了，旧预览必须失效，按钮应禁用');
});

test('场景F2：切换题库后旧会话作废，不能把旧文件导进新库', async () => {
	resetHooks();
	const h = makeHarness();
	await gotoBank(h);

	await dropFile(h, FILE_ONE);
	const view1 = html(h);
	assert.match(view1, /已收到：/, '先有一个已收到的文件');

	// 切到不存在的另一个库 = 模拟换库；实现上走 selectBank 清会话
	const sel = collectSelects(h.Page()).find((p) => hasOptionValue(p, BANK_ID));
	assert.ok(sel, '应有题库下拉');
	sel.onChange({ target: { value: '' } });
	await settle(h);

	const view2 = html(h);
	assert.doesNotMatch(view2, /已收到：拖入的题库\.txt/, '换库后旧文件不能再显示为已收到');
});

/* ── 场景 G：连续拖两个文件，慢的旧请求不得覆盖新文件（F6） ── */

test('场景G：连续拖两个文件，后拖的胜出（旧请求慢也不得覆盖）', async () => {
	resetHooks();
	const h = makeHarness();
	await gotoBank(h);

	const slowFile = makeFakeFile('慢的旧文件.txt', 'SLOW-OLD');
	const fastFile = makeFakeFile('快的新文件.txt', 'FAST-NEW');

	// 为「慢的旧文件」挂一个手动闸门：它的响应会卡住，直到测试放行
	let release;
	h.holdImport.set('慢的旧文件.txt', new Promise((r) => { release = r; }));

	// 先拖慢的（不 await 完成），再拖快的
	const p1 = dropFile(h, slowFile);
	await p1; // dropFile 内部会 settle，但响应被闸住
	await dropFile(h, fastFile);
	await settle(h);

	// 现在放行旧请求：它晚回，但序号已过期，不得覆盖新文件
	release();
	await settle(h);
	await settle(h);

	const view = html(h);
	assert.match(view, /快的新文件\.txt/, '应显示后拖的文件');
	assert.doesNotMatch(view, /慢的旧文件\.txt/, '先拖但慢返回的旧请求不得覆盖新文件');
});

/* ── 场景 H：拖入区监听器跨渲染存活，不得拿旧 P（bankId 旧值） ──
 *
 * 真实浏览器里 drop 监听器只绑一次（__dshecDropBound），而 P 是每次渲染新建的。
 * 若监听器闭包住了绑定时那个 P，它看到的 bankId 就是「挂载时」的值 ——
 * 用户挂载后才选题库，拖入仍会报「先选题库」。
 *
 * 上面的 dropFile 每次新建 node，根本碰不到这个 bug；
 * 这里刻意让**同一个 node 贯穿多次渲染**，才是真实形态。 */

test('场景H：先挂载拖入区（无题库）→ 再选题库 → 拖入，必须用新 bankId', async () => {
	resetHooks();
	const h = makeHarness();
	await settle(h);

	// 进题库页。注意：**先不选题库**，此时 bankId 为 null。
	const tab = collectClickables(h.Page()).find((c) => textOf(c.props) === '题库');
	assert.ok(tab, '应有「题库」页签');
	tab.props.onClick();
	await settle(h);

	// 此时挂载拖入区并绑定原生监听（模拟 React 真实行为：只绑一次）。
	// 用一个**只建一次**的 node，后续多次渲染不再重新建。
	const listeners = {};
	const stableNode = {
		__dshecDropBound: false,
		addEventListener(type, handler) {
			(listeners[type] ||= []).push(handler);
		},
		contains() {
			return false;
		},
	};
	const holder = findRefElement(h.Page());
	assert.ok(holder, '拖入区应通过 ref 绑定原生监听');
	holder.props.ref(stableNode);
	assert.ok(listeners.drop && listeners.drop.length, '应当已注册 drop 监听');

	// 关键断言 1：此刻确实还没有 bankId（确保了用例真能复现那个 bug）
	const callCountBefore = importCalls(h).length;

	// 用户现在才选题库 —— React 重渲染，产生新 P / 新 bankId。
	const sel = collectSelects(h.Page()).find((p) => hasOptionValue(p, BANK_ID));
	assert.ok(sel, '应有题库下拉框');
	sel.onChange({ target: { value: BANK_ID } });
	await settle(h);

	// 再次渲染（真实场景里是用户拖文件之前的任意重渲染）
	await settle(h);

	// 现在触发 drop：监听器仍是当初那个（未重绑），但必须读到**最新** bankId。
	const file = makeFakeFile('选题库后拖入.txt', 'AFTER-BANK-SELECT');
	const ev = {
		preventDefault() {},
		stopPropagation() {},
		stopImmediatePropagation() {},
		dataTransfer: { files: [file] },
	};
	for (const handler of listeners.drop) handler(ev);
	await settle(h);

	const calls = importCalls(h).slice(callCountBefore);
	assert.ok(calls.length > 0, '拖入必须真的发出 banks.import（而不是被「先选题库」拦下）');
	for (const c of calls) {
		assert.equal(c.payload.bankId, BANK_ID, '入库请求必须带用户选定的题库 id，不能是 null');
		assert.equal(c.payload.fileName, '选题库后拖入.txt', '必须是刚拖入的那个文件');
	}

	// 不能出现「先选题库」告警（它会在 toast 里渲染出来）
	assert.doesNotMatch(html(h), /先选题库/, '已选题库时拖入不得再提示「先选题库」');
});
