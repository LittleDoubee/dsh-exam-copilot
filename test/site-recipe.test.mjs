// 页面形态签名 + 配方库：签名必须稳定且不含域名，配方库必须"永不拖垮主流程"。
//
// 这两层都是加速器：签名让"同一模板"的页面彼此相认，配方库记住上次哪种读法跑通了。
// 所以测试重点不在"能记住"，而在"记不住/存坏了也不能影响读题"。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DEPRIORITIZE_AFTER, RecipeStore, describeShape, signatureOf } from '../lib/core/site-recipe.js';

/** 造一份 collectPage() 形态的采集结果 */
function raw({ hidden = false, lettered = true, groupCount = 1, depth = 3 } = {}) {
	const controls = (n) =>
		Array.from({ length: n }, (_, i) => ({
			letter: lettered ? 'ABCD'[i] : '',
			label: `选项 ${i}`,
			visible: true,
			inputHidden: hidden,
			rect: { x: 10, y: 100 + i * 30, w: 200, h: 24 },
		}));
	const groups = Array.from({ length: groupCount }, (_, i) => ({
		name: `q${i + 1}`,
		type: 'radio',
		controls: controls(3),
		groupLabel: '',
		depth,
	}));
	return { dpr: 1, controlGroups: groups, textGroups: [], headings: [], progressTexts: [], groupDepth: depth };
}

test('签名：同一结构特征组合得到同一签名', () => {
	const a = signatureOf(raw({ hidden: true, lettered: true, groupCount: 1, depth: 3 }));
	const b = signatureOf(raw({ hidden: true, lettered: true, groupCount: 1, depth: 3 }));
	assert.equal(a, b);
	assert.match(a, /^[0-9a-f]{12}$/, '签名应是 12 位十六进制短哈希');
});

test('签名：任一结构特征变化都会改变签名', () => {
	const base = signatureOf(raw());
	assert.notEqual(base, signatureOf(raw({ hidden: true })), '隐藏控件应改变签名');
	assert.notEqual(base, signatureOf(raw({ lettered: false })), '无字母前缀应改变签名');
	assert.notEqual(base, signatureOf(raw({ groupCount: 3 })), '单页多题应改变签名');
	assert.notEqual(base, signatureOf(raw({ depth: 9 })), '层级深度档位变化应改变签名');
});

test('签名：不含域名/文案，同一模板换题不改变签名', () => {
	// 只有文案不同、结构相同的两份采集结果必须撞同一签名，
	// 否则"同一套模板换个考卷"就学不到任何东西。
	const one = raw();
	const two = raw();
	two.controlGroups[0].controls.forEach((c, i) => {
		c.label = `完全不同的选项文字 ${i}`;
	});
	assert.equal(signatureOf(one), signatureOf(two));
});

test('describeShape：按候选组数区分单页单题 / 单页多题 / 未识别', () => {
	assert.equal(describeShape(raw({ groupCount: 1 })), '单页单题');
	assert.equal(describeShape(raw({ groupCount: 2 })), '单页多题');
	assert.equal(describeShape(raw({ groupCount: 5 })), '单页多题');
	assert.equal(describeShape({ controlGroups: [] }), '未识别');
	assert.equal(describeShape(null), '未识别');
});

test('describeShape：单控件组不算候选（不误判成单页单题）', () => {
	const r = raw({ groupCount: 1 });
	r.controlGroups[0].controls = r.controlGroups[0].controls.slice(0, 1);
	assert.equal(describeShape(r), '未识别', '只有 1 个控件不成组，不能算识别成功');
});

/* ── 配方库 ─────────────────────────────────────────── */

