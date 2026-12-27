/**
 * 练习读题来源 tutor.sources.*：框一次答题容器，之后按站点自动命中。只读，不点击页面。
 * 第 1 阶段只支持网页（插件启动的答题浏览器，有 CDP）；desktop / file 见 DESIGN.md §11。
 */
import { randomUUID } from 'node:crypto';
import { findCdpTab, evaluateOnTab } from '../core/dom-reader.js';
import { collectPage, buildQuestions, saneOrigin, toScreenRect } from '../core/web-extract.js';
import { filterByContainer, buildSelectors, fingerprintMatches, locateContainer, screenBoxToViewport, urlKey, templateSignature, checkTemplate, detectLayout } from '../core/tutor-sources.js';
import { splitDesktopRows } from '../core/desktop-split.js';
import { pickWindowForBox, makeDesktopSpec, resolveDesktopRegion, makeWindowSpec, findWindowByTitle, relocateWindow } from '../core/desktop-source.js';
import { parseVisionReply } from '../core/image-read.js';
import { engineFailText } from '../core/engine-hint.js';

/**
 * 取识别引擎。引擎没启动会先尝试拉起；起不来返回 { error: 带原因和下一步的一句话 }，
 * 调用方据此给出明确提示，不抛原始异常、不静默降级。what = 这一步要用引擎做什么。
 */
export async function getEngine(deps, what) {
	try {
		return { client: await deps.engineClient() };
	} catch (e) {
		return { error: engineFailText(e, what) };
	}
}

const inject = (fn, arg) => `(() => { try { return JSON.stringify((${fn.toString()})(${JSON.stringify(arg ?? null)})); } catch (e) { return ''; } })()`;

/**
 * 浏览器访问层。必须用 cdpCandidates(browserLauncher) 取插件启动浏览器的实际调试端口——
 * findCdpTab() 的默认候选只含固定端口，插件启动的浏览器用的是动态端口，会报「没有连上答题浏览器」。
 * deps.tutorCdp 可注入假实现，供测试跑通「框选 → 读题」整条链路。
 */
async function cdpOf(deps) {
	if (deps.tutorCdp) return deps.tutorCdp;
	const { cdpCandidates } = await import('./core.js');
	return {
		find: async () => findCdpTab(await cdpCandidates(deps.browserLauncher)),
		evaluate: (ws, expr) => evaluateOnTab(ws, expr),
	};
}

async function evalJson(cdp, ws, fn, arg) {
	const text = await cdp.evaluate(ws, inject(fn, arg));
	if (!text) return null;
	try { return JSON.parse(text); } catch { return null; }
}

/** 采整页 + 定位容器（同一次滚动位置下连续执行），返回容器内的题。 */
async function readContainer(deps, spec) {
	const cdp = await cdpOf(deps);
	const found = await cdp.find();
	if (!found) return { error: ['NO_BROWSER', '没有连上答题浏览器：请先在练习页用插件打开答题浏览器，再在里面打开题目页（第 1 阶段只支持网页，桌面软件暂不支持框选）'] };
	const ws = found.tab.webSocketDebuggerUrl;
	const raw = await evalJson(cdp, ws, collectPage, []);
	if (!raw) return { error: ['READ_FAILED', '页面采集失败'] };
	const s = typeof spec === 'function' ? spec(raw) : spec;
	const loc = await evalJson(cdp, ws, locateContainer, s);
	if (!loc?.found) return { error: ['CONTAINER_LOST', '在页面里找不到答题区域，请重新框选'], raw };
	const out = buildQuestions(filterByContainer(raw, loc.rect), []);
	return { raw, loc, url: raw.url || found.tab.url || '', questions: out.questions ?? [], skipped: out.skipped ?? 0 };
}

const toQuestion = (q) => ({ qtype: q.qtype ?? '', stem: q.stem ?? '', options: (q.options ?? q.opts ?? []).map((o) => ({ letter: o.letter, text: o.text })) });

