// 练习辅助的读题来源：框一次容器，之后按站点自动命中。
//
// collectPage() 采的是整页，这里不改它，只在 Node 侧按容器矩形过滤后再交给 buildQuestions()。
// 坐标口径：collectPage 与 locateContainer 都给顶层视口坐标，比较前统一加 scrollY 换成文档坐标，
// 否则容器高于视口（一页多题滚动）时会把视口外的题误判为容器外。

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export const SOURCES_VERSION = 1;

/** 矩形中心是否落在容器内（文档坐标）。用中心而非完全包含：选项卡片常有几像素溢出容器边框。 */
function centerInside(r, box, scrollY) {
	if (!r || !box) return false;
	const cx = r.x + r.w / 2;
	const cy = r.y + scrollY + r.h / 2;
	return cx >= box.x && cx <= box.x + box.w && cy >= box.y && cy <= box.y + box.h;
}

/**
 * 只保留容器内的控件组与正文组。
 * @param {object} raw collectPage() 的返回
 * @param {{x,y,w,h}} containerRect 容器的**视口**坐标（与 raw 同一次采集）
 * @returns {object} 结构同 raw，可直接交给 buildQuestions
 */
export function filterByContainer(raw, containerRect) {
	if (!raw || !containerRect) return raw;
	const sy = Number(raw.scrollY) || 0;
	const box = { x: containerRect.x, y: containerRect.y + sy, w: containerRect.w, h: containerRect.h };
	// 控件组：可见控件里多数落在容器内才算本容器的题（个别控件 rect 为 null 不否决整组）
	const controlGroups = (raw.controlGroups ?? []).filter((g) => {
		const rs = (g.controls ?? []).map((c) => c.rect).filter(Boolean);
		if (rs.length === 0) return false;
		return rs.filter((r) => centerInside(r, box, sy)).length * 2 > rs.length;
	});
	const textGroups = (raw.textGroups ?? []).filter((g) => centerInside(g.rect, box, sy));
	const nextButtonCandidates = (raw.nextButtonCandidates ?? []).filter((c) => centerInside(c.rect, box, sy));
	return { ...raw, controlGroups, textGroups, nextButtonCandidates, container: containerRect };
}

/** 看起来是构建工具生成的哈希 class（css-1a2b3c、sc-AbCdE、_abc123xyz），每次发版都会变，不能入选择器。 */
export function isUnstableClass(c) {
	const s = String(c ?? '');
	if (!s) return true;
	if (/^(css|sc|jsx|emotion|svelte)-/i.test(s)) return true;
	if (/^_?[a-z0-9]{5,}$/i.test(s) && /\d/.test(s) && /[a-z]/i.test(s)) return true;
	if (/__[a-z0-9]{5,}$/i.test(s)) return true;
	return false;
}

const cssIdent = (s) => String(s).replace(/([^a-zA-Z0-9_-])/g, '\\$1');

/**
 * 由祖先链描述生成选择器候选，由稳到弱。
 * @param {{tag:string,id?:string,classes?:string[]}[]} chain 从容器自身到根，[0] 为容器
 */
export function buildSelectors(chain) {
	const out = [];
	const self = chain?.[0];
	if (!self) return out;
	const tag = String(self.tag || 'div').toLowerCase();
	if (self.id && !isUnstableClass(self.id)) out.push('#' + cssIdent(self.id));
	const cls = (self.classes ?? []).filter((c) => !isUnstableClass(c)).slice(0, 3);
	if (cls.length) out.push(tag + cls.map((c) => '.' + cssIdent(c)).join(''));
	// 自身无稳定标识时，借最近一个带稳定 id 的祖先做前缀
	const anc = chain.slice(1).find((a) => a.id && !isUnstableClass(a.id));
	if (anc) out.push('#' + cssIdent(anc.id) + ' ' + (cls.length ? tag + cls.map((c) => '.' + cssIdent(c)).join('') : tag));
	return [...new Set(out)];
}

/** fingerprint 是否与当前节点相符：选择器命中了别的节点时用它识破，宁可报 CONTAINER_LOST 也不静默读错。 */
export function fingerprintMatches(fp, cur) {
	if (!fp || !cur) return !fp;
	if (fp.tag && cur.tag && fp.tag !== cur.tag) return false;
	const want = (fp.classes ?? []).filter((c) => !isUnstableClass(c));
	const have = new Set(cur.classes ?? []);
	if (want.length && !want.some((c) => have.has(c))) return false;
	return true;
}

/**
 * 在页面内执行：按选择器候选找容器，或按视口点找包住矩形且含控件的最小祖先。
 * 经 Function#toString 注入，函数体不得引用模块作用域。
 * @param {{selectors?:string[], point?:{x,y}, rect?:{x,y,w,h}}} spec
 */
