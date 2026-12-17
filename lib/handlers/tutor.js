/**
 * 陪练接口 tutor.*。只读题、判分、提示、记错题；不触碰考试页面。
 *
 * 陪练题库的主要用途：用户在软件或网页上练习时，读到的题先在陪练题库里查，
 * 查到就按标准答案判分、按题库解析讲题；查不到才交给模型，并标注仅供参考。
 * 抽题练习（tutor.draw）保留，作为可选用法。
 *
 * 各接口实现为独立顶层函数（参数 ctx = { deps, ok, fail, store }），工厂只负责组装，
 * 避免单个工厂函数圈复杂度过高。
 */
import { normalizeTutorItem, gradeAnswer, buildHintPrompt, guardHint } from '../core/tutor.js';
import { matchQuestion } from '../core/bank.js';
import { dispatch as importDispatch } from '../core/importer.js';
import { readImportSource } from './banks.js';
import { zonesByRole, resolveZones } from '../core/zones.js';
import { readWithSource } from './tutor-sources.js';
import { VISION_SYSTEM, VISION_USER, parseVisionReply, noVisionHint } from '../core/image-read.js';
import { listModelProviders, validateTarget, normalizeTarget } from '../core/tutor-settings.js';

/** 按练习模型设置取目标模型；没设置（或没有设置存储）返回 null，askModel 会自动取第一个可用模型。 */
const targetOf = (deps, kind) => deps.tutorSettings?.targetFor(kind) ?? null;

/** 选一个可用模型并取整段文字。llm 不可用时返回 null。 */
export async function askModel(llm, { system, user }, { target = null, timeoutMs = 60000, maxTokens = 600, image = null } = {}) {
	if (!llm) return null;
	const tgt = target?.provider && target?.model ? target : await firstModel(llm);
	if (!tgt) return null;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		let text = '';
		// 视觉：图片必须是附件引用（ImageAttachmentRef），不能内联 base64；文字在前、图在后（同 SolverPool）
		const content = [{ type: 'text', text: user }];
		if (image) content.push({ type: 'image', attachment: image });
		const stream = llm.stream({ provider: tgt.provider, model: tgt.model, maxTokens, system, messages: [{ role: 'user', content }], signal: controller.signal });
		for await (const chunk of stream) {
			if (chunk?.type === 'text-delta') text += chunk.text ?? '';
			if (chunk?.type === 'finish') break;
		}
		return { text: text.trim(), target: tgt };
	} finally {
		clearTimeout(timer);
	}
}

async function firstModel(llm) {
	for (const prov of (llm.listProviders?.() ?? [])) {
		let models = [];
		try { models = (await llm.listModels(prov.id)) ?? []; } catch { continue; }
		if (models[0]) return { provider: prov.id, model: models[0].id ?? models[0].name ?? String(models[0]) };
	}
	return null;
}

const publicItem = (it, index) => ({ index, qtype: it.qtype ?? '', stem: it.stem ?? it.q ?? '', options: it.options ?? [], knowledge: it.knowledge ?? '' });
const optLine = (op) => (typeof op === 'string' ? op : op.letter + '. ' + op.text);
const matchRef = (h) => (h ? { bankId: h.bankId, index: h.index, confidence: h.confidence } : null);

function needBank(c, id) {
	if (!id) return c.fail('NO_BANK', '需要指定陪练题库');
	if (!c.store().getMeta(id)) return c.fail('NOT_FOUND', '没有这个陪练题库: ' + id);
	return null;
}

/** 在一个题库里找同一道题，返回下标；找不到 -1。 */
function indexInBank(items, probe) {
	const res = matchQuestion(probe, items);
	if (!res?.ok || !res.item) return { index: -1 };
	let index = items.indexOf(res.item);
	if (index < 0) index = items.findIndex((it) => (it.stem ?? it.q) === (res.item.stem ?? res.item.q));
	return { index, confidence: res.confidence ?? '' };
}