/** 列出可见窗口及其客户区矩形（window/list 只给标题，矩形要逐个问 window/rect）。 */
async function listWindowRects(client) {
	const res = await client.listWindows();
	const out = [];
	for (const w of res?.windows ?? []) {
		try {
			const r = await client.windowRect(w.title);
			if (r?.ok && r.rect) out.push({ title: w.title, rect: r.rect });
		} catch { /* 单个窗口取不到矩形就跳过 */ }
	}
	return out;
}

/**
 * 读桌面区域：截图 → OCR → 多题切分；OCR 切不出题时退回视觉模型（需模型与附件服务）。
 * region = [x,y,w,h] 屏幕坐标。返回 { questions, via } 或 { reason }。
 *
 * hideWindows:true 传给引擎——DSH 面板本身可能正盖在目标窗口上方（用户开着 DSH 侧栏点
 * 「选择窗口」/「读当前窗口」时很常见），截图前让引擎先把 DSH 自己的窗口压下去再截，
 * 截完立刻还原，避免把「DSH 界面」当成「目标窗口内容」读进去、读出一堆不相关文字。
 */
export async function readDesktopRegion(deps, client, region) {
	const res = await client.ocr({ region, hideWindows: true });
	const qs = splitDesktopRows(res?.rows ?? []);
	if (qs.length > 0) return { questions: qs.map(toQuestion), via: 'ocr' };
	// OCR 切不出：整块区域交视觉模型
	try {
		// 同样要在截图前压下 DSH：这一步读的是「OCR 切不出题」的那块区域，
		// 如果是因为 DSH 挡住了内容才切不出，不隐藏窗口截出来的还是同一张错图。
		const shot = await client.shotDataUrl(region, 1600, { hideWindows: true });
		const m = String(shot?.dataUrl ?? '').match(/^data:(image\/[a-z+.-]+);base64,(.*)$/s);
		if (m) {
			const { readImageBytes } = await import('./tutor.js');
			const got = await readImageBytes(deps, Buffer.from(m[2], 'base64'), m[1], 'desktop.png');
			if (got.questions) return { questions: got.questions.map(toQuestion), via: 'vision' };
			return { reason: got.reason };
		}
	} catch (e) { return { reason: e?.message ?? String(e) }; }
	return { reason: 'empty' };
}

/**
 * 网页结构化读题的 OCR 兜底——两种取区域的方式，场景不同：
 *
 * 结构化解析（collectPage + buildQuestions）只认 input[type=radio|checkbox] /
 * role=radio|checkbox；页面若用纯 <div> + click 事件做选项（很多自制答题页都是这样），
 * 这套解析器天生读不出任何东西。但画面上的文字本身是存在的，OCR/视觉模型不关心
 * 底层标签，所以把"读不到控件"兜底成"直接截图识别这块区域"，而不是直接报错。
 */

/** 用户刚框选的那块屏幕区域（真实物理像素，来自 pickZones）：不需要任何坐标换算。 */
async function webOcrFallbackFromBox(deps, box) {
	const eng = await getEngine(deps, '识别框选区域里的文字（结构化读题没找到控件）');
	if (eng.error) return { reason: eng.error };
	return readDesktopRegion(deps, eng.client, [box.x, box.y, box.w, box.h]);
}

/**
 * 已定位到的容器矩形（视口 CSS 像素，来自 locateContainer 或已保存来源）：
 * 换算成当前屏幕物理像素后再截图识别。用于"容器找到了，但里面没有真实控件结构"
 * 的场景（已保存来源重读时手里只有 DOM 矩形，没有用户当时框的那个屏幕像素框）。
 */
async function webOcrFallback(deps, raw, rect) {
	const eng = await getEngine(deps, '识别网页里的题目（结构化读题没找到控件）');
	if (eng.error) return { reason: eng.error };
	const screen = toScreenRect(rect, raw);
	if (!screen || screen.w <= 0 || screen.h <= 0) return { reason: '无法换算屏幕坐标（浏览器窗口可能已最小化或移出屏幕）' };
	return readDesktopRegion(deps, eng.client, [screen.x, screen.y, screen.w, screen.h]);
}

