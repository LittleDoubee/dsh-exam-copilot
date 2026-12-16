// 面板 RPC 处理函数：题库。依赖由 apply 统一注入。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../core/store.js';
import { EngineClient, waitForHealthy } from '../core/engine-client.js';
import { validateZones, emptyProfile, zonesByRole, ROLE_KEYS, ZONE_ROLES, CONTENT_ROLES, toRelative, migrateZones, mergeDetectedZones, resolveZones } from '../core/zones.js';
import { ACTIONS, ACTION_NAMES, validateAction } from '../core/actions.js';
import { RUN_STATE, PAUSE_REASON } from '../core/guardrails.js';
import { SolverPool } from '../core/llm.js';
import { WebSearcher } from '../core/web-search.js';
import { Runner } from '../core/runner.js';
import { AUTO_ACCEPT, BankIndex, CONFIDENCE, matchQuestion, normalizeStem } from '../core/bank.js';
import { matchAcrossBanks, makeMissRecord, summarizeMisses } from '../core/multi-bank.js';
import { ANSWER_KIND, parseAnswer } from '../core/answer.js';
import { BankStore, dedupe, normalizeItem } from '../core/bank-store.js';
import { dispatch as importDispatch, isSupported, extOf } from '../core/importer.js';
import { bytesToText, hintFor } from '../core/doc-read.js';
import { validateAnswer } from '../core/answer.js';
import { createDomReader, createStructReader, probeCdp } from '../core/dom-reader.js';
import { BrowserLauncher, listBrowsers } from '../core/browser-launch.js';
import { buildOverlayState, toStepLine } from '../core/overlay-view.js';


	// ── S3：题库 ─────────────────────────────────────────

	/** 题库列表（含分类、题数、命中统计）。 */
async function hBanksList(d) {
	const { bankStore, ok, fail } = d;
		try {
			const banks = bankStore.list();
			// 按分类聚合，供面板做分类树
			const categories = {};
			for (const b of banks) {
				const c = b.category || '未分类';
				categories[c] = (categories[c] ?? 0) + 1;
			}
			return ok({ banks, categories });
		} catch (err) {
			return fail('BANKS_LIST_FAILED', err?.message ?? String(err));
		}
}


async function hBanksCreate(d, body) {
	const { name, bankStore, bankIndexCache, ok, fail } = d;
		try {
			const meta = bankStore.create({
				name: body?.name,
				category: body?.category,
				tags: body?.tags,
				source: body?.source,
			});
			bankIndexCache.clear();
			return ok(meta);
		} catch (err) {
			return fail('BANK_CREATE_FAILED', err?.message ?? String(err));
		}
}


async function hBanksDelete(d, body) {
	const { bankStore, bankIndexCache, ok, fail } = d;
		try {
			const deleted = bankStore.delete(body?.id);
			bankIndexCache.clear();
			return ok({ deleted });
		} catch (err) {
			return fail('BANK_DELETE_FAILED', err?.message ?? String(err));
		}
}


async function hBanksGet(d, body) {
	const { bankStore, ok, fail } = d;
		const meta = bankStore.getMeta(body?.id);
		if (!meta) return fail('NOT_FOUND', `没有这个题库: ${body?.id}`);
		// 不返回全部题（可能上万条），只给前 20 条做预览
		const items = bankStore.loadItems(body.id).slice(0, 20);
		return ok({ meta, preview: items, previewTotal: meta.count ?? items.length });
}

	/** 列出某题库下已导入的来源文件（供面板展示与删除）。
	 *
	 * 选中题库后应能看到它由哪些文件组成，
	 *  并且能单独删掉某个文件导入的那批题。
	 *  所以这里返回 hash —— 删除时用它定位，而不是文件名
	 *  （同名文件可能内容不同，hash 才是唯一身份）。
	 */
