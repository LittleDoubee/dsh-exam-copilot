// 悬浮窗单测：用假 DOM 验证它的关键行为。
//
// 最要紧的两条（这是"能不挡用户"的核心）：
//   ① 整层不接收鼠标事件（pointer-events:none），只有停止按钮可点
//   ② 运行结束后自动隐藏，不留一个空壳挡住考试界面

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT = path.join(HERE, '..', 'lib', 'client.js');

/* ── 极简假 DOM ─────────────────────────────────────── */
function makeDom() {
	const nodes = [];

	function makeEl(tag) {
		const el = {
			tagName: String(tag).toUpperCase(),
			children: [],
			style: { cssText: '' },
			attributes: {},
			_text: '',
			get textContent() {
				return this._text;
			},
			set textContent(v) {
				this._text = String(v);
			},
			setAttribute(k, v) {
				this.attributes[k] = v;
			},
			getAttribute(k) {
				return this.attributes[k];
			},
			appendChild(c) {
				this.children.push(c);
				c.parentNode = this;
				return c;
			},
			removeChild(c) {
				this.children = this.children.filter((x) => x !== c);
				c.parentNode = null;
			},
			addEventListener(type, fn) {
				this._listeners = this._listeners ?? {};
				(this._listeners[type] = this._listeners[type] ?? []).push(fn);
			},
			click() {
				for (const fn of this._listeners?.click ?? []) fn({});
			},
		};
		nodes.push(el);
		return el;
	}

	const byId = new Map();
	const body = makeEl('body');
	body.appendChild = function (c) {
		this.children.push(c);
		c.parentNode = this;
		if (c.id) byId.set(c.id, c);
		return c;
	};

	const document = {
		body,
		createElement: makeEl,
		getElementById(id) {
			if (byId.has(id)) return byId.get(id);
			// 也扫一遍 body 的子节点
			const found = body.children.find((c) => c.id === id);
			return found ?? null;
		},
	};

	return { document, body, nodes, byId };
}

/** 在假环境里执行 client.js，取回 mountOverlay。 */
function loadOverlay(dom, fetchImpl) {
	let captured = null;
	const window = {
		__ModuleLoader__: {
			load({ factory }) {
				captured = factory((n) => (n === 'react' ? fakeReact() : {}));
			},
		},
		setInterval: (fn, ms) => {
			// 不真的跑定时器；测试里手动触发 poll
			window.__polls = window.__polls ?? [];
			window.__polls.push(fn);
			// 记录存活中的 timer：clearInterval 到底有没有被调用过，只能靠这份集合观测
			window.__liveTimers = window.__liveTimers ?? new Set();
			window.__timerSeq = (window.__timerSeq ?? 0) + 1;
			window.__liveTimers.add(window.__timerSeq);
			return window.__timerSeq;
		},
		clearInterval: (id) => {
			window.__liveTimers?.delete(id);
		},
		setTimeout: () => 0,
		prompt: () => null,
	};

	const code = fs.readFileSync(CLIENT, 'utf8');
	const fn = new Function('window', 'document', 'console', 'fetch', 'setInterval', 'clearInterval', code);
	fn(window, dom.document, { error() {}, log() {}, warn() {} }, fetchImpl, window.setInterval, window.clearInterval);

	// 从模块作用域拿到挂载函数：通过 apply 之后的副作用无法直接取，
	// 这里改为读取 window 上暴露的引用（client.js 里刻意没暴露），
	// 所以退一步：直接 eval 出 dshec_mountOverlay 的等价实现太重。
	// 改为：把 mountOverlay 通过 window.__DSHEC_OVERLAY__ 暴露（见 client.js）。
	return { window, captured };
}

function fakeReact() {
	return {
		createElement: () => ({ type: 'div', props: {} }),
		useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
		useEffect: () => {},
		useMemo: (f) => f(),
		useCallback: (f) => f,
		useRef: (v) => ({ current: v }),
	};
}

