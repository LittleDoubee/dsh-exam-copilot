// 练习模型设置：存储、归一化、校验。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TutorSettings, normalizeTarget, validateTarget } from '../lib/core/tutor-settings.js';

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tset-')), 'tutor', 'settings.json');
const providers = [{ id: 'p1', models: [{ id: 'm1' }, { id: 'm2' }] }];

test('normalizeTarget：没有 provider 就清空；只选 provider 的中间状态要保留', () => {
	assert.deepEqual(normalizeTarget({ provider: ' p ', model: ' m ' }), { provider: 'p', model: 'm' });
	assert.deepEqual(normalizeTarget({ provider: 'p' }), { provider: 'p', model: '' });
	assert.deepEqual(normalizeTarget({ provider: '', model: 'm' }), { provider: '', model: '' });
	assert.deepEqual(normalizeTarget(null), { provider: '', model: '' });
});

test('分两步选（先 provider 再 model）：中间状态保存且重载仍在；没选全时运行期按自动', () => {
	const f = tmp();
	const a = new TutorSettings(f);
	assert.deepEqual(a.set({ vision: { provider: 'p1', model: '' } }).vision, { provider: 'p1', model: '' });
	assert.equal(a.targetFor('vision'), null, '只选了 provider 时不生效');
	assert.deepEqual(new TutorSettings(f).get().vision, { provider: 'p1', model: '' }, '重载后下拉仍停在所选 provider');
	a.set({ vision: { provider: 'p1', model: 'm2' } });
	assert.deepEqual(a.targetFor('vision'), { provider: 'p1', model: 'm2' });
	assert.deepEqual(a.set({ vision: { provider: '', model: '' } }).vision, { provider: '', model: '' }, '选回「自动」要能清空');
});

test('默认全是自动：targetFor 返回 null', () => {
	const s = new TutorSettings('');
	assert.equal(s.targetFor('vision'), null);
	assert.equal(s.targetFor('tutor'), null);
});

test('保存后重新加载仍在；只改一项不动另一项', () => {
	const f = tmp();
	const a = new TutorSettings(f);
	a.set({ vision: { provider: 'p1', model: 'm2' } });
	a.set({ tutor: { provider: 'p1', model: 'm1' } });
	const b = new TutorSettings(f);
	assert.deepEqual(b.targetFor('vision'), { provider: 'p1', model: 'm2' });
	assert.deepEqual(b.targetFor('tutor'), { provider: 'p1', model: 'm1' });
	b.set({ vision: { provider: '', model: '' } });
	assert.equal(new TutorSettings(f).targetFor('vision'), null, '清空后回到自动');
	assert.deepEqual(new TutorSettings(f).targetFor('tutor'), { provider: 'p1', model: 'm1' });
});

test('文件损坏按默认处理，不抛错', () => {
	const f = tmp();
	fs.mkdirSync(path.dirname(f), { recursive: true });
	fs.writeFileSync(f, '{坏了', 'utf8');
	assert.equal(new TutorSettings(f).targetFor('vision'), null);
});

test('validateTarget：不在清单里报错；自动与空清单放行', () => {
	assert.equal(validateTarget({ provider: '', model: '' }, providers), null);
	assert.equal(validateTarget({ provider: 'p1', model: 'm2' }, providers), null);
	assert.match(validateTarget({ provider: 'px', model: 'm' }, providers), /没有这个 provider/);
	assert.match(validateTarget({ provider: 'p1', model: 'mx' }, providers), /没有模型/);
	assert.equal(validateTarget({ provider: 'px', model: 'm' }, []), null, '宿主没给模型清单时不校验');
});
