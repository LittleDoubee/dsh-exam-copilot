// collectPage 在 Shadow DOM 与 iframe 中的读题：查询根展开、坐标换算、跨域跳过。
import test from 'node:test';
import assert from 'node:assert/strict';
import { collectPage, toScreenPoint } from '../lib/core/web-extract.js';

/** 极简选择器匹配：支持 '*'、标签名、tag[attr=v]、[attr=v]，逗号分隔。 */
function matches(el, sel) {
	return sel.split(',').some((part) => {
		const s = part.trim();
		if (s === '*') return true;
		const m = s.match(/^([a-z0-9]*)(?:\[(\w+)=(\w+)\])?$/i);
		if (!m) return false;
		if (m[1] && el.tagName !== m[1].toUpperCase()) return false;
		if (m[2] && el.getAttribute(m[2]) !== m[3]) return false;
		return true;
	});
}

function descendants(node) {
	const out = [];
	const walk = (n) => {
		for (const c of n.children) {
			out.push(c);
			walk(c);
		}
	};
	walk(node);
	return out;
}

const queryMixin = {
	querySelectorAll(sel) {
		return descendants(this).filter((n) => matches(n, sel));
	},
	querySelector(sel) {
		return this.querySelectorAll(sel)[0] || null;
	},
};

const styleView = { getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }) };

/** 文档或 Shadow 根。 */
function makeRoot(view = styleView) {
	return {
		children: [],
		defaultView: view,
		elementFromPoint: () => null,
		...queryMixin,
	};
}

function el(tag, { text = '', attrs = {}, rect = { x: 0, y: 0, w: 100, h: 20 } } = {}, ...kids) {
	const node = {
		tagName: tag.toUpperCase(),
		children: [],
		parentElement: null,
		previousElementSibling: null,
		_text: text,
		_attrs: attrs,
		_rect: rect,
		_root: null,
		name: attrs.name || '',
		type: attrs.type || '',
		value: attrs.value || '',
		checked: false,
		clientLeft: 0,
		clientTop: 0,
		shadowRoot: null,
		get childElementCount() { return this.children.length; },
		get innerText() { return [this._text, ...this.children.map((c) => c.innerText)].filter(Boolean).join(' '); },
		get textContent() { return this.innerText; },
		get ownerDocument() { return this._root && this._root._doc ? this._root._doc : this._root; },
		getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
		getBoundingClientRect() { const r = this._rect; return { left: r.x, top: r.y, width: r.w, height: r.h }; },
		getRootNode() { return this._root; },
		contains(o) { let n = o; while (n) { if (n === this) return true; n = n.parentElement; } return false; },
		closest(sel) { let n = this; while (n) { if (matches(n, sel)) return n; n = n.parentElement; } return null; },
		...queryMixin,
	};
	let prev = null;
	for (const k of kids) {
		k.parentElement = node;
		k.previousElementSibling = prev;
		prev = k;
		node.children.push(k);
	}
	return node;
}

/** 把子树挂到根上，并给每个节点记下所属根。 */
function mount(root, ...nodes) {
	for (const n of nodes) {
		root.children.push(n);
		for (const d of [n, ...descendants(n)]) d._root = root;
	}
	return root;
}

/** 一道 4 选项单选题，选项矩形从 (x0, y0) 开始纵向排列。 */
function question(name, x0 = 10, y0 = 40) {
	const opts = ['A. 书面形式', 'B. 口头形式', 'C. 均可', 'D. 不需要'].map((t, i) =>
		el('label', { rect: { x: x0, y: y0 + i * 30, w: 200, h: 24 } },
			el('input', { attrs: { type: 'radio', name, value: 'ABCD'[i] }, rect: { x: x0, y: y0 + i * 30, w: 16, h: 16 } }),
			el('span', { text: t, rect: { x: x0 + 20, y: y0 + i * 30, w: 150, h: 20 } })));
	return el('div', { rect: { x: x0, y: 0, w: 400, h: 200 } },
		el('p', { text: '1. 劳动合同应当以哪种方式订立？', rect: { x: x0, y: 0, w: 400, h: 30 } }),
		el('div', { rect: { x: x0, y: y0, w: 300, h: 120 } }, ...opts));
}

