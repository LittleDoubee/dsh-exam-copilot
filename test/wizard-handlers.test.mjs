// 新手向导后端接口的分支测试。
//
// handlers.test.mjs 的冒烟扫描会跳过体内含 ensureEngine( / envPython( / runPython( 的 handler，
// 向导的 4 个新接口因此全部不在冒烟覆盖内。这里用假依赖只走「起子进程之前」就返回的分支：
// 输入校验、无 Python、引擎不可用时的降级，以及试读摘要的截断。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createCoreHandlers, summarizeTryRead, ENV_PACKAGES } from '../lib/handlers/core.js';

function makeDeps(extra = {}) {
	const calls = { ensureEngine: 0, pickPython: 0 };
	const d = {
		ctx: {},
		state: {},
		ok: (value) => ({ ok: true, value }),
		fail: (code, message) => ({ ok: false, error: { code, message } }),
		log: () => {},
		store: { getSettings: () => ({}), saveSettings: (p) => p },
		describeLlm: () => null,
		tryGetService: () => null,
		pickPython: async () => {
			calls.pickPython += 1;
			return {};
		},
		resolvePython: () => null,
		ensureEngine: async () => {
			calls.ensureEngine += 1;
			throw new Error('引擎不可用（测试桩）');
		},
		...extra,
	};
	return { h: createCoreHandlers(d), calls };
}

test('env.install：未确认时拒绝，且不探测 Python', async () => {
	const { h, calls } = makeDeps();
	const r = await h['env.install']({ packages: ['pillow'] });
	assert.equal(r.ok, false);
	assert.equal(r.error.code, 'NEED_CONFIRM');
	assert.equal(calls.pickPython, 0);
});

test('env.install：不在允许列表的包被拒（防任意命令入口）', async () => {
	const { h } = makeDeps();
	const r = await h['env.install']({ confirm: true, packages: ['pillow', 'evil; rm -rf /'] });
	assert.equal(r.ok, false);
	assert.equal(r.error.code, 'BAD_PACKAGE');
});

test('env.install：空包列表被拒；无 Python 时返回 NO_PYTHON', async () => {
	const { h } = makeDeps();
	assert.equal((await h['env.install']({ confirm: true, packages: [] })).error.code, 'NO_PACKAGE');
	assert.equal((await h['env.install']({ confirm: true, packages: ['pillow'] })).error.code, 'NO_PYTHON');
});

test('env.check：找不到 Python 时不起子进程，全部标记未安装且 ready=false', async () => {
	const { h } = makeDeps();
	const r = await h['env.check']();
	assert.equal(r.ok, true);
	const v = r.value;
	assert.equal(v.pythonOk, false);
	assert.equal(v.ready, false);
	assert.equal(v.installCommand, '', '没有 Python 时不应给出安装命令');
	assert.deepEqual(v.missing.sort(), Object.keys(ENV_PACKAGES).sort());
	for (const p of v.packages) assert.equal(typeof p.required, 'boolean');
});

test('wizard.tryRead：桌面模式缺窗口标题时直接提示，不拉起引擎', async () => {
	const { h, calls } = makeDeps();
	const r = await h['wizard.tryRead']({ channel: 'desktop', title: '   ' });
	assert.equal(r.ok, true);
	assert.equal(r.value.ok, false);
	assert.match(r.value.reason, /选择目标窗口/);
	assert.equal(calls.ensureEngine, 0);
});

test('wizard.tryRead：桌面模式引擎不可用时降级为 ok:false 而不是抛出', async () => {
	const { h } = makeDeps();
	const r = await h['wizard.tryRead']({ channel: 'desktop', title: '模拟考试系统' });
	assert.equal(r.ok, true);
	assert.equal(r.value.ok, false);
	assert.match(r.value.reason, /引擎不可用/);
});

test('wizard.tryRead：桌面模式以是否识别出 options 区域判定 ok', async () => {
	const engine = (zones) => async () => ({ client: { detectLayout: async () => ({ ok: true, score: 0.8, zones, notes: ['n1'] }) } });
	let { h } = makeDeps({ ensureEngine: engine([{ role: 'question' }, { role: 'options' }, { role: 'options' }]) });
	let r = await h['wizard.tryRead']({ channel: 'desktop', title: 'x' });
	assert.equal(r.value.ok, true);
	assert.deepEqual(r.value.roles, ['question', 'options'], 'roles 应去重');
	assert.deepEqual(r.value.notes, ['n1']);
	({ h } = makeDeps({ ensureEngine: engine([{ role: 'question' }]) }));
	r = await h['wizard.tryRead']({ channel: 'desktop', title: 'x' });
	assert.equal(r.value.ok, false, '没有选项区不能算读到');
});

test('windows.list：引擎不可用时返回空列表与原因', async () => {
	const { h } = makeDeps();
	const r = await h['windows.list']();
	assert.equal(r.ok, true);
	assert.equal(r.value.ok, false);
	assert.deepEqual(r.value.windows, []);
	assert.match(r.value.reason, /引擎不可用/);
});

test('summarizeTryRead：截断题干/选项并限制选项数量，兼容 {question} 包裹', () => {
	assert.equal(summarizeTryRead(null), null);
	const opts = Array.from({ length: 12 }, (_, i) => ({ letter: String.fromCharCode(65 + i), text: 'x'.repeat(200) }));
	const s = summarizeTryRead({ question: { qtype: '单选', stem: 's'.repeat(500), opts } });
	assert.equal(s.qtype, '单选');
	assert.equal(s.stem.length, 300);
	assert.equal(s.opts.length, 8);
	assert.equal(s.opts[0].text.length, 120);
	assert.deepEqual(summarizeTryRead({ stem: 'a' }), { qtype: '', stem: 'a', opts: [] });
});

test('ENV_PACKAGES 的导入名必须与引擎实际 import 的一致（防止 rapidocr 旧包名误报未安装）', async () => {
	const fs = await import('node:fs');
	const path = await import('node:path');
	const { fileURLToPath } = await import('node:url');
	const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
	const src = fs.readFileSync(path.join(root, 'engine', 'vendor', 'ocr_hybrid.py'), 'utf8');
	const m = src.match(/^from (\w+) import RapidOCR/m);
	assert.ok(m, '引擎里找不到 RapidOCR 的导入语句，测试可能已与代码脱节');
	assert.equal(ENV_PACKAGES.rapidocr.module, m[1], `环境检查查的是 ${ENV_PACKAGES.rapidocr.module}，引擎导入的是 ${m[1]}`);
});
