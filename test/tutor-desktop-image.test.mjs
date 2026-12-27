// 桌面来源与图像读题的整条链路：假引擎（框选 / 窗口 / OCR / 截图）+ 假模型 + 假附件服务，不连真机。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
		ocr: async ({ region, hideWindows }) => { state.ocrRegions.push(region); state.ocrHideWindows = hideWindows; return { ok: true, rows: state.rows }; },
		// readDesktopRegion 的视觉模型兜底走 shotDataUrl（不是 screenshot）——
		// 必须压下 DSH 再截图，否则读到的是 DSH 界面而不是目标窗口，故需带 hideWindows。
		shotDataUrl: async (region, maxWidth, opts) => { state.shotHideWindows = opts?.hideWindows; return { dataUrl: 'data:image/png;base64,' + Buffer.from('fakepng').toString('base64') }; },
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
	assert.equal(state.ocrHideWindows, true, 'OCR 前必须压下 DSH 自己，否则截到的可能是 DSH 界面（P6 变异目标）');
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
	assert.equal(state.shotHideWindows, true, '视觉兜底截图前也要压下 DSH，否则截到的还是挡住题目的 DSH 界面（P6 变异目标）');
	// 图片以附件引用进消息，不是内联 base64
	const img = state.llmCalls[0].messages[0].content.find((c) => c.type === 'image');
	assert.equal(img.attachment.attachmentId, 'att1');
	assert.equal('source' in img, false);
});

test('图片读题：imageBytes → 附件入库 → 视觉模型 → 多题；答案字段不下发', async () => {
	const { state, h, deps } = setup();
	// OCR 切不出题（或引擎不可用）时才轮到视觉模型；这里强制引擎不可用，专门验证视觉这条路
	engineDown(deps);
	state.reply = '```json\n' + JSON.stringify([{ stem: '图一', answer: 'A', options: ['A. 甲', 'B. 乙'] }, { stem: '图二', options: ['A. 丙', 'B. 丁'] }]) + '\n```';
	const r = await h['tutor.read']({ imageBytes: Buffer.from('png').toString('base64'), fileName: 'a.png' });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(r.value.questions.length, 2);
	assert.equal(r.value.via, 'vision');
	assert.equal(state.images[0].mediaType, 'image/png');
	assert.equal(JSON.stringify(r.value).includes('"answer"'), false, '模型回的答案不下发');
});

test('粘贴/拖入图片：OCR 能切出题时优先用 OCR，不经过视觉模型（P6 变异目标）', async () => {
	const { state, h } = setup();
	// 默认假引擎的 OCR 不分来源，总是返回 state.rows——这正是真实桌面截图 OCR 的行为，
	// 粘贴图片理应走同一条路，而不是像修复前那样只能靠视觉模型。
	const r = await h['tutor.read']({ imageBytes: Buffer.from('png').toString('base64'), fileName: 'a.png' });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(r.value.via, 'ocr');
	assert.equal(r.value.questions.length, 2);
	assert.equal(state.llmCalls.length, 0, 'OCR 切出题后不应再调模型');
});

test('粘贴图片：OCR 切不出题（手写/公式/复杂版面）才退回视觉模型', async () => {
	const { state, h } = setup();
	state.rows = [{ text: '乱码一行', x: 0, y: 0, w: 50, h: 20 }];
	const r = await h['tutor.read']({ imageBytes: Buffer.from('png').toString('base64'), fileName: 'a.png' });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(r.value.via, 'vision');
	assert.equal(r.value.question.stem, '视觉题干');
});

// ---- 扫描 PDF：文字层 → 页图 OCR → 视觉模型 ----
const JPEG = (n) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n, 7), Buffer.from([0xff, 0xd9])]);
function scanPdf(pages, filter = '/DCTDecode', side = 1200) {
	const parts = [Buffer.from('%PDF-1.4\n', 'latin1')];
	pages.forEach((data, i) => {
		parts.push(Buffer.from(`${i + 1} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${side} /Height ${side} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter ${filter} /Length ${data.length} >>\nstream\n`, 'latin1'), data, Buffer.from('\nendstream\nendobj\n', 'latin1'));
	});
	parts.push(Buffer.from('%%EOF', 'latin1'));
	return Buffer.concat(parts).toString('base64');
}

