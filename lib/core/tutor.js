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

function normJudge(v) {
	const s = toHalf(v).trim().toUpperCase();
	if (/^(对|正确|√|T|TRUE|Y|YES|是)$/.test(s)) return '对';
	if (/^(错|错误|×|X|F|FALSE|N|NO|否)$/.test(s)) return '错';
	return '';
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
		const exp = normJudge(expected);
		const got = normJudge(given);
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

/** 错题本：一行一条 JSON。 */
export class MistakeBook {
	constructor(file) {
		this.file = file;
	}
	list() {
		if (!fs.existsSync(this.file)) return [];
		return fs.readFileSync(this.file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
	}
	add(rec) {
		fs.mkdirSync(path.dirname(this.file), { recursive: true });
		const entry = { id: 'm-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6), at: new Date().toISOString(), ...rec };
		fs.appendFileSync(this.file, JSON.stringify(entry) + '\n', 'utf8');
		return entry;
	}
	remove(id) {
		const all = this.list();
		const kept = all.filter((x) => x.id !== id);
		if (kept.length === all.length) return 0;
		fs.writeFileSync(this.file, kept.map((x) => JSON.stringify(x)).join('\n') + (kept.length ? '\n' : ''), 'utf8');
		return all.length - kept.length;
	}
}
