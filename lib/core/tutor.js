/**
 * 陪练解题核心逻辑（纯逻辑，不发网络请求）。
 *
 * 与自动答题完全分开：陪练只读题、判分、给提示，从不点击 / 作答 / 提交。
 * 题库也独立（数据目录/tutor/banks），避免同一题库在两套逻辑里含义混淆。
 */
import fs from 'node:fs';
import path from 'node:path';
import { normalizeItem } from './bank-store.js';

/** 陪练题目：在考试题目的标准字段上补回解析与知识点。 */
export function normalizeTutorItem(raw, opts = {}) {
	const item = normalizeItem(raw, opts);
	if (!item) return null;
	const explanation = String(raw?.explanation ?? raw?.analysis ?? raw?.解析 ?? '').trim();
	const knowledge = String(raw?.knowledge ?? raw?.知识点 ?? '').trim();
	return { ...item, explanation, knowledge };
}

const toHalf = (s) => String(s ?? '').replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0)).replace(/\u3000/g, ' ');

/** 题型粗分：choice / judge / text。 */
export function kindOf(item) {
	const t = String(item?.qtype ?? '');
	if (/判断|judge/i.test(t)) return 'judge';
	if (/选|single|multi|choice/i.test(t) || (Array.isArray(item?.options) && item.options.length > 0)) return 'choice';
	return 'text';
}

/** 作答模式：single（单选）/ multi（多选）/ judge（判断）/ text（填空、简答等）。 */
export function answerModeOf(q) {
	if (!q) return 'single';
	const t = String(q.qtype ?? '');
	if (/判断|judge/i.test(t)) return 'judge';
	if (/多选|多项|multi/i.test(t)) return 'multi';
	if (/选|single|choice/i.test(t) || (Array.isArray(q.options) && q.options.length > 0)) return 'single';
	return 'text';
}

const QUESTION_PUNCT = /[\s,，。．.;；:：、?？!！'"“”‘’()（）\[\]【】{}<>《》]/g;

function normCompareText(v) {
	return String(v ?? '').replace(QUESTION_PUNCT, '').toLowerCase();
}

function optionFingerprint(q) {
	const opts = Array.isArray(q?.options) ? q.options : [];
	return opts
		.map((o) => normCompareText(o && typeof o === 'object' ? o.text : o))
		.join('|');
}

/** 同一道题：题干归一后相等且非空，且选项文本归一后序列一致。 */
export function sameQuestion(a, b) {
	const sa = normCompareText(a?.stem ?? a?.q ?? '');
	const sb = normCompareText(b?.stem ?? b?.q ?? '');
	if (!sa || sa !== sb) return false;
	return optionFingerprint(a) === optionFingerprint(b);
}

function normJudge(v) {
	const s = toHalf(v).trim().toUpperCase();
	if (/^(对|正确|√|T|TRUE|Y|YES|是)$/.test(s)) return '对';
	if (/^(错|错误|×|X|F|FALSE|N|NO|否)$/.test(s)) return '错';
	return '';
}
/** 按字母取选项文字：兼容 {letter,text} 与 'A. 对' 形式的字符串选项。 */
function optionTextOf(options, letter) {
	for (const o of Array.isArray(options) ? options : []) {
		if (o && typeof o === 'object') {
			const l = String(o.letter ?? o.key ?? '').trim().toUpperCase();
			if (l === letter) return String(o.text ?? o.value ?? o.content ?? '');
			continue;
		}
		const m = String(o ?? '').match(/^\s*([A-Ha-h])\s*[.、．:：)）]?\s*(.*)$/);
		if (m && m[1].toUpperCase() === letter) return m[2];
	}
	return '';
}
/**
 * 判断题归一：先按对/错/√/T/F 等语义映射；失败且为单字母 A-H 时，
 * 回退到按该字母取选项文字（题库答案可能存成选项字母）。
 */
function judgeNorm(v, options) {
	const direct = normJudge(v);
	if (direct) return direct;
	const s = toHalf(v).trim().toUpperCase();
	if (!/^[A-H]$/.test(s)) return '';
	return normJudge(optionTextOf(options, s));
}
const normLetters = (v) => [...new Set(toHalf(v).toUpperCase().replace(/[^A-H]/g, ''))].sort().join('');
function normText(v) {
	return toHalf(v).replace(/\s+/g, '').replace(/[。．.，,；;]+$/, '').toLowerCase();
}

/**
 * 判分。返回 { correct, expected, given, kind }。
 * 填空题：规范化后相等即对；两边都是数字时按数值比较（3.0 = 3）。
 */
