/**
 * 桌面 / 图像来源的多题切分（纯函数，无 IO）。
 *
 * 输入：OCR 行 [{text,x,y,w,h}]（引擎 /v1/ocr 返回的 rows），可以是一整屏的多道题。
 * 输出：[{ no, qtype, stem, options:[{letter,text}] }]
 *
 * 规则（与 importer.js 的题号 / 选项正则同口径）：
 *  1. 按阅读顺序（y，再 x）排序；
 *  2. 题号行（「1.」「2、」「（3）」「第4题」）开新题；
 *  3. 选项行（「A.」「A 」「（B）」或独立字母行）归入当前题，字母必须自 A 起连续；
 *  4. 选项之后的其它行：缩进在选项文字右侧或紧贴上一行 → 选项续行，否则忽略；
 *  5. 页面里完全没有题号时，以「字母回到 A」作为换题信号；
 *  6. 既没有题号、选项又少于 2 个的段落不算题。
 */

const RE_NO = /^\s*(?:第\s*)?(\d{1,4})\s*(?:[.、．)）:：]|题)\s*(.*)$/;
const RE_NO_PAREN = /^\s*[（(]\s*(\d{1,4})\s*[）)]\s*(.*)$/;
const RE_OPT = /^\s*[（(]?\s*([A-Fa-f])\s*[)）.、．:：]?\s*(\S.*)?$/;
const RE_LETTER_ONLY = /^\s*[（(]?\s*([A-Fa-f])\s*[)）]?\s*$/;
const RE_QTYPE = /(单选题|多选题|判断题|案例分析题|不定项选择题)/;
const RE_NOISE = /^(上一题|下一题|交卷|提交|答题卡|倒计时.*|剩余时间.*|\d{1,2}:\d{2}(:\d{2})?)$/;

/**
 * 窗口外壳常见词（菜单栏 / 工具栏 / 标题栏按钮的典型文案）。
 * 结构判据而非坐标判据：这些词本身极少是题目内容，整窗读取时常混入
 * 「文件 编辑 视图」这类菜单项，与 RE_NOISE（翻页/交卷类）同属一类噪声。
 */
const RE_CHROME_WORD = /^(文件|编辑|视图|插入|格式|工具|窗口|帮助|开始|审阅|页面布局|引用|邮件|加载项|设计|切换|动画|幻灯片放映|绘图|最小化|最大化|还原|关闭|新建|打开|保存|另存为|打印|选项|筛选|排序|搜索)$/;

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** 去掉题型词及其成对括号：「【单选题】下列…」→「下列…」。 */
function stripQtype(s) {
	return clean(String(s).replace(/[【\[（(]\s*(?:单选题|多选题|判断题|案例分析题|不定项选择题)\s*[】\]）)]/, '').replace(RE_QTYPE, ''));
}

/** 行文字 → 题号 / 选项 / 普通行 的分类。 */
export function classifyLine(text) {
	const t = clean(text);
	if (!t) return { kind: 'empty' };
	if (RE_NOISE.test(t)) return { kind: 'noise' };
	if (RE_CHROME_WORD.test(t)) return { kind: 'noise' };
	const lo = t.match(RE_LETTER_ONLY);
	if (lo) return { kind: 'opt', letter: lo[1].toUpperCase(), text: '' };
	const n = t.match(RE_NO) || t.match(RE_NO_PAREN);
	if (n) {
		// 「A.」之类不会被当题号（题号只认数字）；「2024年」这类无分隔符的也不会命中
		return { kind: 'no', no: Number(n[1]), rest: clean(n[2]) };
	}
	const o = t.match(RE_OPT);
	// 单个字母后必须跟分隔符或空白，避免把「Apple 是…」的 A 当选项
	if (o && /^\s*[（(]?\s*[A-Fa-f]\s*(?:[)）.、．:：]|\s)/.test(t) && o[2]) {
		return { kind: 'opt', letter: o[1].toUpperCase(), text: clean(o[2]) };
	}
	return { kind: 'text', text: t };
}

function newQ(no) {
	return { no, qtype: '', stem: [], options: [], lastY: null, lastX: null };
}

function finish(q) {
	const stem = clean(q.stem.join(' '));
	const options = q.options.map((o) => ({ letter: o.letter, text: clean(o.text) }));
	return { no: q.no, qtype: q.qtype, stem, options };
}

