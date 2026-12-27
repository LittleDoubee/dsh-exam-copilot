/**
 * 桌面来源（纯函数，无 IO）：框选框 → 窗口 + 相对比例；读取时 rel + 窗口矩形 → 屏幕区域。
 * 不存绝对坐标：窗口移动 / 缩放后，rel 仍能对上同一块答题区。
 */
import { toRelative, fromRelative } from './zones.js';

const inside = (box, win) => box.x >= win.x - 2 && box.y >= win.y - 2 && box.x + box.w <= win.x + win.w + 2 && box.y + box.h <= win.y + win.h + 2;

/**
 * 在候选窗口里挑「客户区完整包住框」且面积最小的一个（最贴近的窗口）。
 * @param {{x:number,y:number,w:number,h:number}} box 屏幕坐标下的框选框
 * @param {Array<{title:string,rect:{x:number,y:number,w:number,h:number}}>} wins
 * @returns {{title:string,rect:object}|null}
 */
export function pickWindowForBox(box, wins) {
	if (!box || !(box.w > 0) || !(box.h > 0)) return null;
	const fit = (wins ?? []).filter((w) => w?.title && Number(w.rect?.w) > 0 && Number(w.rect?.h) > 0 && inside(box, w.rect));
	fit.sort((a, b) => a.rect.w * a.rect.h - b.rect.w * b.rect.h);
	return fit[0] ?? null;
}

/** 窗口标题里去掉常变的尾巴（文件名后的「 - 已修改」之类），保留稳定的前缀用于下次匹配。 */
export function stableTitle(title) {
	const t = String(title ?? '').trim();
	// 「文档1 - Word」「xx.pdf - Adobe Acrobat」：取最后一段应用名更稳；没有分隔符就用原标题
	const parts = t.split(/\s+[-–—|]\s+/).filter(Boolean);
	return parts.length >= 2 ? parts[parts.length - 1] : t;
}

/** 框 + 窗口 → 草稿里的 desktop 字段。 */
export function makeDesktopSpec(box, win) {
	const rel = toRelative(box, win.rect);
	if (!rel || rel.rw <= 0 || rel.rh <= 0) return null;
	return { windowTitle: stableTitle(win.title), fullTitle: win.title, rel };
}

/**
 * 整窗 spec：不框选，直接把整个窗口客户区当读题范围（rel 为 0,0,1,1）。
 * 读到的内容里可能混有标题栏、侧边栏、按钮，所以读取时要看能不能切出题；切不出让用户改用框选。
 * @param {{title:string,rect:{x:number,y:number,w:number,h:number}}} win
 */
export function makeWindowSpec(win) {
	if (!win?.title || !(Number(win.rect?.w) > 0) || !(Number(win.rect?.h) > 0)) return null;
	return { windowTitle: stableTitle(win.title), fullTitle: win.title, rel: { rx: 0, ry: 0, rw: 1, rh: 1 }, whole: true };
}

/** 在窗口列表里按标题找一个窗口（精确优先，其次包含）；找不到返回 null。 */
export function findWindowByTitle(title, wins) {
	const t = String(title ?? '').trim();
	if (!t) return null;
	const list = Array.isArray(wins) ? wins : [];
	return list.find((w) => w?.title === t) ?? list.find((w) => w?.title && w.title.includes(t)) ?? null;
}

/**
 * 重定位已保存来源的窗口：标题可能漂移（如文件改动后标题多了「*」），
 * 精确匹配失败不等于窗口已关闭——按 fullTitle 精确查，查不到再退一步用
 * stableTitle（稳定前缀）做包含匹配重试一次，避免把「标题变了」误报成「已关闭/最小化」。
 * @returns {{title:string,rect:object}|null}
 */
export function relocateWindow(spec, wins) {
	const list = Array.isArray(wins) ? wins : [];
	const full = String(spec?.fullTitle ?? '').trim();
	if (full) {
		const exact = list.find((w) => w?.title === full);
		if (exact) return exact;
	}
	return findWindowByTitle(spec?.windowTitle, list);
}

/** 读取时：rel + 当前窗口客户区 → 屏幕区域 [x,y,w,h]。 */
export function resolveDesktopRegion(spec, winRect) {
	if (!spec?.rel || !(Number(winRect?.w) > 0) || !(Number(winRect?.h) > 0)) return null;
	const r = fromRelative(spec.rel, winRect);
	return [r.x, r.y, r.w, r.h];
}