test('悬浮窗：整层不拦截鼠标，只有按钮可点', async () => {
	const dom = makeDom();
	const { window } = loadOverlay(dom, async () => ({ ok: true, json: async () => ({ active: false }) }));

	// client.js 把挂载函数挂在 window 上供面板调用
	const mount = window.__DSHEC_OVERLAY__?.mountOverlay;
	assert.equal(typeof mount, 'function', '必须暴露 mountOverlay');

	mount({});
	const el = dom.document.getElementById('dshec-overlay');
	assert.ok(el, '悬浮窗应被插入 DOM');

	// 关键断言：容器不吃鼠标事件（否则会挡住考试界面）
	assert.match(el.style.cssText, /pointer-events:none/);

	// 但停止按钮必须可点
	const btn = el.children.find((c) => c.tagName === 'BUTTON');
	assert.ok(btn, '必须有停止按钮');
	assert.match(btn.style.cssText, /pointer-events:auto/);
});

test('悬浮窗：运行结束后隐藏，不留空壳', async () => {
	const dom = makeDom();
	let active = true;
	const { window } = loadOverlay(dom, async () => ({
		ok: true,
		json: async () => (active ? { active: true, run: 'running', prog: [3, 10], answer: 'A', handled: 2 } : { active: false }),
	}));

	window.__DSHEC_OVERLAY__.mountOverlay({ intervalMs: 5 });
	const el = dom.document.getElementById('dshec-overlay');
	assert.ok(el);

	// mount 时会立刻 poll 一次；等它落地。
	// 注意：这里读 style.display 而不是 cssText —— 假 DOM 不模拟 CSS 级联，
	// 真实浏览器里 el.style.display = 'block' 就会生效。
	await tick();
	assert.equal(el.style.display, 'block', '运行中应显示');

	// 运行结束：手动再 poll 一次
	active = false;
	const poll = window.__polls?.at(-1);
	assert.equal(typeof poll, 'function');
	await poll();
	await tick();
	assert.equal(el.style.display, 'none', '结束后必须隐藏');
});

test('悬浮窗：状态数据能正确显示题号与答案', async () => {
	const dom = makeDom();
	const { window } = loadOverlay(dom, async () => ({
		ok: true,
		json: async () => ({ active: true, run: 'running', prog: [7, 20], answer: 'BD', handled: 6, failed: 1 }),
	}));

	window.__DSHEC_OVERLAY__.mountOverlay({ intervalMs: 5 });
	const poll = window.__polls?.at(-1);
	await poll();
	await tick();

	const el = dom.document.getElementById('dshec-overlay');
	const texts = [];
	const walk = (n) => {
		if (n._text) texts.push(n._text);
		(n.children ?? []).forEach(walk);
	};
	walk(el);
	const joined = texts.join(' | ');
	assert.match(joined, /7\/20/, '应显示题号进度: ' + joined);
	assert.match(joined, /BD/, '应显示答案: ' + joined);
});

test('悬浮窗：网络失败不影响自身，也不抛错', async () => {
	const dom = makeDom();
	const { window } = loadOverlay(dom, async () => {
		throw new Error('network down');
	});
	window.__DSHEC_OVERLAY__.mountOverlay({ intervalMs: 5 });
	const poll = window.__polls?.at(-1);
	await assert.doesNotReject(async () => {
		await poll();
		await tick();
	});
	// 依然存在（只是没数据）
	assert.ok(dom.document.getElementById('dshec-overlay'));
});

function tick() {
	return new Promise((r) => setTimeout(r, 10));
}

/** 数 body 里同 id 的节点。
 *  用 body.children 而不是 getElementById：假 DOM 的 byId 是 Map，
 *  removeChild 后不清缓存，getElementById 仍会返回已摘下的旧节点。 */
function countOverlay(dom) {
	return dom.body.children.filter((c) => c.id === 'dshec-overlay').length;
}

test('悬浮窗：两个持有者共用一个实例，先释放的一方不拆对方的', async () => {
	const dom = makeDom();
	const { window } = loadOverlay(dom, async () => ({ ok: true, json: async () => ({ active: false }) }));
	const mount = window.__DSHEC_OVERLAY__.mountOverlay;

	const releaseA = mount({});
	const releaseB = mount({});
	assert.equal(countOverlay(dom), 1, '第二个持有者不得叠出第二份 DOM');

	releaseA();
	assert.equal(countOverlay(dom), 1, 'A 释放后 B 仍在用，DOM 必须留下');

	releaseA();
	assert.equal(countOverlay(dom), 1, '同一份 release 重复调用只扣一次计数');

	releaseB();
	assert.equal(countOverlay(dom), 0, '最后一个持有者释放后必须拆掉');
});