async function hBanksSources(d, body) {
	const { name, bankStore, ok, fail } = d;
		const id = body?.id;
		if (!id) return fail('NO_BANK', '需要指定题库');
		const meta = bankStore.getMeta(id);
		if (!meta) return fail('NOT_FOUND', `没有这个题库: ${id}`);
		
		const items = bankStore.loadItems(id);

		// ① 新数据：按 srcHash 聚合（精确到「哪次导入」，支持同文件多次导入）
		const byHash = bankStore.listSources(id);

		// ② 旧数据：按题的 source 字段聚合。
		//
		//    为什么要有这条：normalizeItem 从第一版起就写 source（原始文件名），
		//    只是之前没人用它。旧数据没有 srcHash，但**有 source**，
		//    所以老题库也能立刻列出文件，不需要重新导入。
		//
		//    hash 用 `src:<文件名>` 与真 hash 区分，删除时据此判断走哪条路径。
		const bySource = new Map();
		for (const it of items) {
			if (it.srcHash) continue;
			const name = String(it.source || '').trim() || '(未记录来源)';
			bySource.set(name, (bySource.get(name) || 0) + 1);
		}

		const sources = byHash.slice();
		for (const [name, count] of bySource) {
			sources.push({
				hash: 'src:' + name,
				name,
				itemCount: count,
				at: null,
				legacy: true,
			});
		}

		// 真正「无从归因」的只剩：既无 srcHash 又无 source
		const untracked = items.filter(
			(it) => !it.srcHash && !String(it.source || '').trim()
		).length;

		return ok({ bankId: id, sources, untracked, total: items.length });
}


	/** 删除某个来源文件导入的题。
	 *
	 *  只删这个文件贡献的题，不动其他文件导入的、也不动手工补的。
	 *  判据是题上的 srcHash（导入时写入）。
	 */
async function hBanksRemoveSource(d, body) {
	const { bankStore, bankIndexCache, ok, fail } = d;
		const { id, hash } = body ?? {};
		if (!id) return fail('NO_BANK', '需要指定题库');
		if (!hash) return fail('NO_HASH', '需要指定要删除的文件');
		const meta = bankStore.getMeta(id);
		if (!meta) return fail('NOT_FOUND', `没有这个题库: ${id}`);
		
		const res = bankStore.removeSource(id, hash);
		bankIndexCache.clear();
		return ok({ ...res, bankId: id });
}


	/**
	 * 导入题库。
	 *
	 * 关键取舍（S3 设计原则）：不做"全自动导入"。
	 * 文档排版千差万别，机器只能粗切分，必须人工确认。
	 * 所以这里返回 split 结果 + warnings，由面板展示，确认后再入库。
	 *
	 * dryRun=true（默认）只切分不入库 —— 用户先看切得对不对。
	 */
/** 解析出的二进制格式映射到解析器用的扩展名（docx 按段落文本、xlsx 按制表符表格）。 */
function extOfKind(kind, fallback) {
	if (kind === 'docx') return '.txt';
	if (kind === 'xlsx') return '.tsv';
	return fallback;
}

/**
 * 拖入的文件字节：先按魔数判真实类型再解。
 * 用户把 xlsx 存成 .csv 的情况很常见，所以用实际解析出的类型决定后续用哪个解析器。
 */
function readFromBytes(d, fileBytes, sourceName, fileExt) {
	const { fail } = d;
	try {
		const buf = Buffer.from(String(fileBytes), 'base64');
		if (buf.length === 0) return { error: fail('EMPTY_FILE', '文件是空的') };
		const r = bytesToText(buf, sourceName);
		return { raw: r.text, fileExt: extOfKind(r.kind, fileExt || extOf(sourceName) || '.txt'), blobBuf: buf, fromBlob: true };
	} catch (err) {
		return { error: fail('PARSE_FAILED', err?.message ?? String(err), { hint: hintFor(err?.userHint ?? 'unknown', sourceName) }) };
	}
}

/** 用户填/选的磁盘路径：二进制格式读字节解析，其余按 UTF-8 文本读。 */
function readFromPath(d, filePath, sourceName, fileExt) {
	const { BINARY_EXTS, fail } = d;
	const e = extOf(filePath);
	if (!isSupported(filePath)) {
		// 说清楚"支持什么"，而不是只说"不支持"
		return { error: fail('UNSUPPORTED', `不支持的文件类型: ${e || '(无扩展名)'}`, { hint: hintFor('unknown', filePath) }) };
	}
	try {
		if (BINARY_EXTS.has(e)) {
			const buf = fs.readFileSync(filePath);
			const r = bytesToText(buf, filePath);
			return { raw: r.text, fileExt: extOfKind(r.kind, '.txt'), blobBuf: buf };
		}
		return { raw: fs.readFileSync(filePath, 'utf8'), fileExt: fileExt || e, blobBuf: null };
	} catch (err) {
		if (err?.userHint) return { error: fail('NEEDS_TEXT_EXTRACT', err.message, { hint: hintFor(err.userHint, sourceName) }) };
		return { error: fail('READ_FAILED', `读取文件失败: ${err?.message ?? err}`) };
	}
}

/**
 * 解析来源归一：fileBytes（拖入，无磁盘路径）与 filePath（磁盘路径）都转成 raw 文本 + fileExt。
 * blobBuf 是原始字节，只有二进制格式才有，用来算文件指纹判断是否导过。
 *
 * 优先级与客户端保持一致：**fileBytes → filePath → text**。
 * 不能先取 text：客户端以「显式单一来源」发送，但万一将来某个调用点多带了一个
 * 字段，两侧优先级相反会导致「界面写的是文件、实际解析的却是文本」——
 * 这种不一致没有任何报错线索。两处顺序必须锁死为同一条链。
 */