/** 读屏 / 粘贴的题：在所有陪练题库里找同一道题（复用考试题库的匹配算法）。 */
function matchTutor(c, question) {
	if (!question?.stem) return null;
	const probe = { qtype: question.qtype ?? '', stem: question.stem, opts: question.opts ?? question.options ?? [] };
	for (const bank of c.store().list()) {
		const items = c.store().loadItems(bank.id);
		if (items.length === 0) continue;
		const { index, confidence } = indexInBank(items, probe);
		if (index >= 0) return { bankId: bank.id, index, item: items[index], confidence };
	}
	return null;
}

/** 定位题目：带 bankId 的按位置取；否则先查陪练题库，查不到就只有题面。 */
function resolve(c, body) {
	if (body?.bankId) {
		const err = needBank(c, body.bankId);
		if (err) return { err };
		const item = c.store().loadItems(body.bankId)[Number(body.index)] ?? null;
		if (!item) return { err: c.fail('OUT_OF_RANGE', '没有这道题') };
		return { item, bankId: body.bankId, index: body.index, matched: null };
	}
	const hit = matchTutor(c, body?.question);
	if (hit) return { item: hit.item, bankId: hit.bankId, index: hit.index, matched: matchRef(hit) };
	return { item: null, question: body?.question ?? null };
}

async function readWebLegacy(c) {
	if (typeof c.deps.dispatch !== 'function') return { err: c.fail('NO_READER', '网页读题不可用') };
	const r = await c.deps.dispatch('wizard.tryRead', { channel: 'web' });
	const q = r?.ok && r.value?.question;
	if (!q?.stem) return { err: c.fail('READ_FAILED', (r?.ok && r.value?.reason) || '没读到题目：确认答题浏览器已打开并停在题目页') };
	return { question: { qtype: q.qtype ?? '', stem: q.stem, options: q.opts ?? [] } };
}

async function windowOf(engine, title) {
	if (!title) return null;
	try {
		const wr = await engine.client.windowRect(title);
		return wr?.ok && wr.rect ? wr.rect : null;
	} catch {
		return null; // 取不到窗口时沿用绝对坐标
	}
}

function unionRegion(parts) {
	const x1 = Math.min(...parts.map((z) => z.x)), y1 = Math.min(...parts.map((z) => z.y));
	const x2 = Math.max(...parts.map((z) => z.x + z.w)), y2 = Math.max(...parts.map((z) => z.y + z.h));
	return [x1, y1, x2 - x1, y2 - y1];
}

async function readDesktopLegacy(c, body) {
	const profile = body?.profileId ? c.deps.store?.getProfile?.(body.profileId) : null;
	if (!profile) return { err: c.fail('NO_PROFILE', '先在考试辅助的「① 识别区域」页建好配置并识别区域') };
	const engine = await c.deps.ensureEngine();
	const win = await windowOf(engine, String(profile.window?.title ?? ''));
	const zm = zonesByRole(resolveZones(profile.zones ?? [], win));
	if (!zm.question) return { err: c.fail('NO_ZONE', '配置里没有题干区域，先在「① 识别区域」页识别') };
	const res = await engine.client.ocr({ region: unionRegion([zm.question, zm.options].filter(Boolean)) });
	const p = res?.parsed;
	if (!p?.stem) return { err: c.fail('READ_FAILED', '没读到题目：确认考试软件在前台，且停在题目页') };
	return { question: { qtype: p.qtype ?? '', stem: p.stem, options: (p.opts ?? []).map((o) => ({ letter: o.letter, text: o.text })) } };
}

/**
 * 读当前题目（只读不点）。先按已保存的读题来源（框过的容器）读，可一次返回多题；
 * 当前页没有来源时回退旧读法：网页结构化读题 / 桌面按配置区域截图 OCR。读到后自动在练习题库里匹配。
 */
/** 切题结果的一项 → 练习题（不带答案/解析：文件内答案只作判分参考，不下发前端）。 */
function fileItemToQuestion(it) {
	const opts = (it?.options ?? it?.opts ?? []).map((o, i) => {
		if (o && typeof o === 'object') return { letter: String(o.letter ?? String.fromCharCode(65 + i)), text: String(o.text ?? '') };
		const m = String(o ?? '').match(/^\s*([A-Za-z])[\.．、:：)）]\s*(.*)$/);
		return m ? { letter: m[1].toUpperCase(), text: m[2] } : { letter: String.fromCharCode(65 + i), text: String(o ?? '') };
	});
	return { qtype: it?.qtype ?? '', stem: String(it?.stem ?? '').trim(), options: opts };
}