/** 把独立字母行与其右侧 / 同高的文字行合并成「A. 文字」（RapidOCR 的形态）。 */
function mergeLetterRows(rows) {
	const out = [];
	const used = new Set();
	for (let i = 0; i < rows.length; i++) {
		if (used.has(i)) continue;
		const r = rows[i];
		const c = classifyLine(r.text);
		if (c.kind === 'opt' && !c.text) {
			const h = Math.max(r.h || 0, 12);
			let best = -1;
			for (let j = i + 1; j < rows.length; j++) {
				if (used.has(j)) continue;
				const s = rows[j];
				if (Math.abs((s.y + s.h / 2) - (r.y + r.h / 2)) <= h * 0.8 && s.x > r.x) { best = j; break; }
				if (s.y > r.y + h * 2) break;
			}
			if (best >= 0) {
				used.add(best);
				out.push({ ...r, text: `${c.letter}. ${clean(rows[best].text)}`, w: Math.max(r.w, rows[best].x + rows[best].w - r.x) });
				continue;
			}
		}
		out.push(r);
	}
	return out;
}

/**
 * @param {Array<{text:string,x:number,y:number,w:number,h:number}>} rows
 * @returns {Array<{no:number|null,qtype:string,stem:string,options:Array<{letter:string,text:string}>}>}
 */
export function splitDesktopRows(rows) {
	const sorted = (Array.isArray(rows) ? rows : [])
		.filter((r) => r && clean(r.text))
		.map((r) => ({ text: String(r.text), x: Number(r.x) || 0, y: Number(r.y) || 0, w: Number(r.w) || 0, h: Number(r.h) || 0 }))
		.sort((a, b) => (a.y - b.y) || (a.x - b.x));
	const lines = mergeLetterRows(sorted);
	const hasNo = lines.some((l) => classifyLine(l.text).kind === 'no');

	const done = [];
	let cur = null;
	const push = () => { if (cur) done.push(cur); cur = null; };

	for (const l of lines) {
		const c = classifyLine(l.text);
		if (c.kind === 'empty' || c.kind === 'noise') continue;
		const qt = clean(l.text).match(RE_QTYPE);

		if (c.kind === 'no') {
			push();
			cur = newQ(c.no);
			if (c.rest) {
				const t2 = c.rest.match(RE_QTYPE);
				if (t2) { cur.qtype = t2[1]; cur.stem.push(stripQtype(c.rest)); } else cur.stem.push(c.rest);
			}
			cur.lastY = l.y + l.h; cur.lastX = l.x;
			continue;
		}

		if (c.kind === 'opt') {
			const want = cur ? String.fromCharCode(65 + cur.options.length) : 'A';
			// 没有题号的页面：字母回到 A 且当前题已有选项 → 换题
			if (!hasNo && c.letter === 'A' && cur && cur.options.length >= 2) push();
			if (!cur) cur = newQ(null);
			const want2 = String.fromCharCode(65 + cur.options.length);
			if (c.letter !== want2 && c.letter !== want) {
				// 字母不连续：当作普通文字续行，不当选项
				appendText(cur, l, c.text ? `${c.letter}. ${c.text}` : c.letter);
				continue;
			}
			cur.options.push({ letter: c.letter, text: c.text, x: l.x });
			cur.lastY = l.y + l.h; cur.lastX = l.x;
			continue;
		}

			// 普通文字行
		// 无题号页面：当前题已有 ≥2 个选项、本行不缩进于最后一个选项，且后面马上出现选项 A → 这是下一题的题干
		if (!hasNo && cur && cur.options.length >= 2 && startsNextQuestion(lines, l, cur)) push();
		if (!cur) cur = newQ(null);
		if (qt && !cur.qtype && clean(l.text).length <= 12) { cur.qtype = qt[1]; continue; }
		appendText(cur, l, c.text);
	}
	push();

	return done
		.map(finish)
		.filter((q) => q.no != null || q.options.length >= 2)
		.filter((q) => q.stem || q.options.length > 0);
}

/** 本行之后（跳过其它非选项行）紧接着出现选项 A，且本行不缩进于最后一个选项 → 下一题的题干起点。 */
function startsNextQuestion(lines, l, cur) {
	const last = cur.options[cur.options.length - 1];
	if (l.x > (last.x ?? 0) + 4) return false; // 缩进的是选项续行
	const idx = lines.indexOf(l);
	for (let k = idx + 1; k < lines.length && k <= idx + 4; k++) {
		const c = classifyLine(lines[k].text);
		if (c.kind === 'opt') return c.letter === 'A';
		if (c.kind === 'no') return false;
	}
	return false;
}

/** 普通行：选项已出现后 → 续到最后一个选项；否则并入题干。 */
function appendText(cur, l, text) {
	if (cur.options.length > 0) {
		const last = cur.options[cur.options.length - 1];
		// 缩进不小于该选项、且紧贴上一行 → 选项续行；否则视为题后杂项，忽略
		const gap = cur.lastY == null ? 0 : l.y - cur.lastY;
		if (gap <= Math.max(l.h, 14) * 1.2 && l.x >= (last.x ?? 0) - 4) last.text = `${last.text} ${text}`;
		cur.lastY = l.y + l.h;
		return;
	}
	cur.stem.push(text);
	cur.lastY = l.y + l.h; cur.lastX = l.x;
}
