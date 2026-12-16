// 窗口相对坐标、老配置迁移、自动/手动区域合并的单测。

import assert from 'node:assert/strict';
import test from 'node:test';

import {
	NAV_MODES,
	ZONE_SOURCES,
	emptyProfile,
	fromRelative,
	mergeDetectedZones,
	migrateNavigation,
	migrateZones,
	normalizeNavMode,
	resolveZones,
	toRelative,
	zonesByRole,
} from '../lib/core/zones.js';

const WIN = { x: 100, y: 50, w: 1000, h: 800 };

test('toRelative / fromRelative 往返一致', () => {
	const z = { x: 300, y: 250, w: 500, h: 200 };
	const rel = toRelative(z, WIN);
	assert.deepEqual(rel, { rx: 0.2, ry: 0.25, rw: 0.5, rh: 0.25 });
	assert.deepEqual(fromRelative(rel, WIN), z);
});

test('toRelative: 窗口尺寸无效返回 null', () => {
	assert.equal(toRelative({ x: 0, y: 0, w: 1, h: 1 }, { w: 0, h: 0 }), null);
	assert.equal(toRelative({ x: 0, y: 0, w: 1, h: 1 }, null), null);
});

test('resolveZones: 窗口移动并缩放后按比例重新定位', () => {
	const zones = [{ role: 'question', x: 300, y: 250, w: 500, h: 200, rel: toRelative({ x: 300, y: 250, w: 500, h: 200 }, WIN) }];
	const moved = resolveZones(zones, { x: 0, y: 0, w: 2000, h: 1600 });
	assert.deepEqual([moved[0].x, moved[0].y, moved[0].w, moved[0].h], [400, 400, 1000, 400]);
});

test('resolveZones: 没有 rel 或没有窗口时保持旧坐标', () => {
	const zones = [{ role: 'question', x: 1, y: 2, w: 3, h: 4 }];
	assert.deepEqual(resolveZones(zones, WIN), zones);
	const withRel = [{ ...zones[0], rel: { rx: 0.5, ry: 0.5, rw: 0.1, rh: 0.1 } }];
	assert.equal(resolveZones(withRel, null)[0].x, 1);
});

test('normalizeNavMode：scroll 是历史值，与 multi 同义', () => {
	assert.equal(normalizeNavMode('paged'), 'paged');
	assert.equal(normalizeNavMode('multi'), 'multi');
	assert.equal(normalizeNavMode('scroll'), 'multi', 'scroll 应迁移成 multi');
	assert.equal(normalizeNavMode(''), 'paged', '空值按默认形态');
	assert.equal(normalizeNavMode(undefined), 'paged');
	assert.equal(normalizeNavMode('weird'), 'paged', '未知值按最保守的 paged');
});

test('migrateNavigation：老配置的 scroll 归一成 multi，其余字段保留', () => {
	const out = migrateNavigation({ mode: 'scroll', scrollStepPx: 600 });
	assert.equal(out.mode, 'multi');
	assert.equal(out.scrollStepPx, 600, '其他字段不应丢失');
	assert.equal(migrateNavigation({ mode: 'multi' }).mode, 'multi', '幂等');
	assert.equal(migrateNavigation(undefined).mode, 'paged', '缺省按 paged');
});

test('emptyProfile 的 navigation 默认值是 paged，且取值在 NAV_MODES 内', () => {
	const p = emptyProfile('t1');
	assert.equal(p.navigation.mode, 'paged');
	assert.ok(NAV_MODES.includes(p.navigation.mode), '默认值必须属于合法集合');
});

test('migrateZones: 补 source=legacy 与 rel，且幂等、不改入参', () => {
	const src = [{ role: 'options', x: 300, y: 250, w: 500, h: 200 }];
	const once = migrateZones(src, WIN);
	assert.equal(once[0].source, 'legacy');
	assert.ok(once[0].rel);
	assert.equal(src[0].source, undefined, '入参不能被修改');
	assert.deepEqual(migrateZones(once, { x: 0, y: 0, w: 10, h: 10 }), once, '已有 rel 不重算');
	assert.equal(migrateZones(src)[0].rel, undefined, '无窗口时不生成 rel');
});

