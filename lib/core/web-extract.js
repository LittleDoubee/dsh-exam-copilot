// dsh-skip-func-length: collectPage 需整函数序列化后在页面上下文执行，函数体不能引用模块作用域，拆分受限；属历史技术债，单独排期评估
// 网页通道的结构化抽取：不认识任何平台，只按通用 DOM 结构找「题干 + 选项 + 控件」。
//
// 分两半：
//   collectPage()   —— 在页面里执行（经 CDP Runtime.evaluate 注入），只读，返回原始结构数据
//   buildQuestion() —— 纯函数，零 ctx，可脱离浏览器单测：配对、判题型、自洽校验
//
// 选项正文与作答控件可能不在一起（正文是一组 <p>，控件在底部作答栏只带字母），
// 所以两路分别收集，再按字母配对。

/** 选项头：A. / A、/ A， / A: / (A) / （A）/ A．  —— 字母后必须有分隔符，避免误认 "A股" */
// 括号包裹时括号本身就是分隔符，后面不必再跟标点
// 全角字母（Ａ-Ｈ / ａ-ｈ）单独放宽：中文语境下几乎不会出现"Ａ股"这类词，
// 后面允许直接跟任意内容（空格、全角横线－、中点·，或直接跟汉字都算），
// 不要求必须有分隔符——这是真实考试系统里常见的变种写法（字母和文字
// 用字体/间距区分，不额外加标点）。半角字母维持原有护栏不变（必须有
// 分隔符），新增空格本身也算合法分隔符（"A 书面形式"）。
export const RE_OPTION_HEAD =
	/^\s*(?:[（(]\s*([A-Ha-h])\s*[)）]|([A-Ha-h])\s*[.．、，,:：\s]|([Ａ-Ｈａ-ｈ])\s*[.．、，,:：－·\s]?)/;

/** 题型文案归一化：返回 single | multi | judge | ''（只作辅助，主判据是控件类型） */
export function normalizeQType(text) {
	const t = String(text ?? '');
	if (/不定项|多项选择|多选|multiple/i.test(t)) return 'multi';
	if (/判断|是非|true\s*or\s*false/i.test(t)) return 'judge';
	if (/单项选择|单选|single/i.test(t)) return 'single';
	return '';
}

/** 题号：第N题 / N/M / N、 */
export function parseProgress(text) {
	const t = String(text ?? '');
	let progMatch = t.match(/(\d+)\s*\/\s*(\d+)/);
	if (progMatch) return { index: Number(progMatch[1]), total: Number(progMatch[2]) };
	progMatch = t.match(/第\s*(\d+)\s*题/);
	if (progMatch) return { index: Number(progMatch[1]), total: null };
	return null;
}

/**
 * 在页面内执行的只读采集脚本。用 Function#toString 注入，因此不得引用模块内任何外部变量。
 * @param {string[]} [nonQuestionKeywords] 非考题关键词表（来自 profile.filters.nonQuestionKeywords）。
 *   这是数据参数（注入时随表达式字面量一起传入），不是模块作用域引用，不违反"注入脚本零外部引用"的约束。
 *   用于 findStem() 排除非考题字段的说明文字，避免把它误抓成题干。
 * @returns {{ url, controlGroups, textGroups, headings, progressTexts, nextButtonCandidates }}
 */