export function readImportSource(d, body) {
	const { filePath, fileBytes, fileName, text, ext } = body ?? {};
	const sourceName = fileName || filePath || '';
	// 从空源开始按优先级逐级回落，不预先放入 text（否则 text 天然拿到最高优先级）
	let src = { raw: undefined, fileExt: ext, blobBuf: null, fromBlob: false };
	if (fileBytes) src = { ...src, ...readFromBytes(d, fileBytes, sourceName, src.fileExt) };
	if (src.error) return src;
	if (!src.raw && filePath) src = { ...src, ...readFromPath(d, filePath, sourceName, src.fileExt) };
	if (src.error) return src;
	if (!src.raw && text) src = { ...src, raw: text };
	return { ...src, sourceName };
}

/** 归一化每条题，并提前暴露「答案与题型不自洽」，而不是等跑起来点错选项才发现。 */
function normalizeImported(items, source) {
	const normalized = [];
	const bad = [];
	const answerIssues = [];
	for (const rawItem of items) {
		const it = normalizeItem(rawItem, { source });
		if (!it) {
			bad.push(rawItem);
			continue;
		}
		normalized.push(it);
		const issues = validateAnswer(it.answer, it.qtype, (it.options || []).length);
		if (issues.length > 0) answerIssues.push({ stem: it.stem.slice(0, 40), answer: it.answer, issues });
	}
	return { normalized, bad, answerIssues };
}

function summarizeImport(parsed, normalized, deduped, bad, answerIssues) {
	const summary = {
		rawCount: parsed.items.length,
		normalizedCount: normalized.length,
		afterDedupe: deduped.length,
		dropped: bad.length,
		withAnswer: deduped.filter((it) => it.answer).length,
		answerIssueCount: answerIssues.length,
		answerIssueSamples: answerIssues.slice(0, 8),
		warnings: [...(parsed.warnings ?? [])],
	};
	if (bad.length > 0) summary.warnings.push(`${bad.length} 条缺少题干，已跳过`);
	if (normalized.length > deduped.length) summary.warnings.push(`去重移除 ${normalized.length - deduped.length} 条重复题`);
	if (answerIssues.length > 0) summary.warnings.push(`${answerIssues.length} 条题的答案与题型可能不自洽，入库前请核对`);
	return summary;
}

/**
 * 文件指纹：只比文件名不够（「题库 (1).docx」名字不同内容一样），所以用 sha256 判内容，
 * 文件名只用于告诉用户是哪个文件。
 */
function fileHashOf(blobBuf) {
	if (!blobBuf || blobBuf.length === 0) return null;
	return crypto.createHash('sha256').update(blobBuf).digest('hex').slice(0, 32);
}

/** 已导入过不是错误：ok:true + 明确告知，让面板显示「这个文件在 X 时间已导入过」。 */
function alreadyImportedResult(d, parsed, prev, dryRun, fromBlob, sourceName) {
	const summary = { rawCount: parsed.items.length, normalizedCount: 0, afterDedupe: 0, dropped: 0, withAnswer: 0, answerIssueCount: 0, warnings: [] };
	return d.ok({ dryRun, alreadyImported: true, summary, preview: [], all: 0, fromBlob, sourceName, previous: { name: prev.name, at: prev.at, size: prev.size } });
}

/**
 * 真正入库。用 appendItemsDedup 而不是 appendItems：调用方的 dedupe 只看本次这一批，
 * 看不见库里已有的题，纯追加会让同一文件导两次就重复一遍。
 */
function commitImport(d, bankId, deduped, summary, src, fileHash) {
	const { bankStore, bankIndexCache, ok, fail } = d;
	if (!bankId) return fail('NO_BANK', '需要指定 bankId 才能入库');
	if (!bankStore.getMeta(bankId)) return fail('NOT_FOUND', `没有这个题库: ${bankId}`);
	const res = bankStore.appendItemsDedup(bankId, deduped, { srcHash: fileHash || '' });
	bankIndexCache.clear();
	if (fileHash) {
		// 记「实际入库了多少题」——去重跳过的不算
		bankStore.recordSource(bankId, fileHash, { name: src.sourceName, size: src.blobBuf ? src.blobBuf.length : 0, itemCount: res.added || 0 });
	}
	if (res.skipped > 0) summary.warnings.push(`与库内已有题目重复，跳过 ${res.skipped} 条`);
	if (res.conflicts > 0) summary.warnings.push(`${res.conflicts} 条题干相同但答案不同，已按不同版本保留并标「答案冲突」`);
	return ok({ dryRun: false, summary, ...res, bankId, fromBlob: src.fromBlob, sourceName: src.sourceName, alreadyImported: false });
}