/** 文件来源：docx / 带文字层 PDF / txt 一次读出全部题，前端逐题切换。 */
function readFromFile(c, body) {
	const p = parseImportBody(c, { fileBytes: body.fileBytes, fileName: body.fileName, filePath: body.filePath, ext: body.ext });
	if (p.err) return p.err;
	// 没有题号、也没有选项的项不算题：切题器会把无题号的整段文字当成一道「题」
	const isQuestion = (it) => (it?.no != null && it.no !== '') || (it?.options ?? it?.opts ?? []).length >= 2;
	const list = p.list.filter(isQuestion).map(fileItemToQuestion).filter((q) => q.stem);
	if (list.length === 0) return c.fail('READ_FAILED', '文件里没有切出题目：请确认题目带题号（如「1.」）、选项带字母（如「A.」）');
	const questions = list.map((q) => ({ question: q, matched: matchRef(matchTutor(c, q)) }));
	return c.ok({ channel: 'file', layout: 'file', fileName: body.fileName || body.filePath || '', warnings: p.warnings, questions, cursor: 0, question: questions[0].question, matched: questions[0].matched, via: 'file' });
}

/**
 * 图片 → 题目：图片入附件库后交视觉模型抄录成 JSON。
 * 返回 { questions } 或 { reason }（no-llm / no-attachments / empty / 其它原因文字），调用方决定退回 OCR 还是提示用户。
 */
export async function readImageBytes(deps, bytes, mediaType = 'image/png', name = 'image.png') {
	const llm = deps.state?.llm;
	if (!llm) return { reason: 'no-llm' };
	const attachments = deps.tryGetService?.(deps.ctx, 'attachments');
	if (!attachments?.saveImages) return { reason: 'no-attachments' };
	try {
		const [ref] = await attachments.saveImages([{ data: new Uint8Array(bytes), mediaType, name }]);
		if (!ref?.attachmentId) return { reason: '图片入库失败（未返回附件引用）' };
		const res = await askModel(llm, { system: VISION_SYSTEM, user: VISION_USER }, { image: ref, target: targetOf(deps, 'vision'), maxTokens: 4000, timeoutMs: 120000 });
		if (!res) return { reason: 'no-llm' };
		const questions = parseVisionReply(res.text);
		return questions.length ? { questions } : { reason: 'empty' };
	} catch (e) {
		return { reason: e?.message ?? String(e) };
	}
}

const IMAGE_MEDIA = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };

/** 图片来源（上传 / 粘贴）：一次读出图里全部题，前端逐题切换。 */
async function readFromImage(c, body) {
	let bytes;
	try { bytes = Buffer.from(String(body.imageBytes), 'base64'); } catch { return c.fail('BAD_IMAGE', '图片数据无法解码'); }
	if (bytes.length === 0) return c.fail('BAD_IMAGE', '图片是空的');
	const ext = String(body.fileName ?? '').toLowerCase().split('.').pop();
	const got = await readImageBytes(c.deps, bytes, body.mediaType || IMAGE_MEDIA[ext] || 'image/png', body.fileName || 'image.png');
	if (!got.questions) return c.fail('READ_FAILED', noVisionHint(got.reason));
	const questions = got.questions.map((q) => ({ question: q, matched: matchRef(matchTutor(c, q)) }));
	return c.ok({ channel: 'image', layout: 'file', fileName: body.fileName || '', questions, cursor: 0, question: questions[0].question, matched: questions[0].matched, via: 'vision' });
}

async function hRead(c, body) {
	if (body?.imageBytes) return readFromImage(c, body);
	if (body?.fileBytes || body?.filePath) return readFromFile(c, body);
	const bySrc = await readWithSource(c.deps, body);
	if (bySrc && !bySrc.ok) return c.fail(bySrc.code, bySrc.message);
	if (bySrc) {
		const questions = bySrc.value.questions.map((q) => ({ question: q, matched: matchRef(matchTutor(c, q)) }));
		if (questions.length === 0) return c.fail('READ_FAILED', '答题区域里没有读到题目');
		return c.ok({ ...bySrc.value, questions, cursor: 0, question: questions[0].question, matched: questions[0].matched });
	}
	const channel = body?.channel === 'web' ? 'web' : 'desktop';
	const got = channel === 'web' ? await readWebLegacy(c) : await readDesktopLegacy(c, body);
	if (got.err) return got.err;
	return c.ok({ channel, question: got.question, matched: matchRef(matchTutor(c, got.question)) });
}