export function collectPage(nonQuestionKeywords) {
	// 注入执行：所有辅助函数必须定义在本函数体内，不能引用模块作用域
	const KEYWORDS = Array.isArray(nonQuestionKeywords) ? nonQuestionKeywords : [];
	const HEAD = /^\s*(?:[（(]\s*([A-Ha-h])\s*[)）]|([A-Ha-h])\s*[.．、，,:：\s]|([Ａ-Ｈａ-ｈ])\s*[.．、，,:：－·\s]?)/;
	const txt = (el) => (el.innerText ?? el.textContent ?? '').replace(/\u00a0/g, ' ').trim();
	// 查询根：默认只有顶层 document；顶层没有任何作答控件时，再展开到开放的 Shadow DOM
	// 与同源 iframe。每个根记录它的视口相对顶层视口的偏移，元素坐标统一换算到顶层视口，
	// 下游 toScreenPoint 不需要感知 iframe。跨域 iframe 访问 contentDocument 会抛错或返回 null，
	// 只计数跳过，由 OCR 通道兜底。
	const SEL_CTRL = 'input[type=radio],input[type=checkbox],[role=radio],[role=checkbox]';
	const ROOT_OFF = new Map();
	ROOT_OFF.set(document, { x: 0, y: 0 });
	const ROOTS = [document];
	let skippedFrames = 0;
	function expandRoots() {
		for (let i = 0; i < ROOTS.length && ROOTS.length < 64; i++) {
			const root = ROOTS[i];
			const off = ROOT_OFF.get(root) || { x: 0, y: 0 };
			if (typeof root.querySelectorAll !== 'function') continue;
			for (const el of Array.from(root.querySelectorAll('*'))) {
				if (el.shadowRoot && !ROOT_OFF.has(el.shadowRoot)) {
					ROOT_OFF.set(el.shadowRoot, off);
					ROOTS.push(el.shadowRoot);
				}
				const tag = String(el.tagName || '').toUpperCase();
				if (tag !== 'IFRAME' && tag !== 'FRAME') continue;
				let doc = null;
				try {
					doc = el.contentDocument;
				} catch {
					doc = null;
				}
				if (!doc) {
					skippedFrames += 1;
					continue;
				}
				if (ROOT_OFF.has(doc)) continue;
				// iframe 内 getBoundingClientRect 相对 iframe 自己的视口：叠加 iframe 外框位置与边框宽度
				const fr = el.getBoundingClientRect();
				ROOT_OFF.set(doc, { x: off.x + fr.left + (el.clientLeft || 0), y: off.y + fr.top + (el.clientTop || 0) });
				ROOTS.push(doc);
			}
		}
	}
	if (typeof document.querySelector === 'function' && !document.querySelector(SEL_CTRL)) expandRoots();
	const qsa = (sel) =>
		ROOTS.flatMap((root) => (typeof root.querySelectorAll === 'function' ? Array.from(root.querySelectorAll(sel)) : []));
	const rootOf = (el) => (el && typeof el.getRootNode === 'function' ? el.getRootNode() : document);
	const offOf = (el) => ROOT_OFF.get(rootOf(el)) || ROOT_OFF.get(el && el.ownerDocument) || { x: 0, y: 0 };
	const rect = (el) => {
		const r = el.getBoundingClientRect();
		const o = offOf(el);
		return { x: r.left + o.x, y: r.top + o.y, w: r.width, h: r.height };
	};
	function vis(el) {
		if (!el || !el.getBoundingClientRect) return false;
		const r = el.getBoundingClientRect();
		if (r.width <= 0 || r.height <= 0) return false;
		// iframe 内元素要用它自己窗口的 getComputedStyle；取不到时退回全局实现
		const view = el.ownerDocument && el.ownerDocument.defaultView;
		const cs = view && typeof view.getComputedStyle === 'function' ? view.getComputedStyle(el) : getComputedStyle(el);
		return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0;
	}
	// 被浮层盖住：中心点命中的不是自身或其祖先/后代。
	// 命中测试在元素所属的根（Shadow 根或 iframe 文档）里做，坐标用该根的本地坐标。
	function covered(el) {
		const r = el.getBoundingClientRect();
		const root = rootOf(el);
		const probe = root && typeof root.elementFromPoint === 'function' ? root : el.ownerDocument || document;
		const hit = probe.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
		if (!hit) return true;
		return !(el === hit || el.contains(hit) || hit.contains(el) || (el.closest('label,span') || el).contains(hit));
	}
	// 统计一个节点内的作答控件数。只用于判定"这个祖先是否恰好承载一个选项"。
	// 部分测试沙箱只实现 querySelector，没有 querySelectorAll，此时退化为"有没有"。
	function countControls(node) {
		const SEL = 'input[type=radio],input[type=checkbox],[role=radio],[role=checkbox]';
		if (!node) return 0;
		if (typeof node.querySelectorAll === 'function') return node.querySelectorAll(SEL).length;
		return node.querySelector && node.querySelector('input,[role=radio],[role=checkbox]') ? 1 : 0;
	}

	// 选项容器：从控件向上找第一个"文本非空且恰好只承载这一个控件"的祖先。
	//
	// 不认类名——判据是结构特征：一个元素如果既有文字、又只包含这一个作答控件，
	// 那它承载的就是这一项的"字母 + 正文"。这样原生 label 包裹、外层 div 承载文字
	// （自定义控件把 input 隐藏、用 span 画圆点）两种写法都能取到同一层语义。
	function optionHolder(el) {
		const base = el.closest('label') || el.parentElement;
		let node = base;
		for (let d = 0; d < 6 && node; d++) {
			// 先用 textContent 做廉价判空：innerText 会强制回流，逐层调用代价高
			const raw = String(node.textContent ?? '').replace(/\u00a0/g, ' ').trim();
			if (raw && countControls(node) === 1) return node;
			node = node.parentElement;
		}
		return base;
	}

	// 点击目标：优先用选项容器本身（面积大、点中心不易落空）；
	// 容器不可见时再向上找第一个有实际尺寸的祖先。
	function clickTarget(el, holder) {
		if (holder && vis(holder)) return holder;
		if (vis(el)) return el;
		let node = holder?.parentElement ?? el.parentElement;
		for (let d = 0; d < 6 && node; d++) {
			if (vis(node)) return node;
			node = node.parentElement;
		}
		return null;
	}

	// 一组控件的最近公共祖先（用于确定"这一题的容器"）
	function commonAncestor(els) {
		if (!els || els.length === 0) return null;
		let node = els[0];
		for (const other of els.slice(1)) {
			while (node && !(node.contains && node.contains(other))) node = node.parentElement;
			if (!node) return null;
		}
		return node;
	}

	// 题目容器的层级深度：从控件往上数到"只含本题控件"的祖先为止的层数。
	// 用于页面形态签名——同一模板的页面这个深度是稳定的，跨模板才有差异。
	function groupDepthOf(els) {
		if (!els || els.length === 0) return 0;
		const container = commonAncestor(els);
		if (!container) return 0;
		let depth = 0;
		let node = els[0];
		while (node && node !== container && depth < 30) {
			depth += 1;
			node = node.parentElement;
		}
		return depth;
	}

	function controlLetter(el, holder) {
		const v = String(el.value ?? '').trim();
		if (/^[A-Ha-h]$/.test(v)) return v.toUpperCase();
		const m = txt(holder).match(/^([A-Ha-h])\b/) || txt(holder).match(HEAD);
		return (m ? m[1] || m[2] || '' : '').toUpperCase();
	}
	// 组级标题：找控件组容器往上找到的「短说明文字」（如 .meta-label，或紧邻的短文本节点）。
	// 和 findStem 的区别：findStem 找的是题干（长文本、在选项组之前），这里找的是
	// 紧贴控件组本身的字段标题（短文本，通常就在控件组容器内部或正前方），两者服务不同目的。
	function groupTitleOf(container) {
		if (!container) return '';
		// ① 容器内，第一个控件之前的文本节点/短文本子元素（如 .meta-label）
		const firstCtrl = container.querySelector('input,[role=radio],[role=checkbox]');
		for (const child of Array.from(container.children)) {
			if (firstCtrl && (child === firstCtrl || child.contains(firstCtrl))) break;
			const s = txt(child);
			if (s && s.length <= 40) return s;
		}
		// ② 容器自身的直接前置兄弟（短文本）
		//
		// 坏例（真实复现过的 bug）：选项组 A 紧跟在另一个独立候选组 B 后面
		// （如本题选项紧跟在"所属部门"单选干扰字段后面），B 整体的文字
		// 一旦长度 <=40 就会被当成 A 自己的组标题，把 B 的关键词（如"部门"）
		// 带进 A 的 groupLabel —— 导致语义过滤把本该保留的真题选项组也
		// 一起误杀（两个候选组都被滤掉，变成"零候选"而不是"多候选"）。
		// 修复：候选兄弟节点内部如果本身含有 radio/checkbox，说明它是
		// 另一个独立的控件组，不是"我的标题"，直接跳过（不采用、不 break），
		// 继续往上找更早的兄弟。
		for (let sib = container.previousElementSibling; sib; sib = sib.previousElementSibling) {
			if (sib.querySelector && sib.querySelector('input,[role=radio],[role=checkbox]')) continue;
			const s = txt(sib);
			if (s && s.length <= 40) return s;
			if (s) break; // 遇到长文本（通常是题干/上一题内容），停止往上找
		}
		return '';
	}
	// ① 控件组：按 name 分组；name 缺失/重复时按"控件最近公共祖先"分组
	function collectControls() {
		const groups = new Map();
		// 记录每个分组键对应了哪些控件，供后面算组容器与层级深度
		const groupEls = new Map();
		const els = qsa(SEL_CTRL);
		for (const el of els) {
			const type = (el.type || el.getAttribute('role') || '').toLowerCase();
			const holder = optionHolder(el);
			const target = clickTarget(el, holder);
			const shown = !!target && vis(target);

			// 分组键：name 优先。同一 name 下可能有多个控件（正常选项组），
			// 也可能整页 name 全为空——后者用公共祖先兜底。
			let key = el.name || '';
			if (!key) {
				// 没有 name：用"同父容器下的兄弟控件"归组，取父节点在整页里的序号
				const parent = holder?.parentElement ?? el.parentElement;
				key = `__p${els.indexOf(el)}`;
				if (parent) {
					const sibs = els.filter((o) => (optionHolder(o)?.parentElement ?? o.parentElement) === parent);
					if (sibs.length >= 2) key = `__p${els.indexOf(sibs[0])}`;
				}
			}

			if (!groupEls.has(key)) groupEls.set(key, []);
			groupEls.get(key).push(el);
			if (!groups.has(key)) {
				groups.set(key, { name: el.name || '', type, controls: [], groupLabel: '', depth: 0 });
			}
			groups.get(key).controls.push({
				letter: controlLetter(el, target || holder),
				label: txt(holder).slice(0, 200),
				checked: !!el.checked || el.getAttribute('aria-checked') === 'true',
				visible: shown,
				// 控件自身不可见、靠祖先代理点击：页面形态签名要用它区分
				// "原生可见控件"与"自定义控件画外观"两类页面。
				inputHidden: !vis(el),
				covered: shown ? covered(target) : false,
				rect: shown ? rect(target) : null,
			});
		}

		// 组容器与层级深度：拿到本组全部控件后算最近公共祖先，
		// 再数"控件到容器"的层数。groupLabel / 题干 / 签名都要用它。
		for (const [key, g] of groups) {
			const members = groupEls.get(key) ?? [];
			const container = commonAncestor(members) || members[0]?.parentElement || null;
			g.groupLabel = groupTitleOf(container);
			g.depth = members.length ? groupDepthOf(members) : 0;
		}

		// 字母兜底：整组都提不到字母、且控件数 ≥2 时，按 DOM 顺序赋 A/B/C/D…
		// 判据是"整组一个都没提到"，不是"逐项补"——部分选项带字母、部分不带，
		// 逐项补会把字母与正文错位。
		for (const g of groups.values()) {
			if (g.controls.length < 2) continue;
			if (g.controls.some((c) => /^[A-H]$/.test(c.letter))) continue;
			g.controls.forEach((c, i) => {
				c.letter = i < 26 ? String.fromCharCode(65 + i) : '';
			});
		}
		return Array.from(groups.values());
	}
	// 题干：选项组容器内、第一个控件之前的所有文本块中取最长的一段。
	//
	// 不认具体类名：题目容器里"选项之前的文字"就是题干，这是问卷/考试页的通用结构。
	// 比逐层找前序兄弟更稳——前序兄弟在"题干与选项不在同一容器"的页面上会取空。
	// 命中非考题关键词的候选节点跳过（如紧跟在题干后的"所属部门（请选择）"字段说明）。
	// findStem 顺带记下题干所在元素，供 collectTextGroups 取 stemRect（按网页结构算题干区域）
	let stemEl = null;
	function findStem(parent) {
		stemEl = null;
		if (!parent) return '';
		const firstCtrl = parent.querySelector
			? parent.querySelector('input[type=radio],input[type=checkbox],[role=radio],[role=checkbox]')
			: null;
		let best = '';
		// ① 容器内、第一个控件之前的文本块：取最长的一段（题干通常比字段标签长）
		const walk = (node) => {
			for (const child of Array.from(node.children ?? [])) {
				if (firstCtrl && (child === firstCtrl || (child.contains && child.contains(firstCtrl)))) return;
				const s = txt(child);
				if (s.length >= 6 && !KEYWORDS.some((kw) => kw && s.includes(kw)) && s.length > best.length) {
					best = s;
					stemEl = child;
				}
				if (child.children && child.children.length) walk(child);
			}
		};
		walk(parent);
		if (best) return best;
		// ② 回退：向上最多 3 层找前序兄弟里的文本块
		let node = parent;
		for (let d = 0; d < 3 && node; d++) {
			for (let sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) {
				const s = txt(sib);
				if (s.length < 6) continue;
				if (KEYWORDS.some((kw) => kw && s.includes(kw))) continue;
				stemEl = sib;
				return s;
			}
			node = node.parentElement;
		}
		return '';
	}
	// ② 选项正文组：同一父节点下，≥2 个直接子元素以选项头开头
	function collectTextGroups() {
		const out = [];
		const seen = new Set();
		for (const el of qsa('p,div,li,span,label,td')) {
			const parent = el.parentElement;
			if (!parent || seen.has(parent)) continue;
			const kids = Array.from(parent.children).filter((k) => HEAD.test(txt(k)) && txt(k).length < 1000);
			if (kids.length < 2) continue;
			seen.add(parent);
			out.push({
				visible: vis(parent),
				rect: vis(parent) ? rect(parent) : null,
				stem: findStem(parent).slice(0, 2000),
				// 必须写在 stem 之后：对象字面量按顺序求值，findStem 先跑才会设置 stemEl
				stemRect: stemEl && vis(stemEl) ? rect(stemEl) : null,
				items: kids.map((k) => ({ text: txt(k).slice(0, 1000), visible: vis(k), rect: vis(k) ? rect(k) : null })),
			});
		}
		return out;
	}
	// ③ 题型/题号候选文本（短文本、可见）
	function collectLabels() {
		const headings = [];
		const progressTexts = [];
		for (const el of qsa('p,div,span,h1,h2,h3,h4,li')) {
			if (el.children.length > 2) continue;
			const s = txt(el);
			if (!s || s.length > 80 || !vis(el)) continue;
			if (/选择题|判断题|不定项|单选|多选/.test(s)) headings.push({ text: s, y: rect(el).y });
			if (/第\s*\d+\s*题|^\s*\d+\s*\/\s*\d+\s*$/.test(s)) progressTexts.push(s);
		}
		return { headings, progressTexts };
	}
	// 题号导航格子（"1*" "6?" "10"）的最大值，作为总题数的估计
	function navMax() {
		let max = 0;
		for (const el of qsa('div,li,span,a,button')) {
			if (!vis(el)) continue;
			const m = txt(el).match(/^(\d{1,3})\s*[*?？]?$/);
			if (m) max = Math.max(max, Number(m[1]));
		}
		return max;
	}
	// ④ 「下一题」按钮候选：按固定措辞找可点击元素，每次读题实时定位。
	// 与 zoneMap.next（用户圈选的固定坐标）互补：页面总高度随题干/选项长度变化，
	// 固定坐标会漂移，这里按当前 DOM 现算，供翻页时优先使用。
	// 只认「整串等于短文案」且长度 ≤ MAX_TEXT：题干里出现「下一题」字样的长段落
	// 不会被误认成按钮。
	function collectNextButtonCandidates() {
		const LABELS = /^(下一题|下一页|下一个|next|继续|提交并下一题)$/i;
		const MAX_TEXT = 20;
		// 用 textContent 而不是 innerText 做首轮筛选：innerText 会强制回流，
		// 对页面里每个 div/span 各调一次代价过高。
		// 同理只扫 div/span 的叶子节点：容器节点的 textContent 要遍历整棵子树，
		// 大页面下是 O(n²)。按钮/链接数量有限，不限制子节点。
		const flat = (el) => String(el.textContent ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
		const raw = [];
		const consider = (el) => {
			const s = flat(el);
			if (!s || s.length > MAX_TEXT || !LABELS.test(s)) return;
			if (!vis(el)) return;
			raw.push({ el, text: s, r: rect(el) });
		};
		for (const el of qsa('button,a,[role=button]')) consider(el);
		for (const el of qsa('div,span')) {
			if ((el.childElementCount ?? 0) === 0) consider(el);
		}
		// 去重：<div><span>下一题</span></div> 这类嵌套会让外层容器与内层文字都命中。
		// 按面积升序保留，矩形相交的后继候选丢弃 —— 留下的是承载文字的最小元素，
		// 中心点最不容易落到容器的空白处。
		raw.sort((a, b) => a.r.w * a.r.h - b.r.w * b.r.h);
		const kept = [];
		for (const c of raw) {
			const hit = kept.some(
				(k) =>
					c.r.x < k.r.x + k.r.w &&
					k.r.x < c.r.x + c.r.w &&
					c.r.y < k.r.y + k.r.h &&
					k.r.y < c.r.y + c.r.h,
			);
			if (!hit) kept.push(c);
		}
		// 被浮层盖住 / 已滚出视口的按钮点不到，最后一步再排除（每项一次 elementFromPoint）
		const usable = kept.filter((c) => !covered(c.el));
		// 阅读顺序（先上后下、先左后右）：同页多个「下一题」时取最靠上的那个
		usable.sort((a, b) => a.r.y - b.r.y || a.r.x - b.r.x);
		return usable.slice(0, 8).map((c) => ({ text: c.text, rect: c.r }));
	}
	// 视口左上角在屏幕上的位置（CSS 像素）。浏览器边框按左右对称估算，顶部差值即标签栏+地址栏高度。
	// 近似值：缩放、侧边栏、开发者工具停靠都会让它偏，需由屏幕侧抽查兜底。
	function viewportOrigin() {
		const border = Math.max(0, (window.outerWidth - window.innerWidth) / 2);
		return { x: window.screenX + border, y: window.screenY + Math.max(0, window.outerHeight - window.innerHeight - border) };
	}
	const { headings, progressTexts } = collectLabels();
	const controlGroups = collectControls();
	// 页面形态签名用的层级深度：取第一个候选组（≥2 控件）的深度，
	// 没有候选组时为 0（此时签名不区分深度，由 shape 判定兜底）。
	const firstCandidate = controlGroups.find((g) => (g.controls ?? []).length >= 2);
	const groupDepth = firstCandidate ? Number(firstCandidate.depth) || 0 : 0;
	// 滚动位置与视口尺寸：单页多题要靠它把"文档坐标"换算成"当前视口坐标"。
	// 长页面里 getBoundingClientRect() 给的是相对当前滚动位置的坐标，
	// 不带上 scrollY 就无法判断目标到底在视口内还是视口外。
	const scrollY = Math.max(0, Number(window.scrollY ?? document.documentElement?.scrollTop ?? 0) || 0);
	return {
		url: location.href,
		dpr: window.devicePixelRatio || 1,
		origin: viewportOrigin(),
		navMax: navMax(),
		controlGroups,
		textGroups: collectTextGroups(),
		headings,
		progressTexts,
		groupDepth,
		scrollY,
		viewportWidth: Number(window.innerWidth) || 0,
		viewportHeight: Number(window.innerHeight) || 0,
		scrollHeight: Number(document.documentElement?.scrollHeight ?? 0) || 0,
		nextButtonCandidates: collectNextButtonCandidates(),
		// 查询根统计：roots>1 表示题目来自 Shadow DOM 或同源 iframe；skippedFrames 为读不到的跨域 iframe 数
		frames: { roots: ROOTS.length, skippedFrames },
	};
}

/**
 * 视口内矩形中心 → 屏幕物理像素。
 * 前提：页面缩放 100%，浏览器所在显示器的缩放与 devicePixelRatio 一致。
 * @returns {{sx:number, sy:number} | {}}
 */
export function toScreenPoint(rect, raw) {
	if (!rect || !raw?.origin) return {};
	const dpr = raw.dpr || 1;
	// origin 必须净化后再用：浏览器窗口最小化/被隐藏时 screenX/screenY 会返回
	// 哨兵值（如 -21333），直接叠加会把坐标算到屏幕外，且下游再用 sx 反推
	// 视口位置时无法抵消（同一哨兵值一加一减看似抵消，实际是双重污染）。
	const ox = saneOrigin(raw.origin.x);
	const oy = saneOrigin(raw.origin.y);
	return {
		sx: Math.round((ox + rect.x + rect.w / 2) * dpr),
		sy: Math.round((oy + rect.y + rect.h / 2) * dpr),
	};
}

/**
 * 校验"视口左上角屏幕坐标"是否可信。
 *
 * 浏览器窗口最小化、在虚拟桌面之外、或被宿主隐藏时，window.screenX/screenY
 * 会返回哨兵值。这类值一旦叠加进点击坐标，算出来必然在屏幕外。
 * 判据取宽松的合理区间：真实多屏桌面也可能有负坐标，但不会到这种量级。
 *
 * @param {unknown} v
 * @returns {number} 可信值，或 0（当作"不知道，不偏移"）
 */
export function saneOrigin(v) {
	const n = Number(v);
	if (!Number.isFinite(n)) return 0;
	if (n < -10000 || n > 10000) return 0;
	return n;
}

/** 去掉选项头，返回 { letter, body } */
function splitHead(text) {
	const m = String(text ?? '').match(RE_OPTION_HEAD);
	if (!m) return null;
	return { letter: (m[1] || m[2]).toUpperCase(), body: String(text).slice(m[0].length).trim() };
}

function lettersContiguous(letters) {
	return letters.every((l, i) => l === String.fromCharCode(65 + i));
}

/** 去掉选项字母头后的纯文本长度，用于区分"短字段名"与"考题选项正文" */
function bodyLength(label) {
	return String(label ?? '').replace(RE_OPTION_HEAD, '').trim().length;
}

/**
 * 语义过滤：剔除明显不是考题候选的控件组（姓名填写框、部门选择框等）。
 *
 * 只做"排除"，不做"选择"——候选组内到底哪个是当前题，交给位置优先逻辑判定。
 * 为降低误杀率（如某道真实选项正文恰好含有关键词，例如"所属部门填写错误"），
 * 判据故意做得保守：
 *   · 组级标题必须同时"很短"（<= SHORT_FIELD_LEN）且命中关键词才算非考题字段——
 *     groupTitleOf 取的是控件组容器内的整段文本，题干正文常常也被它取到；
 *     长文本属于题干陈述句，命中关键词（如"部门"）是正常语义，不能据此整组剔除；
 *   · 只统计"去掉字母头后文本很短"（<= SHORT_FIELD_LEN）且命中关键词的项，
 *     长句命中关键词不计入——正常选项陈述句通常不会这么短；
 *   · 只有当这类"非考题特征项"在组内占比过半，才整组过滤掉，
 *     避免单个巧合命中就误杀整组候选。
 * 关键词表为空（默认）时直接原样返回，不做任何过滤——先搭机制，词表后补。
 *
 * @param {Array<{controls:Array<{label:string}>, groupLabel?:string}>} groups
 * @param {string[]} keywords 非考题关键词表，用户可增删改
 */
export function filterNonQuestionGroups(groups, keywords) {
	if (!Array.isArray(keywords) || keywords.length === 0) return groups;
	const SHORT_FIELD_LEN = 12;
	return groups.filter((g) => {
		// 组级标题命中关键词：最可靠的信号，直接整组过滤，不依赖选项正文的逐项统计。
		// 这解决了「字段标题（如“所属部门”）落在选项/控件文本之外，关键词永远匹配不到」的问题。
		// 但必须先确认它确实是"字段标题"而不是题干：groupLabel 取的是容器内整段文本，
		// 长题干（"关于劳动合同中部门调岗的说法…"）会连同正文一起被取到，
		// 仅凭 includes 命中就整组删除会把真正的考题候选清零。
		const label = String(g.groupLabel ?? '').trim();
		if (label && label.length <= SHORT_FIELD_LEN && keywords.some((kw) => kw && label.includes(kw))) return false;
		const controls = g.controls ?? [];
		if (controls.length === 0) return true;
		// 退回逐项判断：groupLabel 取不到（没有独立标题，如假阳性保护验收题）时的兜底
		const suspicious = controls.filter((c) => {
			const body = bodyLength(c.label);
			if (body === 0 || body > SHORT_FIELD_LEN) return false;
			return keywords.some((kw) => kw && String(c.label ?? '').includes(kw));
		});
		return suspicious.length <= controls.length / 2;
	});
}

/**
 * 实测题距：相邻两个候选组"首个控件顶边"之差的中位数。
 * 用途是确定"一题在页面上占多高"，供正文组匹配窗口按页面实际排版缩放。
 * 数据来源必须是**语义过滤后的候选组**：raw.controlGroups 里混着"所属部门""姓名"
 * 这类非考题组，它们的间距会污染相邻差，把题距估成实际的一小部分。
 * 也不能用 textGroups[].rect.y（正文组是另一套坐标语义，且同一题可能有多段）。
 *
 * 组内选项之间的间距属于"题内"，所以每组先用 min 折叠成组顶，再取相邻差。
 *
 * @param {Array<{controls:Array<{rect?:object}>}>} groups 过滤后的候选组
 * @returns {number} 题距（像素）；组数不足 / 全无坐标 / 顶边完全相同（算不出）时返回 0
 */
export function estimateQuestionPitch(groups) {
	const tops = (Array.isArray(groups) ? groups : [])
		.map((g) => {
			const ys = (g?.controls ?? []).map((c) => c?.rect?.y).filter((v) => Number.isFinite(v));
			return ys.length ? Math.min(...ys) : null;
		})
		.filter((v) => v !== null)
		.sort((a, b) => a - b);
	if (tops.length < 2) return 0;
	const gaps = [];
	for (let i = 1; i < tops.length; i += 1) {
		const d = tops[i] - tops[i - 1];
		if (d > 0) gaps.push(d);
	}
	if (gaps.length === 0) return 0;
	gaps.sort((a, b) => a - b);
	const mid = gaps.length >> 1;
	return gaps.length % 2 ? gaps[mid] : Math.round((gaps[mid - 1] + gaps[mid]) / 2);
}

/**
 * 由题距推导正文组的纵向匹配窗口（上界 up / 下界 down，都是 firstCtrlTop - gTop）。
 *
 * 下界：本题正文组在本题控件上方，而"下一题的正文组"落在本题控件下方，
 * 距离约为 -(题距 - 题内间距)。固定 -200 恰好放行这类跨题误配（paged 多题页
 * 上表现为题干串到下一题），必须按题距收紧。
 *
 * 上界：固定 1600，即引入题距前的取值，不随题距变化。两个方向都会变坏：
 *   · 调小 → 正文组只可能在本题控件上方很远（长题干占多行），这是正常排版；
 *     压到题距量级会把这类题判成"配不上正文"而整题跳过，静态丢题且无告警；
 *   · 调大 → 允许把上一题（甚至上两题）的正文组配给本题，正是要避免的跨题误配。
 * 下界收紧才是本项修复的收益来源；上界维持原值，保证不引入新的丢题。
 *
 * 题距算不出（0）时退回固定窗口 1600 / -200，行为与引入题距前完全一致。
 *
 * @param {number} pitch estimateQuestionPitch() 的结果
 * @returns {{up:number, down:number}}
 */
export function textGroupWindow(pitch) {
	const p = Number(pitch);
	if (!Number.isFinite(p) || p <= 0) return { up: 1600, down: -200 };
	return {
		up: 1600,
		// 下界至少 24：题距很小时不能把窗口收成 0 或负数，否则正文组紧贴选项的
		// 正常布局（dist 略负）也会被判成跨题。上限仍为 200，不超过原固定值。
		down: -Math.min(200, Math.max(24, Math.round(p * 0.35))),
	};
}

/**
 * 为一组控件挑选最匹配的选项正文组。
 *
 * 整页多题时同一页会有几十个"选项数相同"的正文组，只按项数匹配会让所有题
 * 共用第一个正文组，题干全部雷同。这里按**垂直位置**匹配：正文组顶边应当
 * 紧邻该组第一个控件的顶边（正文在控件上方），取纵向距离最小者。
 *
 * 纵向窗口由调用方按实测题距传入（见 textGroupWindow）；超出窗口视为跨题误配，
 * 返回 null 让调用方回退到控件自带文本或跳过该题。
 *
 * @param {Array<{visible:boolean, rect?:object, items?:Array}>} textGroups
 * @param {{controls:Array<{rect?:object}>}} ctrl
 * @param {Set<object>} [used]
 * @param {Set<string>} [usedStems]
 * @param {{up:number, down:number}} [win]
 * @returns {object|null}
 */
function pickTextGroup(textGroups, ctrl, used, usedStems, win) {
	const ctrlTops = (ctrl?.controls ?? []).map((c) => c?.rect?.y).filter((v) => Number.isFinite(v));
	// 控件没有可用坐标时无法做位置匹配。不拿 textGroups[0] 兜底：
	// 那会把第一题的正文配给任意题，造成"题干串题"且毫无告警。
	if (ctrlTops.length === 0) return null;
	const firstCtrlTop = Math.min(...ctrlTops);
	const want = (ctrl?.controls ?? []).length;
	const { up, down } = win ?? textGroupWindow(0);

	let best = null;
	let bestDist = Infinity;
	for (const g of textGroups) {
		// 已被别的题占用的正文组不能再选：正文组与题目是一对一关系，
		// 复用会让两道题共用同一题干，历史记录去重后少一条。
		// 宁可这题拿不到正文（回退控件自带文本或跳过），也不能串题。
		if (used && used.has(g)) continue;
		// 只比对象引用不够：正文组各自独立存在，但它们的 stem 可能因为
		// findStem 向上找到同一段文本而内容相同（两道题顶着同一个题干）。
		// 所以还要按 stem 内容去重。
		if (usedStems && g.stem && usedStems.has(cleanStem(g.stem))) continue;
		const gTop = Number(g?.rect?.y);
		if (!Number.isFinite(gTop)) continue;
		// 正文组相对本题首控件的纵向距离必须落在本题窗口内
		const dist = firstCtrlTop - gTop;
		if (dist < down || dist > up) continue;
		// 项数一致是强加分项，但不是必要条件（正文可能被拆成多段）
		const sizePenalty = (g.items ?? []).length === want ? 0 : 400;
		const score = Math.abs(dist) + sizePenalty;
		if (score < bestDist) {
			bestDist = score;
			best = g;
		}
	}
	// 没有位置合理的正文组就返回 null，让调用方回退到控件自带文本或跳过该题。
	// 用 textGroups[0] 兜底会让所有匹配失败的题都拿到第一题的题干。
	return best;
}

/**
 * 清洗题干文本。
 *
 * 网页题干的常见噪声：必填星号（`*`）单独占一行、行首空白、多余换行。
 * 这些噪声会让同一道题在不同滚动位置产生不同文本，破坏"题干指纹"的稳定性；
 * 也会让送给模型的题干看起来像表单字段而不是题目。
 *
 * @param {unknown} raw
 * @returns {string}
 */
function cleanStem(raw) {
	return String(raw ?? '')
		// 必填标记：行首的 * 或 ＊（可能带空白）
		.replace(/^[\s]*[*＊]+[\s]*/gm, '')
		// 折叠连续空白与换行，题干作为单行文本使用
		.replace(/\s+/g, ' ')
		.trim();
}

/**
 * 题目身份键：控件 name（题号）+ 题干指纹。
 *
 * 只用 name 不够：滚动重读后要确认"找到的还是同一道题"，而题干是页面里
 * 唯一能区分两题的内容。带上题干指纹后，队列索引与页面实际位置错位时
 * 能立刻发现（匹配不到就跳过，而不是拿错题继续答）。
 *
 * @param {{name?:string}} ctrl
 * @param {string} stem
 * @returns {string|null}
 */
function questionKeyOf(ctrl, stem) {
	const name = String(ctrl?.name ?? '').trim();
	const text = String(stem ?? '').replace(/\s+/g, '').slice(0, 120);
	if (!name && !text) return null;
	// 简单的 32 位字符串哈希，够做"同一题"的判等，不需要密码学强度
	let hash = 0;
	for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) | 0;
	return `${name || 'q'}#${(hash >>> 0).toString(16)}`;
}

