// 练习模型设置接口，以及设置真的决定图片读题 / 讲题用哪个模型。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTutorHandlers } from '../lib/handlers/tutor.js';
import { TutorSettings } from '../lib/core/tutor-settings.js';

const ok = (value) => ({ ok: true, value });
const fail = (code, message) => ({ ok: false, error: { code, message } });

function setup() {
	const calls = [];
	const llm = {
		listProviders: () => [{ id: 'p' }, { id: 'v', name: '视觉服务' }],
		listModels: async (id) => (id === 'v' ? [{ id: 'vm', name: '视觉模型' }] : [{ id: 'm' }]),
		stream: (req) => {
			calls.push({ provider: req.provider, model: req.model, hasImage: req.messages[0].content.some((c) => c.type === 'image') });
			const reply = req.messages[0].content.some((c) => c.type === 'image')
				? JSON.stringify([{ stem: '图里的题', options: ['A. 甲', 'B. 乙'] }])
				: '先想想关键词';
			return (async function* () { yield { type: 'text-delta', text: reply }; yield { type: 'finish' }; })();
		},
	};
	const attachments = { saveImages: async (imgs) => imgs.map(() => ({ attachmentId: 'a1', mediaType: 'image/png', bytes: 3, width: 1, height: 1 })) };
	const deps = {
		ok, fail, state: { llm }, ctx: {},
		tutorSettings: new TutorSettings(''),
		tutorSources: { list: () => [] },
		tutorBankStore: { list: () => [], loadItems: () => [], getMeta: () => null },
		tutorMistakes: { add() {}, list: () => [], remove: () => false },
		tryGetService: (_c, n) => (n === 'attachments' ? attachments : undefined),
	};
	return { calls, deps, h: createTutorHandlers(deps) };
}

test('settings.get：返回当前设置与宿主模型清单', async () => {
	const { h } = setup();
	const r = await h['tutor.settings.get']({});
	assert.equal(r.ok, true);
	assert.equal(r.value.settings.vision.provider, '');
	assert.deepEqual(r.value.models.providers.map((p) => p.id), ['p', 'v']);
});

test('settings.set：保存后生效；不在清单里的模型被拒绝且不保存', async () => {
	const { h, deps } = setup();
	const bad = await h['tutor.settings.set']({ vision: { provider: 'v', model: '不存在' } });
	assert.equal(bad.ok, false);
	assert.equal(bad.error.code, 'BAD_MODEL');
	assert.equal(deps.tutorSettings.targetFor('vision'), null);
	const good = await h['tutor.settings.set']({ vision: { provider: 'v', model: 'vm' } });
	assert.equal(good.ok, true);
	assert.deepEqual(deps.tutorSettings.targetFor('vision'), { provider: 'v', model: 'vm' });
});

test('图片读题：没设置时自动取第一个模型；设置后改用所选的视觉模型', async () => {
	const { h, calls } = setup();
	const img = Buffer.from('png').toString('base64');
	assert.equal((await h['tutor.read']({ imageBytes: img })).ok, true);
	assert.deepEqual([calls[0].provider, calls[0].model], ['p', 'm'], '自动 = 第一个 provider 的第一个模型');
	await h['tutor.settings.set']({ vision: { provider: 'v', model: 'vm' } });
	assert.equal((await h['tutor.read']({ imageBytes: img })).ok, true);
	assert.deepEqual([calls[1].provider, calls[1].model, calls[1].hasImage], ['v', 'vm', true]);
});

test('讲题提示用「讲题模型」，不受视觉模型设置影响', async () => {
	const { h, calls } = setup();
	await h['tutor.settings.set']({ vision: { provider: 'v', model: 'vm' }, tutor: { provider: 'p', model: 'm' } });
	const r = await h['tutor.hint']({ question: { stem: '题', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }] }, level: 1 });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.deepEqual([calls[0].provider, calls[0].model], ['p', 'm']);
});