test('mergeDetectedZones: 手动区域不会被自动结果覆盖', () => {
	const merged = mergeDetectedZones(
		[{ role: 'question', x: 1, y: 1, w: 10, h: 10 }],
		[
			{ role: 'question', x: 9, y: 9, w: 10, h: 10, conf: 0.99 },
			{ role: 'options', x: 5, y: 5, w: 10, h: 10, conf: 0.7 },
		]
	);
	assert.equal(merged.length, 2);
	assert.equal(merged.find((z) => z.role === 'question').x, 1);
	assert.equal(merged.find((z) => z.role === 'options').source, 'auto');
});

test('mergeDetectedZones: 同为自动来源时取 conf 高者；template 优先于 auto', () => {
	const merged = mergeDetectedZones(
		[{ role: 'options', source: 'auto', x: 0, y: 0, w: 1, h: 1, conf: 0.5 }],
		[{ role: 'options', x: 7, y: 0, w: 1, h: 1, conf: 0.9 }]
	);
	assert.equal(merged[0].x, 7);
	const t = mergeDetectedZones(
		[{ role: 'progress', source: 'template', x: 3, y: 0, w: 1, h: 1 }],
		[{ role: 'progress', x: 8, y: 0, w: 1, h: 1, conf: 1 }]
	);
	assert.equal(t[0].x, 3);
	assert.deepEqual(ZONE_SOURCES, ['manual', 'template', 'auto', 'legacy']);
});

test('zonesByRole：同角色多个区域时按来源可靠性选，不按数组顺序', () => {
	// 自动识别不覆盖手圈区域 → 配置里会同时存在两个 options。
	// 真机现场：排在前面的是自动识别的坏区（框在页面标题栏上），
	// 真正的手圈区（选项区）在后面。旧实现取"第一个"，
	// 读题范围就完全落空了 —— 表现为"读不到选项、怎么滚都读不全"。
	const zones = [
		{ role: 'options', x: 729, y: 311, w: 194, h: 85, source: 'auto' },
		{ role: 'next', x: 1680, y: 1078, w: 75, h: 36, source: 'auto' },
		{ role: 'question', x: 782, y: 510, w: 950, h: 153, source: 'manual' },
		{ role: 'options', x: 780, y: 724, w: 975, h: 303, source: 'manual' },
	];
	const m = zonesByRole(zones);
	assert.equal(m.options.w, 975, '应选手圈的那个 options 区');
	assert.equal(m.options.h, 303);
	assert.equal(m.question.w, 950, 'question 只有一个，不受影响');
	assert.equal(m.next.w, 75);
});

test('zonesByRole：来源缺失时按手圈优先', () => {
	// 老配置没有 source 字段（migrateZones 之前），不能因此把 auto 区排前面。
	const m = zonesByRole([
		{ role: 'options', x: 1, y: 1, w: 10, h: 10, source: 'auto' },
		{ role: 'options', x: 2, y: 2, w: 20, h: 20 },
	]);
	assert.equal(m.options.w, 20, '没有 source 的按手圈处理');
});

test('removeManualZones: 只删手动区域，可按角色', async () => {
	const { removeManualZones } = await import('../lib/core/zones.js');
	const zs = [
		{ role: 'all', source: 'manual' },
		{ role: 'next', source: 'manual' },
		{ role: 'options', source: 'auto' },
		{ role: 'question', source: 'template' },
	];
	const a = removeManualZones(zs);
	assert.deepEqual(a.removed, ['all', 'next']);
	assert.deepEqual(a.zones.map((z) => z.role), ['options', 'question']);
	const b = removeManualZones(zs, ['next']);
	assert.deepEqual(b.removed, ['next']);
	assert.equal(b.zones.length, 3);
	assert.deepEqual(removeManualZones(null), { zones: [], removed: [] });
});

test('zones.clearManual: 清除并保存，配置不存在时报错', async () => {
	const { hZonesClearManual } = await import('../lib/handlers/zones.js');
	let saved = null;
	const prof = { id: 'p1', zones: [{ role: 'next', source: 'manual' }, { role: 'options', source: 'auto' }] };
	const d = {
		store: { getProfile: (id) => (id === 'p1' ? prof : null), saveProfile: (p) => { saved = p; } },
		ok: (v) => ({ ok: true, value: v }),
		fail: (code, message) => ({ ok: false, error: { code, message } }),
	};
	const r = await hZonesClearManual(d, { profileId: 'p1' });
	assert.equal(r.ok, true);
	assert.deepEqual(r.value.removed, ['next']);
	assert.deepEqual(saved.zones.map((z) => z.role), ['options']);
	const miss = await hZonesClearManual(d, { profileId: 'nope' });
	assert.equal(miss.ok, false);
});
