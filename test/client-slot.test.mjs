// 回归：dshec_el 必须给 null/false 子节点留占位，不能直接丢掉。
//
// 为什么这条这么重要：
//   React 按下标对齐 children。空位被丢掉 → 后面所有兄弟整体前移一位 →
//   类型对不上 → 整段子树被卸载重建 → 输入框失焦、正在打的字丢失。
//   面板里 toast 每次出现/消失、校验提示块出现/消失都会踩到这条。
//   真 React 18.2 实测：丢弃 null 时输入框 DOM 节点被重建、焦点丢失；
//   保留占位时节点与焦点都保住。
//
// 这里用会保留 null 的 React 替身（真 React 也会把 null 收进 children 数组），
// 直接断言 dshec_el 产出的 children 数组里占位还在。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT = path.join(HERE, '..', 'lib', 'client.js');

/** 记录每次 createElement 收到的原始 children（保留 null 占位）。 */
const created = [];

const REACT = {
	createElement(type, props, ...children) {
		const flat = [];
		for (const c of children) {
			if (Array.isArray(c)) flat.push(...c);
			else flat.push(c);
		}
		created.push({ type, children: flat });
		return {
			$$el: true,
			type,
			props: { ...(props ?? {}), ...(flat.length ? { children: flat.length === 1 ? flat[0] : flat } : {}) },
		};
	},
	createContext: () => ({ Provider: 'P', Consumer: 'C' }),
	useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
	useEffect: () => {},
	useMemo: (fn) => fn(),
	useCallback: (fn) => fn,
	useRef: (v) => ({ current: v }),
	useSyncExternalStore: () => ({}),
	Fragment: 'Fragment',
};

function loadClient() {
	let captured = null;
	const window = {
		__ModuleLoader__: {
			load: ({ factory }) => {
				captured = factory((n) => (n === 'react' ? REACT : {}));
			},
		},
		setTimeout: () => 0,
		prompt: () => 'x',
	};
	const code = fs.readFileSync(CLIENT, 'utf8');
	new Function('window', 'console', 'fetch', code)(
		window,
		{ error() {}, log() {}, warn() {} },
		async () => ({ ok: true, json: async () => ({ ok: true, value: {} }) })
	);
	return { window, captured };
}

test('dshec_el 对 null/false 子节点保留占位', () => {
	const { window } = loadClient();
	const el = window.__DSHEC_UI__ && window.__DSHEC_UI__.el;
	assert.ok(el, 'dshec_el 必须暴露给测试（window.__DSHEC_UI__.el）');

	created.length = 0;
	el('div', null, null, 'x', false, undefined);
	const rec = created[created.length - 1];

	assert.equal(rec.children.length, 4, '四个子节点都要占位，不能被丢掉');
	assert.equal(rec.children[0], null, 'null 必须占位');
	assert.equal(rec.children[1], 'x');
	assert.equal(rec.children[2], null, 'false 必须占位');
	assert.equal(rec.children[3], null, 'undefined 必须占位');
});

test('数组里的 null 同样占位', () => {
	const { window } = loadClient();
	const el = window.__DSHEC_UI__.el;

	created.length = 0;
	el('div', null, [null, 'a', false]);
	const rec = created[created.length - 1];

	assert.equal(rec.children.length, 3);
	assert.equal(rec.children[0], null);
	assert.equal(rec.children[1], 'a');
	assert.equal(rec.children[2], null);
});

test('条件渲染前后子节点数量不变（React 按下标对齐，空位不能消失）', () => {
	const { window } = loadClient();
	const el = window.__DSHEC_UI__.el;

	created.length = 0;
	const withoutToast = el('div', null, el('span', null, '标题'), null, el('input', null));
	const childrenWithout = created[created.length - 1].children;

	created.length = 0;
	const withToast = el('div', null, el('span', null, '标题'), el('b', null, 'toast'), el('input', null));
	const childrenWith = created[created.length - 1].children;

	assert.equal(
		childrenWithout.length,
		childrenWith.length,
		'toast 出现/消失时子节点数量必须一致，否则后面的输入框会被重建（失焦）'
	);
	assert.equal(childrenWithout[1], null, 'toast 不在时该位置是空位');
	assert.ok(childrenWith[1], 'toast 在时该位置是它的元素');
	assert.equal(childrenWithout[2].type, 'input', '输入框仍在同一槽位');
	assert.equal(childrenWith[2].type, 'input', '输入框仍在同一槽位');
});
