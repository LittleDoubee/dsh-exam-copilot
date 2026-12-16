// dsh-skip-quality: structReader 仅声明一次（const structReader = async function structReader），后续为挂属性与 return，属审计误报
// 宿主机侧的 DOM 读取实现：连本地 CDP 端口，取当前页面的文本行。
//
// 边界（重要）：
//   * **不启动浏览器、不登录取 cookie、不填账号密码**。
//     只连「用户自己已经打开、且自己开了远程调试端口」的浏览器。
//   * 连不上就返回 null，由 Runner 继续用 OCR 结果。
//     这条通道是"锦上添花"，不允许变成新的故障点。
//   * 只读：只调 Runtime.evaluate 取 document.body.innerText，不做点击、不导航。
//
// 为什么用 CDP 而不是 ego/wincu：
//   那两个是**独立插件**，它们的能力（ego_js / mcp__wincu__*）是给 AI 用的工具，
//   不是插件之间能调的服务。本插件没注入浏览器服务，直接连 CDP 最干净，
//   且不依赖别的插件是否安装、是否开启。

import { CDP_CANDIDATES, pickExamTab } from './dom-assist.js';

/** 单次探测超时。太长会拖慢答题。 */
const PROBE_TIMEOUT = 800;

/** 取文本的超时。 */
const EVAL_TIMEOUT = 3000;