/**
 * 由 collectPage() 的原始数据组装当前题。
 * @param {object} raw collectPage() 的采集结果
 * @param {string[]} [nonQuestionKeywords] 非考题关键词表（来自 profile.filters.nonQuestionKeywords）
 * @returns {{ ok:boolean, reasons:string[], hazards:string[], question?:object, suggestScroll:'zero'|'multi'|false }}
 */
export function buildQuestion(raw, nonQuestionKeywords) {
	const reasons = [];
	// 机器可判的形态风险码，与 reasons 一一对应地平行记录：
	// reasons 给人看，hazards 给"能不能自动作答"的判定用（见 assessCandidateSanity）。
	const hazards = [];
	if (!raw) return { ok: false, reasons: ['无采集数据'], hazards, suggestScroll: false };

	// 选项组：控件 ≥2、全部带字母（过滤掉「标记」这类单个 checkbox）
	const rawOptionGroups = (raw.controlGroups ?? []).filter(
		(g) => g.controls.length >= 2 && g.controls.every((c) => /^[A-H]$/.test(c.letter)),
	);
	// 位置优先：候选顺序沿用 DOM 采集顺序，不额外按坐标重排——
	// 先做语义过滤（剔除非考题候选组），再交给下面"取第一个"的位置优先判定
	const optionGroups = filterNonQuestionGroups(rawOptionGroups, nonQuestionKeywords);
	const visibleGroups = optionGroups.filter((g) => g.controls.some((c) => c.visible));
	/** @type {'zero'|'multi'|false} */
	let suggestScroll = false;
	if (visibleGroups.length === 0) {
		reasons.push('没有可见的选项控件组');
		hazards.push('no_visible_group');
		suggestScroll = 'zero';
	}
	if (visibleGroups.length > 1) {
		reasons.push(`可见选项控件组有 ${visibleGroups.length} 个，无法确定当前题`);
		suggestScroll = 'multi';
		// 各候选组项数不一致时，"取第一个"几乎必然取错：同页混着的另一个字段
		// （如"所属部门"3 项）会排在真题（4 项）前面，被当成当前题。
		// 这是多候选降级里唯一能在 DOM 层与答案无关地判出的错配证据。
		const arities = new Set(visibleGroups.map((g) => g.controls.length));
		if (arities.size > 1) {
			reasons.push(`候选组项数不一致（${[...arities].sort((a, b) => a - b).join('/')} 项）`);
			hazards.push('multi_candidate_arity_mismatch');
		}
	}

	const tg = (raw.textGroups ?? []).filter((g) => g.visible);
	// 正文组优先取与控件数量一致的
	const ctrl = visibleGroups[0];
	const textGroup = (ctrl && tg.find((g) => g.items.length === ctrl.controls.length)) || tg[0];

	let options = [];
	if (textGroup) {
		options = textGroup.items.map((it) => {
			const h = splitHead(it.text);
			return h ? { letter: h.letter, text: h.body, rect: it.rect } : null;
		}).filter(Boolean);
	} else if (ctrl && ctrl.controls.every((c) => c.label.replace(/^[A-H]\s*[.．、，,:：]?\s*/, '').length > 1)) {
		// 控件自带正文（label 里就是完整选项）
		options = ctrl.controls.map((c) => ({ letter: c.letter, text: c.label.replace(/^[A-H]\s*[.．、，,:：]?\s*/, '').trim(), rect: c.rect }));
	}
	if (options.length < 2) {
		reasons.push('选项正文不足 2 个');
		hazards.push('option_text_missing');
	}
	if (!lettersContiguous(options.map((o) => o.letter))) {
		reasons.push('选项字母不连续');
		hazards.push('letter_gap');
	}

	// 配对：每个选项必须有同字母的可点击控件
	if (ctrl) {
		const byLetter = new Map(ctrl.controls.map((c) => [c.letter, c]));
		for (const o of options) {
			const control = byLetter.get(o.letter);
			if (!control) {
				reasons.push(`选项 ${o.letter} 没有对应控件`);
				hazards.push('option_without_control');
			} else {
				o.click = control.rect;
				// 真实 DOM 选中态（el.checked / aria-checked），供 Runner 验证阶段
				// 复用——比"点击坐标颜色采样"可靠得多：原生 radio/checkbox 选中后
				// 常常只是控件内部出现一个小圆点/勾号，大面积背景色完全不变，
				// 颜色采样（_detectChecked）在这种页面上必然失败。
				o.checked = !!control.checked;
				if (control.covered) {
					reasons.push(`选项 ${o.letter} 的控件被遮挡`);
					hazards.push('option_covered');
				}
			}
		}
		if (ctrl.controls.length !== options.length) {
			reasons.push(`控件 ${ctrl.controls.length} 个，正文 ${options.length} 个`);
			hazards.push('arity_mismatch');
		}
	}

	// 题型：控件类型为主，文案为辅
	let qtype = '';
	if (ctrl) qtype = ctrl.type.includes('checkbox') ? 'multi' : 'single';
	if (qtype === 'single' && options.length === 2 && options.every((o) => /^(对|错|正确|错误|是|否|√|×)$/.test(o.text))) qtype = 'judge';
	// 题型文案只取「题目正文上方、离它最近」的一条；含换行的是导航分组（标题 + 题号格子），排除
	const topY = textGroup?.rect?.y ?? Infinity;
	const hintTypes = (raw.headings ?? [])
		.filter((h) => !/\n/.test(h.text) && (h.y ?? -Infinity) <= topY)
		// 分段说明（"二、多项选择题。每题…"）比导航里的短标题更可信：先按长度分档，再按距离
		.sort((a, b) => (b.text.length > 8) - (a.text.length > 8) || (b.y ?? 0) - (a.y ?? 0))
		.map((h) => normalizeQType(h.text))
		.filter(Boolean);
	const hint = hintTypes.find((t) => t === qtype) ?? '';
	if (!qtype && hintTypes.length) qtype = hintTypes[0];

	const stem = (textGroup?.stem ?? '').trim();
	if (stem.length < 4) {
		reasons.push('题干为空或过短');
		hazards.push('stem_too_short');
	}

	const progress = (raw.progressTexts ?? []).map(parseProgress).find(Boolean) ?? null;

	const question = {
		source: 'dom-struct',
		stem,
		// sx/sy 与 OCR 解析器同义：点击点的屏幕物理像素坐标
		opts: options.map((o) => ({ letter: o.letter, text: o.text, click: o.click ?? null, checked: !!o.checked, ...toScreenPoint(o.click, raw) })),
		qtype,
		qtypeHintAgrees: !!hint,
		// 与 OCR 解析器同形：[当前, 总数]。页面没写总数时用题号导航的最大值；都没有则为 null
		prog: progress && (progress.total || raw.navMax) ? [progress.index, progress.total || raw.navMax] : null,
		questionKey: ctrl?.name || null,
		dpr: raw.dpr ?? 1,
		// 视口 CSS 像素矩形，供 zonesFromStruct 按网页结构生成区域
		layout: {
			stem: textGroup?.stemRect ?? null,
			options: unionRect(options.flatMap((o) => [o.rect, o.click])),
		},
	};
	return { ok: reasons.length === 0, reasons, hazards, question, suggestScroll };
}