async function hBanksImport(d, body) {
	const { bankStore, ok, fail } = d;
	const { bankId, dryRun = true } = body ?? {};
	const src = readImportSource(d, body);
	if (src.error) return src.error;
	if (!src.raw || !String(src.raw).trim()) return fail('EMPTY', '没有可导入的内容（文件可能是空的，或整页是图片）');
	let parsed;
	try {
		parsed = importDispatch(String(src.raw), src.fileExt || '.txt');
	} catch (err) {
		return fail('PARSE_FAILED', err?.message ?? String(err));
	}
	const { normalized, bad, answerIssues } = normalizeImported(parsed.items, body?.source || src.sourceName || '');
	const deduped = dedupe(normalized);
	const summary = summarizeImport(parsed, normalized, deduped, bad, answerIssues);
	const fileHash = fileHashOf(src.blobBuf);
	const prev = fileHash && bankId ? bankStore.findSource(bankId, fileHash) : null;
	if (prev) return alreadyImportedResult(d, parsed, prev, dryRun, src.fromBlob, src.sourceName);
	// dryRun：只返回切分结果供人工确认
	if (dryRun) return ok({ dryRun: true, summary, preview: deduped.slice(0, 50), all: deduped.length, fromBlob: src.fromBlob, sourceName: src.sourceName });
	return commitImport(d, bankId, deduped, summary, src, fileHash);
}


	/** 未命中记录：题库漏了哪些题。
	 *
	 * 这是 S3 唯一缺的反馈闭环：
	 *  只记命中 = 永远不知道题库缺什么。跑完一场考试，
	 *  这里应该清楚列出「哪些题干所有库都没匹配上」。
	 *  默认按题干聚合：同一道题反复 miss 才值得补。
	 */
async function hBanksMisses(d, body) {
	const { bankStore, ok, fail } = d;
	  try {
	    // 按题库过滤：miss 记录里 perBank 带着当时参与匹配的 bankId 集合，
	    // 只展示「这个库确实参与过、且没匹配上」的题。
	    // 不过滤的话，在库 A 跑出的 miss 会出现在库 B 的补题列表里，
	    // 而补题动作又是往当前库写 —— 等于把 A 的缺口补进 B。
	    const bankId = body?.bankId ? String(body.bankId) : '';
	    const all = bankStore.readMisses(body?.limit ?? 2000);
	    // 只保留「这个库真缺这道题」的记录（ok !== true）。
	    // 光看 bankId 会把「已有该题但选项不吻合」的库也算进来，
	    // 于是库自己的待补列表里躺着它已经有的题 —— 补了就是重复。
	    // 老记录没有 ok 字段：按「未知=缺口」处理，否则历史数据会整屏消失。
	    const isGapFor = (r, id) => (r.perBank ?? []).some((b) => b?.bankId === id && b.ok !== true);
	    const records = bankId ? all.filter((r) => isGapFor(r, bankId)) : all;
	    const aggregated = summarizeMisses(records, {
	      minCount: body?.minCount ?? 1,
	      limit: body?.groupLimit ?? 50,
	    });
	    // 只保留与当前库相关的归属，避免前端拿到别的库的 id
	    const groups = bankId
	      ? aggregated.map((g) => ({ ...g, bankIds: (g.bankIds ?? []).filter((b) => b === bankId) }))
	      : aggregated;
	    return ok({
	      totalRecords: records.length,
	      groups,
	      bankId: bankId || null,
	      // 原始记录只在明确要的时候返回（可能上千条，面板上滚动看聚合更有用）
	      raw: body?.includeRaw ? records.slice(-200) : undefined,
	    });
	  } catch (err) {
	    return fail('MISSES_FAILED', err?.message ?? String(err));
	  }
}


	/** 清空未命中记录。用户补完题后可能想重新统计一轮。 */
async function hBanksClearMisses(d) {
	const { bankStore, ok } = d;
	  return ok({ cleared: bankStore.clearMisses() });
}


	/** 把一条 miss 直接补成题库条目 —— 闭环的最后一格。
	 *
	 *  为什么不让用户去「导入」里重新粘贴：那要他自己把题干、选项、答案
	 *  再手打一遍，而 miss 记录里题干和选项**已经在了**，只缺答案。
	 *  这里只要求传 answer，其余从 miss 记录里取。
	 */