/**
 * 按 web-ocr 来源读题：重新采一次页面只是为了拿当前 dpr/origin（浏览器窗口可能移动过、
 * 缩放比例可能变了），把保存的视口矩形换算成当前屏幕坐标后直接走 OCR——不碰结构化解析，
 * 这类来源在被保存时就已经证明页面没有真实的 radio/checkbox 结构，没有必要每次都重试一遍
 * 注定失败的结构化解析。
 */
async function readWebOcrSource(deps, src) {
	const cdp = await cdpOf(deps);
	const found = await cdp.find();
	if (!found) return { ok: false, code: 'NO_BROWSER', message: '没有连上答题浏览器：请先在练习页用插件打开答题浏览器' };
	const ws = found.tab.webSocketDebuggerUrl;
	const raw = await evalJson(cdp, ws, collectPage, []);
	if (!raw) return { ok: false, code: 'READ_FAILED', message: '页面采集失败' };
	const got = await webOcrFallback(deps, raw, src.web?.rect);
	if (!got.questions) return { ok: false, code: 'READ_FAILED', message: 'OCR 兜底没有读到题目：请确认这块区域题干和选项完整可见，或重新框选' };
	deps.tutorSources.upsert({ id: src.id, hits: (src.hits ?? 0) + 1 });
	return { ok: true, value: { channel: 'web', sourceId: src.id, layout: src.layout ?? null, questions: got.questions, skipped: 0, via: got.via, stale: null } };
}

/**
 * 读一组页图（扫描 PDF 取出的 JPEG）：每页先 OCR 切题，切不出再交视觉模型；各页的题合并成一批。
 * 页图落到数据目录 tutor/tmp 再把路径交给引擎，读完删除。
 * 返回 { questions, via, pages, failedPages } 或 { reason }。
 */
export async function readPageImages(deps, images) {
	const fs = await import('node:fs');
	const path = await import('node:path');
	const dir = path.join(deps.store?.root ?? deps.dataDir ?? '.', 'tutor', 'tmp');
	fs.mkdirSync(dir, { recursive: true });
	// 引擎起不来不终止：OCR 这条路跳过，页面仍交视觉模型；但原因要留下，最后读不出时告诉用户
	const eng = await getEngine(deps, '扫描 PDF 的 OCR');
	const client = eng.client ?? null;
	const engineError = eng.error ?? '';
	const questions = [];
	const vias = new Set();
	let failedPages = 0;
	for (let i = 0; i < images.length; i++) {
		const file = path.join(dir, `page-${Date.now()}-${i}.jpg`);
		try {
			let got = null;
			if (client) {
				fs.writeFileSync(file, images[i].data);
				const res = await client.ocr({ imagePath: file });
				const qs = splitDesktopRows(res?.rows ?? []);
				if (qs.length > 0) got = { questions: qs.map(toQuestion), via: 'ocr' };
			}
			if (!got) {
				const { readImageBytes } = await import('./tutor.js');
				const v = await readImageBytes(deps, images[i].data, 'image/jpeg', `page-${i + 1}.jpg`);
				if (v.questions) got = { questions: v.questions.map(toQuestion), via: 'vision' };
				else if (v.reason === 'no-llm' || v.reason === 'no-attachments') { if (!client) return { reason: v.reason, engineError }; }
			}
			if (got) { questions.push(...got.questions); vias.add(got.via); } else failedPages++;
		} catch { failedPages++; }
		finally { try { fs.unlinkSync(file); } catch { /* 没写成功就没有可删的 */ } }
	}
	if (questions.length === 0) return { reason: client ? 'empty' : 'no-engine', engineError };
	return { questions, via: [...vias].join('+'), pages: images.length, failedPages, engineError };
}

/**
 * 对单张图片字节（粘贴 / 拖入的截图）先做一次 OCR 切题，不经视觉模型。
 * 与桌面窗口读题、扫描 PDF 同一套策略：OCR 优先，更快更准；OCR 切不出题时调用方再退视觉模型。
 * 之前粘贴/拖入的图片只有视觉模型这一条路——没配置支持图片的模型时，截图题就完全读不出来，
 * 而桌面区域截图却一直有 OCR 兜底，两条路径本不该不一致。
 * 引擎没启动 / 没有可用引擎时不报错，交给调用方退回视觉模型（原因仍带着，供最终提示用）。
 * 返回 { questions, via:'ocr' } 或 { reason }（'no-engine' / 'empty' / 其它原因文字）。
 */