/**
 * 会让"自动作答"失去依据的形态风险码 → 人话说明。
 *
 * 这些码都来自 buildQuestion() 在组装候选时算出的既成事实：选项正文够不够、
 * 字母连不连续、每个选项有没有可点控件、控件数与正文数是否一致、控件是否被
 * 遮挡、题干是否为空。任何一条成立，"这道题问的是什么、能点哪里"就没有确定
 * 答案，此时把候选交给模型只会得到一个看起来合理的越界答案。
 */
const HAZARD_TEXT = {
	no_visible_group: '没有可见的选项控件组',
	multi_candidate_arity_mismatch: '候选组项数不一致',
	option_text_missing: '选项正文不足 2 个',
	letter_gap: '选项字母不连续',
	option_without_control: '选项没有对应控件',
	arity_mismatch: '控件数与正文数不一致',
	option_covered: '选项控件被遮挡',
	stem_too_short: '题干为空或过短',
};

/**
 * 候选健全性检查：判断 buildQuestion() 的结果能不能直接交给作答链路。
 *
 * 纯函数，只读入参、不碰 DOM，供 Runner 在"多候选降级"前调用。
 * 判据全部复用 buildQuestion() 已算出的 hazards；调用方没有提供 hazards 时
 * （如宿主自定义的 structReader）按同一批评据从组装结果反查一遍，避免因为
 * 字段缺失就把可疑候选当正常题放行。
 *
 * @param {{ok?:boolean, reasons?:string[], hazards?:string[], question?:object, suggestScroll?:string|false}} parsed
 * @returns {{suspect:boolean, codes:string[], reason:string}}
 */