function parseImportBody(c, body) {
	if (Array.isArray(body?.items)) return { list: body.items, warnings: [], sourceName: 'tutor-import' };
	const src = readImportSource(c.deps, body);
	if (src.error) return { err: src.error };
	if (!src.raw || !String(src.raw).trim()) return { err: c.fail('EMPTY', '没有可导入的内容（文件可能是空的，或整页是图片）') };
	let parsed;
	try { parsed = importDispatch(String(src.raw), src.fileExt || '.txt'); } catch (e2) { return { err: c.fail('PARSE_FAILED', e2?.message ?? String(e2)) }; }
	return { list: parsed?.items ?? [], warnings: parsed?.warnings ?? [], sourceName: src.sourceName || 'tutor-import' };
}

/**
 * 导入：与考试题库同一套流程（文件字节 / 路径 / 粘贴文本 → 切题 → 归一化），
 * 额外保留解析与知识点。默认先预览（dryRun），确认后再入库；直接传 items 数组时默认入库。
 */
async function hImport(c, body) {
	const err = needBank(c, body?.bankId);
	if (err) return err;
	const src = parseImportBody(c, body);
	if (src.err) return src.err;
	const items = src.list.map((x) => normalizeTutorItem(x, { source: src.sourceName })).filter(Boolean);
	if (items.length === 0) return c.fail('EMPTY', '没有识别出题目：确认内容里有「1. 题干 / A. 选项 / 答案：A」这样的结构');
	const dryRun = body?.dryRun ?? !Array.isArray(body?.items);
	const withExplanation = items.filter((x) => x.explanation).length;
	if (dryRun) return c.ok({ dryRun: true, total: items.length, withExplanation, preview: items.slice(0, 20), warnings: src.warnings });
	return c.ok({ dryRun: false, withExplanation, ...c.store().appendItemsDedup(body.bankId, items, { srcHash: 'tutor' }) });
}

/** 抽题（可选用法）：随机或按 index；返回内容不带答案和解析。 */
async function hDraw(c, body) {
	const err = needBank(c, body?.bankId);
	if (err) return err;
	const all = c.store().loadItems(body.bankId);
	if (all.length === 0) return c.fail('EMPTY', '这个陪练题库还没有题');
	const idx = Number.isInteger(body?.index) ? body.index : Math.floor(Math.random() * all.length);
	if (!all[idx]) return c.fail('OUT_OF_RANGE', '没有这道题');
	return c.ok({ question: publicItem(all[idx], idx), total: all.length });
}

function gradeByBank(c, at, given) {
	const res = gradeAnswer(at.item, given);
	if (!res.correct) c.deps.tutorMistakes.add({ bankId: at.bankId, index: at.index, stem: at.item.stem, given: res.given, expected: res.expected, source: 'bank' });
	// 答错时不回传正确答案，留给分级提示
	return c.ok({ correct: res.correct, kind: res.kind, judgedBy: 'bank', matched: at.matched, note: at.matched ? '已在陪练题库找到这道题，按标准答案判分' : undefined, expected: res.correct ? res.expected : undefined });
}

function parseModelVerdict(text) {
	try { return JSON.parse((text.match(/\{[\s\S]*\}/) ?? [''])[0]); } catch { return null; }
}