async function hBanksFillMiss(d, body) {
	const { bankStore, bankIndexCache, ok, fail } = d;
	  const { bankId, stem, answer, qtype, options } = body ?? {};
	  if (!bankId) return fail('NO_BANK', '需要指定题库');
	  if (!stem || !String(stem).trim()) return fail('NO_STEM', '需要题干');
	  if (!answer || !String(answer).trim()) return fail('NO_ANSWER', '需要答案');
	  const meta = bankStore.getMeta(bankId);
	  if (!meta) return fail('NOT_FOUND', `没有这个题库: ${bankId}`);

	  const r = parseAnswer(answer, { optionCount: Array.isArray(options) ? options.length : 0 });
	  if (r.kind === ANSWER_KIND.EMPTY) return fail('BAD_ANSWER', '答案无法解析');

	  const item = normalizeItem(
	    {
	      stem: String(stem).trim(),
	      options: Array.isArray(options) ? options : [],
	      answer: r.value,
	      qtype: qtype || '',
	    },
	    { source: 'miss-fill' }
	  );
	  if (!item) return fail('BAD_ITEM', '题目无法归一化');

	  // 归属校验：这条题如果确实来自某条 miss 记录，只能补进「真缺这道题」的库。
	  // 前端的 doFillMiss 也做同样的判断，但前端过滤不是安全边界 ——
	  // 直调 RPC 同样会被这条拦住。
	  const normTarget = normalizeStem(String(stem));
	  const missRecords = bankStore.readMisses();
	  const fromMiss = normTarget
	    ? missRecords.filter((m) => normalizeStem(String(m?.stem ?? '')) === normTarget)
	    : [];
	  if (fromMiss.length > 0) {
	    // 真缺口 = perBank 里 ok!==true 的库。
	    // 老记录没有 ok 字段：按「未知=缺口」处理，否则历史数据会全部被拒。
	    //
	    // perBankEmpty 是关键：它区分「perBank 完全为空」（老数据缺字段，
	    // 无从判断归属 → 放行）与「perBank 有库但都不是缺口」
	    // （说明这道题每个参与库都已经有了 → 补进任何库都是重复）。
	    // 少了这个区分，「所有库都已有该题」会退化成「谁都能写」。
	    const gapBanks = new Set();
	    let perBankEmpty = true;
	    for (const m of fromMiss) {
	      for (const b of m?.perBank ?? []) {
	        if (!b?.bankId) continue;
	        perBankEmpty = false;
	        if (b.ok === true) continue;
	        gapBanks.add(b.bankId);
	      }
	    }
	    if (!perBankEmpty && !gapBanks.has(bankId)) {
	      return fail(
	        'NOT_OWNER',
	        gapBanks.size === 0
	          ? '这条未命中记录不属于该题库（该题在所有参与库中均已存在）'
	          : '这条未命中记录不属于该题库'
	      );
	    }
	  }

	  // 用去重追加（与导入路径一致）：同一条连补两次不该在库里留两条。
	  const res = bankStore.appendItemsDedup(bankId, [item], { srcHash: 'miss-fill' });
	  bankIndexCache.clear();
	  // 补完把该题从 miss 记录里剔除：否则面板仍显示它，用户会以为没补上。
	  // 去重命中（added===0）时也剔除 —— 库里已经有了，这条缺口就该消掉。
	  // 被剔除的原始记录一并返回：撤销补题时原样写回
	  const removedRecords = typeof bankStore.takeMissesByStem === 'function'
	    ? bankStore.takeMissesByStem(String(stem))
	    : [];
	  return ok({ ...res, item, removedMiss: removedRecords.length, removedRecords });
}


/** 手动添加一题的题型。 */
export const MANUAL_QTYPES = { single: '单选题', multi: '多选题', judge: '判断题', text: '填空题' };

/**
 * 校验并整理手动录入的一题。纯函数，返回 { item } 或 { error }。
 * 题型由用户指定，不经过切分，所以这里按题型做严格校验。
 */
