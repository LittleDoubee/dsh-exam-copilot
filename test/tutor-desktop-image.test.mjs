// 桌面来源与图像读题的整条链路：假引擎（框选 / 窗口 / OCR / 截图）+ 假模型 + 假附件服务，不连真机。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTutorSourceHandlers } from '../lib/handlers/tutor-sources.js';
import { createTutorHandlers } from '../lib/handlers/tutor.js';
import { TutorSourceStore } from '../lib/core/tutor-sources.js';
import { TutorSettings } from '../lib/core/tutor-settings.js';

const ok = (value) => ({ ok: true, value });
const fail = (code, message) => ({ ok: false, error: { code, message } });

let y;
const row = (text, x = 40) => { const r = { text, x, y, w: 300, h: 20 }; y += 28; return r; };
const twoQuestions = () => { y = 0; return [row('1. 第一题'), row('A. 甲'), row('B. 乙'), row('2. 第二题'), row('A. 丙'), row('B. 丁')]; };

/** 假引擎：窗口矩形可变，OCR 行可换。 */
function fakeEngine(state) {
	return {
		pickZones: async () => ({ ok: true, box: state.box }),
		listWindows: async () => ({ ok: true, windows: state.windows.map((w) => ({ title: w.title, pid: 1 })) }),
		windowRect: async (title) => {
			const w = state.windows.find((x) => x.title.includes(title) || title.includes(x.title));
			return w ? { ok: true, rect: w.rect } : { ok: false, error: '未找到窗口' };
		},
		ocr: async ({ region }) => { state.ocrRegions.push(region); return { ok: true, rows: state.rows }; },
		screenshot: async () => ({ dataUrl: 'data:image/png;base64,' + Buffer.from('fakepng').toString('base64') }),
	};
}

const visionReply = JSON.stringify([{ no: 1, qtype: '单选题', stem: '视觉题干', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }] }]);

function setup({ withLlm = true, withAttach = true } = {}) {
	const state = {
		box: { x: 300, y: 200, w: 400, h: 300 },
		windows: [{ title: '全屏浏览器', rect: { x: 0, y: 0, w: 1920, h: 1080 } }, { title: '考试软件 - Exam', rect: { x: 100, y: 100, w: 900, h: 700 } }],
		rows: twoQuestions(), ocrRegions: [], images: [], llmCalls: [],
	};
	const llm = withLlm ? {
		listProviders: () => [{ id: 'p' }, { id: 'v', name: '视觉服务' }],
		listModels: async (id) => (id === 'v' ? [{ id: 'vm', name: '视觉模型' }] : [{ id: 'm' }]),
		stream: (req) => {
			state.llmCalls.push(req);
			return (async function* () { yield { type: 'text-delta', text: state.reply ?? visionReply }; yield { type: 'finish' }; })();
		},
	} : null;
	const attachments = withAttach ? { saveImages: async (imgs) => { state.images.push(...imgs); return imgs.map(() => ({ attachmentId: 'att1', mediaType: 'image/png', bytes: 7, width: 10, height: 10 })); } } : null;
	const deps = {
		ok, fail,
		tutorSources: new TutorSourceStore(''),
		tutorBankStore: { list: () => [], loadItems: () => [], getMeta: () => null },
		tutorMistakes: { add() {}, list: () => [], remove: () => false },
		tutorSettings: new TutorSettings(''),
		engineClient: async () => fakeEngine(state),
		state: { llm },
		ctx: {},
		tryGetService: (_ctx, name) => (name === 'attachments' ? attachments : undefined),
	};
	const h = { ...createTutorHandlers(deps), ...createTutorSourceHandlers(deps) };
	return { state, deps, h };
}

test('桌面框选：找到包住框的最小窗口，存 rel，预览读到 2 题，确认前不落库', async () => {
	const { state, deps, h } = setup();
	const r = await h['tutor.sources.pickDesktop']({});
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(r.value.total, 2);
	assert.equal(r.value.via, 'ocr');
	assert.equal(r.value.draft.desktop.windowTitle, 'Exam', '取最后一段应用名作稳定标题');
	assert.deepEqual(state.ocrRegions[0], [300, 200, 400, 300]);
	assert.equal(deps.tutorSources.list().length, 0);
});