export function assessCandidateSanity(parsed) {
	const codes = [];
	const push = (c) => {
		if (HAZARD_TEXT[c] && !codes.includes(c)) codes.push(c);
	};
	if (Array.isArray(parsed?.hazards)) {
		for (const h of parsed.hazards) push(h);
	} else {
		// 兜底：没有 hazards 字段时按组装结果反查同样的判据
		const q = parsed?.question;
		const opts = Array.isArray(q?.opts) ? q.opts : [];
		if (!q) return { suspect: true, codes: ['no_visible_group'], reason: HAZARD_TEXT.no_visible_group };
		if (opts.length < 2) push('option_text_missing');
		if (!lettersContiguous(opts.map((o) => o.letter))) push('letter_gap');
		if (opts.some((o) => !o?.click)) push('option_without_control');
		if (String(q.stem ?? '').trim().length < 4) push('stem_too_short');
	}
	return {
		suspect: codes.length > 0,
		codes,
		reason: codes.map((c) => HAZARD_TEXT[c]).join('；'),
	};
}

/**
 * 中文数字（一~九百九十九）转整数。
 *
 * 按位权组合，不查表：中文数字是「数字 + 位权」的累加式记法，
 * 「二十三」= 2×10 + 3、「一百二十三」= 1×100 + 2×10 + 3。
 * 穷举表只能覆盖列出的那几十个写法，一旦出现「九十九」「四百零五」就漏。
 *
 * 位权前缺数字时按 1 计：「十」= 10、「十一」= 11（口语里不说「一十」）。
 *
 * 位权必须严格递减、数字不能连写两个（中间可夹一个「零」）：
 * 「十十」「二十三十」「一一」「百百」这类畸形输入不是合法写法，
 * 按位权累加会算出 20/50/1/200 这种看起来合理的题号，进而让 seqNo 与
 * expectedNo 整体错位、把后面所有题误标成"序号不符"。这类连错比不识别更糟，
 * 所以畸形输入一律返回 null（当作没有题号，该题不做序号校验）。
 *
 * @param {string} s 仅由中文数字与位权字组成
 * @returns {number|null} 1~999 的整数；含非数字字符、畸形组合、越界或为 0 时返回 null
 */