/** fetch 一个 URL，带超时；失败返回 null 而不抛。 */
async function tryFetchJson(url, timeoutMs = PROBE_TIMEOUT) {
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), timeoutMs);
	try {
		const res = await fetch(url, { signal: ctrl.signal });
		if (!res.ok) return null;
		return await res.json();
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * 找一个可用的 CDP 端点。
 *
 * @param {string[]} [candidates] 覆盖默认端口清单（测试用）
 * @returns {Promise<{base, tab}|null>}
 */
// timeoutMs 只给测试放宽用：全量并发时假服务可能来不及在 800ms 内响应
export async function findCdpTab(candidates = CDP_CANDIDATES, { timeoutMs = PROBE_TIMEOUT } = {}) {
	for (const base of candidates) {
		const list = await tryFetchJson(`${base}/json/list`, timeoutMs);
		if (!Array.isArray(list)) continue;
		const tab = pickExamTab(list);
		if (tab) return { base, tab };
	}
	return null;
}

/**
 * 用 CDP WebSocket 在页面里求值。
 *
 * 为什么自己写而不用 puppeteer：
 *   只做一件事（取 innerText），引一个几十 MB 的依赖不值。
 *   Node 24 自带 WebSocket，够用。
 */
export async function evaluateOnTab(wsUrl, expression, timeoutMs = EVAL_TIMEOUT) {
	return new Promise((resolve) => {
		let done = false;
		const finish = (v) => {
			if (done) return;
			done = true;
			try {
				ws.close();
			} catch {
				/* ignore */
			}
			resolve(v);
		};

		let ws;
		try {
			ws = new WebSocket(wsUrl);
		} catch {
			return resolve(null);
		}

		const timer = setTimeout(() => finish(null), timeoutMs);

		ws.addEventListener('open', () => {
			try {
				ws.send(
					JSON.stringify({
						id: 1,
						method: 'Runtime.evaluate',
						params: {
							expression,
							returnByValue: true,
							awaitPromise: false,
						},
					})
				);
			} catch {
				finish(null);
			}
		});

		ws.addEventListener('message', (ev) => {
			let msg;
			try {
				msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
			} catch {
				return;
			}
			if (msg.id !== 1) return;
			clearTimeout(timer);
			const v = msg.result?.result?.value;
			finish(typeof v === 'string' ? v : null);
		});

		ws.addEventListener('error', () => {
			clearTimeout(timer);
			finish(null);
		});
		ws.addEventListener('close', () => {
			clearTimeout(timer);
			finish(null);
		});
	});
}

/**
 * 取页面可见文本行。
 *
 * 为什么用 innerText 而不是 textContent：
 *   innerText 只返回**渲染可见**的内容，天然过滤掉 display:none 的
 *   弹窗骨架、隐藏的广告位、script 内容。这正是需要的。
 */
const EXTRACT_EXPR = `(() => {
  try {
    const t = document.body ? document.body.innerText : '';
    return t;
  } catch (e) {
    return '';
  }
})()`;

/**
 * 造一个给 Runner 用的 domReader。
 *
 * 返回的函数签名：(question) => Promise<{stem, options}|null>
 * 失败一律返回 null，绝不抛。
 *
 * @param {object} opts
 * @param {string[]} [opts.candidates] CDP 端口候选
 * @param {function} [opts.log]
 */
export function createDomReader({ candidates = CDP_CANDIDATES, log = () => {} } = {}) {
	return async function domReader(question) {
		try {
			const found = await findCdpTab(candidates);
			if (!found) {
				log('没有找到开启调试端口的浏览器（需手动开启），跳过 DOM 补救');
				return null;
			}
			const text = await evaluateOnTab(found.tab.webSocketDebuggerUrl, EXTRACT_EXPR);
			if (!text || !text.trim()) return null;

			const lines = text
				.split('\n')
				.map((l) => l.trim())
				.filter(Boolean);

			// 取出题目的逻辑放在 dom-assist.js（纯函数、可单测），
			// 这里只负责"拿到文本行"这件事。
			const { pickQuestionFromLines } = await import('./dom-assist.js');
			return pickQuestionFromLines(lines, question ?? {});
		} catch (err) {
			log(`DOM 读取异常（已忽略）：${err?.message ?? err}`);
			return null;
		}
	};
}

/**
 * 结构化读题零候选时，用 CDP 在当前 tab 执行一次真实滚动，供重新采集。
 *
 * 为什么不复用 engine.scrollCapture：那是操作系统级截图通道的"滚屏+截图"组合，
 * 滚的是当前焦点窗口（screen 通道语义），和这里走 CDP 直连的具体 tab 未必是同一个目标；
 * 跨通道复用反而引入"滚错窗口"的正确性风险。这里改用 window.scrollBy 直接在
 * 已定位的 tab 上滚动，和结构化读题共享同一条 CDP 链路，语义更对得上、耦合更低。
 *
 * @param {string} wsUrl 已定位 tab 的 CDP WebSocket 地址（复用 findCdpTab 的结果，不重新查找）
 * @param {number} [dy] 滚动距离（像素），默认与 zones.js 的 scrollStepPx 默认值一致
 * @returns {Promise<boolean>} 执行是否成功（不代表页面内容一定变化）
 */
async function scrollPage(wsUrl, dy = 520) {
	const expr = `(() => { try { window.scrollBy(0, ${Number(dy) || 520}); return 'ok'; } catch (e) { return ''; } })()`;
	const res = await evaluateOnTab(wsUrl, expr);
	return res === 'ok';
}

/**
 * 结构化读题（S5）：注入 collectPage()，返回 buildQuestion() 的结果。
 *
 * 返回 (）=> Promise<{ ok, reasons, question, suggestScroll } | null>。
 * 连不上浏览器返回 null；抽取不自洽返回 ok=false 和原因，由 Runner 决定回退 OCR。
 * 只读：采集脚本只查询 DOM，不点击、不导航、不改页面——
 * 但 structReader 工厂额外暴露 scrollRetry()，供 Runner 在零候选时主动触发一次真实滚动。
 *
 * @param {object} [opts]
 * @param {string[]} [opts.nonQuestionKeywords] 非考题关键词表（来自 profile.filters.nonQuestionKeywords）。
 *   这是数据，不是 ctx：作为工厂参数在构造时绑定一次，闭包内直接使用，
 *   不破坏 buildQuestion() 的"零 ctx"纯函数边界。
 * @param {number} [opts.scrollStepPx] 滚动重试时的单次滚动距离（像素）
 */
export function createStructReader({
	candidates = CDP_CANDIDATES,
	log = () => {},
	nonQuestionKeywords,
	scrollStepPx = 520,
} = {}) {
	// buildQuestion() 只负责「当前题」；翻页按钮候选属于导航信息，
	// 在这里并到同一份返回值上，Runner 取一次读题结果就能同时拿到两者。
	// 坐标在这里就换算成屏幕物理像素：视口 origin / dpr 只存在于 collectPage()
	// 的原始返回值里，出到 Runner 侧已经拿不到了。
	const attachNav = (parsed, raw, toScreenPoint) => {
		if (!parsed || typeof parsed !== 'object') return parsed;
		// 把采集原始结果一并带出：上层要用它算页面形态签名（配方库的学习键），
		// 只靠 question 反推不出签名所需的 groupDepth / inputHidden 等字段。
		parsed.raw = raw;
		const list = Array.isArray(raw?.nextButtonCandidates) ? raw.nextButtonCandidates : [];
		parsed.nextButtonCandidates = list
			.map((c) => {
				const pt = toScreenPoint(c?.rect, raw);
				return { text: String(c?.text ?? ''), sx: pt.sx, sy: pt.sy };
			})
			.filter((c) => Number.isFinite(c.sx) && Number.isFinite(c.sy));
		return parsed;
	};
	const structReader = async function structReader() {
		try {
			const found = await findCdpTab(candidates);
			if (!found) {
				log('没有找到开启调试端口的浏览器，结构化读题跳过');
				return null;
			}
			const { collectPage, buildQuestion, toScreenPoint } = await import('./web-extract.js');
			// nonQuestionKeywords 一并序列化传入页面内执行的 collectPage()：
			// findStem() 要用它排除非考题字段的说明文字，避免误抓成题干（见 collectPage 内部用法）。
			const kwLiteral = JSON.stringify(nonQuestionKeywords ?? []);
			const expr = `(() => { try { return JSON.stringify((${collectPage.toString()})(${kwLiteral})); } catch (e) { return ''; } })()`;
			const text = await evaluateOnTab(found.tab.webSocketDebuggerUrl, expr);
			if (!text) return null;
			const raw = JSON.parse(text);
			return attachNav(buildQuestion(raw, nonQuestionKeywords), raw, toScreenPoint);
		} catch (err) {
			log(`结构化读题异常（已忽略）：${err?.message ?? err}`);
			return null;
		}
	};
	// 供 Runner 在零候选（suggestScroll:'zero'）时调用：滚动一次后原地重读。
	// 失败（连不上/滚动未生效）一律返回 null，不抛——由调用方决定是否回退 OCR。
	structReader.scrollRetry = async function scrollRetry() {
		try {
			const found = await findCdpTab(candidates);
			if (!found) return null;
			await scrollPage(found.tab.webSocketDebuggerUrl, scrollStepPx);
			const { collectPage, buildQuestion, toScreenPoint } = await import('./web-extract.js');
			const kwLiteral = JSON.stringify(nonQuestionKeywords ?? []);
			const expr = `(() => { try { return JSON.stringify((${collectPage.toString()})(${kwLiteral})); } catch (e) { return ''; } })()`;
			const text = await evaluateOnTab(found.tab.webSocketDebuggerUrl, expr);
			if (!text) return null;
			const raw = JSON.parse(text);
			return attachNav(buildQuestion(raw, nonQuestionKeywords), raw, toScreenPoint);
		} catch (err) {
			log(`结构化读题滚动重试异常（已忽略）：${err?.message ?? err}`);
			return null;
		}
	};
	return structReader;
}

/**
 * 单页多题：一次采集中把整页所有题目读出来。
 *
 * 与 createStructReader 共用同一条 CDP 链路与注入方式，区别只在组装阶段调用
 * buildQuestions()（复数）而不是 buildQuestion()。返回 null 表示连不上/注入失败，
 * 由调用方决定回退 OCR。
 *
 * @param {object} [opts] 同 createStructReader
 * @returns {(opts?: object) => Promise<{questions: object[], skipped: number, total: number, raw: object} | null>}
 */
export function createAllQuestionsReader({ candidates = CDP_CANDIDATES, log = () => {}, nonQuestionKeywords } = {}) {
	return async function readAll() {
		try {
			const found = await findCdpTab(candidates);
			if (!found) {
				log('没有找到开启调试端口的浏览器，整页读题跳过');
				return null;
			}
			const { collectPage, buildQuestions } = await import('./web-extract.js');
			const kwLiteral = JSON.stringify(nonQuestionKeywords ?? []);
			const expr = `(() => { try { return JSON.stringify((${collectPage.toString()})(${kwLiteral})); } catch (e) { return ''; } })()`;
			const text = await evaluateOnTab(found.tab.webSocketDebuggerUrl, expr);
			if (!text) return null;
			const raw = JSON.parse(text);
			const out = buildQuestions(raw, nonQuestionKeywords);
			log(`整页读题：识别 ${out.questions.length} 题（候选 ${out.total} 组，跳过 ${out.skipped}）`);
			// 页面度量一并带回：单页多题要靠 scrollY / 视口高把文档坐标换算成
			// 当前视口坐标，猜不得。
			return {
				...out,
				raw,
				metrics: {
					scrollY: Number(raw?.scrollY) || 0,
					// 采集那一刻的 scrollY：队列里的 viewportY 都是相对它算的，
					// 后续要用 "viewportY + collectedScrollY" 回推文档坐标。
					collectedScrollY: Number(raw?.scrollY) || 0,
					scrollX: Number(raw?.scrollX) || 0,
					viewportWidth: Number(raw?.viewportWidth) || 0,
					viewportHeight: Number(raw?.viewportHeight) || 0,
					scrollHeight: Number(raw?.scrollHeight) || 0,
					// 视口左上角在屏幕上的位置与缩放：把 CSS 视口坐标还原成屏幕坐标
					// 必须叠加这两个量，否则窗口不在屏幕原点时整体偏移。
					originX: Number(raw?.origin?.x) || 0,
					originY: Number(raw?.origin?.y) || 0,
					dpr: Number(raw?.dpr) || 1,
				},
			};
		} catch (err) {
			log(`整页读题异常（已忽略）：${err?.message ?? err}`);
			return null;
		}
	};
}

/** 探测当前环境是否有可用的 CDP 端点（给面板"检测浏览器"按钮用）。 */
export async function probeCdp(candidates = CDP_CANDIDATES) {
	const found = await findCdpTab(candidates);
	if (!found) {
		return {
			ok: false,
			reason:
				'没有检测到已开启调试端口的浏览器。' +
				'如需 DOM 补救：用 --remote-debugging-port=9222 启动 Chrome/Edge，' +
				'或用带该参数的快捷方式打开。插件不会替你启动浏览器，也不会读取登录凭据。',
			tried: candidates,
		};
	}
	return {
		ok: true,
		base: found.base,
		url: found.tab.url,
		title: found.tab.title ?? '',
	};
}