export function gradeAnswer(item, given) {
	const kind = kindOf(item);
	const expected = String(item?.answer ?? '');
	if (kind === 'judge') {
		const exp = judgeNorm(expected, item?.options);
		const got = judgeNorm(given, item?.options);
		return { kind, correct: !!got && got === exp, expected: exp || expected, given: got || String(given ?? '') };
	}
	if (kind === 'choice') {
		const exp = normLetters(expected);
		const got = normLetters(given);
		return { kind, correct: !!got && got === exp, expected: exp || expected, given: got };
	}
	const exp = normText(expected);
	const got = normText(given);
	const ne = Number(exp);
	const ng = Number(got);
	const numeric = exp !== '' && got !== '' && Number.isFinite(ne) && Number.isFinite(ng);
	return { kind, correct: got !== '' && (numeric ? Math.abs(ne - ng) < 1e-9 : got === exp), expected, given: String(given ?? '') };
}

export const HINT_LEVELS = {
	1: '思路方向：只指出这道题考查的知识点或该从哪个角度想，不分析具体选项，不给答案。',
	2: '关键线索：指出题干里最关键的一句话或条件，可以说明可先排除哪一个明显错误的选项，不给答案。',
	3: '分步讲解：一步步推理，但最后一步留给学生自己完成，不要说出最终答案或答案字母。',
	4: '完整解析：给出正确答案，并逐项说明每个选项为什么对、为什么错。',
};

function formatQuestion(question) {
	const opts = (question?.options ?? []).map((op) => (typeof op === 'string' ? op : `${op.letter}. ${op.text}`)).join('\n');
	return `题型：${question?.qtype || '未知'}\n题干：${question?.stem ?? ''}${opts ? '\n选项：\n' + opts : ''}`;
}

/**
 * 分级提示的提示词。level 1~4。
 * reference：题库里的标准答案与解析（有则让模型据此讲，减少讲歪）。
 */
export function buildHintPrompt(question, level, { studentAnswer = '', reference = null } = {}) {
	const lv = Math.min(4, Math.max(1, Number(level) || 1));
	const system = [
		'你是一位耐心的解题陪练助手，目标是引导用户自己想明白，而不是直接替用户答题。',
		'只回答这一道题的内容，用中文，简洁，不超过 200 字。',
		lv < 4 ? '严禁说出最终答案、答案字母或「正确的是某项」这类表述。' : '',
		`本次提示级别：${HINT_LEVELS[lv]}`,
	].filter(Boolean).join('\n');
	const ref = reference && (reference.answer || reference.explanation)
		? `\n\n【仅供你参考，${lv < 4 ? '不得透露答案' : '可以使用'}】标准答案：${reference.answer ?? ''}${reference.explanation ? '\n参考解析：' + reference.explanation : ''}`
		: '';
	const user = `${formatQuestion(question)}${studentAnswer ? `\n用户的作答：${studentAnswer}` : ''}${ref}`;
	return { system, user, level: lv };
}

/** 第 ③ 级以前：模型若仍泄露答案，把那句话遮掉。 */
export function guardHint(text, level, answer) {
	if (Number(level) >= 4) return String(text ?? '');
	let out = String(text ?? '');
	out = out.replace(/(正确)?答案(应该)?(是|为)[:：]?\s*[A-H对错]+[。．.]?/g, '（答案先不告诉你，自己再想想）');
	const letters = normLetters(answer);
	if (letters) out = out.replace(new RegExp(`(选|选择|应选)\\s*[${letters}]\\b`, 'g'), '（先不透露）');
	return out;
}

/** 简单稳定的字符串哈希（djb2，32 位十六进制），用于题干去重键。 */
function simpleHash(str) {
	const s = String(str ?? '');
	let h = 5381;
	for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
	return h.toString(16).padStart(8, '0');
}

/**
 * 错题的稳定去重键：题库题按 bankId+index；其余按题干归一哈希；
 * 题干也空的退回 id（没有 id 时用随机值，避免与其它空题合并）。
 */
export function mistakeKey(rec) {
	const r = rec ?? {};
	if (r.bankId && Number.isInteger(r.index) && r.index >= 0) return `b:${r.bankId}:${r.index}`;
	const stem = normCompareText(r.stem ?? r.q ?? '');
	if (stem) return `q:${simpleHash(stem)}`;
	if (r.id) return `id:${r.id}`;
	return `r:${Math.random().toString(36).slice(2, 10)}`;
}

const MISTAKE_MERGE_FIELDS = ['bankId', 'index', 'qtype', 'stem', 'options', 'given', 'expected', 'explanation', 'knowledge', 'source'];