async function gradeByModel(c, question, given) {
	if (!question?.stem) return c.fail('NO_QUESTION', '没有题目');
	const user = question.stem + '\n' + (question.options ?? question.opts ?? []).map(optLine).join('\n') + '\n用户作答：' + given;
	const res = await askModel(c.deps.state?.llm, { system: '你是判卷老师。只输出一行 JSON：{"correct":true|false,"answer":"正确答案"}，不要解释。', user }, { maxTokens: 120, target: targetOf(c.deps, 'tutor') });
	if (!res) return c.fail('NO_MODEL', '陪练题库里没有这道题，也没有可用的模型，无法判分');
	const parsed = parseModelVerdict(res.text);
	if (!parsed || typeof parsed.correct !== 'boolean') return c.fail('BAD_MODEL_OUTPUT', '模型判分结果无法解析');
	if (!parsed.correct) c.deps.tutorMistakes.add({ stem: question.stem, given, expected: String(parsed.answer ?? ''), source: 'model' });
	return c.ok({ correct: parsed.correct, judgedBy: 'model', note: '陪练题库里没有这道题，模型判断，仅供参考', expected: parsed.correct ? String(parsed.answer ?? '') : undefined });
}

/** 判分：题库里有（指定或查到）就按标准答案；查不到才由模型判，标注仅供参考。 */
async function hGrade(c, body) {
	const given = String(body?.answer ?? '').trim();
	if (!given) return c.fail('NO_ANSWER', '请先作答');
	const at = resolve(c, body);
	if (at.err) return at.err;
	return at.item ? gradeByBank(c, at, given) : gradeByModel(c, at.question, given);
}

/** 分级提示 1~4。题库题把标准答案与解析交给模型作参考；第 4 级且有解析时直接返回题库解析。 */
async function hHint(c, body) {
	const at = resolve(c, body);
	if (at.err) return at.err;
	const question = at.item ?? at.question;
	const reference = at.item ? { answer: at.item.answer, explanation: at.item.explanation } : null;
	if (!question?.stem) return c.fail('NO_QUESTION', '没有题目');
	const prompt = buildHintPrompt(question, body?.level, { studentAnswer: body?.studentAnswer, reference });
	if (prompt.level === 4 && reference?.explanation) return c.ok({ level: 4, text: '正确答案：' + reference.answer + '\n' + reference.explanation, from: 'bank' });
	const res = await askModel(c.deps.state?.llm, prompt, { target: targetOf(c.deps, 'tutor') });
	if (!res) return c.fail('NO_MODEL', '没有可用的模型，无法给提示');
	return c.ok({ level: prompt.level, text: guardHint(res.text, prompt.level, reference?.answer), from: 'model' });
}

async function hBankCreate(c, body) {
	const name = String(body?.name ?? '').trim();
	if (!name) return c.fail('NO_NAME', '请填写题库名称');
	return c.ok(c.store().create({ name }));
}

async function hBankDelete(c, body) {
	const err = needBank(c, body?.id);
	if (err) return err;
	c.store().delete(body.id);
	return c.ok({ deleted: body.id });
}

export function createTutorHandlers(deps) {
	const c = { deps, ok: deps.ok, fail: deps.fail, store: () => deps.tutorBankStore };
	const bind = (fn) => (body) => fn(c, body);
	return {
		'tutor.read': bind(hRead),
		'tutor.banks.list': async () => c.ok({ banks: c.store().list() }),
		'tutor.banks.create': bind(hBankCreate),
		'tutor.banks.delete': bind(hBankDelete),
		'tutor.import': bind(hImport),
		'tutor.draw': bind(hDraw),
		'tutor.grade': bind(hGrade),
		'tutor.hint': bind(hHint),
		/** 练习模型设置：当前选择 + 宿主可选模型清单（面板据此渲染下拉）。 */
		'tutor.settings.get': async () => c.ok({ settings: deps.tutorSettings.get(), models: await listModelProviders(deps.state?.llm) }),
		'tutor.settings.set': async (body) => {
			const models = await listModelProviders(deps.state?.llm);
			for (const kind of ['vision', 'tutor']) {
				if (!(body && kind in body)) continue;
				const bad = validateTarget(normalizeTarget(body[kind]), models.providers);
				if (bad) return c.fail('BAD_MODEL', bad);
			}
			return c.ok({ settings: deps.tutorSettings.set(body ?? {}) });
		},
		'tutor.mistakes.list': async () => c.ok({ items: deps.tutorMistakes.list().reverse() }),
		'tutor.mistakes.remove': async (body) => c.ok({ removed: deps.tutorMistakes.remove(String(body?.id ?? '')) }),
	};
}