function chineseNumeralToInt(s) {
	const DIGIT = { 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
	const UNIT = { 十: 10, 百: 100 };
	let total = 0;
	let pending = 0;
	// 上一个"位权"的阶；位权必须严格递减（百 → 十），重复或回升都是畸形
	let lastUnit = Infinity;
	// 是否有一个待消费的数字；数字连写（「一一」）说明写法非法
	let hasPending = false;
	// 是否已经出现过任何有效字符（用于拒绝「零一」这种以占位符开头的写法）
	let hasAny = false;
	for (const ch of s) {
		if (ch in DIGIT) {
			// 「零」在中文数字里是占位符（一百零五），本身不改变数值。
			// 但它不能出现在开头（「零一」不是「一」的合法写法），也不能连写。
			if (DIGIT[ch] === 0) {
				if (!hasAny) return null;
				hasPending = false;
				hasAny = true;
				continue;
			}
			if (hasPending) return null;
			pending = DIGIT[ch];
			hasPending = true;
			hasAny = true;
			continue;
		}
		if (ch in UNIT) {
			if (UNIT[ch] >= lastUnit) return null;
			// 「十」单独出现时省略了前面的「一」，按 1 计
			total += (hasPending ? pending : 1) * UNIT[ch];
			lastUnit = UNIT[ch];
			hasPending = false;
			hasAny = true;
			continue;
		}
		return null;
	}
	const n = total + (hasPending ? pending : 0);
	// 0 不是合法题号；>999 超出三位阿拉伯数字的识别范围，两者都当作"没认出"
	if (n < 1 || n > 999) return null;
	return n;
}

/**
 * 题干开头的题号 → 阿拉伯数字。
 *
 * 网页题干普遍以题号开头，序号是页面自带的权威标识：第 N 题拿到的题干若以
 * N±1 开头，说明正文组配错了题。识别不出题号时该题不做序号校验，
 * 所以这里每一处放宽都必须同时确认不会把题干正文里的数字当题号。
 *
 * 支持的写法（均要求紧贴行首，允许前导空白）：
 *   1、  1.  1．  1）  1)          —— 阿拉伯数字 + 顿号/点/右括号
 *   (1)  （1）  第1题              —— 包裹式
 *   【1】 [1]                      —— 方括号（全角/半角）
 *   一、  二十三、  一百、          —— 中文数字 + 顿号
 *
 * 刻意不支持「1 题干」「1:题干」：这两种写法与正文里的数字（年份 "2020 年"、
 * 配比 "1:2"）无法可靠区分，放宽会把它们当成题号，进而让 seqNo 与 expectedNo
 * 错位、整页误标，代价高于漏识别少数页面。
 *
 * @param {string} stem 已清洗的题干文本
 * @returns {number|null} 题号；无编号或无法可靠判定时返回 null
 */
export function parseStemOrdinal(stem) {
	const s = String(stem ?? '');
	// 阿拉伯数字：三种包裹式 + 三种后缀式，与原实现逐字等价
	const arabic = /^\s*(?:第\s*(\d{1,3})\s*题|[（(]\s*(\d{1,3})\s*[)）]|[【\[]\s*(\d{1,3})\s*[】\]]|(\d{1,3})\s*[、.．)）])/.exec(
		s,
	);
	if (arabic) {
		const n = Number(arabic[1] ?? arabic[2] ?? arabic[3] ?? arabic[4]);
		return Number.isFinite(n) ? n : null;
	}
	// 中文数字：必须紧跟顿号。这是防误识别的关键 ——
	// 「一般来说」「一致认为」这类正文里的中文数字后面没有顿号，不算题号。
	// 长度放到 6：「九百九十九」「一百二十三」这类合法写法占 5 个字，
	// 收窄会在最长的合法写法上漏识别。
	const cn = /^\s*([零一二三四五六七八九十百]{1,6})\s*[、]/.exec(s);
	if (cn) return chineseNumeralToInt(cn[1]);
	return null;
}

