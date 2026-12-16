/**
 * 练习读题来源 tutor.sources.*：框一次答题容器，之后按站点自动命中。只读，不点击页面。
 * 第 1 阶段只支持网页（插件启动的答题浏览器，有 CDP）；desktop / file 见 DESIGN.md §11。
 */
import { randomUUID } from 'node:crypto';
import { findCdpTab, evaluateOnTab } from '../core/dom-reader.js';
import { collectPage, buildQuestions, saneOrigin } from '../core/web-extract.js';
import { filterByContainer, buildSelectors, fingerprintMatches, locateContainer, screenBoxToViewport, urlKey } from '../core/tutor-sources.js';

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

/**
 * 按已保存的来源读题。没有可用来源时返回 null（调用方回退旧逻辑）。
 * @returns {Promise<null | {ok:boolean, value?:object, code?:string, message?:string}>}
 */
export async function readWithSource(deps, body) {
	const srcStore = deps.tutorSources;
	if (!srcStore || srcStore.list().length === 0) return null;
	let src = body?.sourceId ? srcStore.get(body.sourceId) : null;
	if (body?.sourceId && !src) return { ok: false, code: 'NO_SOURCE', message: '没有这个读题来源' };
	const res = await readContainer(deps, (raw) => {
		if (!src) src = srcStore.matchUrl(raw.url);
		return { selectors: src?.web?.container?.selectors ?? [] };
	});
	if (!src) return null; // 当前页面没有对应来源：交给旧逻辑
	if (res.error) return { ok: false, code: res.error[0], message: res.error[1] };
	const fp = src.web?.container?.fingerprint;
	if (fp && !fingerprintMatches(fp, res.loc.chain?.[0])) return { ok: false, code: 'CONTAINER_LOST', message: '答题区域已变化，请重新框选' };
	srcStore.upsert({ id: src.id, hits: (src.hits ?? 0) + 1 });
	return { ok: true, value: { channel: 'web', sourceId: src.id, layout: src.layout ?? null, questions: res.questions.map(toQuestion), skipped: res.skipped, via: 'dom' } };
}

export function createTutorSourceHandlers(deps) {
	const { ok, fail } = deps;
	const drafts = new Map(); // 草稿只在内存：确认前不落盘，避免框错的区域污染来源库
	return {
		'tutor.sources.list': async () => ok({ sources: deps.tutorSources.list() }),
		'tutor.sources.delete': async (body) => ok({ deleted: deps.tutorSources.remove(String(body?.id ?? '')) }),
		/** 框一次答题容器 → 预览读到的题（不保存）。 */
		'tutor.sources.pick': async () => {
			// 框选前先确认答题浏览器可达：连不上就由插件启动，避免框完才报错
			const pre = await (await cdpOf(deps)).find();
			if (!pre) {
				const launched = deps.browserLauncher ? await deps.browserLauncher.ensure({}) : null;
				if (launched && !launched.ok) return fail('NO_BROWSER', launched.reason || '无法打开答题浏览器');
				const stage = '（第 1 阶段只支持网页，桌面软件暂不支持框选）';
				return fail('NO_BROWSER', (launched ? '已打开答题浏览器：请在新弹出的窗口里打开题目页，再点「框选答题区域」' : '没有连上答题浏览器：请先点「打开答题浏览器」') + stage);
			}
			let box;
			try {
				const client = await deps.engineClient();
				const r = await client.pickZones({ timeoutMs: 180_000 });
				if (!r?.ok) return fail(r?.cancelled ? 'CANCELLED' : 'PICK_FAILED', r?.error || '未圈选');
				box = r.box;
			} catch (e) { return fail('PICK_FAILED', e?.message ?? String(e)); }
			let vp = null;
			const res = await readContainer(deps, (raw) => { vp = screenBoxToViewport(box, raw, saneOrigin); return { point: vp.point, rect: vp }; });
			if (res.error) return fail(res.error[0], res.error[0] === 'CONTAINER_LOST' ? '框选范围里没有找到选择题控件，请框住整张答题卡' : res.error[1]);
			const key = urlKey(res.url);
			if (!key) return fail('BAD_URL', '无法识别当前页面地址');
			const self = res.loc.chain?.[0] ?? {};
			const draft = {
				kind: 'web',
				name: key.origin.replace(/^https?:\/\//, ''),
				web: { ...key, container: { selectors: buildSelectors(res.loc.chain ?? []), fingerprint: { tag: self.tag, classes: self.classes ?? [], childCount: res.loc.controls ?? 0 } } },
				layout: res.questions.length > 1 ? 'scroll' : 'paged',
			};
			if (draft.web.container.selectors.length === 0) return fail('NO_SELECTOR', '这块区域没有稳定的标识，暂时无法记住，请框大一点（包含整张答题卡）');
			const draftId = randomUUID();
			drafts.set(draftId, draft);
			return ok({ draftId, draft, total: res.questions.length, skipped: res.skipped, first: res.questions[0] ? toQuestion(res.questions[0]) : null });
		},
		/** 第一题读对后保存草稿为正式来源。 */
		'tutor.sources.confirm': async (body) => {
			const draft = drafts.get(String(body?.draftId ?? ''));
			if (!draft) return fail('NO_DRAFT', '草稿已失效，请重新框选');
			drafts.delete(body.draftId);
			const name = String(body?.name ?? '').trim();
			return ok(deps.tutorSources.upsert({ ...draft, ...(name ? { name } : {}), template: { version: 1, confirmedAt: Date.now() } }));
		},
	};
}
