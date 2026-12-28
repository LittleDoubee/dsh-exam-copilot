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
import { compareMatches } from '../core/multi-bank.js';
import { dispatch as importDispatch } from '../core/importer.js';
import { readImportSource } from './banks.js';
import { zonesByRole, resolveZones } from '../core/zones.js';
import { readWithSource, readPageImages, readImageOcr } from './tutor-sources.js';
import fs from 'node:fs';
import { sniffKind, BLOB_KINDS } from '../core/doc-read.js';
import { pdfToText, pdfPageImages } from '../core/pdf-text.js';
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
	return { index, confidence: res.confidence ?? '', scores: res.scores };
}

/**
 * 读屏 / 粘贴的题：在所有陪练题库里找同一道题，取「最相似」的那个库。
 * 复用考试题库的匹配算法与多库排序（compareMatches）：置信等级 → 题干相似度 → 选项相似度。
 * 以前是遍历到第一个命中就返回，多个库都有这道题时会取到排在前面的库，而不是匹配得最准的。
 */
function matchTutor(c, question) {
	if (!question?.stem) return null;
	const probe = { qtype: question.qtype ?? '', stem: question.stem, opts: question.opts ?? question.options ?? [] };
	const hits = [];
	for (const bank of c.store().list()) {
		const items = c.store().loadItems(bank.id);
		if (items.length === 0) continue;
		const { index, confidence, scores } = indexInBank(items, probe);
		if (index >= 0) hits.push({ bankId: bank.id, index, item: items[index], confidence, scores });
	}
	if (hits.length === 0) return null;
	hits.sort(compareMatches);
	return hits[0];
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
	// hideWindows：DSH 面板可能正盖在目标窗口上方，截图前让引擎先把 DSH 自己压下去再截，
	// 否则读到的是「DSH 界面」而不是题目区域——与 tutor-sources.js 的 readDesktopRegion 同一个根因。
	const res = await engine.client.ocr({ region: unionRegion([zm.question, zm.options].filter(Boolean)), hideWindows: true });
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

/**
 * 图片来源（上传 / 粘贴）：一次读出图里全部题，前端逐题切换。
 * OCR 优先、视觉模型兜底（与桌面窗口截图、扫描 PDF 同一套策略）：
 * 粘贴/拖入的截图多数是纯文字版面，OCR 更快更准，也不要求必须配置支持图片的模型；
 * OCR 切不出题（手写、公式、版面复杂）才退到视觉模型。
 */
async function readFromImage(c, body) {
	let bytes;
	try { bytes = Buffer.from(String(body.imageBytes), 'base64'); } catch { return c.fail('BAD_IMAGE', '图片数据无法解码'); }
	if (bytes.length === 0) return c.fail('BAD_IMAGE', '图片是空的');
	const ocrGot = await readImageOcr(c.deps, bytes, body.fileName || 'image.png');
	let got = ocrGot.questions ? ocrGot : null;
	let via = 'ocr';
	if (!got) {
		const ext = String(body.fileName ?? '').toLowerCase().split('.').pop();
		got = await readImageBytes(c.deps, bytes, body.mediaType || IMAGE_MEDIA[ext] || 'image/png', body.fileName || 'image.png');
		via = 'vision';
	}
	if (!got.questions) return c.fail('READ_FAILED', noVisionHint(got.reason));
	const questions = got.questions.map((q) => ({ question: q, matched: matchRef(matchTutor(c, q)) }));
	return c.ok({ channel: 'image', layout: 'file', fileName: body.fileName || '', questions, cursor: 0, question: questions[0].question, matched: questions[0].matched, via });
}

/** 文件字节：fileBytes（base64）优先，其次 filePath；读不到返回 null。 */
function fileBuffer(body) {
	try {
		if (body?.fileBytes) return Buffer.from(String(body.fileBytes), 'base64');
		if (body?.filePath) return fs.readFileSync(String(body.filePath));
	} catch { /* 读不到交给原有分支报错 */ }
	return null;
}

/**
 * 扫描 PDF：没有文字层时取出嵌入的页图，每页先 OCR、切不出再走视觉模型。
 * 返回 null 表示这不是「扫描 PDF」（交给原有文件分支）；否则返回最终响应。
 */
async function readScannedPdf(c, body) {
	const buf = fileBuffer(body);
	if (!buf || sniffKind(buf, body.fileName || body.filePath || '') !== BLOB_KINDS.PDF) return null;
	try { pdfToText(buf); return null; } catch (e) { if (e?.userHint !== 'pdf-scan') return null; }
	const pages = pdfPageImages(buf);
	if (pages.length === 0) return c.fail('READ_FAILED', '这个 PDF 是扫描件，但页面不是能直接取出的 JPEG 图片（可能是矢量绘制或其它压缩格式）：请把页面导出成图片，再用「从图片读题」');
	const got = await readPageImages(c.deps, pages);
	if (!got.questions) {
		// 引擎起不来时，把引擎的原因和办法一并带给用户，而不是只说「读不出」
		const why = got.reason === 'no-engine' ? (got.engineError || '识别引擎没有启动，无法 OCR') + ' 也没有可用的视觉模型。' : noVisionHint(got.reason) + (got.engineError ? ' ' + got.engineError : '');
		return c.fail('READ_FAILED', '扫描 PDF 读不出题目：' + why);
	}
	const questions = got.questions.map((q) => ({ question: q, matched: matchRef(matchTutor(c, q)) }));
	const warnings = got.failedPages ? ['有 ' + got.failedPages + ' 页没有读出题目（共 ' + got.pages + ' 页）'] : [];
	// 引擎没起来但视觉模型读出来了：照常返回，同时提醒一声 OCR 没用上
	if (got.engineError) warnings.push(got.engineError);
	return c.ok({ channel: 'file', layout: 'file', fileName: body.fileName || body.filePath || '', warnings, questions, cursor: 0, question: questions[0].question, matched: questions[0].matched, via: 'pdf-' + got.via, pages: got.pages });
}

async function hRead(c, body) {
	if (body?.imageBytes) return readFromImage(c, body);
	if (body?.fileBytes || body?.filePath) {
		const scanned = await readScannedPdf(c, body);
		if (scanned) return scanned;
		return readFromFile(c, body);
	}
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
	if (!res.correct) {
		c.deps.tutorMistakes.add({
			bankId: at.bankId,
			index: at.index,
			qtype: at.item.qtype ?? '',
			stem: at.item.stem,
			options: Array.isArray(at.item.options) ? at.item.options : [],
			given: res.given,
			expected: at.item.answer ?? '',
			explanation: at.item.explanation ?? '',
			knowledge: at.item.knowledge ?? '',
			source: 'bank',
		});
	} else {
		// 答对即从错题本移出
		c.deps.tutorMistakes.resolveBy({ bankId: at.bankId, index: at.index, stem: at.item.stem });
	}
	// 答错时不回传正确答案，留给分级提示
	return c.ok({
		correct: res.correct,
		kind: res.kind,
		judgedBy: 'bank',
		matched: at.matched,
		note: at.matched ? '已在陪练题库找到这道题，按标准答案判分' : '按练习题库标准答案判分',
		expected: res.correct ? res.expected : undefined,
	});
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
	if (!parsed.correct) {
		c.deps.tutorMistakes.add({
			qtype: question.qtype ?? '',
			stem: question.stem,
			options: question.options ?? question.opts ?? [],
			given,
			expected: String(parsed.answer ?? ''),
			explanation: '',
			knowledge: question.knowledge ?? '',
			source: 'model',
		});
	} else {
		c.deps.tutorMistakes.resolveBy({ stem: question.stem });
	}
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

/** 练习题库题目分页列表（带答案与解析，供题库管理查看）。 */
async function hBankItems(c, body) {
	const err = needBank(c, body?.bankId);
	if (err) return err;
	const all = c.store().loadItems(body.bankId);
	const offsetRaw = Math.trunc(Number(body?.offset) || 0);
	const offset = Math.max(0, offsetRaw);
	const limitRaw = Math.trunc(Number(body?.limit) || 20);
	const limit = Math.min(100, Math.max(1, limitRaw));
	const items = all.slice(offset, offset + limit).map((it, i) => ({
		index: offset + i,
		qtype: it.qtype ?? '',
		stem: it.stem ?? it.q ?? '',
		options: it.options ?? [],
		answer: it.answer ?? '',
		explanation: it.explanation ?? '',
		knowledge: it.knowledge ?? '',
	}));
	return c.ok({ total: all.length, offset, limit, items });
}

function hBankRemoveItem(c, body) {
	const err = needBank(c, body?.bankId);
	if (err) return err;
	const r = c.store().removeAt(body.bankId, body?.index, body?.stem ?? '');
	if (r?.error === 'OUT_OF_RANGE') return c.fail('OUT_OF_RANGE', '没有这道题');
	if (r?.error === 'STALE') return c.fail('STALE', '题库已变化，请刷新后再删除');
	return c.ok({ index: r.index, item: r.item, total: r.total });
}

function hBankRestoreItem(c, body) {
	const err = needBank(c, body?.bankId);
	if (err) return err;
	if (!body?.item) return c.fail('NO_ITEM', '缺少要恢复的题');
	const r = c.store().insertAt(body.bankId, Number(body?.index) || 0, body.item);
	return c.ok({ total: r.total });
}

export function createTutorHandlers(deps) {
	const c = { deps, ok: deps.ok, fail: deps.fail, store: () => deps.tutorBankStore };
	const bind = (fn) => (body) => fn(c, body);
	return {
		'tutor.read': bind(hRead),
		'tutor.banks.list': async () => c.ok({ banks: c.store().list() }),
		'tutor.banks.create': bind(hBankCreate),
		'tutor.banks.delete': bind(hBankDelete),
		'tutor.banks.items': bind(hBankItems),
		'tutor.banks.removeItem': bind(hBankRemoveItem),
		'tutor.banks.restoreItem': bind(hBankRestoreItem),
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
		'tutor.mistakes.remove': async (body) => {
			const r = deps.tutorMistakes.removeWithItem(String(body?.id ?? ''));
			return c.ok({ removed: r.removed, item: r.item ?? null });
		},
		'tutor.mistakes.restore': async (body) => {
			const it = body?.item;
			if (!it) return c.fail('NO_ITEM', '缺少要恢复的错题');
			const ok2 = deps.tutorMistakes.restore(it);
			return c.ok({ restored: ok2 ? 1 : 0, item: it });
		},
		/**
		 * 练习悬浮窗：开始 / 停止。两者都委托给 lib/plugin/tutor-run.js（deps.startTutorOverlay /
		 * deps.stopTutorOverlay，由 createTutorRun 在 index.js 的 apply 里注入），这里只是 RPC 外壳
		 * ——会话状态机、动作轮询、判分/提示的服务端闭环都在那边，不在这个文件里重复一份。
		 */
		'tutor.overlay.start': async (body) => {
			const r = await deps.startTutorOverlay(body ?? {});
			return r.ok ? c.ok(r.value) : c.fail(r.code, r.message);
		},
		'tutor.overlay.stop': async (body) => {
			await deps.stopTutorOverlay({ reason: body?.reason ?? 'user' });
			return c.ok({ active: false, last: deps.tutorLastSnapshot?.() ?? null });
		},
		/**
		 * 练习是否仍在进行。供面板轮询同步按钮状态——用户从悬浮窗本身点「停止并返回」
		 * 结束练习时，面板侧没有任何推送能感知到，只能靠这个接口的轮询结果纠正。
		 */
		'tutor.overlay.status': async () => c.ok(deps.tutorOverlayStatus()),
	};
}
