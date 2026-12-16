import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as bs from '../lib/core/bank-store.js';
import { hBanksUndoAdd, hBanksUndoClearMisses } from '../lib/handlers/banks.js';

const Store = bs.BankStore || bs.default || Object.values(bs).find((v) => typeof v === 'function' && v.prototype && v.prototype.appendItemsDedup);
function mk() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshec-undo-'));
	const store = new Store(dir);
	store.create({ id: 'b1', name: 'undo' });
	return { store, dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const Q = (stem, answer = 'A') => ({ stem, answer, options: [{ letter: 'A', text: '甲' }], qtype: '单选题' });
const D = (store) => ({ bankStore: store, bankIndexCache: { clear() {} }, ok: (v) => ({ ok: true, value: v }), fail: (code, message) => ({ ok: false, error: { code, message } }) });

test('撤销新增：只删本次写入的题，旧题和去重命中不受影响', async () => {
	const { store, cleanup } = mk();
	try {
		store.appendItemsDedup('b1', [Q('旧题一')]);
		const r = store.appendItemsDedup('b1', [Q('新题二'), Q('旧题一')]);
		assert.equal(r.added, 1);
		assert.ok(r.addId, '应返回 addId');
		const dup = store.appendItemsDedup('b1', [Q('旧题一')]);
		assert.equal(dup.added, 0);
		assert.equal(dup.addId, undefined, '没写入时不该有 addId');
		const u = await hBanksUndoAdd(D(store), { bankId: 'b1', addId: r.addId });
		assert.equal(u.ok, true);
		assert.equal(u.value.removed, 1);
		assert.deepEqual(store.loadItems('b1').map((x) => x.stem), ['旧题一']);
		assert.equal(store.getMeta('b1').count, 1);
		const again = await hBanksUndoAdd(D(store), { bankId: 'b1', addId: r.addId });
		assert.equal(again.value.removed, 0, '重复撤销不出错也不多删');
	} finally { cleanup(); }
});

test('撤销补题：剔除的 miss 记录能原样写回', () => {
	const { store, cleanup } = mk();
	try {
		store.recordMiss({ stem: '缺口题', perBank: [] });
		store.recordMiss({ stem: '另一题', perBank: [] });
		const taken = store.takeMissesByStem('缺口题');
		assert.equal(taken.length, 1);
		assert.deepEqual(store.readMisses().map((m) => m.stem), ['另一题']);
		store.restoreMisses(taken);
		assert.deepEqual(store.readMisses().map((m) => m.stem).sort(), ['另一题', '缺口题'].sort());
	} finally { cleanup(); }
});

test('撤销清空记录：备份恢复，清空后新增的记录也保留', async () => {
	const { store, cleanup } = mk();
	try {
		store.recordMiss({ stem: '清空前' });
		assert.equal(store.clearMisses(), true);
		assert.equal(store.readMisses().length, 0);
		store.recordMiss({ stem: '清空后' });
		const r = await hBanksUndoClearMisses(D(store));
		assert.equal(r.ok, true);
		assert.deepEqual(store.readMisses().map((m) => m.stem), ['清空前', '清空后']);
		const r2 = await hBanksUndoClearMisses(D(store));
		assert.equal(r2.error.code, 'NOTHING_TO_UNDO');
	} finally { cleanup(); }
});

test('题库内容：分页列题、按位置+题干删一题、撤销放回原位', async () => {
	const { hBanksItems, hBanksRemoveItem, hBanksRestoreItem } = await import('../lib/handlers/banks.js');
	const { store, cleanup } = mk();
	try {
		store.appendItemsDedup('b1', [Q('题一'), Q('题二'), Q('题三')]);
		const p = await hBanksItems(D(store), { id: 'b1', offset: 1, limit: 1 });
		assert.deepEqual(p.value.items.map((x) => [x.index, x.stem]), [[1, '题二']]);
		assert.equal(p.value.total, 3);
		const stale = await hBanksRemoveItem(D(store), { id: 'b1', index: 1, stem: '题三' });
		assert.equal(stale.error.code, 'STALE', '位置与题干不符必须拒绝');
		assert.equal(store.loadItems('b1').length, 3);
		const r = await hBanksRemoveItem(D(store), { id: 'b1', index: 1, stem: '题二' });
		assert.equal(r.ok, true);
		assert.deepEqual(store.loadItems('b1').map((x) => x.stem), ['题一', '题三']);
		assert.equal(store.getMeta('b1').count, 2);
		await hBanksRestoreItem(D(store), { id: 'b1', index: r.value.index, item: r.value.item });
		assert.deepEqual(store.loadItems('b1').map((x) => x.stem), ['题一', '题二', '题三']);
		assert.equal((await hBanksRemoveItem(D(store), { id: 'b1', index: 9, stem: '题一' })).error.code, 'OUT_OF_RANGE');
	} finally { cleanup(); }
});