test('扫描 PDF：每页取出 JPEG 先 OCR，各页的题合并成一批，临时页图读完即删', async () => {
	const { state, h, deps } = setup();
	deps.store = { root: fs.mkdtempSync(path.join(os.tmpdir(), 'scan-')) };
	const r = await h['tutor.read']({ fileBytes: scanPdf([JPEG(30), JPEG(40)]), fileName: 'scan.pdf' });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(r.value.pages, 2);
	assert.equal(r.value.questions.length, 4, '每页 OCR 切出 2 题，共 4 题');
	assert.equal(r.value.via, 'pdf-ocr');
	assert.equal(state.llmCalls.length, 0, 'OCR 能切出就不该动用视觉模型');
	assert.deepEqual(fs.readdirSync(path.join(deps.store.root, 'tutor', 'tmp')), [], '页图读完要删除');
});

test('扫描 PDF：OCR 切不出题 → 该页退回视觉模型', async () => {
	const { state, h, deps } = setup();
	deps.store = { root: fs.mkdtempSync(path.join(os.tmpdir(), 'scan-')) };
	state.rows = [{ text: '乱码一行', x: 0, y: 0, w: 50, h: 20 }];
	const r = await h['tutor.read']({ fileBytes: scanPdf([JPEG(30)]), fileName: 'scan.pdf' });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(r.value.via, 'pdf-vision');
	assert.equal(r.value.question.stem, '视觉题干');
	assert.equal(state.llmCalls.length, 1);
});

test('扫描 PDF：页面不是 JPEG（取不出页图）→ 提示导出成图片再用「从图片读题」', async () => {
	const { h } = setup();
	const r = await h['tutor.read']({ fileBytes: scanPdf([Buffer.alloc(40, 1)], '/FlateDecode'), fileName: 'scan.pdf' });
	assert.equal(r.ok, false);
	assert.match(r.error.message, /导出成图片/);
});

// ---- 选程序：不框选，整窗读取 ----
test('列出窗口：返回标题与大小，供练习页点选', async () => {
	const { h } = setup();
	const r = await h['tutor.sources.windows']({});
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.deepEqual(r.value.windows.map((w) => w.title), ['全屏浏览器', '考试软件 - Exam']);
	assert.deepEqual([r.value.windows[1].w, r.value.windows[1].h], [900, 700]);
});

test('选窗口：整窗 OCR 读到 2 题，存 rel 为整窗，确认前不落库；窗口移动缩放后仍按整窗读', async () => {
	const { state, deps, h } = setup();
	const r = await h['tutor.sources.addWindow']({ title: '考试软件' });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(r.value.total, 2);
	assert.deepEqual(r.value.draft.desktop.rel, { rx: 0, ry: 0, rw: 1, rh: 1 });
	assert.equal(r.value.draft.desktop.whole, true);
	assert.deepEqual(state.ocrRegions[0], [100, 100, 900, 700], '读的是整个窗口客户区');
	assert.equal(deps.tutorSources.list().length, 0, '确认前不落库');
	await h['tutor.sources.confirm']({ draftId: r.value.draftId });
	state.windows[1].rect = { x: 0, y: 0, w: 1920, h: 1080 };
	state.ocrRegions.length = 0;
	const read = await h['tutor.read']({ channel: 'desktop' });
	assert.equal(read.ok, true, JSON.stringify(read));
	assert.deepEqual(state.ocrRegions[0], [0, 0, 1920, 1080], '窗口变了，整窗区域跟着变');
});

test('选窗口：窗口不存在 / 整窗读不出题，各给出可操作的提示（后者建议改用框选）', async () => {
	const a = setup();
	const none = await a.h['tutor.sources.addWindow']({ title: '不存在的程序' });
	assert.equal(none.ok, false);
	assert.equal(none.error.code, 'NO_WINDOW');

	const b = setup();
	b.state.rows = [{ text: '菜单 文件 编辑', x: 0, y: 0, w: 50, h: 20 }];
	b.deps.state = { llm: null };
	const noq = await b.h['tutor.sources.addWindow']({ title: '考试软件' });
	assert.equal(noq.ok, false);
	assert.equal(noq.error.code, 'READ_FAILED');
	assert.match(noq.error.message, /框选桌面窗口/, '读不出时要指路给框选');
});

