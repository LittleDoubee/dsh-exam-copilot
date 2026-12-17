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

/** 读取时：rel + 当前窗口客户区 → 屏幕区域 [x,y,w,h]。 */
export function resolveDesktopRegion(spec, winRect) {
	if (!spec?.rel || !(Number(winRect?.w) > 0) || !(Number(winRect?.h) > 0)) return null;
	const r = fromRelative(spec.rel, winRect);
	return [r.x, r.y, r.w, r.h];
}