function normalizeMistake(raw) {
	const r = raw && typeof raw === 'object' ? raw : {};
	const at = String(r.at ?? r.firstAt ?? r.lastAt ?? new Date().toISOString());
	const rec = {
		...r,
		id: String(r.id ?? 'm-' + simpleHash(JSON.stringify(r))),
		qtype: String(r.qtype ?? ''),
		stem: String(r.stem ?? r.q ?? ''),
		options: Array.isArray(r.options) ? r.options : [],
		given: String(r.given ?? ''),
		expected: String(r.expected ?? ''),
		explanation: String(r.explanation ?? ''),
		knowledge: String(r.knowledge ?? ''),
		source: String(r.source ?? ''),
		count: Math.max(1, Math.trunc(Number(r.count) || 1)),
		at,
		firstAt: String(r.firstAt ?? at),
		lastAt: String(r.lastAt ?? at),
		key: String(r.key || mistakeKey(r)),
	};
	if (r.bankId == null || r.bankId === '') delete rec.bankId;
	else rec.bankId = String(r.bankId);
	if (r.index == null || !Number.isFinite(Number(r.index))) delete rec.index;
	else rec.index = Number(r.index);
	return rec;
}

/** 错题本：一行一条 JSON（JSONL）。 */
export class MistakeBook {
	constructor(file) {
		this.file = file;
	}
	_save(all) {
		fs.mkdirSync(path.dirname(this.file), { recursive: true });
		const body = all.map((x) => JSON.stringify(x)).join('\n');
		fs.writeFileSync(this.file, body + (all.length ? '\n' : ''), 'utf8');
	}
	/** 按文件顺序返回全部错题；旧记录自动补齐 key/count/qtype/options/explanation/knowledge 等字段。 */
	list() {
		if (!fs.existsSync(this.file)) return [];
		return fs.readFileSync(this.file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => {
			try {
				return normalizeMistake(JSON.parse(l));
			} catch {
				return null;
			}
		}).filter(Boolean);
	}
	/** 新增错题或合并同键错题（计数累加、firstAt 保留、更新最近一次作答信息）。 */
	add(rec) {
		const now = new Date().toISOString();
		const all = this.list();
		const key = mistakeKey(rec);
		let hit = all.findIndex((x) => x.key === key);
		if (hit < 0 && rec?.id) hit = all.findIndex((x) => x.id === String(rec.id));
		if (hit >= 0) {
			const prev = all[hit];
			const updates = {};
			for (const f of MISTAKE_MERGE_FIELDS) {
				if (rec && rec[f] !== undefined) updates[f] = rec[f];
			}
			const inc = Math.max(1, Math.trunc(Number(rec?.count) || 1));
			const merged = normalizeMistake({
				...prev,
				...updates,
				id: prev.id,
				key: prev.key,
				count: prev.count + inc,
				firstAt: prev.firstAt,
				lastAt: now,
				at: prev.at ?? prev.firstAt,
			});
			all[hit] = merged;
			this._save(all);
			return merged;
		}
		const entry = normalizeMistake({
			...rec,
			id: 'm-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
			key,
			count: 1,
			at: now,
			firstAt: now,
			lastAt: now,
		});
		all.push(entry);
		this._save(all);
		return entry;
	}
	removeWithItem(id) {
		const key = String(id ?? '');
		const all = this.list();
		const idx = all.findIndex((x) => x.id === key);
		if (idx < 0) return { removed: 0, item: null };
		const [item] = all.splice(idx, 1);
		this._save(all);
		return { removed: 1, item };
	}
	remove(id) {
		return this.removeWithItem(id).removed;
	}
	/** 按 {id} / {bankId,index} / {stem} / 完整记录匹配并移除；没找到返回 null。 */
	resolveBy(ref) {
		if (!ref || typeof ref !== 'object') return null;
		const all = this.list();
		let idx = -1;
		if (ref.id != null) idx = all.findIndex((x) => x.id === String(ref.id));
		if (idx < 0 && ref.key) idx = all.findIndex((x) => x.key === String(ref.key));
		if (idx < 0 && ref.bankId != null && Number.isInteger(Number(ref.index))) {
			const key = mistakeKey({ bankId: ref.bankId, index: Number(ref.index) });
			idx = all.findIndex((x) => x.key === key);
		}
		if (idx < 0 && ref.stem) {
			const stem = normCompareText(ref.stem);
			if (stem) idx = all.findIndex((x) => normCompareText(x.stem) === stem);
		}
		if (idx < 0) return null;
		const [item] = all.splice(idx, 1);
		this._save(all);
		return item;
	}
	resolveById(id) {
		return this.resolveBy({ id });
	}
	/** 恢复被移除/撤销的错题；同 id 或同 key 已存在时不重复加。 */
	restore(entry) {
		if (!entry || typeof entry !== 'object') return false;
		const all = this.list();
		const norm = normalizeMistake(entry);
		if (all.some((x) => x.id === norm.id || x.key === norm.key)) return false;
		all.push(norm);
		this._save(all);
		return true;
	}
}