export function locateContainer(spec) {
	const SEL_CTRL = 'input[type=radio],input[type=checkbox],[role=radio],[role=checkbox]';
	const desc = (el) => ({ tag: el.tagName.toLowerCase(), id: el.id || '', classes: Array.from(el.classList || []) });
	const out = (el, via) => {
		const r = el.getBoundingClientRect();
		const chain = [];
		for (let n = el; n && n.nodeType === 1 && chain.length < 6; n = n.parentElement) chain.push(desc(n));
		return { found: true, via, rect: { x: r.left, y: r.top, w: r.width, h: r.height }, chain, controls: el.querySelectorAll(SEL_CTRL).length, scrollY: window.scrollY || 0 };
	};
	for (const sel of (spec && spec.selectors) || []) {
		let el = null;
		try { el = document.querySelector(sel); } catch (e) { el = null; }
		if (el) return out(el, sel);
	}
	if (spec && spec.auto) {
		// 自动找：按 name（无 name 按父节点）分组，取 ≥2 个可见控件的组，求它们的最近公共祖先
		const seen = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
		// 键用 name 字符串，或祖父节点对象本身（Map 支持对象键），避免每个控件都遍历整页
		const groups = new Map();
		for (const el of Array.from(document.querySelectorAll(SEL_CTRL))) {
			const nm = el.name || el.getAttribute('name') || '';
			const k = nm ? 'n:' + nm : ((el.parentElement && el.parentElement.parentElement) || el.parentElement || el);
			if (!groups.has(k)) groups.set(k, []);
			groups.get(k).push(el);
		}
		const picked = [];
		for (const list of groups.values()) {
			const vis = list.filter((e) => seen(e) || (e.parentElement && seen(e.parentElement)));
			if (vis.length >= 2) picked.push(vis[0]);
		}
		if (picked.length === 0) return { found: false };
		let anc = picked[0].parentElement;
		for (; anc && anc !== document.body; anc = anc.parentElement) {
			if (picked.every((e) => anc.contains(e))) break;
		}
		if (!anc) anc = document.body;
		// 只有一组时公共祖先可能就是选项列表本身：再往上一层，把题干包进来
		if (picked.length === 1 && anc.parentElement && anc !== document.body) anc = anc.parentElement;
		return out(anc, 'auto');
	}
	if (spec && spec.point) {
		const want = spec.rect;
		let el = document.elementFromPoint(spec.point.x, spec.point.y);
		for (; el && el !== document.documentElement; el = el.parentElement) {
			if (!el.querySelector(SEL_CTRL)) continue;
			if (!want) return out(el, 'point');
			const r = el.getBoundingClientRect();
			// 允许 8px 容差：用户框选很少恰好贴边
			if (r.left <= want.x + 8 && r.top <= want.y + 8 && r.right >= want.x + want.w - 8 && r.bottom >= want.y + want.h - 8) return out(el, 'point');
		}
	}
	return { found: false };
}

/**
 * 屏幕物理像素框 → 页面视口坐标（toScreenPoint 的逆运算：视口 = 屏幕 / dpr − origin）。
 * origin 必须先 saneOrigin 净化：浏览器最小化时 screenX/Y 是 -21333 这类哨兵值。
 * 注意：框选底图是 all_screens 截图，副屏位于主屏左/上方时图内 0 点不等于屏幕 0 点，
 * 多屏场景需真机确认偏移。
 * @param {{x,y,w,h}} box 屏幕物理像素
 * @param {{dpr?:number, origin?:{x,y}}} metrics 来自 collectPage 的 dpr/origin
 * @param {(v:any)=>number} sane saneOrigin
 */
export function screenBoxToViewport(box, metrics, sane) {
	if (!box) return null;
	const dpr = Number(metrics?.dpr) || 1;
	const ox = sane(metrics?.origin?.x);
	const oy = sane(metrics?.origin?.y);
	const x = box.x / dpr - ox;
	const y = box.y / dpr - oy;
	const w = box.w / dpr;
	const h = box.h / dpr;
	return { x, y, w, h, point: { x: x + w / 2, y: y + h / 2 } };
}

/**
 * 判定页面是一页一题（paged）还是一页多题滚动（scroll）。
 * @param {{viewportHeight?:number, scrollHeight?:number, nextButtonCandidates?:any[], progressTexts?:string[]}} raw
 * @param {number} questionCount 容器内读到的题数
 */
export function detectLayout(raw, questionCount) {
	const vh = Number(raw?.viewportHeight) || 0;
	const sh = Number(raw?.scrollHeight) || 0;
	const n = Number(questionCount) || 0;
	if (n > 1 && vh > 0 && sh > vh * 1.3) return 'scroll';
	const hasNext = (raw?.nextButtonCandidates ?? []).length > 0;
	const hasProgress = (raw?.progressTexts ?? []).some((s) => /第\s*\d+\s*题|\d+\s*\/\s*\d+/.test(String(s)));
	if (n <= 1 && (hasNext || hasProgress)) return 'paged';
	return n > 1 ? 'scroll' : 'paged';
}