export function buildManualItem({ qtype, stem, options, answer } = {}) {
	const kind = Object.prototype.hasOwnProperty.call(MANUAL_QTYPES, qtype) ? qtype : '';
	if (!kind) return { error: '请选择题型' };
	const s = String(stem ?? '').trim();
	if (!s) return { error: '请填写题干' };
	let ans = String(answer ?? '').trim();
	if (!ans) return { error: '请填写答案' };
	let opts = [];
	if (kind === 'single' || kind === 'multi') {
		opts = (Array.isArray(options) ? options : [])
			.map((t) => String(t ?? '').trim())
			.filter(Boolean)
			.slice(0, 6)
			.map((t, i) => ({ letter: String.fromCharCode(65 + i), text: t }));
		if (opts.length < 2) return { error: '至少填写 2 个选项' };
		const letters = [...new Set(ans.toUpperCase().replace(/[^A-F]/g, '').split('').filter(Boolean))].sort();
		if (!letters.length) return { error: '答案请填选项字母，如 A 或 AC' };
		if (letters.some((l) => l.charCodeAt(0) - 65 >= opts.length)) return { error: '答案字母超出了已填的选项' };
		if (kind === 'single' && letters.length !== 1) return { error: '单选题只能有 1 个答案' };
		if (kind === 'multi' && letters.length < 2) return { error: '多选题至少 2 个答案' };
		ans = letters.join('');
	} else if (kind === 'judge') {
		if (/^(对|正确|是|√|t|true|y|yes)$/i.test(ans)) ans = '对';
		else if (/^(错|错误|否|×|x|f|false|n|no)$/i.test(ans)) ans = '错';
		else return { error: '判断题答案请填「对」或「错」' };
	}
	const item = normalizeItem({ stem: s, options: opts, answer: ans, qtype: MANUAL_QTYPES[kind] }, { source: 'manual' });
	if (!item) return { error: '题目无法整理' };
	// normalizeItem 会把答案转大写：填空题保留原文
	if (kind === 'text') item.answer = ans;
	return { item };
}

/** 手动添加一题：按题型校验后去重写入，不走未命中记录的归属检查。 */
export async function hBanksAddItem(d, body) {
	const { bankStore, bankIndexCache, ok, fail } = d;
	try {
		const bankId = body?.bankId;
		if (!bankId) return fail('NO_BANK', '请先选择题库');
		if (!bankStore.getMeta(bankId)) return fail('NOT_FOUND', `没有这个题库: ${bankId}`);
		const { item, error } = buildManualItem(body);
		if (error) return fail('INVALID', error);
		const res = bankStore.appendItemsDedup(bankId, [item], { srcHash: 'manual' });
		bankIndexCache?.clear?.();
		return ok({ ...res, item });
	} catch (err) {
		return fail('ADD_FAILED', err?.message ?? String(err));
	}
}

/**
 * 撤销一次新增（手动添加 / 补题）。只删本次写入、带这个 addId 的题；
 * 补题撤销时把当时剔除的 miss 记录写回（body.misses）。
 */
export async function hBanksUndoAdd(d, body) {
	const { bankStore, bankIndexCache, ok, fail } = d;
	const { bankId, addId, misses } = body ?? {};
	if (!bankId) return fail('NO_BANK', '需要指定题库');
	if (!bankStore.getMeta(bankId)) return fail('NOT_FOUND', `没有这个题库: ${bankId}`);
	const res = addId ? bankStore.removeByAddId(bankId, String(addId)) : { removed: 0, total: bankStore.getMeta(bankId)?.count ?? 0 };
	bankIndexCache?.clear?.();
	const restoredMisses = Array.isArray(misses) && typeof bankStore.restoreMisses === 'function' ? bankStore.restoreMisses(misses) : 0;
	return ok({ ...res, restoredMisses, bankId });
}

/** 分页列出题目（题库内容列表）。index 是题在库内的位置，删除时回传。 */
export async function hBanksItems(d, body) {
	const { bankStore, ok, fail } = d;
	const { id, offset = 0, limit = 20 } = body ?? {};
	if (!id) return fail('NO_BANK', '需要指定题库');
	if (!bankStore.getMeta(id)) return fail('NOT_FOUND', `没有这个题库: ${id}`);
	const all = bankStore.loadItems(id);
	const off = Math.max(0, Number(offset) || 0);
	const lim = Math.min(100, Math.max(1, Number(limit) || 20));
	const items = all.slice(off, off + lim).map((it, k) => ({ index: off + k, stem: it.stem ?? it.q, qtype: it.qtype ?? '', options: it.options ?? [], answer: it.answer ?? '', tags: it.tags ?? [] }));
	return ok({ items, total: all.length, offset: off, limit: lim });
}

/** 删一道题。必须带题干做校验，位置变了就拒绝。 */
export async function hBanksRemoveItem(d, body) {
	const { bankStore, bankIndexCache, ok, fail } = d;
	const { id, index, stem } = body ?? {};
	if (!id) return fail('NO_BANK', '需要指定题库');
	if (!bankStore.getMeta(id)) return fail('NOT_FOUND', `没有这个题库: ${id}`);
	if (!stem) return fail('NO_STEM', '需要题干');
	const r = bankStore.removeAt(id, index, stem);
	if (r.error) return fail(r.error, '题库已变化，请刷新列表后再删');
	bankIndexCache?.clear?.();
	return ok(r);
}