/**
 * 单页多题：把一次采集结果里**所有**候选题目组装出来。
 *
 * 与 buildQuestion 的区别：那个只认"当前这一题"（多候选时还要报 multi 不自洽），
 * 而整页多题的页面本来就有几十个候选组，逐个组装才是正确语义。
 *
 * 每道题各自独立校验：某题缺题干/选项不连续只跳过该题，不影响其他题——
 * 一页 100 题里坏 1 题就把整页判失败，代价太大。
 *
 * @param {object} raw collectPage() 的采集结果
 * @param {string[]} [nonQuestionKeywords] 非考题关键词表
 * @returns {{questions: object[], skipped: number, total: number, missingTextGroup: number, uncheckedOrdinal: number}}
 */
export function buildQuestions(raw, nonQuestionKeywords) {
	if (!raw) return { questions: [], skipped: 0, total: 0 };

	const groups = (raw.controlGroups ?? []).filter(
		(g) => (g.controls ?? []).length >= 2 && g.controls.every((c) => /^[A-H]$/.test(c.letter)),
	);
	const kept = filterNonQuestionGroups(groups, nonQuestionKeywords);
	const textGroups = (raw.textGroups ?? []).filter((g) => g.visible);
	// 正文组匹配窗口按本次采集数据实测的题距推导：固定 1600/-200 在题距小的
	// 页面上会跨越大半屏，把别的题正文组配给本题。
	const win = textGroupWindow(estimateQuestionPitch(kept));

	const questions = [];
	let skipped = 0;
	// 已被占用的正文组：正文组与题目是一对一关系，一题只能取一个。
	// 用集合拦住复用，宁可某题拿不到正文也不能串题。
	const usedTextGroups = new Set();
	// 已被占用的题干文本：正文组对象不同但 stem 可能相同（findStem 串到上一题），
	// 只按对象去重拦不住这种情况。
	const usedStems = new Set();
	// 没拿到自己正文组的题数。这类题会回退到控件自带文本或跳过，
	// 数量偏大说明页面正文结构没被正确识别，值得告警。
	let missingTextGroup = 0;
	// 编号偏移：页面自有编号与"候选组位置"不一致时（缺题、或多出非题目区块），
	// 记下这个偏移并沿用到后续题，避免逐题判错造成级联跳过。
	// 已计入序号的候选组数：只统计"真正会进入队列的组"（有可见控件、选项可配对）。
	// 不能用 kept 的全量下标——kept 里还混着被关键词过滤剩下来的非考题组
	// （如"所属部门"），它们占用了位置却不会成为题目，会让后面所有题误判序号不符。
	let seqNo = 0;
	// 题干读不到题号的题数。序号校验是"题干配错题"的唯一防线，识别不出题号
	// 就等于这道题没有校验 —— 保持既有行为（不校验、不标记），但要让它可观测：
	// 数量偏大说明页面用的是未支持的编号写法，防线整体失效。
	let uncheckedOrdinal = 0;
	for (let ctrlPos = 0; ctrlPos < kept.length; ctrlPos += 1) {
		const ctrl = kept[ctrlPos];
		// 期望的题干序号 = 本题在"有效题目"里的序号（1-based）。
		// 不用 questions.length + 1：那个计数器会随"跳过"而停止增长，
		// 一道题出错就让后面所有题的期望序号偏移，造成级联跳过。
		const expectedNo = seqNo + 1;
		// 只保留可见的组：不可见 = 不在视口内或已折叠，点击也点不到
		if (!ctrl.controls.some((c) => c.visible)) {
			skipped += 1;
			continue;
		}
		// 正文组：按**垂直位置就近**匹配，而不是"项数相同就取第一个"。
		//
		// 整页多题时同一页有几十个选项数相同的题，只按项数匹配会让所有题
		// 都命中第一个 textGroup —— 题干全部雷同，模型自然全给同一个答案。
		// 判据：正文组的顶边与该组第一个控件的顶边最接近，且纵向距离落在
		// 按本页实测题距推导的窗口内（避免跨题误配，见 textGroupWindow）。
		const textGroup = pickTextGroup(textGroups, ctrl, usedTextGroups, usedStems, win);
		if (textGroup) {
			usedTextGroups.add(textGroup);
			const st = cleanStem(textGroup.stem ?? '');
			if (st) usedStems.add(st);
		} else {
			missingTextGroup += 1;
		}

		let options = [];
		if (textGroup) {
			options = (textGroup.items ?? [])
				.map((it) => {
					const h = splitHead(it.text);
					return h ? { letter: h.letter, text: h.body, rect: it.rect } : null;
				})
				.filter(Boolean);
		}
		// 正文取不到时用控件自带文本（自定义控件把字母和正文都放在容器上）
		if (options.length < 2 && ctrl.controls.every((c) => bodyLength(c.label) > 1)) {
			options = ctrl.controls.map((c) => ({
				letter: c.letter,
				text: String(c.label ?? '').replace(RE_OPTION_HEAD, '').trim(),
				rect: c.rect,
			}));
		}
		if (options.length < 2) {
			skipped += 1;
			continue;
		}
		if (!lettersContiguous(options.map((o) => o.letter))) {
			skipped += 1;
			continue;
		}

		// 配对：每个选项挂上同字母控件的点击坐标与真实选中态
		const byLetter = new Map(ctrl.controls.map((c) => [c.letter, c]));
		let paired = true;
		for (const o of options) {
			const c = byLetter.get(o.letter);
			if (!c || !c.rect) {
				paired = false;
				break;
			}
			o.click = c.rect;
			o.checked = !!c.checked;
		}
		if (!paired) {
			skipped += 1;
			continue;
		}

		const stem = cleanStem(textGroup?.stem ?? ctrl.groupLabel ?? '');
		if (stem.length < 4) {
			skipped += 1;
			continue;
		}
		// 题干序号必须与本题序号吻合。网页题干普遍以题号开头，这个序号是页面
		// 自带的权威标识：若第 N 题拿到的是"N-1、"或"N+1、"开头的题干，
		// 说明正文组配错了题（位置匹配越界），必须判为识别失败而不是带着错题干作答。
		//
		// 题干序号自检：序号与本题位置不符 → 标记待确认，不自动作答。
		//
		// 为什么只标记不跳过：跳过会让队列与页面位置错位（后续题全部前移一格），
		// 而"自动修正偏移"会把真实的错配当成缺题放行、导致答错题。
		//
		// 为什么不引入「整体偏移校准」（页面真缺题时按缺口数整体抬升期望序号）：
		// 校准的前提是"缺口"与"错配"可区分，但两者在数据上完全同形 ——
		// 都表现为「第 N 题读到的题干以 N-1 开头」。一旦允许自动修正，真实的错配
		// 会被当成缺题放行，静默产出错误答案；而两种错误的代价并不对等：
		// 误标待确认是**可见的**（悬浮窗/面板有待确认区块，可人工复核），
		// 静默答错是**不可见的**（用户只看到"程序答了"，无从发现答错）。
		// 所以在无法区分时选择宁可误标，不猜。
		//
		// 序号缺失（无编号问卷）时无法校验，视为正常；这类题会计入
		// uncheckedOrdinal，让"校验没有生效"这件事在统计上可见，而不是完全静默。
		const stemOrdinal = parseStemOrdinal(stem);
		let needsReview = false;
		let reviewReason = '';
		if (stemOrdinal !== null) {
			if (stemOrdinal !== expectedNo) {
				needsReview = true;
				reviewReason = `题干序号${stemOrdinal}与位置${expectedNo}不符`;
			}
		} else {
			uncheckedOrdinal += 1;
		}

		const qtype = ctrl.type.includes('checkbox')
			? 'multi'
			: options.length === 2 && options.every((o) => /^(对|错|正确|错误|是|否|√|×)$/.test(o.text))
				? 'judge'
				: 'single';

		questions.push({
			source: 'dom-struct',
			stem,
			opts: options.map((o) => ({
				letter: o.letter,
				text: o.text,
				click: o.click ?? null,
				checked: !!o.checked,
				// 视口坐标（相对当前滚动位置）与文档坐标（加上 scrollY）都带上：
				// 单页多题先按文档坐标算要滚多远，滚完再按新视口坐标点击。
				viewportY: o.click ? Math.round(o.click.y) : null,
				docY: o.click ? Math.round(o.click.y + (Number(raw?.scrollY) || 0)) : null,
				...toScreenPoint(o.click, raw),
			})),
			qtype,
			qtypeHintAgrees: false,
			prog: null,
			questionKey: questionKeyOf(ctrl, stem),
			// 题干序号与位置不符：这题不能自动作答，留待人工确认。
			// 题目仍进入队列（保持与页面位置一一对应），只是带上这个标记。
			needsReview,
			reviewReason,
			dpr: raw.dpr ?? 1,
		});
		// 只有带编号的题干才算"占用了一个题目序号"。
		// 无编号的组（姓名、部门这类字段）虽然也进了队列，但不该让后面题目的
		// 期望序号整体偏移，否则会连锁误标。
		if (stemOrdinal !== null) seqNo += 1;
	}

	return { questions, skipped, total: groups.length, missingTextGroup, uncheckedOrdinal };
}