test('悬浮窗：挂载前清掉残留孤儿节点，不叠层', async () => {
	const dom = makeDom();
	// 模拟上一个持有者异常退出留下的孤儿节点
	const orphan = dom.document.createElement('div');
	orphan.id = 'dshec-overlay';
	dom.body.appendChild(orphan);
	assert.equal(countOverlay(dom), 1);

	const { window } = loadOverlay(dom, async () => ({ ok: true, json: async () => ({ active: false }) }));
	window.__DSHEC_OVERLAY__.mountOverlay({});
	assert.equal(countOverlay(dom), 1, '残留节点必须先清掉，不能出现两层');
	assert.notEqual(dom.body.children[0], orphan, '存活下来的应是新建的节点');
});

test('悬浮窗：外部 remove 后旧代的 release 迟到，不得拆掉新代的实例', async () => {
	const dom = makeDom();
	const { window } = loadOverlay(dom, async () => ({ ok: true, json: async () => ({ active: false }) }));
	const mount = window.__DSHEC_OVERLAY__.mountOverlay;

	const releaseA = mount({});
	mount({});
	assert.equal(countOverlay(dom), 1, '两个持有者共用一份 DOM');

	// 外部拆除：计数归零、DOM 摘掉，但 releaseA 这个闭包还活着
	window.__DSHEC_OVERLAY__.remove();
	assert.equal(countOverlay(dom), 0, 'remove 后 DOM 应消失');

	// 新代挂载：计数被重新用起来
	mount({});
	assert.equal(countOverlay(dom), 1, 'remove 之后必须能重新建出来');

	// 旧代 release 迟到：它已不属于当前代，扣减会误伤新实例
	releaseA();
	assert.equal(countOverlay(dom), 1, '旧代 release 不得拆掉新代的悬浮窗');
});

test('悬浮窗：remove 时连带停掉轮询定时器', async () => {
	const dom = makeDom();
	const { window } = loadOverlay(dom, async () => ({ ok: true, json: async () => ({ active: false }) }));
	const mount = window.__DSHEC_OVERLAY__.mountOverlay;

	mount({});
	assert.equal(window.__liveTimers.size, 1, '挂载后应有且只有一个轮询定时器');

	// 只摘 DOM 不停定时器的话，旧轮询会一直挂在后台，与后来新建的那条并存
	window.__DSHEC_OVERLAY__.remove();
	assert.equal(window.__liveTimers.size, 0, 'remove 必须清掉轮询定时器，不能只摘 DOM');

	// 重新挂载后应只有一条新定时器，旧的那条不得复活
	mount({});
	assert.equal(window.__liveTimers.size, 1, '重建后只应有一条轮询定时器');
});

test('悬浮窗：停止按钮调 run.stop（与原生窗的终止语义一致，不是 panic）', async () => {
	const dom = makeDom();
	// 记录所有 fetch 调用：按钮点击会发一条 POST，要能查到场次与请求体
	const posts = [];
	const { window } = loadOverlay(dom, async (url, init) => {
		posts.push({ url, init });
		return { ok: true, json: async () => ({ active: false }) };
	});

	window.__DSHEC_OVERLAY__.mountOverlay({ intervalMs: 5 });
	const btn = dom.document.getElementById('dshec-overlay').children.find((c) => c.tagName === 'BUTTON');
	assert.ok(btn, '悬浮窗必须有停止按钮');

	const before = posts.length;
	btn.click();
	assert.ok(posts.length > before, '点击停止按钮必须发出一次请求');

	// 降级窗与原生窗都叫「停止」，行为必须是真终止；退化成 panic 会让运行停在中途可恢复态
	const hit = posts.slice(before).find((p) => {
		try {
			return JSON.parse(p.init.body).endpoint === 'run.stop';
		} catch {
			return false;
		}
		});
	assert.ok(hit, '按钮必须 POST endpoint=run.stop，实际请求体：' + JSON.stringify(posts.slice(before).map((p) => p.init.body)));
	assert.equal(JSON.parse(hit.init.body).endpoint, 'run.stop', '不得回退成 panic');
});