/** 撤销单题删除。 */
export async function hBanksRestoreItem(d, body) {
	const { bankStore, bankIndexCache, ok, fail } = d;
	const { id, index, item } = body ?? {};
	if (!id) return fail('NO_BANK', '需要指定题库');
	if (!bankStore.getMeta(id)) return fail('NOT_FOUND', `没有这个题库: ${id}`);
	if (!item || typeof item !== 'object' || !(item.stem || item.q)) return fail('BAD_ITEM', '没有可恢复的题');
	const r = bankStore.insertAt(id, index, item);
	bankIndexCache?.clear?.();
	return ok(r);
}

/** 撤销「清空未命中记录」。 */
export async function hBanksUndoClearMisses(d) {
	const { bankStore, ok, fail } = d;
	const r = bankStore.undoClearMisses();
	return r.restored ? ok(r) : fail('NOTHING_TO_UNDO', '没有可恢复的记录');
}

/** 检索词最短长度：单字会命中大量无关题（搜「的」几乎全中）。 */
const SEARCH_MIN_QUERY = 2;

/**
 * 检索得分：0..1，0 表示不相关。
 *
 * 为什么不用「子串命中 or jaccard > 0.6」这一条判据：
 *   - 纯子串命中对短词毫无区分度（一个「的」命中全库）；
 *   - jaccard 要求 0.6 以上，题干只要多几个 OCR 噪声字就判不中，
 *     而用户明明搜的是同一道题。
 * 这里改成连续打分的三项加权，既能排序、又能按阈值截断：
 *   ① 子串覆盖：查询词在题干里连续出现的比例（最贴近"我在找这道题"）
 *   ② 词元覆盖率：按 2-gram 切分后，查询里的词有多少出现在题干里
 *      （容忍中间插字/错字，又不至于像纯子串那样只在两端对齐时才给分）
 *   ③ 正向 Jaccard：作为整体相似度兜底
 */
function searchScore(nq, ns, jaccardStr) {
	if (!nq || !ns) return 0;
	// ① 子串覆盖：查询词在题干里占多大比例，**开根号缓和长题干的惩罚**。
	//
	// 为什么用 sqrt 而不是线性 coverage：
	//   线性 coverage 在长题干上衰减很快（20 字题干只剩 0.1），
	//   一旦低于其它分量的下限，所有长题干会挤到同一个分值上，
	//   排序退化成库内顺序。sqrt 把差距压平一些，长题干仍保留可分辨的梯度。
	//
	// 已知边界（别误以为它有更强的作用）：
	//   含查询词的候选恒有 substringHit=true，不受 SEARCH_MIN_SCORE 截断，
	//   所以 sqrt 与线性在**入选集合上完全一致**，只在含词候选的相对排序上有别；
	//   而两者都是 coverage 的单调函数，序也一致。
	//   也就是说：换回线性不会立刻丢题，只会让分数整体压低、梯度变窄。
	//   这条注释是给后来者的告警 —— 不要为了"看起来更简单"换回线性。
	let subScore = 0;
	const at = ns.indexOf(nq);
	if (at >= 0) {
		const coverage = nq.length / ns.length;
		// 位置靠前略加权：题干开头通常是主句，尾部多是补充说明
		const headBonus = at === 0 ? 0.03 : 0;
		subScore = Math.min(1, Math.sqrt(coverage) + headBonus);
	}
	// ② 2-gram 词元覆盖：衡量"查询的词多半都能在题干里找到"。
	// **只有 1 个 gram 时（2 字查询）权重必须归零**：
	// 此时 gram 集合就等于子串本身，不提供任何额外信息，
	// gramRate 恒等于 1 → 0.85，会把所有含该词的题干统统打成同分，
	// 无论题干是 4 字还是 24 字都一样 —— 这正是「短查询无区分度」的成因。
	const grams = [];
	for (let i = 0; i + 1 < nq.length; i++) grams.push(nq.slice(i, i + 2));
	const covered = grams.filter((g) => ns.includes(g)).length;
	const gramRate = grams.length ? covered / grams.length : 0;
	const gramWeight = grams.length <= 1 ? 0 : 0.85;
	// ③ 正向 Jaccard 兜底
	const jac = typeof jaccardStr === 'function' ? jaccardStr(nq, ns) : 0;
	// 不短路：三项取最大，让「题干≈查询词」稳定高于「长题干里只带这个词」
	return Math.min(1, Math.max(subScore, gramRate * gramWeight, jac));
}

/**
 * 题库检索（面板里搜题）。
 *
 * 返回按相关度降序排序的命中；不相关的不返回。
 * 低于 SEARCH_MIN_SCORE 的丢弃 —— 阈值比原来的 jaccard>0.6 低，
 * 因为 gramRate 本身就是更宽容的度量，再用 0.6 会重新变回"搜不到"。
 */
const SEARCH_MIN_SCORE = 0.55;