/** 多个 {x,y,w,h} 的外接矩形；没有有效矩形时返回 null。 */
export function unionRect(rects) {
	const rs = (rects ?? []).filter((r) => r && [r.x, r.y, r.w, r.h].every(Number.isFinite) && r.w > 0 && r.h > 0);
	if (!rs.length) return null;
	const x0 = Math.min(...rs.map((r) => r.x));
	const y0 = Math.min(...rs.map((r) => r.y));
	const x1 = Math.max(...rs.map((r) => r.x + r.w));
	const y1 = Math.max(...rs.map((r) => r.y + r.h));
	return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** 视口 CSS 像素矩形 → 屏幕物理像素矩形（与 toScreenPoint 同一换算）。 */
export function toScreenRect(rect, raw, pad = 0) {
	if (!rect || !raw?.origin) return null;
	const dpr = raw.dpr || 1;
	const ox = saneOrigin(raw.origin.x);
	const oy = saneOrigin(raw.origin.y);
	return {
		x: Math.round((ox + rect.x - pad) * dpr),
		y: Math.round((oy + rect.y - pad) * dpr),
		w: Math.round((rect.w + 2 * pad) * dpr),
		h: Math.round((rect.h + 2 * pad) * dpr),
	};
}

/**
 * 用结构化读题结果生成区域（屏幕物理像素）：题干 / 选项 / 下一题。
 * 只在读题自洽（parsed.ok）时使用；返回 [] 表示应回退 OCR 版面识别。
 */
export function zonesFromStruct(parsed) {
	if (!parsed?.ok) return [];
	// 自洽性复核：ok=true 但正文组选错时（如横排干扰组），矩形会偏——宁可回退 OCR
	if ((parsed.hazards ?? []).length) return [];
	if ((parsed.question?.opts ?? []).length < 2) return [];
	const raw = parsed.raw;
	// 浏览器最小化/隐藏时 screenX/Y 是哨兵值（如 -21333），saneOrigin 会把它当 0，
	// 算出的屏幕坐标是错的——宁可回退，也不能把错框存进配置
	const ox = Number(raw?.origin?.x), oy = Number(raw?.origin?.y);
	if (!Number.isFinite(ox) || !Number.isFinite(oy) || saneOrigin(ox) !== ox || saneOrigin(oy) !== oy) return [];
	const lay = parsed.question?.layout ?? {};
	if (lay.stem && lay.options && lay.stem.y + lay.stem.h > lay.options.y + 1) return [];
	const zones = [];
	const push = (role, r, conf, pad) => {
		const s = toScreenRect(r, raw, pad);
		if (s && s.w > 0 && s.h > 0) zones.push({ role, ...s, conf, source: 'auto', via: 'dom' });
	};
	push('options', lay.options, 0.95, 6);
	if (!zones.length) return [];
	push('question', lay.stem, 0.9, 4);
	const next = (raw?.nextButtonCandidates ?? [])[0];
	if (next?.rect) push('next', next.rect, 0.85, 2);
	return zones;
}