function run(doc) {
	const win = { devicePixelRatio: 1, outerWidth: 1000, innerWidth: 1000, outerHeight: 800, innerHeight: 800, screenX: 0, screenY: 0 };
	const gcs = styleView.getComputedStyle;
	// eslint-disable-next-line no-new-func
	const fn = new Function('document', 'window', 'location', 'getComputedStyle', `return (${collectPage.toString()})([]);`);
	return fn(doc, win, { href: 'about:test' }, gcs);
}

const groupOf = (raw, name) => raw.controlGroups.find((g) => g.name === name);

test('顶层页面有作答控件时不展开查询根（行为与原来一致）', () => {
	const doc = mount(makeRoot(), question('top'));
	const raw = run(doc);
	assert.ok(groupOf(raw, 'top'));
	assert.equal(raw.frames.roots, 1);
	assert.equal(raw.frames.skippedFrames, 0);
});

test('开放 Shadow DOM 内的题目能被读到，坐标不偏移', () => {
	const shadow = mount(makeRoot(), question('sh'));
	const host = el('div', { rect: { x: 0, y: 0, w: 800, h: 600 } });
	host.shadowRoot = shadow;
	const doc = mount(makeRoot(), host);
	const raw = run(doc);
	const g = groupOf(raw, 'sh');
	assert.ok(g, 'Shadow DOM 里的选项组必须被采集到');
	assert.equal(g.controls.length, 4);
	assert.deepEqual(g.controls.map((c) => c.letter), ['A', 'B', 'C', 'D']);
	assert.equal(g.controls[0].rect.x, 10);
	assert.ok(raw.frames.roots >= 2);
});

test('同源 iframe 内的题目能被读到，坐标叠加 iframe 位置与边框', () => {
	const inner = mount(makeRoot(), question('ifr'));
	const frame = el('iframe', { rect: { x: 100, y: 50, w: 600, h: 400 } });
	frame.clientLeft = 2;
	frame.clientTop = 3;
	frame.contentDocument = inner;
	const doc = mount(makeRoot(), frame);
	const raw = run(doc);
	const g = groupOf(raw, 'ifr');
	assert.ok(g, 'iframe 里的选项组必须被采集到');
	const r = g.controls[0].rect;
	assert.equal(r.x, 10 + 100 + 2);
	assert.equal(r.y, 40 + 50 + 3);
	// 换算成屏幕坐标后落在 iframe 内选项的中心
	const pt = toScreenPoint(r, raw);
	assert.equal(pt.sx, Math.round(112 + r.w / 2));
});

test('跨域 iframe 读不到时跳过并计数，不抛错', () => {
	const frame = el('iframe', { rect: { x: 0, y: 0, w: 600, h: 400 } });
	Object.defineProperty(frame, 'contentDocument', {
		get() { throw new Error('SecurityError: cross-origin'); },
	});
	const nullFrame = el('iframe', { rect: { x: 0, y: 0, w: 10, h: 10 } });
	nullFrame.contentDocument = null;
	const doc = mount(makeRoot(), frame, nullFrame);
	const raw = run(doc);
	assert.equal(raw.frames.skippedFrames, 2);
	assert.equal(raw.controlGroups.length, 0);
});

test('iframe 嵌套 Shadow DOM 时偏移沿用 iframe 的偏移', () => {
	const shadow = mount(makeRoot(), question('nest'));
	const host = el('div', { rect: { x: 0, y: 0, w: 500, h: 300 } });
	host.shadowRoot = shadow;
	const inner = mount(makeRoot(), host);
	const frame = el('iframe', { rect: { x: 200, y: 100, w: 600, h: 400 } });
	frame.contentDocument = inner;
	const doc = mount(makeRoot(), frame);
	const raw = run(doc);
	const g = groupOf(raw, 'nest');
	assert.ok(g);
	assert.equal(g.controls[0].rect.x, 10 + 200);
	assert.equal(g.controls[0].rect.y, 40 + 100);
});