export async function readImageOcr(deps, bytes, name = 'image.png') {
	const eng = await getEngine(deps, '识别截图文字');
	if (eng.error) return { reason: 'no-engine', engineError: eng.error };
	const fs = await import('node:fs');
	const path = await import('node:path');
	const dir = path.join(deps.store?.root ?? deps.dataDir ?? '.', 'tutor', 'tmp');
	fs.mkdirSync(dir, { recursive: true });
	const ext = path.extname(String(name || '')) || '.png';
	const file = path.join(dir, `paste-${Date.now()}-${Math.random().toString(36).slice(2, 7)}${ext}`);
	try {
		fs.writeFileSync(file, bytes);
		const res = await eng.client.ocr({ imagePath: file });
		const qs = splitDesktopRows(res?.rows ?? []);
		if (qs.length === 0) return { reason: 'empty' };
		return { questions: qs.map(toQuestion), via: 'ocr' };
	} catch (e) {
		return { reason: e?.message ?? String(e) };
	} finally {
		try { fs.unlinkSync(file); } catch { /* 没写成功就没有可删的 */ }
	}
}

/** 按桌面来源读题：窗口在 → rel 反算区域 → 读。窗口不在报 CONTAINER_LOST，不静默读错。 */
async function readDesktopSource(deps, src) {
	const eng = await getEngine(deps, '读取桌面窗口');
	if (eng.error) return { ok: false, code: 'NO_ENGINE', message: eng.error };
	const client = eng.client;
	let wr = await client.windowRect(src.desktop?.fullTitle || src.desktop?.windowTitle || '');
	// 精确标题可能已漂移（文件改动后标题多了「*」之类）：先按完整/原标题精确查，查不到再用稳定前缀
	// 在当前窗口列表里重新匹配一次，避免把「标题变了」误报成「已关闭/最小化」。
	if (!(wr?.ok && wr.rect)) {
		const relocated = relocateWindow(src.desktop, await listWindowRects(client));
		if (relocated) wr = { ok: true, rect: relocated.rect };
	}
	const region = wr?.ok && wr.rect ? resolveDesktopRegion(src.desktop, wr.rect) : null;
	if (!region) return { ok: false, code: 'CONTAINER_LOST', message: '找不到「' + (src.desktop?.windowTitle || '目标窗口') + '」窗口（可能已关闭、已最小化，或标题已变化），请把它打开到前台后重新选择一次' };
	const got = await readDesktopRegion(deps, client, region);
	if (!got.questions) return { ok: false, code: 'READ_FAILED', message: '没有从桌面窗口里读到题目：请确认题目在窗口里完整可见，或重新框选' };
	return { ok: true, value: { channel: 'desktop', sourceId: src.id, layout: src.layout ?? null, questions: got.questions, skipped: 0, via: got.via } };
}

/**
 * 按已保存的来源读题。没有可用来源时返回 null（调用方回退旧逻辑）。
 * @returns {Promise<null | {ok:boolean, value?:object, code?:string, message?:string}>}
 */