/** 模板超过这么久没重新确认，读题时给软提示（不拦截）。 */
export const TEMPLATE_MAX_AGE_MS = 90 * 24 * 3600 * 1000;

const sigOf = (q) => String(q?.qtype || 'unknown') + ':' + ((q?.options ?? q?.opts ?? []).length);

/** 题目结构签名：出现过的「题型:选项数」组合（去重排序，不含题数，paged/scroll 通用）。 */
export function templateSignature(questions) {
	const list = questions ?? [];
	return {
		signature: [...new Set(list.map(sigOf))].sort(),
		optionCount: list[0] ? (list[0].options ?? list[0].opts ?? []).length : 0,
	};
}

/**
 * 用模板校验本次读到的题。
 * @returns {{ok:boolean, stale:null|'partial'|'old', code?:string, message?:string, backfill?:object}}
 */
export function checkTemplate(template, questions, now = Date.now()) {
	const list = questions ?? [];
	if (list.length === 0) return { ok: false, stale: null, code: 'TEMPLATE_STALE', message: '答题区域里没有读出题目，页面可能改版了，请重新框选' };
	const old = template?.confirmedAt && now - template.confirmedAt > TEMPLATE_MAX_AGE_MS ? 'old' : null;
	const sig = template?.signature;
	if (!Array.isArray(sig) || sig.length === 0) return { ok: true, stale: old, backfill: templateSignature(list) };
	const want = new Set(sig);
	const hit = list.filter((q) => want.has(sigOf(q))).length;
	if (hit === 0) return { ok: false, stale: null, code: 'TEMPLATE_STALE', message: '题目结构和保存的模板对不上（题型或选项数变了），请重新框选并确认第一题' };
	return { ok: true, stale: hit < list.length ? 'partial' : old };
}

/** URL → { origin, pathPattern }：路径取第一段作前缀，同一考试站换题号/试卷 id 仍命中。 */
export function urlKey(url) {
	try {
		const u = new URL(String(url));
		const seg = u.pathname.split('/').filter(Boolean)[0];
		return { origin: u.origin, pathPattern: seg ? '/' + seg + '/*' : '/*' };
	} catch {
		return null;
	}
}

export function pathMatches(pattern, pathname) {
	const p = String(pattern || '/*');
	if (p === '/*') return true;
	const prefix = p.endsWith('/*') ? p.slice(0, -1) : p;
	return String(pathname || '/').startsWith(prefix) || String(pathname || '') + '/' === prefix;
}

/** 读题来源存储。文件损坏按空库处理：来源丢了可以重新框，不能让读题链路起不来。 */
export class TutorSourceStore {
	constructor(path = '') {
		this.path = path;
		this.items = [];
		if (path) {
			try {
				const raw = JSON.parse(readFileSync(path, 'utf8'));
				if (raw?.version === SOURCES_VERSION && Array.isArray(raw.sources)) this.items = raw.sources;
			} catch { /* 无文件或损坏：空库 */ }
		}
	}

	save() {
		if (!this.path) return;
		mkdirSync(dirname(this.path), { recursive: true });
		writeFileSync(this.path, JSON.stringify({ version: SOURCES_VERSION, sources: this.items }, null, 2), 'utf8');
	}

	list() { return this.items.slice(); }
	get(id) { return this.items.find((s) => s.id === id) ?? null; }

	upsert(src) {
		const now = Date.now();
		const i = src.id ? this.items.findIndex((s) => s.id === src.id) : -1;
		if (i >= 0) this.items[i] = { ...this.items[i], ...src, updatedAt: now };
		else this.items.push({ hits: 0, template: null, layout: null, ...src, id: src.id || randomUUID(), createdAt: now, updatedAt: now });
		this.save();
		return i >= 0 ? this.items[i] : this.items[this.items.length - 1];
	}

	remove(id) {
		const n = this.items.length;
		this.items = this.items.filter((s) => s.id !== id);
		if (this.items.length !== n) this.save();
		return this.items.length !== n;
	}

	/** 按 URL 找 web 来源（含 web-ocr）：origin 相同且路径匹配；多个命中取路径前缀最长的（更具体）。 */
	matchUrl(url) {
		let u;
		try { u = new URL(String(url)); } catch { return null; }
		const hits = this.items.filter((s) => (s.kind === 'web' || s.kind === 'web-ocr') && s.web?.origin === u.origin && pathMatches(s.web?.pathPattern, u.pathname));
		hits.sort((a, b) => String(b.web.pathPattern).length - String(a.web.pathPattern).length);
		return hits[0] ?? null;
	}
}
