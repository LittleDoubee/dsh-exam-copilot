// 按网页结构生成区域：坐标换算与回退条件。
import assert from 'node:assert/strict';
import test from 'node:test';
import { unionRect, toScreenRect, zonesFromStruct } from '../lib/core/web-extract.js';

const RAW = { dpr: 2, origin: { x: 0, y: 80 }, nextButtonCandidates: [{ text: '下一题', rect: { x: 900, y: 500, w: 80, h: 30 } }] };

test('unionRect 合并并忽略无效矩形', () => {
	assert.deepEqual(unionRect([{ x: 10, y: 10, w: 10, h: 10 }, null, { x: 30, y: 5, w: 5, h: 5 }, { x: 0, y: 0, w: 0, h: 0 }]), { x: 10, y: 5, w: 25, h: 15 });
	assert.equal(unionRect([]), null);
});

test('toScreenRect 与 toScreenPoint 同一换算（origin + dpr）', () => {
	assert.deepEqual(toScreenRect({ x: 100, y: 20, w: 50, h: 10 }, RAW), { x: 200, y: 200, w: 100, h: 20 });
	assert.deepEqual(toScreenRect({ x: 100, y: 20, w: 50, h: 10 }, RAW, 5), { x: 190, y: 190, w: 120, h: 40 });
	assert.equal(toScreenRect(null, RAW), null);
	// 窗口最小化时的哨兵 origin 按 0 处理
	assert.deepEqual(toScreenRect({ x: 1, y: 1, w: 1, h: 1 }, { dpr: 1, origin: { x: -32000, y: -32000 } }), { x: 1, y: 1, w: 1, h: 1 });
});

test('zonesFromStruct：读题自洽时给出 题干/选项/下一题', () => {
	const parsed = { ok: true, hazards: [], raw: RAW, question: { opts: [{}, {}, {}, {}], layout: { stem: { x: 100, y: 100, w: 600, h: 24 }, options: { x: 100, y: 200, w: 400, h: 200 } } } };
	const z = Object.fromEntries(zonesFromStruct(parsed).map((x) => [x.role, x]));
	assert.deepEqual(Object.keys(z).sort(), ['next', 'options', 'question']);
	assert.equal(z.options.y, (80 + 200 - 6) * 2);
	assert.ok(z.question.y + z.question.h <= z.options.y, '题干在选项上方');
	assert.ok(Object.values(z).every((x) => x.source === 'auto' && x.via === 'dom'));
});

test('zonesFromStruct：读题不自洽或无选项矩形时返回空（回退 OCR）', () => {
	assert.deepEqual(zonesFromStruct(null), []);
	assert.deepEqual(zonesFromStruct({ ok: false, raw: RAW, question: { layout: { options: { x: 1, y: 1, w: 9, h: 9 } } } }), []);
	assert.deepEqual(zonesFromStruct({ ok: true, raw: RAW, question: { layout: { stem: { x: 1, y: 1, w: 9, h: 9 }, options: null } } }), []);
});

test('zonesFromStruct：有风险标记 / 选项不足 / 题干压在选项上时回退 OCR', () => {
	const base = { ok: true, hazards: [], raw: RAW, question: { opts: [{}, {}], layout: { stem: { x: 0, y: 0, w: 9, h: 9 }, options: { x: 0, y: 50, w: 9, h: 9 } } } };
	assert.ok(zonesFromStruct(base).length > 0);
	assert.deepEqual(zonesFromStruct({ ...base, hazards: ['arity_mismatch'] }), []);
	assert.deepEqual(zonesFromStruct({ ...base, question: { ...base.question, opts: [{}] } }), []);
	assert.deepEqual(zonesFromStruct({ ...base, question: { ...base.question, layout: { stem: { x: 0, y: 40, w: 9, h: 30 }, options: { x: 0, y: 50, w: 9, h: 9 } } } }), []);
});

test('zonesFromStruct：浏览器最小化（origin 为哨兵值）时回退 OCR', () => {
	const base = { ok: true, hazards: [], question: { opts: [{}, {}], layout: { stem: { x: 0, y: 0, w: 9, h: 9 }, options: { x: 0, y: 50, w: 9, h: 9 } } } };
	assert.ok(zonesFromStruct({ ...base, raw: RAW }).length > 0);
	assert.deepEqual(zonesFromStruct({ ...base, raw: { ...RAW, origin: { x: -21333, y: -21333 } } }), []);
	assert.deepEqual(zonesFromStruct({ ...base, raw: { ...RAW, origin: null } }), []);
});