export async function readWithSource(deps, body) {
	const srcStore = deps.tutorSources;
	if (!srcStore || srcStore.list().length === 0) return null;
	let src = body?.sourceId ? srcStore.get(body.sourceId) : null;
	if (body?.sourceId && !src) return { ok: false, code: 'NO_SOURCE', message: '没有这个读题来源' };
	// 指定了桌面来源，或当前通道是桌面且存在桌面来源：走桌面读法（不碰浏览器）
	if (src?.kind === 'desktop') return readDesktopSource(deps, src);
	if (src?.kind === 'web-ocr') return readWebOcrSource(deps, src);
	if (!src && body?.channel === 'desktop') {
		const ds = srcStore.list().filter((s) => s.kind === 'desktop');
		if (ds.length === 1) return readDesktopSource(deps, ds[0]);
		if (ds.length > 1) return { ok: false, code: 'NEED_SOURCE', message: '有多个桌面读题来源，请先在列表里选一个' };
	}
	const res = await readContainer(deps, (raw) => {
		if (!src) src = srcStore.matchUrl(raw.url);
		// 按 URL 自动命中到的也可能是 web-ocr 来源：那类来源没有 container.selectors，
		// 不传 selectors 就会退化成"从头找控件"，白跑一次注定失败的结构化解析。
		return { selectors: src && src.kind === 'web' ? (src.web?.container?.selectors ?? []) : [] };
	});
	if (!src) return null; // 当前页面没有对应来源：交给旧逻辑
	if (src.kind === 'web-ocr') return readWebOcrSource(deps, src);
	if (res.error) return { ok: false, code: res.error[0], message: res.error[1] };
	const fp = src.web?.container?.fingerprint;
	if (fp && !fingerprintMatches(fp, res.loc.chain?.[0])) return { ok: false, code: 'CONTAINER_LOST', message: '答题区域已变化，请重新框选' };
	if (res.questions.length === 0) {
		// 容器本身还在（选择器 / 指纹都对得上），但里面没有读到结构化的题——
		// 大概率是页面用纯 div + 点击做选项，不是"选择器过期"。换算容器的屏幕位置，走 OCR 兜底，
		// 不要一上来就报"页面可能改版了"——那只在 OCR 也读不到时才是真的无能为力。
		const got = await webOcrFallback(deps, res.raw, res.loc.rect);
		if (!got.questions) return { ok: false, code: 'TEMPLATE_STALE', message: '答题区域里没有读出题目（结构化解析与 OCR 兜底都没读到），页面可能改版了，请重新框选' };
		srcStore.upsert({ id: src.id, hits: (src.hits ?? 0) + 1 });
		return { ok: true, value: { channel: 'web', sourceId: src.id, layout: src.layout ?? null, questions: got.questions, skipped: 0, via: got.via, stale: null } };
	}
	const chk = checkTemplate(src.template, res.questions);
	if (!chk.ok) return { ok: false, code: chk.code, message: chk.message };
	const patch = { id: src.id, hits: (src.hits ?? 0) + 1 };
	if (chk.backfill) patch.template = { version: 1, ...(src.template ?? {}), ...chk.backfill };
	srcStore.upsert(patch);
	return { ok: true, value: { channel: 'web', sourceId: src.id, layout: src.layout ?? null, questions: res.questions.map(toQuestion), skipped: res.skipped, via: 'dom', stale: chk.stale } };
}