test('RecipeStore：文件不存在时按空库返回，不抛异常', () => {
	const dir = mkdtempSync(join(tmpdir(), 'recipe-'));
	try {
		const store = RecipeStore.load(join(dir, 'nope.json'));
		assert.equal(store.best('abc'), null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('RecipeStore：文件损坏时按空库返回，不抛异常', () => {
	const dir = mkdtempSync(join(tmpdir(), 'recipe-'));
	try {
		const p = join(dir, 'bad.json');
		writeFileSync(p, '{ 这不是合法 JSON', 'utf8');
		const store = RecipeStore.load(p);
		assert.equal(store.best('abc'), null, '损坏的库必须退化成空库，不能拖垮读题');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('RecipeStore：版本不符时按空库返回（避免旧结构被误读）', () => {
	const dir = mkdtempSync(join(tmpdir(), 'recipe-'));
	try {
		const p = join(dir, 'v99.json');
		writeFileSync(p, JSON.stringify({ version: 99, signatures: { abc: { variants: { k: { hits: 5 } } } } }), 'utf8');
		assert.equal(RecipeStore.load(p).best('abc'), null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('RecipeStore：recordSuccess 累加命中并落盘，重载后仍在', () => {
	const dir = mkdtempSync(join(tmpdir(), 'recipe-'));
	try {
		const p = join(dir, 'r.json');
		const store = RecipeStore.load(p);
		store.recordSuccess('sig1', { key: 'generic', shape: '单页多题', strategy: 'ancestor' });
		store.recordSuccess('sig1', { key: 'generic' });
		const reloaded = RecipeStore.load(p);
		const best = reloaded.best('sig1');
		assert.ok(best);
		assert.equal(best.key, 'generic');
		assert.equal(best.hits, 2);
		assert.equal(best.shape, '单页多题', '首次写入的描述应被保留');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('RecipeStore：命中次数多的读法优先', () => {
	const store = new RecipeStore();
	store.recordSuccess('s', { key: 'a' });
	store.recordSuccess('s', { key: 'b' });
	store.recordSuccess('s', { key: 'b' });
	assert.equal(store.best('s').key, 'b');
});

test('RecipeStore：失败累计到阈值后降权，不再被 best 选中', () => {
	const store = new RecipeStore();
	store.recordSuccess('s', { key: 'a' });
	assert.equal(store.best('s').key, 'a');
	for (let i = 0; i < DEPRIORITIZE_AFTER; i++) store.recordFailure('s', 'a', '题干为空');
	assert.equal(store.best('s'), null, '连续失败达阈值后应降权');
});

test('RecipeStore：失败未达阈值时不降权', () => {
	const store = new RecipeStore();
	store.recordSuccess('s', { key: 'a' });
	store.recordFailure('s', 'a', '偶发失败');
	assert.equal(store.best('s')?.key, 'a', '单次失败不该立刻放弃');
});

test('RecipeStore：重新跑通会清掉失败计数，恢复可用', () => {
	const store = new RecipeStore();
	store.recordSuccess('s', { key: 'a' });
	for (let i = 0; i < DEPRIORITIZE_AFTER; i++) store.recordFailure('s', 'a', 'x');
	assert.equal(store.best('s'), null);
	store.recordSuccess('s', { key: 'a' });
	assert.equal(store.best('s')?.key, 'a', '跑通后应恢复，失败计数清零');
});

test('RecipeStore：空 key 不写入（避免脏数据）', () => {
	const store = new RecipeStore();
	assert.equal(store.recordSuccess('s', { key: '' }), null);
	assert.equal(store.recordFailure('s', '', 'x'), null);
	assert.equal(store.best('s'), null);
});

test('RecipeStore：写入失败不抛异常（只读目录/无权限场景）', () => {
	// 拿一个普通文件当父目录：save() 里的 mkdir -p 必然失败，且不依赖盘符或权限。
	// 不能用 "/xxx" 这类 POSIX 风格绝对路径 —— Windows 上会被解析成当前驱动器根
	// （如 D:\xxx），而 save() 是先建目录再写文件，落盘虽失败但目录树会真的留下。
	const dir = mkdtempSync(join(tmpdir(), 'dshec-recipe-'));
	const blocker = join(dir, 'blocker');
	writeFileSync(blocker, '');
	const store = new RecipeStore(join(blocker, 'sub', 'recipes.json'));
	assert.equal(store.save(), false, '父路径是文件，落盘必须失败');
	assert.doesNotThrow(() => store.recordSuccess('s', { key: 'a' }));
	assert.equal(store.best('s')?.key, 'a', '落盘失败也不影响内存中的库');
	rmSync(dir, { recursive: true, force: true });
});