test('选窗口：引擎起不来给出原因，不是「没找到窗口」', async () => {
	const { h, deps } = setup();
	deps.engineClient = async () => { throw new Error('找不到可用的 Python（需要 Pillow）：未找到'); };
	const r = await h['tutor.sources.addWindow']({ title: '考试软件' });
	assert.equal(r.ok, false);
	assert.equal(r.error.code, 'NO_ENGINE');
	const l = await h['tutor.sources.windows']({});
	assert.equal(l.error.code, 'NO_ENGINE');
});

// ---- 引擎起不来：必须说清原因和下一步，不抛原始异常、不静默降级 ----
const engineDown = (deps) => { deps.engineClient = async () => { throw new Error('找不到可用的 Python（需要 Pillow）：未找到'); }; };

test('引擎起不来：框选桌面窗口给出原因和办法', async () => {
	const { h, deps } = setup();
	engineDown(deps);
	const r = await h['tutor.sources.pickDesktop']({});
	assert.equal(r.ok, false);
	assert.equal(r.error.code, 'NO_ENGINE');
	assert.match(r.error.message, /识别引擎没有启动/);
	assert.match(r.error.message, /框选桌面窗口/);
	assert.match(r.error.message, /Python/);
});

test('引擎起不来：按桌面来源读题给出原因（不是「没读到题」）', async () => {
	const { h, deps } = setup();
	const p = await h['tutor.sources.pickDesktop']({});
	await h['tutor.sources.confirm']({ draftId: p.value.draftId });
	engineDown(deps);
	const r = await h['tutor.read']({ channel: 'desktop' });
	assert.equal(r.ok, false);
	assert.equal(r.error.code, 'NO_ENGINE');
	assert.match(r.error.message, /「读取桌面窗口」需要它/);
});

test('引擎起不来：扫描 PDF 仍可走视觉模型，并提醒 OCR 没用上；两条路都不通时把引擎原因带给用户', async () => {
	const a = setup();
	a.deps.store = { root: fs.mkdtempSync(path.join(os.tmpdir(), 'scan-')) };
	engineDown(a.deps);
	const ok1 = await a.h['tutor.read']({ fileBytes: scanPdf([JPEG(30)]), fileName: 'scan.pdf' });
	assert.equal(ok1.ok, true, JSON.stringify(ok1));
	assert.equal(ok1.value.via, 'pdf-vision');
	assert.ok(ok1.value.warnings.some((w) => /识别引擎没有启动/.test(w)), '应提醒 OCR 没用上');

	const b = setup({ withLlm: false });
	b.deps.store = { root: fs.mkdtempSync(path.join(os.tmpdir(), 'scan-')) };
	engineDown(b.deps);
	const bad = await b.h['tutor.read']({ fileBytes: scanPdf([JPEG(30)]), fileName: 'scan.pdf' });
	assert.equal(bad.ok, false);
	assert.match(bad.error.message, /识别引擎没有启动/, '引擎原因不能被吞掉');
	assert.match(bad.error.message, /没有可用的模型/, '视觉这条路为什么不通也要说');
	assert.match(bad.error.message, /pip install pillow|指定 Python 路径/, '要带上下一步该怎么做');
});

test('图片读题：没有模型 / 没有附件服务 / 模型读不出，都给出明确提示', async () => {
	// 四种场景都要先排除「OCR 能读出来」——否则假引擎总返回 state.rows，走不到视觉模型这条待测路径
	const sa = setup({ withLlm: false }); engineDown(sa.deps);
	const a = await sa.h['tutor.read']({ imageBytes: 'cG5n' });
	assert.equal(a.ok, false); assert.match(a.error.message, /模型/);
	const sb = setup({ withAttach: false }); engineDown(sb.deps);
	const b = await sb.h['tutor.read']({ imageBytes: 'cG5n' });
	assert.equal(b.ok, false); assert.match(b.error.message, /附件/);
	const c = setup(); engineDown(c.deps); c.state.reply = '[]';
	const r = await c.h['tutor.read']({ imageBytes: 'cG5n' });
	assert.equal(r.ok, false); assert.match(r.error.message, /没有从图片里读出题目/);
	const d = await setup().h['tutor.read']({ imageBytes: '' });
	assert.equal(d.ok, false);
});