async function hBanksSearch(d, body) {
	const { bankStore, ok, fail, jaccardStr } = d;
		const id = body?.id;
		const searchText = String(body?.q ?? '').trim();
		if (!id) return fail('NO_BANK', '需要指定题库');
		if (!searchText) return fail('EMPTY_QUERY', '请输入检索词');
		// 归一化后可能只剩一个字符（标点被剔掉），同样按过短处理
		const nq = normalizeStem(searchText);
		if (!nq || nq.length < SEARCH_MIN_QUERY) {
			return fail('QUERY_TOO_SHORT', '检索词至少 2 个字');
		}

		const items = bankStore.loadItems(id);
		const limit = body?.limit ?? 30;
		const scored = [];
		for (const it of items) {
			const ns = normalizeStem(it.stem ?? it.q);
			if (!ns) continue;
			const score = searchScore(nq, ns, jaccardStr);
			// 阈值只用来滤掉「压根不含查询词」的噪声。
			// 含查询词的一律保留：它们都是真命中，区别只在排序先后；
			// 若也按阈值砍，长题干（覆盖率天然低）会被整条丢掉，
			// 用户反而搜不到自己要的那道。
			const substringHit = ns.includes(nq);
			if (!substringHit && score < SEARCH_MIN_SCORE) continue;
			scored.push({ it, score, substringHit });
		}
		// 相关度降序；同分时保持库内原顺序（sort 稳定）
		scored.sort((a, b) => b.score - a.score);
		const hits = scored.slice(0, limit).map((x) => x.it);
		return ok({
			total: items.length,
			hits,
			query: searchText,
			// 分数一并回给前端，便于排查"为什么这条排第一"
			scores: scored.slice(0, limit).map((x) => Math.round(x.score * 100) / 100),
		});
}


	/**
	 * 用题库匹配一道题（不落库，供面板/工具调试）。
	 * 返回 matchQuestion 的完整结果，包括置信度与拒绝原因。
	 */
async function hBanksMatch(d, body) {
	const { bankStore, getBankIndex, ok, fail } = d;
		const id = body?.id;
		const question = body?.question;
		if (!id) return fail('NO_BANK', '需要指定题库');
		if (!question) return fail('NO_QUESTION', '需要提供题目');

		const idx = getBankIndex(id);
		if (!idx) return fail('NOT_FOUND', `没有这个题库: ${id}`);

		const cands = idx.candidates(normalizeStem(question.stem));
		const result = matchQuestion(question, cands);

		// 记命中统计（用于评估题库质量）
		if (result.ok) {
			try {
				bankStore.recordHit(id, result.confidence);
			} catch {
				/* 统计失败不影响匹配 */
			}
		}
		return ok({ ...result, autoAccept: result.ok && AUTO_ACCEPT.has(result.confidence) });
}


	/** 清掉题库内容（保留 meta），用于重新导入。 */
async function hBanksClear(d, body) {
	const { bankStore, bankIndexCache, ok, fail } = d;
		const id = body?.id;
		const meta = bankStore.getMeta(id);
		if (!meta) return fail('NOT_FOUND', `没有这个题库: ${id}`);
		bankStore.replaceItems(id, []);
		bankIndexCache.clear();
		return ok({ cleared: true, id });
}

export function createBankHandlers(d) {
	return {
		'banks.list': (...a) => hBanksList(d, ...a),
		'banks.create': (...a) => hBanksCreate(d, ...a),
		'banks.delete': (...a) => hBanksDelete(d, ...a),
		'banks.get': (...a) => hBanksGet(d, ...a),
		'banks.sources': (...a) => hBanksSources(d, ...a),
		'banks.removeSource': (...a) => hBanksRemoveSource(d, ...a),
		'banks.import': (...a) => hBanksImport(d, ...a),
		'banks.misses': (...a) => hBanksMisses(d, ...a),
		'banks.clearMisses': (...a) => hBanksClearMisses(d, ...a),
		'banks.fillMiss': (...a) => hBanksFillMiss(d, ...a),
		'banks.addItem': (...a) => hBanksAddItem(d, ...a),
		'banks.undoAdd': (...a) => hBanksUndoAdd(d, ...a),
		'banks.items': (...a) => hBanksItems(d, ...a),
		'banks.removeItem': (...a) => hBanksRemoveItem(d, ...a),
		'banks.restoreItem': (...a) => hBanksRestoreItem(d, ...a),
		'banks.undoClearMisses': (...a) => hBanksUndoClearMisses(d, ...a),
		'banks.search': (...a) => hBanksSearch(d, ...a),
		'banks.match': (...a) => hBanksMatch(d, ...a),
		'banks.clear': (...a) => hBanksClear(d, ...a),
	};
}