test('桌面确认后读题：窗口移动并缩放，区域按 rel 跟着走', async () => {
	const { state, deps, h } = setup();
	const p = await h['tutor.sources.pickDesktop']({});
	assert.equal((await h['tutor.sources.confirm']({ draftId: p.value.draftId })).ok, true);
	assert.equal(deps.tutorSources.list()[0].kind, 'desktop');
	// 窗口被拖到别处并放大 1.5 倍
	state.windows[1].rect = { x: 150, y: 120, w: 1350, h: 1050 };
	state.ocrRegions.length = 0;
	const r = await h['tutor.read']({ channel: 'desktop' });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(r.value.questions.length, 2);
	assert.deepEqual(state.ocrRegions[0], [150 + Math.round((200 / 900) * 1350), 120 + Math.round((100 / 700) * 1050), 600, 450]);
});

test('桌面来源：窗口不在 → CONTAINER_LOST，不静默读错', async () => {
	const { state, h } = setup();
	const p = await h['tutor.sources.pickDesktop']({});
	await h['tutor.sources.confirm']({ draftId: p.value.draftId });
	state.windows = [state.windows[0]];
	const r = await h['tutor.read']({ channel: 'desktop' });
	assert.equal(r.ok, false);
	assert.equal(r.error.code, 'CONTAINER_LOST');
});

test('框选跨出所有窗口：给出可操作提示', async () => {
	const { state, h } = setup();
	state.box = { x: 0, y: 0, w: 5000, h: 5000 };
	const r = await h['tutor.sources.pickDesktop']({});
	assert.equal(r.ok, false);
	assert.equal(r.error.code, 'NO_WINDOW');
});

test('OCR 切不出题 → 退回视觉模型读截图', async () => {
	const { state, h } = setup();
	state.rows = [{ text: '乱码一行', x: 0, y: 0, w: 50, h: 20 }];
	const r = await h['tutor.sources.pickDesktop']({});
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(r.value.via, 'vision');
	assert.equal(r.value.first.stem, '视觉题干');
	// 图片以附件引用进消息，不是内联 base64
	const img = state.llmCalls[0].messages[0].content.find((c) => c.type === 'image');
	assert.equal(img.attachment.attachmentId, 'att1');
	assert.equal('source' in img, false);
});

test('图片读题：imageBytes → 附件入库 → 视觉模型 → 多题；答案字段不下发', async () => {
	const { state, h } = setup();
	state.reply = '```json\n' + JSON.stringify([{ stem: '图一', answer: 'A', options: ['A. 甲', 'B. 乙'] }, { stem: '图二', options: ['A. 丙', 'B. 丁'] }]) + '\n```';
	const r = await h['tutor.read']({ imageBytes: Buffer.from('png').toString('base64'), fileName: 'a.png' });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(r.value.questions.length, 2);
	assert.equal(r.value.via, 'vision');
	assert.equal(state.images[0].mediaType, 'image/png');
	assert.equal(JSON.stringify(r.value).includes('"answer"'), false, '模型回的答案不下发');
});

test('图片读题：没有模型 / 没有附件服务 / 模型读不出，都给出明确提示', async () => {
	const a = await setup({ withLlm: false }).h['tutor.read']({ imageBytes: 'cG5n' });
	assert.equal(a.ok, false); assert.match(a.error.message, /模型/);
	const b = await setup({ withAttach: false }).h['tutor.read']({ imageBytes: 'cG5n' });
	assert.equal(b.ok, false); assert.match(b.error.message, /附件/);
	const c = setup(); c.state.reply = '[]';
	const r = await c.h['tutor.read']({ imageBytes: 'cG5n' });
	assert.equal(r.ok, false); assert.match(r.error.message, /没有从图片里读出题目/);
	const d = await setup().h['tutor.read']({ imageBytes: '' });
	assert.equal(d.ok, false);
});