/** 读完容器后生成草稿（框选与自动找共用）。 */
function makeDraft(res) {
	const key = urlKey(res.url);
	if (!key) return { error: ['BAD_URL', '无法识别当前页面地址'] };
	const self = res.loc.chain?.[0] ?? {};
	const draft = {
		kind: 'web',
		name: key.origin.replace(/^https?:\/\//, ''),
		web: { ...key, container: { selectors: buildSelectors(res.loc.chain ?? []), fingerprint: { tag: self.tag, classes: self.classes ?? [], childCount: res.loc.controls ?? 0 } } },
		layout: detectLayout(res.raw, res.questions.length),
		sig: templateSignature(res.questions),
	};
	if (draft.web.container.selectors.length === 0) return { error: ['NO_SELECTOR', '这块区域没有稳定的标识，暂时无法记住，请框大一点（包含整张答题卡）'] };
	return { draft };
}

async function ensureBrowser(deps, fail) {
	const pre = await (await cdpOf(deps)).find();
	if (pre) return null;
	const launched = deps.browserLauncher ? await deps.browserLauncher.ensure({}) : null;
	if (launched && !launched.ok) return fail('NO_BROWSER', launched.reason || '无法打开答题浏览器');
	const stage = '（第 1 阶段只支持网页，桌面软件暂不支持框选）';
	return fail('NO_BROWSER', (launched ? '已打开答题浏览器：请在新弹出的窗口里打开题目页，再点「框选答题区域」' : '没有连上答题浏览器：请先点「打开答题浏览器」') + stage);
}

export function createTutorSourceHandlers(deps) {
	const { ok, fail } = deps;
	const drafts = new Map(); // 草稿只在内存：确认前不落盘，避免框错的区域污染来源库
	const preview = (res, draft) => {
		const draftId = randomUUID();
		drafts.set(draftId, draft);
		return ok({ draftId, draft, total: res.questions.length, skipped: res.skipped, first: res.questions[0] ? toQuestion(res.questions[0]) : null, via: res.loc.via });
	};
	return {
		/** 不框选：在页面里自动找包住所有选项组的最小容器 → 预览（不保存）。 */
		'tutor.sources.auto': async () => {
			const nb = await ensureBrowser(deps, fail);
			if (nb) return nb;
			const res = await readContainer(deps, { auto: true });
			if (res.error) return fail(res.error[0], res.error[0] === 'CONTAINER_LOST' ? '页面上没有找到选择题控件，请改用「框选答题区域」' : res.error[1]);
			if (res.questions.length === 0) return fail('CONTAINER_LOST', '自动找到的区域里没有读出题目，请改用「框选答题区域」');
			const d = makeDraft(res);
			if (d.error) return fail(d.error[0], d.error[1]);
			return preview(res, d.draft);
		},
		'tutor.sources.list': async () => ok({ sources: deps.tutorSources.list() }),
		'tutor.sources.delete': async (body) => ok({ deleted: deps.tutorSources.remove(String(body?.id ?? '')) }),
		/** 当前打开的窗口列表（标题 + 客户区大小），供练习页点选；不需要框选。 */
		'tutor.sources.windows': async () => {
			const eng = await getEngine(deps, '列出打开的窗口');
			if (eng.error) return fail('NO_ENGINE', eng.error);
			const wins = await listWindowRects(eng.client);
			return ok({ windows: wins.map((w) => ({ title: w.title, w: w.rect.w, h: w.rect.h })) });
		},
		/** 选一个窗口：不框选，整窗客户区当读题范围 → OCR 预览（不保存）。读不出题就让用户改用框选。 */
		'tutor.sources.addWindow': async (body) => {
			const eng = await getEngine(deps, '读取桌面窗口');
			if (eng.error) return fail('NO_ENGINE', eng.error);
			const client = eng.client;
			const win = findWindowByTitle(body?.title, await listWindowRects(client));
			if (!win) return fail('NO_WINDOW', '没找到这个窗口（可能已关闭或最小化），请把它打开到前台后再选一次');
			const desktop = makeWindowSpec(win);
			if (!desktop) return fail('NO_WINDOW', '窗口大小异常，无法读取');
			const got = await readDesktopRegion(deps, client, [win.rect.x, win.rect.y, win.rect.w, win.rect.h]);
			if (!got.questions) return fail('READ_FAILED', '这个窗口里没有读到题目：请确认题目在窗口里完整可见；如果窗口里除了题还有很多别的内容，改用「框选桌面窗口」只框住答题区');
			const draft = { kind: 'desktop', name: desktop.windowTitle, desktop, layout: got.questions.length > 1 ? 'scroll' : null };
			const draftId = randomUUID();
			drafts.set(draftId, draft);
			return ok({ draftId, draft, total: got.questions.length, skipped: 0, first: got.questions[0], via: got.via });
		},
		/** 桌面窗口：框一次答题区 → 找到包住它的窗口 → 存标题与客户区比例 → OCR 预览（不保存）。 */
		'tutor.sources.pickDesktop': async () => {
			const eng = await getEngine(deps, '框选桌面窗口');
			if (eng.error) return fail('NO_ENGINE', eng.error);
			const client = eng.client;
			let box;
			try {
				const r = await client.pickZones({ timeoutMs: 180_000 });
				if (!r?.ok) return fail(r?.cancelled ? 'CANCELLED' : 'PICK_FAILED', r?.error || '未圈选');
				box = r.box;
			} catch (e) { return fail('PICK_FAILED', e?.message ?? String(e)); }
			const win = pickWindowForBox(box, await listWindowRects(client));
			if (!win) return fail('NO_WINDOW', '框选范围不在任何一个窗口里：请框在软件窗口内部，且不要跨出窗口边缘');
			const desktop = makeDesktopSpec(box, win);
			if (!desktop) return fail('NO_WINDOW', '窗口大小异常，无法记住这块区域');
			const got = await readDesktopRegion(deps, client, [box.x, box.y, box.w, box.h]);
			if (!got.questions) return fail('READ_FAILED', '框选区域里没有读到题目：请把题目完整框进去（含题号和选项）');
			const draft = { kind: 'desktop', name: desktop.windowTitle, desktop, layout: got.questions.length > 1 ? 'scroll' : null };
			const draftId = randomUUID();
			drafts.set(draftId, draft);
			return ok({ draftId, draft, total: got.questions.length, skipped: 0, first: got.questions[0], via: got.via });
		},
		/** 框一次答题容器 → 预览读到的题（不保存）。结构化解析读不到控件时自动退 OCR——
		 * 不要求页面必须有真实的 radio/checkbox 结构，纯 div + 点击的自定义控件也能读。 */
		'tutor.sources.pick': async () => {
			// 框选前先确认答题浏览器可达：连不上就由插件启动，避免框完才报错
			const nb = await ensureBrowser(deps, fail);
			if (nb) return nb;
			let box;
			try {
				const client = await deps.engineClient();
				const r = await client.pickZones({ timeoutMs: 180_000 });
				if (!r?.ok) return fail(r?.cancelled ? 'CANCELLED' : 'PICK_FAILED', r?.error || '未圈选');
				box = r.box;
			} catch (e) { return fail('PICK_FAILED', e?.message ?? String(e)); }
			let vp = null;
			const res = await readContainer(deps, (raw) => { vp = screenBoxToViewport(box, raw, saneOrigin); return { point: vp.point, rect: vp }; });
			const structFailed = res.error && res.error[0] === 'CONTAINER_LOST';
			const noQuestions = !res.error && res.questions.length === 0;
			if (structFailed || noQuestions) {
				// box 本身已经是用户刚框的屏幕物理像素，不需要任何坐标换算——
				// 不管页面用什么标签画选项，直接截这块区域走 OCR。
				const got = await webOcrFallbackFromBox(deps, box);
				if (got.questions) {
					const key = urlKey(res.raw?.url);
					if (!key) return fail('BAD_URL', '无法识别当前页面地址');
					const draft = {
						kind: 'web-ocr',
						name: key.origin.replace(/^https?:\/\//, ''),
						web: { ...key, rect: vp },
						layout: got.questions.length > 1 ? 'scroll' : null,
					};
					const draftId = randomUUID();
					drafts.set(draftId, draft);
					return ok({ draftId, draft, total: got.questions.length, skipped: 0, first: got.questions[0], via: got.via });
				}
				if (res.error) return fail(res.error[0], '框选范围里没有找到选择题控件，OCR 识别也没有读到题目：请确认框选范围内题干和选项都完整可见');
				return fail('READ_FAILED', '框选范围里没有读出题目（结构化解析与 OCR 都没读到）：请确认框选范围内题干和选项都完整可见');
			}
			if (res.error) return fail(res.error[0], res.error[1]);
			const d = makeDraft(res);
			if (d.error) return fail(d.error[0], d.error[1]);
			return preview(res, d.draft);
		},
		/** 第一题读对后保存草稿为正式来源。 */
		'tutor.sources.confirm': async (body) => {
			const draft = drafts.get(String(body?.draftId ?? ''));
			if (!draft) return fail('NO_DRAFT', '草稿已失效，请重新框选');
			drafts.delete(body.draftId);
			const name = String(body?.name ?? '').trim();
			const { sig, ...rest } = draft;
			return ok(deps.tutorSources.upsert({ ...rest, ...(name ? { name } : {}), template: { version: 2, confirmedAt: Date.now(), ...(sig ?? {}) } }));
		},
	};
}
