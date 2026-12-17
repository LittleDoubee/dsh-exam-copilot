/**
 * 图像读题（扫描 PDF 页、图片、粘贴图片、桌面截图）：视觉模型出 JSON 切题。
 * 本文件只放纯函数（提示词、JSON 容错解析、归一化）；模型与附件调用在 handler 里。
 */

export const VISION_SYSTEM =
	'你是试题录入员。图片里可能有一道或多道选择题 / 判断题。按阅读顺序把每道题抄录成 JSON，不要解答、不要补全看不清的字。' +
	'只输出一个 JSON 数组，不要任何解释或 Markdown。每个元素：{"no":题号数字或null,"qtype":"单选题|多选题|判断题|","stem":"题干","options":[{"letter":"A","text":"选项文字"}]}。' +
	'题干里不要带题号和题型词；选项字母用大写 A、B、C…；看不清的字用 □ 代替；图片里没有题就输出 []。';

export const VISION_USER = '请抄录图片里的全部题目。';

/** 取出模型回复里第一段完整的 JSON（数组或对象），容忍代码围栏与前后废话。 */
export function extractJson(text) {
	const s = String(text ?? '').replace(/```(?:json)?/gi, '');
	for (let i = 0; i < s.length; i++) {
		const open = s[i];
		if (open !== '[' && open !== '{') continue;
		const close = open === '[' ? ']' : '}';
		let depth = 0, inStr = false, esc = false;
		for (let j = i; j < s.length; j++) {
			const ch = s[j];
			if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
			if (ch === '"') inStr = true;
			else if (ch === open) depth++;
			else if (ch === close && --depth === 0) {
				try { return JSON.parse(s.slice(i, j + 1)); } catch { break; }
			}
		}
	}
	return null;
}

const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

/** 模型 JSON → 练习题数组 [{qtype,stem,options:[{letter,text}]}]；不合格的项丢弃。 */
export function normalizeVisionQuestions(json) {
	const arr = Array.isArray(json) ? json : Array.isArray(json?.questions) ? json.questions : json && typeof json === 'object' ? [json] : [];
	const out = [];
	for (const it of arr) {
		if (!it || typeof it !== 'object') continue;
		const stem = clean(it.stem ?? it.question ?? it.q);
		const raw = Array.isArray(it.options) ? it.options : Array.isArray(it.opts) ? it.opts : [];
		const options = raw
			.map((o, i) => {
				if (o && typeof o === 'object') return { letter: clean(o.letter ?? String.fromCharCode(65 + i)).toUpperCase().slice(0, 1), text: clean(o.text ?? o.content) };
				const m = clean(o).match(/^([A-Fa-f])\s*[.、．:：)）]\s*(.*)$/);
				return m ? { letter: m[1].toUpperCase(), text: clean(m[2]) } : { letter: String.fromCharCode(65 + i), text: clean(o) };
			})
			.filter((o) => o.letter && (o.text || o.letter));
		// 有题干，且（至少 2 个选项 或 判断题没有选项）才算题；整段无结构的文字不算
		const qtype = clean(it.qtype);
		if (!stem) continue;
		if (options.length < 2 && !/判断/.test(qtype)) continue;
		out.push({ qtype, stem, options });
	}
	return out;
}

/** 模型回复文本 → 题目数组。解析不出返回 []。 */
export function parseVisionReply(text) {
	return normalizeVisionQuestions(extractJson(text));
}

/** 扫描 PDF / 图片的提示：没有视觉模型时告诉用户下一步，而不是静默失败。 */
export function noVisionHint(reason) {
	switch (reason) {
		case 'no-llm': return '没有可用的模型：图片读题需要在 DSH 里配置一个支持图片输入的模型';
		case 'no-attachments': return '宿主没有提供图片附件服务，图片读题暂不可用；可改用桌面窗口框选（走 OCR）或粘贴文字';
		case 'empty': return '模型没有从图片里读出题目：请确认图片清晰、包含题号和选项，或换一张更大的截图';
		default: return '图片读题失败：' + (reason || '未知原因');
	}
}
