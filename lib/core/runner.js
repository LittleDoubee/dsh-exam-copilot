// dsh-skip-complexity: _parse 圈复杂度 59 属历史技术债，本次未重构，计划单独排期拆分
// dsh-skip-func-length: _parse 等函数长度与圈复杂度属历史技术债，本次未重构该函数，计划单独排期拆分
// 运行编排器：把状态机、通道、解题池接起来跑。
//
// 分层约定（照抄 sentinel 的实证经验）：
//   本文件不许出现 ctx —— 全靠构造函数注入 { engine, solver, store, profile, events }。
//   于是可以用假 engine / 假 solver 完整跑一遍流程，不必真点鼠标。
//
// 为什么不是"一个 while 循环"：
//   状态机给出 effects（纯数据），本类负责执行它们。责任清晰：
//   状态机管"该怎么走"，本类管"怎么落地"。出问题能分别定位。

import { validateSequence, requiresApproval } from './actions.js';
import { BudgetMeter, FailureStreak, PAUSE_REASON, RUN_STATE, SubmitTicket, gateAction } from './guardrails.js';
import { PHASE, initialState, summarize, transition } from './pipeline.js';
import { checkExpect, checkQuestionComplete, backoffFor, shouldRetry } from './verify.js';
import { zonesByRole, resolveZones, normalizeNavMode } from './zones.js';
import { RecipeStore, describeShape, signatureOf } from './site-recipe.js';
import { shouldUseDom, mergeDomResult } from './dom-assist.js';
import { ANSWER_KIND, parseAnswer } from './answer.js';
import { assessCandidateSanity, saneOrigin } from './web-extract.js';

/** 默认值，可被 profile 覆盖。 */
/** 悬浮窗步骤轨道：每题固定 5 步。 */
const TRACK_STEPS = [
	['read', '读题'],
	['bank', '题库'],
	['model', '模型'],
	['click', '点击'],
	['next', '翻页'],
];
const QTYPE_TEXT = { single: '单选', multi: '多选', judge: '判断', bool: '判断', fill: '填空' };
const BANK_CONF_TEXT = { high: '高置信', 'medium-high': '中高置信', medium: '中置信', low: '低置信' };

const TRUE_OPT_RE = /^(正确|对|是|真|√|✓|true|yes)$/i;
const FALSE_OPT_RE = /^(错误|错|否|假|×|✗|false|no)$/i;

/** 判断题答案 T/F 对应的选项下标：优先按选项文字，文字认不出时 T 取第一个、F 取第二个。 */
function boolOptionIndex(opts, bool) {
	const re = bool === 'T' ? TRUE_OPT_RE : FALSE_OPT_RE;
	const i = (opts ?? []).findIndex((o) => re.test(String(o.text ?? '').replace(/[\s。.]/g, '')));
	return i >= 0 ? i : bool === 'T' ? 0 : 1;
}

/** 判断题答案转成选项字母显示，如「A（正确）」；不是 T/F 原样返回。 */
function boolAnswerText(opts, answer) {
	if (answer !== 'T' && answer !== 'F') return answer;
	if (!Array.isArray(opts) || opts.length !== 2) return answer;
	const opt = opts[boolOptionIndex(opts, answer)];
	if (!opt?.letter) return answer;
	return `${opt.letter}（${answer === 'T' ? '正确' : '错误'}）`;
}

const MANUAL_POLL_MS = 700;
const MANUAL_STABLE_POLLS = 3;
const MANUAL_STABLE_POLLS_MULTI = 6;

/**
 * 运行期默认值。
 *
 * 必须导出：面板要把「没填时实际会用什么」显示出来。
 * 若面板自己另写一份数字，两边迟早漂移 ——
 * 用户看到的默认值和真正生效的值不一致，比不显示更糟。
 *
 * concurrency / timeoutSec 不在表里：它们的兜底分别在
 * SolverPool 构造（`|| 3`）与 run handler（`|| 60` + 10~300 夹取）里，
 * 由那里各自导出（见 PANEL_DEFAULTS）。
 */
export const DEFAULTS = {
	maxQuestions: 500,
	maxTotalTokens: 200000,
	maxTokensPerQuestion: 2000,
	captureIntervalMs: 120,
	actionSettleMs: 180,
	confidenceThreshold: 0.8,
	perQuestionSeconds: 0,
	totalMinutes: 0,
	concurrency: 3,
	timeoutSec: 60,
};

export class Runner {
	/**
	 * @param {object} p
	 *   { engine, solver, store, profile, log?, onState?, bankMatcher? }
	 *   engine: EngineClient 形状；solver: SolverPool 形状（可为 null）
	 *   bankMatcher: (question) => matchResult | null —— 由宿主注入，
	 *                这样 Runner 不必知道题库怎么存、怎么索引。
	 */
	constructor({
		engine,
		solver = null,
		store = null,
		profile,
		log = () => {},
		onState = () => {},
		bankMatcher = null,
		// Runner 不 import 浏览器，保持纯逻辑可测
		domReader = null,
		structReader = null,
		// 单页多题：一次读出整页全部题目。null 表示该通道不支持，会回退到逐题链路。
		allQuestionsReader = null,
		// 配方库：按页面形态签名记住"上次哪种读法跑通了"，命中后优先复用。
		// null 表示不启用（配方只是加速器，没有它也能跑）。
		recipes = null,
		// 屏幕尺寸 {w,h}，由宿主从引擎 health 注入，用于坐标越界校验。
		// 拿不到时为 null —— 校验会跳过（宁可少拦，也不要误伤老调用方）。
		screenSize = null,
		// DSH 的附件服务（ctx.attachments）。视觉通道要用它把截图入库换
		// ImageAttachmentRef —— llm 不接受内联 base64。
		// 为 null 时视觉通道自动降级为纯文字作答。
		attachments = null,
	} = {}) {
		this.engine = engine;
		this.solver = solver;
		this.store = store;
		this.bankMatcher = bankMatcher;
		this.domReader = domReader;
		this.structReader = structReader;
		this.allQuestionsReader = allQuestionsReader;
		this.recipes = recipes;
		this.profile = profile ?? {};
		this.log = log;
		// 悬浮窗步骤轨道 / 已答历史 / 待复核清单
		this._track = null;
		this._trackSeq = 0;
		this._trackAnswer = null;
		this._history = [];
		this._reviews = [];
		// 本次运行的模型调用统计（题数 / 失败 / token）
		this._modelStats = { calls: 0, failed: 0, tokens: 0 };
		this.onState = onState;

		this.state = initialState();
		this.budget = new BudgetMeter({
			maxTotalTokens: this.profile.answer?.maxTotalTokens ?? DEFAULTS.maxTotalTokens,
			maxQuestions: this.profile.answer?.maxQuestions ?? DEFAULTS.maxQuestions,
			maxTokensPerQuestion: this.profile.answer?.maxTokensPerQuestion ?? DEFAULTS.maxTokensPerQuestion,
		});
		// 时间预算：比 token 更贴近用户感知
		this.timeLimits = {
			perQuestionMs: Math.max(0, Number(this.profile.answer?.perQuestionSeconds ?? 0)) * 1000,
			totalMs: Math.max(0, Number(this.profile.answer?.totalMinutes ?? 0)) * 60_000,
		};
		this.startedAtMs = null;
		this.questionStartedAtMs = null;
		this.failureStreak = new FailureStreak(3);
		this.ticket = new SubmitTicket();
		this.zoneMap = zonesByRole(this.profile.zones);

		this.runId = null;
		this._loop = null;
		this._stopRequested = false;
		this._paused = false;
		this._lastAct = null;
		this._lastQuestionKey = null;
		// 「下一题」按钮候选（层二）：由每次结构化读题刷新，坐标为屏幕物理像素
		this._navCandidates = [];
		// 单页多题：整页题目队列与当前下标。一次性读完后逐题消费，不翻页。
		this._multiQueue = null;
		this._multiIndex = 0;
		// 本次解析是否必须停在待确认题上（true = 暂停等人工，false = 有队列可推进）
		this._reviewMustPause = false;
		// 最近一次采集到的页面度量（scrollY / 视口尺寸 / 文档总高），
		// 单页多题靠它把文档坐标换算成当前视口坐标。
		this._pageMetrics = null;
		// 已发滚动、等待重读后补点击的那道题
		this._multiPending = null;
		// 页面形态识别结果（供运行页状态行展示）
		this._shapeInfo = null;
		// 最近一次成功识别到的形态签名：raw 缺失时用它作为失败记录的归属键，
		// 保证"连不上/注入失败"这类最常见失败也能累积到正确的页面上。
		this._lastShapeSignature = null;
		// 上面那个签名对应的页面来源（域名）。切换站点时必须清空，
		// 否则 A 站的失败会记到 A 的签名上，而 B 站的成功又刷新签名，
		// 两种站点的记忆互相污染。
		this._lastShapeSite = null;
		// 单页多题：同一题已连续补滚的轮次。切题/成功/跳过时归零。
		this._multiScrollRounds = 0;
		// 本次翻页动作实际用的层：role | dom | scroll，用于失败时给出针对性提示
		this._navLayer = null;
		// 翻页降级标记：上一次翻页验证失败后，下次生成动作时跳过已失效的层。
		// null=正常（优先层一）；'dom'=跳过层一；'scroll'=跳过层一与层二。
		this._navLayerFallback = null;
		this._navWarnedLayer = null;
		this._stuckRepeats = 0;
		this._manualWatch = null;
		this._manualBusy = false;
		this._maxTotal = 0;
		// 上一次观察到的「已处理题数」，用来在本题真正答完后记 question 预算。
		// 为什么不直接在 resolve 里记：那样 maxQuestions=1 时第 1 题刚算出答案
		// 就会被 gateAction 判成「题目预算已用尽（1/1）」而拒绝执行动作
		// —— answer=A 已出、动作却被拦、pauseReason=error。
		this._lastHandled = 0;
		// 屏幕尺寸：用于拦「坐标离谱」的动作（实测 (999999,999999) 曾被放行）
		this.screenSize = screenSize;
		this.attachments = attachments;
	}

	/* ── 生命周期 ─────────────────────────────────────── */

	/** 按目标窗口当前客户区重新解析区域。返回使用的窗口矩形（没有则 null）。 */
	async refreshZoneMap() {
		const title = this.profile.window?.title || this.profile.target?.title || '';
		let win = null;
		if (title && typeof this.engine.windowRect === 'function') {
			try {
				const r = await this.engine.windowRect(title);
				if (r?.ok && r.rect) win = r.rect;
			} catch (err) {
				this.log?.(`读取窗口位置失败，沿用绝对坐标：${err?.message ?? err}`, 'warn');
			}
		}
		this.zoneMap = zonesByRole(resolveZones(this.profile.zones, win));
		// 目标窗口的客户区：用来判断"选项区是不是已经贴到窗口底部"，
		// 那样说明下面可能还有选项（页面能滚动时最后一项在屏幕外）。
		this._winRect = win || null;
		// 存量配置里手圈的区域没有 rel（相对窗口比例）—— 窗口移动后就会整体偏。
		// 运行时按当前窗口把它们解释成比例，位置就跟着窗口走了。
		// （重新保存一次配置会把 rel 固化下来。）
		if (win && Array.isArray(this.profile.zones)) {
			const missing = this.profile.zones.filter((z) => z?.role && !z?.rel);
			if (missing.length) {
				this.log?.(
					`${missing.length} 个区域没有按窗口比例保存，已按当前窗口位置换算` +
					'（重新保存一次配置即可固化，窗口再移动也不会偏）',
					'warn',
				);
			}
		}
		return win;
	}

	/** 启动。每道题一轮，直到 DONE / STOP / 暂停。 */
	async start({ runId } = {}) {
		if (this.state.run === RUN_STATE.RUNNING) return { ok: false, error: '已在运行' };
		this.runId = runId ?? `run-${Date.now().toString(36)}`;
		this._stopRequested = false;
		this._paused = false;
		this.startedAtMs = Date.now();
		this.questionStartedAtMs = Date.now();

		const pre = gateAction({ state: RUN_STATE.RUNNING });
		if (!pre.allowed) return { ok: false, error: pre.reason };

		// 引擎必须实际处于放行状态（默认是暂停的，这是刻意的安全设计）
		try {
			await this.engine.resume();
		} catch (err) {
			return { ok: false, error: `无法放行引擎动作：${err?.message ?? err}` };
		}

		// 区域若存的是窗口相对比例（rel），按目标窗口当前位置解析成绝对坐标。
		// 取不到窗口矩形时沿用旧的绝对坐标，不阻断运行。
		await this.refreshZoneMap();
		this._warnNavConfig();

		this._apply({ type: 'START' });
		this._loop = this._runLoop();
		// 不 await：让 start 立刻返回，运行在后台推进
		this._loop.catch((err) => {
			this.log(`运行异常：${err?.message ?? err}`, 'error');
			this._apply({ type: 'FAILED', reason: err?.message ?? String(err) });
			this._emit();
		});
		return { ok: true, runId: this.runId };
	}

	async stop() {
		this._stopManualWatch();
		this._stopRequested = true;
		this._apply({ type: 'STOP' });
		try {
			await this.engine.panic();
		} catch {
			/* 引擎可能已挂，忽略 */
		}
		this._emit();
		return { ok: true };
	}

	async pause(reason = PAUSE_REASON.USER) {
		this._stopManualWatch();
		this._paused = true;
		// 掐断在途的模型思考，否则暂停后模型仍会给出答案
		try {
			const n = this.solver?.abortAll?.() ?? 0;
			if (n) this.log(`暂停：已取消 ${n} 个进行中的模型请求`);
		} catch {
			/* ignore */
		}
		this._apply({ type: 'PAUSE', reason });
		try {
			await this.engine.panic();
		} catch {
			/* ignore */
		}
		this._emit();
		return { ok: true };
	}

	async resume() {
		if (this.state.run !== RUN_STATE.PAUSED) return { ok: false, error: '当前不在暂停态' };
		// 提交待确认这种暂停，必须用户先 grant 才能恢复
		if (this.state.pauseReason === PAUSE_REASON.SUBMIT_GATE && !this.ticket.isGranted()) {
			return { ok: false, error: '需要先确认本次允许提交' };
		}
		this._stopManualWatch();
		this._paused = false;
		this.failureStreak.reset();
		this._resetQuestionTracking();
		try {
			await this.engine.resume();
		} catch {
			/* ignore */
		}
		// 暂停期间用户可能手动翻页或挪动窗口：区域按当前窗口重算，从读题重新开始
		await this.refreshZoneMap();
		this._apply({ type: 'RESUME' });
		this._loop = this._runLoop();
		this._loop.catch(() => {});
		return { ok: true };
	}

	/** 用户显式确认提交（一次性）。 */
	confirmSubmit(reason = 'user-confirmed') {
		this.ticket.grant(reason);
		this.log('已确认允许提交', 'info');
		return { ok: true, granted: true };
	}

	/* ── 主循环 ───────────────────────────────────────── */

	async _runLoop() {
		while (!this._stopRequested) {
			const st = this.state;
			if (st.run === RUN_STATE.PAUSED || st.run === RUN_STATE.STOPPED || st.run === RUN_STATE.DONE) break;

			// 预算耗尽就在这里停，不要先跑一轮再被护栏拦。
			//
			// 实测：maxQuestions=1 时，第 1 题答完（handled=1）后
			// 循环仍继续抓第 2 题、解析、求解，然后才在 gateAction 被拦 →
			// 最后 pauseReason 变成 unknown_question，看起来像"失败"，
			// 而实际上第 1 题已经完整答对了（handled=1/verified=1）。
			// 语义上 maxQuestions 达成就是正常结束，不该表现为异常。
			if (this.budget.exceeded()) {
				this.log('题目/token 预算已达成，正常结束', 'info');
				this._apply({ type: 'DONE' });
				break;
			}

			const phase = st.phase;
			try {
				if (phase === PHASE.CAPTURE) {
					const obs = await this._capture();
					this._apply({ type: 'CAPTURED', ...obs });
				} else if (phase === PHASE.PARSE) {
					const q = await this._parse();
					if (!q) {
						const tripped = this.failureStreak.fail('解析为空');
						this._apply({ type: 'PARSED', question: null, failureStreakTripped: tripped });
					} else {
						this.failureStreak.success();
						this._apply({ type: 'PARSED', question: q });
					}
				} else if (phase === PHASE.RESOLVE) {
					const resolved = await this._resolve(st.question);
					this._apply({ type: 'RESOLVED', ...resolved });
				} else if (phase === PHASE.DECIDE) {
					const actions = this._decide(st.question, st.answer);
					// 诊断：答案 → 动作，便于定位「出了答案但没点击」
					this.log(
						`决策：答案=${JSON.stringify(st.answer ?? null)}，动作 ${actions.length} 个` +
							(actions.length ? `（${actions.map((a) => a.action + (a.params?.x !== undefined ? `@${a.params.x},${a.params.y}` : '')).join('，')}）` : '') +
							`，视口坐标=${JSON.stringify((st.question?.opts ?? []).map((o) => [o.letter, o.sx ?? null, o.sy ?? null]))}` +
							// 单页多题下同时打出文档坐标：两者不一致说明还没换算到视口，
							// 一致且小于视口高才说明滚动已生效。
							(this._isMultiMode()
								? `，文档坐标=${JSON.stringify((st.question?.opts ?? []).map((o) => [o.letter, o.docY ?? null]))}` +
									`，scrollY=${Number(this._pageMetrics?.scrollY) || 0}`
								: ''),
						'info'
					);

					// 空动作 = 协同模式的正常结果（本来就不点击）。
					//
					// 旧代码无条件把空数组丢给
					// validateSequence，它返回 EMPTY_SEQUENCE 错误 →
					// 走 FAILED 分支 → 重试 3 次 → paused/error。
					// 而协同模式**已经拿到答案了**（实测 answer=A），
					// 却因为"没有动作"被判失败 —— 这是把设计当故障。
					//
					// 所以这里在 validateSequence 之前就分流：
					// 空数组 + 有答案 = 正常结束（出答案、等人操作）。
					if (actions.length === 0) {
						// 待确认的题是"刻意不动作"：题干可能配错，不做任何点击是正确的，
						// 必须按正常流程推进到下一题，不能当成异常去重试（会卡死）。
						const byDesign = Boolean(st.answer) || this._reviewSkipActive();
						this._apply({
							type: 'DECIDED',
							actions: [],
							// 有答案说明是刻意不动作（协同模式）；
							// 没答案且不是待确认题才是真异常，交给 pipeline 按原逻辑处理。
							noActionByDesign: byDesign,
						});
						break;
					}

					const checked = validateSequence(actions, {
						// 执行通道 ≠ 读题通道：web 通道只是「用 DOM 读题」，
						// 点击仍由引擎在屏幕坐标上物理执行（坐标由 DOM 换算成屏幕像素）。
						// 若按 profile.channel='web' 校验，click_point/click_role 会被判 WRONG_CHANNEL。
						channel: 'screen',
						roles: Object.keys(this.zoneMap),
						// 屏幕尺寸用于拦「坐标离谱」的动作（实测 (999999,999999) 曾被放行）
						screen: this.screenSize ?? null,
					});
					if (!checked.ok) {
						this._apply({ type: 'FAILED', reason: checked.error.message });
					} else {
						this._apply({ type: 'DECIDED', actions: checked.actions });
					}
				} else if (phase === PHASE.ACT) {
					await this._actCurrent();
				} else if (phase === PHASE.VERIFY) {
					await this._verifyCurrent();
				} else {
					break;
				}
			} catch (err) {
				const tripped = this.failureStreak.fail(err?.message ?? String(err));
				this.log(`阶段 ${phase} 异常：${err?.message ?? err}`, 'error');
				this._apply({ type: 'FAILED', reason: err?.message ?? String(err), failureStreakTripped: tripped });
			}

			this._emit();
			if (this.state.run === RUN_STATE.PAUSED) {
				try {
					await this.engine.panic();
				} catch {
					/* ignore */
				}
				this._startManualWatch();
				break;
			}
			await sleep(DEFAULTS.captureIntervalMs);
		}
		this._emit();
	}

	/* ── 各阶段实现 ───────────────────────────────────── */

	async _capture() {
		const region = this._regionOf('question');
		const shot = await this.engine.screenshot(region);
		let progress = null;
		const progRegion = this._regionOf('progress');
		// 读不到题号不算致命，验证阶段会体现为失败
		if (progRegion) progress = await this._readProgressRetry(progRegion, '读题');
		return { hash: shot?.hash ?? null, progress, observation: shot };
	}

	async _parse() {
		this._trackBegin();
		this._step('read', 'active');
		// 每次解析重新判定：只有"候选形态可疑且无可推进队列"时置真
		this._reviewMustPause = false;

		// 单页多题：整页一次读完后排队消费，不逐题重新采集。
		// 这条路只在 DOM 读成功时走；失败时落到下面的逐题链路（含 OCR 兜底）。
		// 队列已排空说明整页答完，必须直接结束——不能再落回 OCR，
		// 否则会把"已答完"误判成"读不到题"。
		if (this._isMultiMode()) {
			if (!this.allQuestionsReader) {
				// 单页多题依赖"一次读出整页全部题目"，只有网页通道（CDP）能做到。
				// 桌面通道没有这个能力：继续走逐题链路会反复读同一题、永不前进，
				// 所以这里明确失败并给出可执行的改法，而不是死循环到预算耗尽。
				this.log(
					'单页多题需要网页通道（DOM 一次性读取整页题目）：当前不是网页通道，' +
						'请把「考试界面」改为网页，或把「答题页形态」改回「单页单题」',
					'error',
				);
				// 这是配置错误，不是偶发故障：重试多少次结果都一样，直接暂停等人改配置。
				this._apply({ type: 'PAUSE', reason: PAUSE_REASON.ERROR });
				return null;
			}
			const q = await this._nextMultiQuestion();
			if (q) return q;
			if (this.state.run === RUN_STATE.DONE) return null;
		}

		// 网页通道：结构化读题优先；不自洽或连不上则记录原因并回退 OCR
		if (this.structReader) {
			let r = await this.structReader().catch(() => null);
			this._rememberNavCandidates(r);

			// 零候选：大概率题目还没完全进入视口（翻页/滚动中）。
			// 真实滚动一次后原地重读——比直接回退 OCR 更准，也不会把非考题内容带进来。
			// 允许失败：连不上/滚动未生效时 scrollRetry 返回 null，下面仍按原 r 走。
			if (
				r &&
				!r.ok &&
				r.suggestScroll === 'zero' &&
				typeof this.structReader.scrollRetry === 'function' &&
				this.profile?.actions?.allowScroll !== false
			) {
				this.log('结构化读题零候选，尝试滚动后重读', 'warn');
				const retried = await this.structReader.scrollRetry().catch(() => null);
				if (retried) {
					r = retried;
					this._rememberNavCandidates(retried);
				}
			}

			if (r?.ok) {
				this.log(`结构化读题成功（${r.question.qtype}，${r.question.opts.length} 个选项）`, 'info');
				// paged 也要学习页面形态：配方库只在 multi 分支写入的话，
				// paged 运行全程没有任何记录，运行页永远显示"未识别"。
				if (r.raw) this._rememberShape(r.raw);
				// 记下题目身份与题号，供翻页验证比对
				this._lastQuestionKey = r.question.questionKey ?? null;
				if (Array.isArray(r.question.prog)) this.state.progressBefore = r.question.prog;
				if (this._track) {
					this._track.prog = Array.isArray(r.question.prog) ? r.question.prog : null;
					this._track.qtype = QTYPE_TEXT[r.question.qtype] ?? r.question.qtype ?? '';
				}
				this._step('read', 'done', `页面结构 · ${r.question.opts.length} 个选项`);
				return {
					...r.question,
					_complete: true,
					_incompleteReasons: [],
					_scrolled: false,
					// 待确认语义的唯一标记：读题成功即"不需要复核"，
					// 显式给值避免下游按 undefined 猜测。
					needsReview: false,
					reviewReason: '',
				};
			}

			// 多候选：滚动重试对这种情况没用（视口里本来就混了多个候选，不是没看全）。
			// 不整体回退 OCR——直接采用已有候选（位置优先：取 visibleGroups[0]）。
			//
			// 采用前必须做健全性检查：候选本身自相矛盾（选项正文不足、字母不连续、
			// 选项没有可点控件、控件与正文数量不一致、控件被遮挡、题干过短）时，
			// 取第一个只是位置猜测，把它交给作答链路会得到一个看似合理的错答案。
			if (r && !r.ok && r.suggestScroll === 'multi' && r.question) {
				const sanity = assessCandidateSanity(r);
				this._lastQuestionKey = r.question.questionKey ?? null;
				if (Array.isArray(r.question.prog)) this.state.progressBefore = r.question.prog;
				if (this._track) {
					this._track.prog = Array.isArray(r.question.prog) ? r.question.prog : null;
					this._track.qtype = QTYPE_TEXT[r.question.qtype] ?? r.question.qtype ?? '';
				}
				const why = r.reasons.join('；');
				if (sanity.suspect) {
					// 待确认语义统一由 needsReview/reviewReason 表达。
					//
					// 这条降级路径刻意转人工暂停，而不是像"题干序号不符"那样标完继续：
					// 跳过依赖页面能自己前进（单页多题由队列推进，逐题由点击翻页推进），
					// 而这里既没有队列也没有可点击的下一题——页面不动，下一轮就会重读到
					// 同一个可疑候选，无限空转。所以本次解析必须暂停，不能跳过。
					this._reviewMustPause = true;
					this.log(
						`结构化读题候选不唯一且形态可疑（${sanity.reason}${why ? `：${why}` : ''}），` +
							`已标记待确认并转入人工`,
						'warn',
					);
					this._step('read', 'warn', '页面结构可疑，待人工确认');
					return {
						...r.question,
						_complete: false,
						_incompleteReasons: r.reasons,
						_scrolled: false,
						needsReview: true,
						reviewReason: `候选形态可疑（${sanity.reason}）`,
					};
				}
				this.log(`结构化读题候选不唯一（${why}），形态健全，按位置优先降级作答`, 'warn');
				this._step('read', 'warn', `页面结构（降级） · ${r.question.opts.length} 个选项`);
				return {
					...r.question,
					_complete: true,
					_incompleteReasons: r.reasons,
					_scrolled: false,
					needsReview: false,
					reviewReason: '',
				};
			}

			// 零候选滚动重试后仍无可用候选，或其他不自洽原因：回退 OCR。
			// OCR 之后若仍拿不到题目，_parse 末尾的 `if (!parsed) return null;`
			// 会让上层按现有"转人工并提示"逻辑处理——这里不需要新增兜底。
			this.log(r ? `结构化读题不自洽（${r.reasons.join('；')}），回退 OCR` : '结构化读题不可用，回退 OCR', 'warn');
		}

		// 回退 OCR 时清掉上一次的按钮候选：坐标是上一题页面上量的，
		// 题目换了位置就变了，拿旧坐标点比退化成滚动更危险。
		this._navCandidates = [];
		// 识别范围：目标窗口存在时用窗口内容区（手圈区只用于排除/定位，见 _readUnionRegion）
		const union = this._readUnionRegion();
		const offset = union ? [union[0], union[1]] : [0, 0];

		// 排除区：把自己单独圈过的 timer 区从识别结果里剔掉。
		//
		// 为什么必须有：绝大多数人把「整块内容区」圈成 all，
		// 而这块包含页面顶部的「剩余时间 32:43」。于是 OCR 题干变成
		//   "剩余时间32:43模拟考试系统1. 根据《印刷业管理条例》…"
		// 后果一：题干**每秒都在变** → 题库标准化后永远对不上，命中率归零；
		// 后果二：那串与题目无关的字会把解析器带偏。
		// 用户本来就单独圈过 timer 区（用于悬浮窗显示），按它的坐标剔掉即可，
		// 不必要求用户重画 all 区去避开 —— 那每改一次都要重圈。
		const excludeRegions = [];
		const timerZone = this._regionOf('timer');
		if (timerZone && union) {
			// 只在与识别范围有交集时才传，避免传一堆无用区域
			const [tx, ty, tw, th] = timerZone;
			const [ux, uy, uw, uh] = union;
			if (tx < ux + uw && tx + tw > ux && ty < uy + uh && ty + th > uy) {
				excludeRegions.push([tx, ty, tw, th]);
			}
		}

		let res = await this.engine.ocr({
			region: union,
			offset,
			engine: this.profile?.ocr?.engine || 'auto',
			excludeRegions: excludeRegions.length ? excludeRegions : undefined,
		});
		let parsed = res?.parsed;

		// ── 题目完整性门禁──────────────────────────
		// 长题被截断时解析器"不会报错"，它会以为题目就这么几个选项，
		// 然后按错误假设一路答下去。静默的错误比直接失败糟得多。
		// 策略：先判定完整性；不完整且值得滚动时，让引擎滚动拼接后重解析；
		//       仍不完整则明确标记，交给上层转人工，绝不假装题目是完整的。
		let completeness = checkQuestionComplete(parsed);
		// 选项区贴着窗口下沿 → 下面可能还有选项（页面能滚动时，最后一项在屏幕外，
		// 界面上只看到 3 个）。这种页面没有题型标签，"选项数不足"那档兜不住，
		// 不拦住就会拿屏幕上能看到的几个选项当完整题目去作答（静默答错）。
		const optZone = this.zoneMap?.options;
		const winRect = this._winRect;
		if (optZone && winRect && winRect.h) {
			const zoneBottom = optZone.y + optZone.h;
			const winBottom = winRect.y + winRect.h;
			if (zoneBottom >= winBottom - 40 && (parsed?.opts ?? []).length > 0) {
				completeness = {
					complete: false,
					reasons: [...(completeness.reasons || []), '选项区已贴到窗口底部，可能还有选项在屏幕外'],
					suggestScroll: true,
				};
			}
		}
		// 选项没有字母前缀（页面选项是纯文字）时，**没法从字母断号判断完整性**：
		// 屏幕上只看到 3 个、实际有 4 个，字母序号也一样看不出。
		// 唯一可靠的办法是滚下去读一次，看有没有更多 —— 这类页面一律做这次确认。
		// 确认后若选项数没变，就认为题目就这么多（不是永久判不完整）。
		const virtualLetters = parsed?._virtual_letters === true;
		if (virtualLetters && completeness.complete) {
			completeness = {
				complete: false,
				reasons: ['选项无字母前缀，需滚动确认是否还有更多选项'],
				suggestScroll: true,
				scrollIsCheck: true,
			};
		}
		let scrolled = false;

		if (!completeness.complete && completeness.suggestScroll && this.profile?.actions?.allowScroll !== false) {
			try {
				this.log(`题目不完整（${completeness.reasons.join('；')}），尝试滚动补全`, 'warn');
				const fuller = await this.engine.scrollCapture({ region: union, maxShots: 4 });
				// 滚动补全会把页面留在采样的最后一帧 —— 不管结果有没有被采用，
				// 页面位置都被我们弄乱了，必须标记（下一步动作前还原）。
				this._scrollDirty = true;
				if (fuller?.parsed) {
					const fullerComplete = checkQuestionComplete(fuller.parsed);
					// 只在"确实更完整"时才替换：别让滚动把好结果弄坏
					const gotMore = (fuller.parsed.opts ?? []).length > (parsed?.opts ?? []).length;
				this.log(
					`滚动补全：原来 ${(parsed?.opts ?? []).length} 个选项，` +
					`滚动后 ${(fuller.parsed.opts ?? []).length} 个` +
					` [${(fuller.parsed.opts ?? []).map((o) => String(o.text ?? '').slice(0, 10)).join(' | ')}]` +
					`（${gotMore ? '采用滚动后的结果' : '未增加，保留原结果'}）`,
					'info',
				);
					if (gotMore || (fullerComplete.complete && !completeness.scrollIsCheck)) {
						parsed = fuller.parsed;
						completeness = fullerComplete;
						scrolled = true;
						res = fuller;
					}
				}
			} catch (err) {
				this.log(`滚动补全失败：${err?.message ?? err}`, 'warn');
			}
			// 滚动只是**确认**手段（选项无字母前缀时）：滚完选项数没变，
			// 说明题目就这么多 —— 不能一直判不完整，否则这类页面永远做不了。
			if (completeness.scrollIsCheck) {
				completeness = {
					complete: true,
					reasons: [],
					suggestScroll: false,
				};
				this.log(`滚动确认后选项数未增加，按当前读到的选项作答`, 'info');
			}
		}

		if (!parsed) return null;

		// 读题诊断：识别范围 + 读到的选项。
		// 为什么必须打出来：读不到选项的问题排查了多轮，每次都要靠反推
		// （"到底读到了几行、选项是哪些、范围对不对"）——日志里没有就无从判断。
		this.log(
			`读题：范围=${JSON.stringify(union)} 选项=${(parsed.opts ?? []).length} 个` +
			` [${(parsed.opts ?? []).map((o) => String(o.text ?? '').slice(0, 10)).join(' | ')}]` +
			` 题干=${String(parsed.stem ?? '').slice(0, 30)}`,
			'info',
		);

		// 滚动补全把页面留在了采样的最后一帧 —— 标记为"位置被我们弄乱了"，
		// 下一步动作（点下一题）之前会还原回顶部。
		// 否则后面的动作全在错误的位置上：按钮坐标漂移（点不到）、
		// 题号滚出视口（读不到）。

		let question = {
			...parsed,
			stem: String(parsed.stem ?? ''),
			opts: Array.isArray(parsed.opts) ? parsed.opts : [],
			// 完整性结论随题目一起传下去，供上层决定「能不能直接作答」
			_complete: completeness.complete,
			_incompleteReasons: completeness.reasons,
			_scrolled: scrolled,
			_ocrMs: res?.ms,
			_engine: res?.engineUsed,
		};

		// ── DOM 补救（S4）─────────────────────────────────────
		//
		// 为什么是「补救」而不是「替代」：
		//   网页考试常有弹窗、广告、浮层，纯 DOM 会被污染；
		//   而 OCR 通用但会有字形误识。两者结合才对：
		//      OCR 打底 → 可疑时 → DOM 纠正 → 合并
		//
		// 关键约束：
		//   · 只在 shouldUseDom 为真时才连浏览器（不能每题都连，太慢）
		//   · domReader 失败一律忽略，保持 OCR 结果（补救不能变成新的故障点）
		question = await this._applyDomAssist(question);
		if (this._track && Array.isArray(question.prog)) this._track.prog = question.prog;
		this._step('read', question._complete === false ? 'warn' : 'done', `OCR 识别 · ${question.opts.length} 个选项`);
		return question;
	}

	/**
	 * OCR 结果可疑时，用页面 DOM 纠正。
	 *
	 * 做成 try/catch 全包：DOM 通道是**额外**能力，
	 * 它挂了不能影响主答题流程。失败就静默回退到 OCR 结果。
	 */
	async _applyDomAssist(question) {
		if (!this.domReader) return question;
		const need = shouldUseDom(question, {
			threshold: this.profile?.answer?.confidenceThreshold ?? 0.8,
		});
		// 配置里强制开启（channel=web + domAssist=true）时，即使 OCR 看着正常也纠正一次
		const forced =
			this.profile?.channel === 'web' && this.profile?.answer?.domAssist === true;
		if (!need.need && !forced) return question;

		try {
			this.log(
				`OCR 结果可疑（${need.reasons.join('；') || '强制'}），尝试用页面 DOM 纠正`,
				'warn'
			);
			const dom = await this.domReader(question);
			if (!dom) {
				this.log('DOM 补救未取到可用题目，继续用 OCR 结果', 'warn');
				return question;
			}
			const merged = mergeDomResult(question, dom);
			this.log('DOM 补救成功，已用页面真实文本纠正题干/选项', 'info');
			return merged;
		} catch (err) {
			// 补救失败不是致命错误 —— 继续保持 OCR 结果
			this.log(`DOM 补救失败（忽略，继续用 OCR）：${err?.message ?? err}`, 'warn');
			return question;
		}
	}

	/** 内容区：优先 all（整块），其次 question。 */
	_contentRegion() {
		return this._regionOf('all') ?? this._regionOf('question');
	}

	/** 当前这道题是否因"题干序号不符"被跳过自动作答。 */
	_reviewSkipActive() {
		return Boolean(this.state?.question?.needsReview);
	}

	async _resolve(question) {
		if (!question) return { answer: null, source: 'none' };
		// 待确认题（题干序号与位置不符 / 候选形态可疑）：这题的题干可能配错了题，
		// 任何自动答案都不可信。不调模型、不查题库、不点击。
		if (question.needsReview) {
			const ordinal = this._multiIndex + 1;
			const why = question.reviewReason || '题干序号与位置不一致';
			// 本次解析没有可推进的队列（见 _parse 的多候选降级分支）：跳过等于原地
			// 重读同一题。不带 reviewSkip 即落入 pipeline 既有的
			// 「无法确定答案 → 暂停（unknown_question）」分支，转人工。
			const mustPause = this._reviewMustPause === true;
			this._reviewMustPause = false;
			if (mustPause) {
				this.log(`第 ${ordinal} 题待确认（${why}），停止自动作答，请人工判断`, 'warn');
				this._step('model', 'warn', '形态可疑，已暂停待人工确认');
				return {
					answer: null,
					source: 'needs-review',
					review: true,
					reason: why,
					lowConfidence: false,
				};
			}
			this.log(
				`第 ${ordinal} 题题干序号不符（${why}），` + `已标记待确认，跳过自动作答`,
				'warn',
			);
			this._step('model', 'warn', '题干序号不符，待确认');
			// 队列下标必须在这里推进：pipeline 只负责推进"阶段"，
			// 它不知道单页多题的队列结构；不在这里推进就会永远停在同一题。
			this._multiMarkDone(question);
			// reviewSkip 是给 pipeline 的显式信号：不暂停、直接推进到下一题。
			return {
				answer: null,
				source: 'needs-review',
				review: true,
				reviewSkip: true,
				reason: why,
			};
		}
		const gate = this._resolveGate(question);
		if (gate) return gate;
		// 低置信处理：review（默认）= 照常作答并标记待复核；pause = 停下等人工
		const reviewMode = this.profile.answer?.lowConfidenceMode === 'pause' ? 'pause' : 'review';
		// 题库优先（快、免费、可离线）：高置信命中时完全不需要调模型
		this._step('bank', 'active');
		const fromBank = await this._resolveFromBank(question, reviewMode);
		if (fromBank) return fromBank;
		this._step('bank', 'done', this.profile.answer?.useBank === false || !this.bankMatcher ? '未启用' : '未命中');
		if (!this._modelUsable()) return { answer: null, source: 'none' };
		return (await this._resolveFromModel(question, reviewMode)) ?? { answer: null, source: 'none' };
	}

	/** 作答前的门禁：单题超时、题目不完整。命中则直接返回转人工结果。 */
	_resolveGate(question) {
		// 单题超时：直接放弃这题，别让一道题拖死整场
		if (this._questionTimeExceeded()) {
			this.log('单题等待超时，转人工', 'warn');
			return { answer: null, source: 'timeout' };
		}
		// 不完整的题绝不交给模型：基于缺失选项给出的"看似合理"答案比没有答案更危险
		if (question._complete === false) {
			const why = (question._incompleteReasons || []).join('；') || '题目不完整';
			this.log(`题目不完整，拒绝作答：${why}`, 'warn');
			return { answer: null, source: 'incomplete', lowConfidence: true, confidence: 0, reason: why };
		}
		return null;
	}

	/** 题库通道。命中返回结果；未命中/未启用返回 null。 */
	async _resolveFromBank(question, reviewMode) {
		if (this.profile.answer?.useBank === false || !this.bankMatcher) return null;
		const hit = this._matchBank(question);
		if (!hit) return null;
		const autoAccept = hit.confidence === 'high' || hit.confidence === 'medium-high';
		this.log(`题库${hit.confidence}命中：${hit.answer}（${hit.reason}）`, autoAccept ? 'info' : 'warn');
		// 不在这里记 question 预算：要等本题真正答完（见 _verifyCurrent），
		// 否则 maxQuestions=1 时答案刚出就会被 gateAction 判成预算用尽而拦下动作。
		const conf = hit.confidence === 'high' ? 0.95 : hit.confidence === 'medium-high' ? 0.85 : 0.55;
		const label = `题库${BANK_CONF_TEXT[hit.confidence] ?? hit.confidence}`;
		this._step('bank', autoAccept ? 'done' : 'warn', `${label}：${hit.answer}`);
		this._step('model', 'skip', '题库已给出答案');
		this._markAnswer({ answer: hit.answer, label, review: !autoAccept, confidence: conf, reason: hit.reason });
		if (autoAccept) await this._calibrateAgainstBank(question, hit.answer);
		return {
			answer: hit.answer,
			confidence: conf,
			source: `bank:${hit.confidence}`,
			// 中置信及以下：review 模式照常作答（已记入待复核），pause 模式转人工
			lowConfidence: !autoAccept && reviewMode === 'pause',
			reason: hit.reason,
		};
	}

	/** 校准模式：题库高置信答案视为标准答案，让模型再答一次统计各档位实际正确率（额外消耗 token）。 */
	async _calibrateAgainstBank(question, answer) {
		if (this.profile.answer?.calibrate !== true || !this.solver) return;
		try {
			const r = await this.solver.solve(question, { webSearch: this.profile.answer?.webSearch === true });
			if (r?.ok) this._recordCalib(r, answer);
		} catch (err) {
			this.log(`[calib] 校准作答失败（忽略）：${err?.message ?? err}`, 'warn');
		}
	}

	/** 模型是否可用。不可用时显式记录原因，否则无法区分"没有模型"和"模型答错"。 */
	_modelUsable() {
		if (this.profile.answer?.useModel === false) {
			this.log('模型未启用（useModel=false），跳过', 'info');
			this._step('model', 'skip', '未启用');
			return false;
		}
		if (!this.solver) {
			this.log('模型不可用（solver 为空，宿主未提供 ctx.llm），跳过', 'warn');
			this._step('model', 'warn', '模型不可用');
			return false;
		}
		return true;
	}

	/** 模型通道。成功返回结果；暂停返回 paused；失败返回 null。 */
	async _resolveFromModel(question, reviewMode) {
		this._step('model', 'active', `${this._modelLabel(null)} 思考中`);
		// 视觉通道：图形题的文字部分常信息不足，配了 figure 区时把截图一并交给视觉模型
		const figureRef = await this._captureFigure();
		const r = await this.solver.solve(question, {
			webSearch: this.profile.answer?.webSearch === true,
			hints: this.profile.prompts?.answer ?? '',
			imageAttachment: figureRef,
			hasFigure: Boolean(figureRef),
		});
		// 等待期间点了暂停：丢弃这次结果，不作答、不记统计
		if (this._paused) {
			this._step('model', 'skip', '已暂停，丢弃本次模型结果');
			this.log('暂停期间返回的模型结果已丢弃');
			return { answer: null, confidence: 0, source: 'paused', lowConfidence: true, reason: '用户暂停' };
		}
		this._recordModelStats(r);
		if (!r?.ok) {
			this.log(`模型求解失败：${r?.error ?? '未知'}`, 'warn');
			this._step('model', 'warn', `${this._modelLabel(r)} 求解失败`);
			return null;
		}
		return this._acceptModelAnswer(r, reviewMode);
	}

	/** 累计模型调用统计，并在日志里列出各模型的作答以便核对投票。 */
	_recordModelStats(r) {
		const tokens = Number(r?.totalTokens ?? 0) || 0;
		this._modelStats.calls += 1;
		this._modelStats.tokens += tokens;
		if (!r?.ok) this._modelStats.failed += 1;
		this.log(`模型调用统计：累计 ${this._modelStats.calls} 题，本题 ${tokens} tokens，累计 ${this._modelStats.tokens} tokens`, 'info');
		if (Array.isArray(r?.votes) && r.votes.length > 1) {
			const parts = r.votes.map((t, i) => {
				const who = `${i === 0 ? '主模型' : `模型${i + 1}`} ${t?.model ?? '?'}`;
				const what = t?.ok ? (t.value ?? '空') : t?.cancelled ? '已取消' : `失败(${t?.error ?? '未知'})`;
				return `${who}: ${what}`;
			});
			this.log(`各模型作答：${parts.join(' ｜ ')}`, 'info');
		}
		// token 为 0 时记一次宿主返回的 usage 字段名，便于排查宿主实际给了什么
		if (!(tokens > 0) && !this._usageLogged) {
			this._usageLogged = true;
			this.log(`token 为 0，宿主 usage 字段：${this.solver?.lastUsageShape ?? '未收到 finish 事件'}`, 'warn');
		}
	}

	/** 采纳模型答案：按阈值判定是否待复核，更新步骤与答案标记。 */
	_acceptModelAnswer(r, reviewMode) {
		this.budget.record(r.totalTokens ?? 0);
		const threshold = this.profile.answer?.confidenceThreshold ?? DEFAULTS.confidenceThreshold;
		const low = Number(r.confidence ?? 0) < threshold;
		this.log(`模型作答：${r.answer}，置信度 ${r.confidence ?? '?'}（阈值 ${threshold}）${low ? '，低于阈值将转人工' : ''}`, low ? 'warn' : 'info');
		const confText = Number.isFinite(Number(r.confidence)) ? Number(r.confidence).toFixed(2) : '?';
		const modelName = this._voteSummary(r);
		this._step('model', low ? 'warn' : 'done', `${modelName} · ${r.answer} · ${confText}${low ? ' 待复核' : ''}`);
		this._markAnswer({ answer: r.answer, label: `模型 ${modelName} ${confText}`, review: low, confidence: r.confidence, reason: r.reason });
		// question 预算推迟到本题答完再记（同题库通道）
		return {
			answer: r.answer,
			confidence: r.confidence,
			source: r.source,
			// review 模式：低置信也照常作答，已记入待复核清单
			lowConfidence: low && reviewMode === 'pause',
			reason: r.reason,
		};
	}

	/** 多模型作答时，悬浮窗一行只放汇总，各模型答案逐行列出。单模型直接返回模型名。 */
	_voteSummary(r) {
		const votes = Array.isArray(r.votes) ? r.votes : [];
		if (votes.length <= 1) return this._modelLabel(r);
		const okVotes = votes.filter((v) => v?.ok);
		const same = okVotes.filter((v) => v.value === r.answer).length;
		const fail = votes.length - okVotes.length;
		for (const v of votes) {
			const m = String(v?.model ?? '?').slice(0, 24);
			this._step('model', v?.ok ? 'done' : 'warn', `  ${m} → ${v?.ok ? v.value : '失败'}`);
		}
		return fail
			? `${votes.length} 模型 ${fail} 失败 · ${same}/${okVotes.length} 同答`
			: `${votes.length} 模型 ${same}/${votes.length} 同答`;
	}

	/** 用题库匹配当前题。matcher 由宿主注入，Runner 不关心题库实现。 */
	/**
	 * 截取图形区并入库，返回可直接放进消息的 ImageAttachmentRef。
	 *
	 * 为什么需要这个：图形题（流程图/表格/电路图）的**关键信息在图里**，
	 * OCR 只能读到题干文字与选项，读不出图。实测 Q5
	 * 「下图所示流程图中，缺失的环节应当是：」——
	 * 题干完全不提缺失什么，只有看图才知道是「承印验证 → ??? → 交付印刷」。
	 *
	 * 为什么不能直接传 base64：
	 * 查 DSH 源码确认，ImageBlock 的形状是
	 *     { type:'image', attachment: ImageAttachmentRef }
	 *   而 ImageAttachmentRef 必须由 attachments 服务入库后颁发
	 *   （`{attachmentId, mediaType, bytes, width, height}`）。
	 *   llm.stream 不接受内联 dataUrl —— 第一版写成 `{type:'image',source:dataUrl}`
	 *   是错的，会被静默忽略（模型看不到图，图形题必然答错且不报错）。
	 *
	 * 设计取舍：
	 *   * 只截 figure 区（不截全屏）—— 全屏混着 DSH 界面和无关文字，
	 *     既费 token 又干扰模型；
	 *   * maxWidth 700 —— 足够看清流程框里的字，又不至于输入过大；
	 *   * 任何一步失败都返回 null，**不让截图故障拖垮整题**：
	 *     没有图时模型至少还能凭文字作答，转人工也比抛异常好。
	 *
	 * @returns {Promise<object|null>} 入库后的 ImageAttachmentRef，失败为 null
	 */
	async _captureFigure() {
		const zone = this.zoneMap?.figure;
		if (!zone) return null;

		// 没有 attachments 服务就没法入库 —— 这种情况下视觉通道不可用。
		// 明确记一条日志，而不是让调用方以为"附图成功但模型没看懂"。
		const attachments = this.attachments;
		if (!attachments?.saveImages) {
			this.log('未接入附件服务（ctx.attachments），图形题按纯文字作答', 'warn');
			return null;
		}

		try {
			const shot = await this.engine.screenshot({
				region: [zone.x, zone.y, zone.w, zone.h],
				maxWidth: 700,
			});
			if (!shot?.dataUrl?.startsWith('data:image')) {
				this.log('图形区截图未返回可用图片，本题按纯文字作答', 'warn');
				return null;
			}

			// dataUrl → 原始字节
			const base64 = shot.dataUrl.slice(shot.dataUrl.indexOf(',') + 1);
			const data = new Uint8Array(Buffer.from(base64, 'base64'));

			const [ref] = await attachments.saveImages([
				{ data, mediaType: 'image/png', name: 'figure.png' },
			]);
			if (!ref?.attachmentId) {
				this.log('图形截图入库失败（未返回附件引用），本题按纯文字作答', 'warn');
				return null;
			}
			this.log(`图形已入库（${ref.width}x${ref.height}, ${ref.bytes}B），走视觉通道`);
			return ref;
		} catch (err) {
			this.log(`图形区处理失败（${err?.message ?? err}），本题按纯文字作答`, 'warn');
			return null;
		}
	}

	_matchBank(question) {
		if (!this.bankMatcher) return null;
		try {
			const r = this.bankMatcher(question);
			if (!r || !r.ok) return null;
			return r;
		} catch (err) {
			this.log(`题库匹配异常：${err?.message ?? err}`, 'warn');
			return null;
		}
	}

	/** 把答案转成动作序列。这是"操作模型"最终落地的地方。
	 *
	 * 修正：答案不再是"必然是字母"的字符串。
	 *  文本答案（北京）和数字答案（3.14）如果走旧逻辑，会被
	 *  `String(answer).split('')` 当成一串要点的"选项字母"，
	 *  一个都匹配不上 —— 症状是"识别对了、但一个选项都没点"，
	 *  而且没有任何报错。所以这里必须按答案类型分派。
	 */
	_decide(question, answer) {
		if (!question || !answer) return [];
		// 第二道防线：待确认题即使被传入了答案也不能产生任何点击。
		// _recalcAfterScroll 等路径会直接调 _decide，不经过 _resolve 的拦截。
		if (question.needsReview) return [];
		const actions = [];
		const opts = question.opts ?? [];

		// 单页多题：点击坐标必须由「文档坐标 − 当前 scrollY」实时推导。
		// 队列里的 sx/sy 是采集那一刻算的，滚动后全部失效；直接沿用会让
		// 第 N 题的点击落到屏幕外（坐标校验拒绝）或点到别的题上。
		const livePoint = (opt) => this._multiLivePoint(opt);

		// 用统一的答案类型模型判定，避免各处各判一套
		const parsed = parseAnswer(answer, { optionCount: opts.length });

		if (parsed.kind === ANSWER_KIND.BOOL) {
			// 判断题：按选项文字找「正确/错误」，找不到再按第一/第二个选项
			const opt = opts[boolOptionIndex(opts, parsed.bool)];
			const pt = livePoint(opt);
			if (pt) {
				actions.push({ action: 'click_point', params: pt, expect: { option_checked: true, letter: opt.letter } });
			}
		} else if (parsed.kind === ANSWER_KIND.CHOICE) {
			// 字母题：逐个点选
			for (const letter of parsed.letters) {
				const opt = opts.find((o) => o.letter === letter);
				const pt = livePoint(opt);
				if (pt) {
					actions.push({ action: 'click_point', params: pt, expect: { option_checked: true, letter } });
				}
			}
			if (actions.length === 0) {
				// 一个选项都没点上 = 必然错题。必须显式报出来，
				// 否则会静默跳题，用户以为"跑完了"。
				this.log(`答案 ${parsed.value} 在本题选项里找不到对应项，跳过点击`, 'warn');
			}
		} else {
			// 文本 / 数字答案：需要往输入框里打字。
			// 当前通道还没有"填答输入框"的动作（BACKLOG B-9 同类缺口），
			// 所以**明确拒绝并转人工**，而不是假装点了点什么。
			this.log(
				`这道题的答案是${parsed.kind === ANSWER_KIND.NUMBER ? '数字' : '文本'}「${parsed.value}」，` +
					`需要填进输入框；当前还不支持自动填写，转人工`,
				'warn'
			);
			return [];
		}

		// 单页多题：先确保目标题在视口内，再点选项；不产生任何翻页动作。
		if (this._isMultiMode()) {
			const pre = this._multiScrollAction(question, this._pageMetrics);
			if (pre) {
				// 坐标是采集那一刻的，滚动后就失效了。这里只发滚动，
				// 由 _verifyCurrent 在滚动生效后重读页面、按新 scrollY 重算点击坐标，
				// 再把点击动作交给下一轮执行。
				this._multiPending = question;
				return [pre];
			}
			this._multiPending = null;
			return actions;
		}

		return this._navActions(actions);
	}

	/**
	 * 单页多题：在点击选项之前，先把目标题精确滚到视口内。
	 *
	 * 整页上百题时，DOM 采集到的是"采集那一刻的视口坐标"，离视口很远的题
	 * 直接点击会落到屏幕外（坐标校验会拒绝）。这里按目标题的文档坐标、
	 * 当前滚动位置与视口高度算出需要滚多少，让目标落在视口偏上位置
	 * （约 40% 高度），给"题干在选项上方"留出可见空间。
	 *
	 * ⚠ 引擎的 scroll 参数是 Windows 滚轮单位（正数向上、负数向下，一格 120），
	 * 不是像素。所以像素距离必须换算成滚轮格数，否则滚动量完全不对。
	 *
	 * @param {object} question 当前题（opts[] 含 docY / viewportY）
	 * @param {{scrollY:number, viewportHeight:number, viewportWidth:number, scrollHeight:number}} page 采集到的页面度量
	 * @returns {{action:string, params:object, expect:object}|null}
	 */
	_multiScrollAction(question, page = {}) {
		// page 可能为 null（还没整页读过，或读失败）：统一归一成空对象再取默认值
		const metrics = page && typeof page === 'object' ? page : {};
		const viewH = Number(metrics.viewportHeight) || Number(this.screenSize?.h) || 900;
		const viewW = Number(metrics.viewportWidth) || Number(this.screenSize?.w) || 1200;
		const scrollY = Number(metrics.scrollY) || 0;
		const scrollH = Number(metrics.scrollHeight) || 0;

		// 目标题的文档 y 区间：优先用 docY，缺失时用视口坐标 + 当前滚动量回推
		const ys = (question?.opts ?? [])
			.map((o) => (Number.isFinite(o?.docY) ? o.docY : Number.isFinite(o?.viewportY) ? o.viewportY + scrollY : null))
			.filter((v) => Number.isFinite(v));
		if (ys.length === 0) return null;
		const topDoc = Math.min(...ys);
		const bottomDoc = Math.max(...ys) + 24; // 选项行高按 24 估，够判定"是否完全可见"

		// 安全边距：留出 100px 或视口 8%（取大者），避免贴边时被固定页头/页脚挡住
		const margin = Math.max(100, Math.round(viewH * 0.08));
		const visibleTop = topDoc - scrollY;
		const visibleBottom = bottomDoc - scrollY;
		if (visibleTop >= margin && visibleBottom <= viewH - margin) {
			// 已经完全在视口安全区内，不滚
			return null;
		}

		// 期望目标落在视口 40% 高度处
		const targetViewportY = Math.round(viewH * 0.4);
		let dyPx = Math.round(topDoc - scrollY - targetViewportY);

		// 页面能滚动的范围有限：滚到底仍够不到时，滚到最底并交给调用方判断是否放弃
		const maxScroll = Math.max(0, scrollH - viewH);
		const nextScroll = Math.max(0, Math.min(maxScroll, scrollY + dyPx));
		dyPx = Math.round(nextScroll - scrollY);
		if (dyPx === 0) {
			// 已经贴边且无法再滚：目标确实进不了视口
			return null;
		}

		// 像素 → Windows 滚轮单位：正数向上、负数向下，一格 120。
		// 内容要往下走（dyPx > 0）等价于滚轮向"下"滚，即负值。
		//
		// 一格滚动多少像素由系统"每次滚动行数"与页面滚动容器共同决定。按 120px/格
		// 换算（偏保守：实际通常滚得更多），宁可一次不到位再由 _recalcAfterScroll
		// 补滚一轮，也不要按更小的系数换算——那会超调，把目标甩到视口上方后还得反向回滚。
		const PX_PER_WHEEL = 120;
		const wheels = Math.max(1, Math.round(Math.abs(dyPx) / PX_PER_WHEEL));
		// 必须夹紧到动作参数表声明的范围（scroll.dy 是 [-5000, 5000]）：
		// 用户先把页面滚到底再开始、或队列与页面严重错位时，原始格数会远超上限，
		// 校验直接判 OUT_OF_RANGE，3 次失败后整轮以 error 暂停。
		const raw = -Math.sign(dyPx) * wheels * 120;
		const boundedWheel = Math.max(-5000, Math.min(5000, raw));

		this.log(
			`滚动：dy=${boundedWheel} 格（目标 docY=${Math.round(topDoc)}，当前 scrollY=${scrollY}，视口高=${viewH}）`,
			'info',
		);

		return {
			action: 'scroll',
			params: {
				dy: boundedWheel,
				// 滚轮作用在视口中心的内容区，而不是窗口左上角（那里可能是页头/侧栏）
				x: Math.round(viewW / 2),
				y: Math.round(viewH / 2),
			},
			// 标记必须放在 expect 里：validateSequence 只按白名单重建信封
			// （action/params/expect/timeout_ms/risk/note），写在顶层的自定义字段
			// 会被丢掉，_verifyCurrent 就认不出这是"为定位而滚"的滚动，
			// 于是把滚动成功当成本题验证通过、直接进入下一题，点击被丢弃。
			expect: { any_change: true, nav_scroll_for: 'multi' },
		};
	}

	/**
	 * 单页多题：按当前滚动位置实时算出某个选项的点击坐标。
	 *
	 * 队列里的 sx/sy 是"采集那一刻"的屏幕坐标；页面滚动后它就不再指向该选项。
	 * 这里用文档坐标 docY 减去当前 scrollY 得到实时视口位置，再叠加窗口偏移与
	 * dpr 还原成屏幕坐标——三者缺一不可，否则窗口不在屏幕原点时整体偏移。
	 *
	 * paged 模式不受影响：那里每题重新采集，sx/sy 就是当前有效值。
	 *
	 * @param {object} opt 选项（含 docY 或 viewportY、sx/sy）
	 * @returns {{x:number, y:number}|null}
	 */
	/**
	 * 算出某个选项的最终点击坐标。
	 *
	 * 坐标来源分两条：multi 用文档坐标实时推导，paged 直接用采集时的 sx/sy。
	 * 无论走哪条，**输出前都要过一遍屏幕合理性校验** —— 上游的 sx/sy 可能是
	 * 由哨兵 origin 算出来的（浏览器窗口最小化时 screenX/screenY 会返回异常值），
	 * 而这里无法区分"上游已经净化过"还是"上游是脏的"。只在输出端兜一次，
	 * 才能保证不会把 -21093 这类坐标交给引擎。
	 *
	 * 校验不通过返回 null，调用方据此跳过点击而不是点到一个必然错误的位置。
	 *
	 * @param {object} opt 选项
	 * @returns {{x:number, y:number}|null}
	 */
	_multiLivePoint(opt) {
		if (!opt) return null;
		const metrics = this._pageMetrics ?? {};

		if (!this._isMultiMode()) {
			// paged：坐标由采集时算好，这里只做输出前校验
			if (!Number.isFinite(opt.sx) || !Number.isFinite(opt.sy)) return null;
			return this._sanePoint({ x: opt.sx, y: opt.sy });
		}

		const scrollY = Number(metrics.scrollY) || 0;
		const dpr = Number(metrics.dpr) || 1;
		// origin 是"视口左上角在屏幕上的位置"。超出合理范围就当作"不知道"，退回不偏移。
		const originX = saneOrigin(metrics.originX);
		const originY = saneOrigin(metrics.originY);

		// 文档纵坐标：优先 docY；缺失时用采集时的视口坐标 + 当时的 scrollY 回推
		let docY = Number.isFinite(opt.docY) ? opt.docY : null;
		if (docY === null && Number.isFinite(opt.viewportY)) {
			docY = opt.viewportY + (Number(metrics.collectedScrollY) || 0);
		}
		if (docY === null) {
			// 两个坐标都没有：退回 sx/sy，同样过输出校验
			if (!Number.isFinite(opt.sx) || !Number.isFinite(opt.sy)) return null;
			return this._sanePoint({ x: opt.sx, y: opt.sy });
		}

		const viewportY = docY - scrollY;
		// 横向：docX 缺失时用 sx 反推视口 x。
		// sx 可能是脏的（上游用哨兵 origin 算的），所以反推结果同样要过输出校验；
		// 不在这里对 sx 单独净化——净化的正确做法是"不知道就不偏移"，
		// 而反推公式需要的是真实 origin，猜错反而更糟。交给输出端统一判定。
		const viewportX = Number.isFinite(opt.docX)
			? opt.docX - (Number(metrics.scrollX) || 0)
			: Number.isFinite(opt.sx)
				? opt.sx / dpr - originX
				: 0;

		return this._sanePoint({
			x: Math.round((originX + viewportX) * dpr),
			y: Math.round((originY + viewportY) * dpr),
		});
	}

	/**
	 * 输出前的屏幕合理性校验。
	 *
	 * 只拦"量级上不可能"的坐标（哨兵 origin 污染的典型症状是 -21093 这类值），
	 * **不拦"当前不在视口内"的坐标** —— 单页多题里目标题在视口外是正常状态，
	 * 由滚动流程负责把它带进来；在这里按视口范围拦截会把每一道待滚动的题都判死。
	 *
	 * @param {{x:number, y:number}} pt
	 * @returns {{x:number, y:number}|null}
	 */
	_sanePoint(pt) {
		const { x, y } = pt;
		if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
		// 绝对量级兜底：任何真实桌面坐标都不会到这个量级
		if (Math.abs(x) > 10000 || Math.abs(y) > 10000) return null;
		return pt;
	}

	/**
	 * 推进到下一题的动作，追加到 actions 后返回。
	 *
	 * paged 模式分三层，按可靠性从高到低尝试：
	 *   层一 click_role：用户在面板里圈过 next 区域，坐标固定但可靠（人工确认过位置）；
	 *   层二 click_point：按页面当前 DOM 里「下一题」文案现算坐标 —— 题干/选项长度变化
	 *        会让页面总高度变化，固定坐标随之漂移，这一层每次读题都重新定位；
	 *   层三 scroll：前两层都拿不到可用目标时退化成滚动一屏。
	 * 三层最终都发 click_point/scroll 给引擎，差异只在坐标从哪来；
	 * 验证统一用 page_changed（题号/题干身份变化），与动作来源无关。
	 *
	 * 层一"存在但已失效"（固定坐标随页面高度漂移）时不能原地重发同一坐标：
	 * _navLayerFallback 记录上一次翻页失败后应跳过的层，使重试逐级降级
	 * role → dom → scroll，而不是把同一个失效坐标连点到底。
	 */
	_navActions(actions = []) {
		// 单页多题：整页题目已一次性读出并排队，没有"翻页"这回事。
		// 直接返回，不产生 click_role / 文案定位 / 滚动推进。
		if (this._isMultiMode()) {
			this._navLayer = null;
			return actions;
		}
		// 已在最后一题：选完就结束，不再点「下一题」
		if (this._onLastQuestion()) return actions;
		// 推进到下一题：两种答题页形态
		//   paged = 单页单题：点「下一题」按钮，用题号验证确实翻页了
		//   multi = 单页多题：整页多题，按题坐标滚动定位；没有题号可验证
		//           （整页没有 4/72 这种标记），所以验证降级为"画面确实变了"。
		const nav = this.profile.navigation ?? {};
		const mode = normalizeNavMode(nav.mode);

		// 理论上 _isMultiMode() 已在上面 return；这里保留分支是为了兼容
		// "多题模式但 allQuestionsReader 不可用"时退化成滚动推进的旧行为。
		if (mode === 'multi') {
			this._navLayer = 'scroll';
			const step = Number(nav.scrollStepPx) || 520;
			actions.push({
				action: 'scroll',
				params: { dy: -step, x: 0, y: 0 },
				expect: { any_change: true },
			});
			return actions;
		}

		// 层一：配置里的下一题角色。上一次翻页已验证失败时跳过这一层——
		// 同一坐标重发只会得到同样的结果。
		const nextRole = this.profile.actions?.nextRole ?? 'next';
		if (this._navLayerFallback !== 'dom' && this._navLayerFallback !== 'scroll' && this.zoneMap[nextRole]) {
			this._navLayer = 'role';
			actions.push({ action: 'click_role', params: { role: nextRole }, expect: { page_changed: true }, timeout_ms: 5000 });
			return actions;
		}

		// 层二：页面里现找「下一题」文案按钮
		if (this._navLayerFallback !== 'scroll') {
			const cand = this._pickNextButtonCandidate();
			if (cand) {
				this._navLayer = 'dom';
				this.log(`按页面文案定位「${cand.text}」(${cand.sx},${cand.sy})`, 'info');
				actions.push({ action: 'click_point', params: { x: cand.sx, y: cand.sy }, expect: { page_changed: true }, timeout_ms: 5000 });
				return actions;
			}
		}

		// 层三：退化成滚动一屏
		this._navLayer = 'scroll';
		this.log('没有可用的「下一题」按钮（既未圈选，页面也没找到对应文案），退化为滚动推进', 'warn');
		const step = Number(nav.scrollStepPx) || 520;
		// 引擎的 scroll 是"先把指针移到 (x,y) 再发滚轮"，所以 (x,y) 必须落在
		// 页面内容区。用 (0,0) 会把滚轮发到屏幕左上角——窗口不在原点时
		// 那里是桌面或别的应用，滚轮事件落不到页面上，any_change 恒为 false。
		// 这里取内容区中心（区域存在时用它，否则退回屏幕中心）。
		const content = this._contentRegion();
		const point = content
			? { x: Math.round(content[0] + content[2] / 2), y: Math.round(content[1] + content[3] / 2) }
			: { x: Math.round((Number(this.screenSize?.w) || 1200) / 2), y: Math.round((Number(this.screenSize?.h) || 900) / 2) };
		actions.push({ action: 'scroll', params: { dy: -step, x: point.x, y: point.y }, expect: { any_change: true } });
		return actions;
	}

	/**
	 * 缓存最近一次结构化读题得到的「下一题」按钮候选（坐标已换算成屏幕物理像素）。
	 * 读题时缓存、决策时使用：_decide 是同步的，不能在里面异步读页面，
	 * 而 _parse 阶段已经完整读过一次，直接复用即可。
	 * @param {{nextButtonCandidates?: Array<{text:string, sx:number, sy:number}>}} parsed
	 */
	_rememberNavCandidates(parsed) {
		// 读题失败（连不上/解析空）时不要清空：上一题的候选至少还能给出一个
		// 大致位置，比直接退化成滚动更有用。
		if (!parsed || typeof parsed !== 'object') return;
		const list = Array.isArray(parsed.nextButtonCandidates) ? parsed.nextButtonCandidates : [];
		this._navCandidates = list.filter((c) => Number.isFinite(c?.sx) && Number.isFinite(c?.sy));
	}

	/** 取一个可用的「下一题」按钮候选；没有则返回 null。 */
	_pickNextButtonCandidate() {
		const list = Array.isArray(this._navCandidates) ? this._navCandidates : [];
		return list[0] ?? null;
	}

	/** 这一动是不是「推进到下一题」（点 next 按钮或滚动推进）。 */
	_isNavAction(action) {
		if (!action) return false;
		if (action.action === 'click_role') return action.params?.role === (this.profile.actions?.nextRole ?? 'next');
		// 层二的 click_point 靠 expect.page_changed 与点选项区分；
		// 层三滚动推进用 any_change，也走同一条提示路径
		return action.expect?.page_changed === true || (action.action === 'scroll' && action.expect?.any_change === true);
	}

	/**
	 * 翻页验证失败时提示用户去面板补圈 next 区域。
	 *
	 * 层一（人工圈选过区域）失败说明固定坐标已漂移，提示的是"将改用页面文案定位"；
	 * 层二/层三失败说明文案定位也没拿到目标，提示的是"去手动圈选"。
	 * scroll 模式是用户主动选的整页滚动策略，本来就不需要 next 按钮，不提示。
	 * 同一层只提示一次，避免重试把日志刷满。
	 */
	_warnNavFallbackOnce() {
		if (normalizeNavMode((this.profile.navigation ?? {}).mode) === 'multi') return;
		const layer = this._navLayer ?? 'scroll';
		if (this._navWarnedLayer === layer) return;
		this._navWarnedLayer = layer;
		if (layer === 'role') {
			this.log('「下一题」固定坐标未生效（页面高度变化会让按钮位置漂移），改用页面文案动态定位', 'warn');
			return;
		}
		const why =
			layer === 'dom'
				? '页面里按文案定位到的「下一题」按钮点击后没有翻页'
				: '没有可用的「下一题」按钮，已退化为滚动，滚动后题号没有变化';
		this.log(`${why}。建议在面板里手动圈选「下一题按钮」区域（角色 next），固定坐标比文案匹配更可靠`, 'warn');
	}

	/**
	 * 翻页这一动验证失败后降级到下一层，并就地替换待重试的动作。
	 *
	 * 重试由 pipeline 按 pendingActions[actionIndex] 原样重发，不会重新调用
	 * _navActions —— 只设置标记而不替换动作，重试仍然会点同一个失效坐标。
	 * 因此这里必须同时做两件事：记住要跳过的层，并把当前动作换成下一层生成的。
	 *
	 * 降级顺序 role → dom → scroll，到 scroll 为止（它已是最后兜底）。
	 * @param {object} action 刚刚验证失败的翻页动作
	 */
	_degradeNavLayer(action) {
		if (action?.expect?.page_changed !== true) return;
		const current = this._navLayer;
		if (current === 'role') this._navLayerFallback = 'dom';
		else if (current === 'dom') this._navLayerFallback = 'scroll';
		else return; // 已是 scroll 兜底，没有更低的层可退

		const replaced = this._navActions([]).filter((a) => this._isNavAction(a));
		const next = replaced[replaced.length - 1];
		if (!next) return;
		const idx = this.state.actionIndex;
		if (!Array.isArray(this.state.pendingActions) || !this.state.pendingActions[idx]) return;
		this.state.pendingActions = this.state.pendingActions.map((a, i) => (i === idx ? next : a));
	}

	async _actCurrent() {
		const action = this.state.pendingActions[this.state.actionIndex];
		if (!action) return;

		// 高风险动作再过一次闸（状态可能在循环中被改）
		const gate = gateAction({
			state: this.state.run,
			pauseReason: this.state.pauseReason,
			allowAutoSubmit: this.profile.answer?.allowAutoSubmit === true,
			submitConfirmed: this.ticket.isGranted(),
			budget: this.budget.limits,
			used: this.budget.used,
			actionRisk: requiresApproval(action) ? 'high' : 'low',
		});
		if (!gate.allowed) {
			this.log(`动作被门禁拦下：${gate.code}（${action.action}）`, 'warn');
			this._apply({ type: 'PAUSE', reason: gate.code.startsWith('SUBMIT') ? PAUSE_REASON.SUBMIT_GATE : PAUSE_REASON.ERROR });
			return;
		}

		const isClick = action.action === 'click_point' || action.action === 'click_letter';
		if (isClick) this._step('click', 'active', '点击中');
		else this._step('next', 'active', '翻页中');
		// 点击前先取一次各选项处的颜色当基线。
		// 选中态判据要靠"和基线比变了没有"，不能写死颜色：有的系统选中是绿/蓝，
		// 有的（这个日文应用）是粉/红色，写死判据就永远读不出选中态，
		// 表现是"点对了却说没有任何选项处于选中态"，然后一直重试点同一个点。
		if (isClick) await this._snapshotOptionColors();
		// 选项是滚动后才出现的（页面能滚动时屏幕外的最后一项）：
		// 它的坐标属于**那一帧**的画面，当前视口里点它必然点空。
		// 点之前先把页面滚回那一帧。
		// 注意：点完**不能**立刻归位 —— 后面还要验证选中态，
		// 页面一归位就采不到那个选项的变化了。归位放在翻页动作之前。
		const isOptionClick = isClick && Boolean(action?.expect?.letter);
		if (isOptionClick) await this._scrollBackForTarget(action);
		// 翻页（点下一题）之类不针对选项的动作：先把页面还原回顶部，
		// 否则按钮坐标是漂的（点不到），题号也滚出了视口（读不到）。
		else await this._restoreScrollHome();
		const region = this._regionOf('question');
		const envelope = this._materialize(action);
		const res = await this.engine.act(envelope, {
			region,
			settleMs: this.profile.actions?.clickIntervalMs ?? DEFAULTS.actionSettleMs,
		});

		this.log(`执行 ${action.action}：${res?.ok === false ? '失败 ' + (res?.error?.message ?? res?.reason ?? '') : '已发出'}`, res?.ok === false ? 'warn' : 'info');
		if (isClick) {
			const moreClicks = this.state.pendingActions
				.slice(this.state.actionIndex + 1)
				.some((a) => a.action === 'click_point' || a.action === 'click_letter');
			const ans = this._trackAnswer?.answer;
			if (res?.ok === false) this._step('click', 'warn', '点击失败');
			else this._step('click', moreClicks ? 'active' : 'done', ans ? `已点 ${String(ans).split('').join('、')}` : '已点击');
		} else {
			this._step('next', res?.ok === false ? 'warn' : 'done', res?.ok === false ? '翻页失败' : '已翻页');
		}
		// 把执行回执留在状态里，供 verify 使用
		this._lastAct = res;
		this._apply({ type: 'ACTED', observation: res ?? {} });
	}

	/**
	 * 把页面滚回顶部（读题时的位置）。
	 *
	 * 为什么必须还原：滚动补全把页面留在采样的最后一帧（往往最底下），
	 * 之后按钮坐标全部漂移（"下一题"固定坐标点不到），题干也滚出了视口
	 * （下一题读不到题号）。页面位置既然是我们自己弄乱的，就该由我们还原。
	 */
	async _restoreScrollHome() {
		if (!this._scrollDirty) return;
		this._scrollDirty = false;
		const region = this._readUnionRegion();
		if (!region || typeof this.engine.scrollHome !== 'function') return;
		try {
			await this.engine.scrollHome({ region });
			this.log('已把页面滚回顶部（还原读题时的位置）', 'info');
		} catch (err) {
			this.log(`滚回顶部失败：${err?.message ?? err}`, 'warn');
		}
	}

	/**
	 * 点击前把页面滚回目标选项所在的那一帧，并**重新读一次坐标**。
	 *
	 * 为什么需要：滚动补全会把"滚动后才出现"的选项也读进来（页面能滚动时
	 * 屏幕外的最后一项）。那一项的坐标属于**那一帧**的画面，当前视口里点它
	 * 必然点空 —— 点空后选中态验证不通过，就会一直重试点同一个位置。
	 *
	 * 滚回去之后必须重读：滚轮一格实际滚多少像素并不固定（不同页面、
	 * 不同滚动容器都不一样），靠"滚 N 格"回到原位置并不保证像素级一致。
	 * 重读一次最稳 —— 读到的就是当前真实位置。
	 */
	async _scrollBackForTarget(action) {
		const letter = action?.expect?.letter;
		if (!letter) return;
		const opt = (this.state.question?.opts ?? []).find((o) => String(o.letter) === String(letter));
		const frame = Number(opt?._frame ?? 0);
		if (!frame) return;
		const region = this._readUnionRegion();
		if (!region || typeof this.engine.scrollToFrame !== 'function') return;
		try {
			this.log(`目标选项在第 ${frame + 1} 帧（滚动后才出现），先滚回该帧再点击`, 'info');
			await this.engine.scrollToFrame({ region, frame });
			this._scrollDirty = true;
			// 重读：拿到该选项在当前视口里的真实坐标
			const res = await this.engine.ocr({ region, offset: [region[0], region[1]] });
			const opts = res?.parsed?.opts ?? [];
			const fresh = opts.find((o) => String(o.letter) === String(letter));
			if (fresh) {
				const target = (this.state.question?.opts ?? []).find((o) => String(o.letter) === String(letter));
				if (target) {
					for (const k of ['sx', 'sy', 'rx', 'ry', 'rw', 'rh']) {
						if (fresh[k] !== undefined) target[k] = fresh[k];
					}
				}
				this.log(`已按第 ${frame + 1} 帧的真实坐标重新定位选项 ${letter}`, 'info');
			}
			// 画面变了，重新采基线
			await this._snapshotOptionColors();
		} catch (err) {
			this.log(`滚回第 ${frame + 1} 帧失败：${err?.message ?? err}`, 'warn');
		}
	}

	/**
	 * 读题时用的识别范围。
	 *
	 * 优先用**目标窗口的内容区**，而不是用户手圈的区域并集：
	 *   · 手圈区可能没圈全（实测：options 区从 x=780 起，而选项文字从 x=740
	 *     就开始了 —— 只盖住文字右半截，OCR 读出来全是残字）；
	 *   · 手圈区存的是绝对坐标，窗口移动/改尺寸后就整体偏了
	 *     （无 rel 的区域不会随窗口换算）；
	 *   · 而窗口内容区永远包含当前可见的全部内容，滚动时内容在窗口内移动，
	 *     读窗口就总能读到当前视口里的所有选项。
	 *
	 * 手圈区仍然有用：timer 区（从识别结果里排除）、progress 区（读题号）、
	 * 按钮区（翻页定位）。这些是"点哪里"，不是"读哪里"。
	 *
	 * 没有目标窗口（网页通道）时才退回手圈并集。
	 */
	_readUnionRegion() {
		const win = this._winRect;
		if (win && Number(win.w) > 0 && Number(win.h) > 0) {
			return [win.x, win.y, win.w, win.h];
		}
		const region = this._contentRegion();
		const optsRegion = this._regionOf('options');
		return region && optsRegion ? unionRegion(region, optsRegion) : region || optsRegion;
	}

	async _verifyCurrent() {
		const action = this.state.pendingActions[this.state.actionIndex];
		const expect = action?.expect ?? {};
		const obs = {};

		// 单页多题：刚执行的是一条"把目标题滚进视口"的滚动。
		// 滚动后旧坐标全部失效，必须重读页面、按新 scrollY 重算点击坐标，
		// 再把点击动作排进队列——不能拿滚动前的坐标去点。
		if (expect?.nav_scroll_for === 'multi' && this._multiPending) {
			await this._recalcAfterScroll();
			return;
		}

		// 画面哈希（any_change 用）
		obs.hashBefore = this._lastAct?.beforeHash ?? this.state.hashBefore;
		obs.hashAfter = this._lastAct?.afterHash ?? null;

		// 题号（page_changed 用）
		if (expect.page_changed) {
			obs.progressBefore = this.state.progressBefore;
			const progRegion = this._regionOf('progress');
			// 网页通道：翻页后重新结构化读题，用页面题号确认；控件组 name 变化也算翻页
			const after = this.structReader ? await this.structReader().catch(() => null) : null;
			if (after?.question?.prog) {
				obs.progressAfter = after.question.prog;
			} else if (after?.question?.questionKey && this._lastQuestionKey && after.question.questionKey !== this._lastQuestionKey) {
				// 题号读不到但题目身份已变：视为已翻页。
				// 总数取极大值：这个值会写回 progressBefore，[-1,-1] 会让下一题被误判为最后一题
				obs.progressAfter = [-1, Number.MAX_SAFE_INTEGER];
			} else if (progRegion) {
				obs.progressAfter = await this._readProgressRetry(progRegion, '翻页验证');
			}
			// 题号读不到时改看题干：题干变了说明已经翻页。
			// 不做这一步，验证失败后的重试会再点一次「下一题」，每次重试都多翻一页，
			// 表现为连续跳题、提前到最后一题交卷。
			if (!obs.progressAfter && (await this._stemChanged())) {
				this.log('题号读不到，但题干已变化，按已翻页处理', 'info');
				obs.progressAfter = [-1, Number.MAX_SAFE_INTEGER];
				if (!obs.progressBefore) obs.progressBefore = [-2, Number.MAX_SAFE_INTEGER];
			}
		}

		// 选中态（option_checked 用）：
		//   网页通道优先用结构化读题重新查一次真实 DOM 选中态（el.checked），
		//   比"点击坐标颜色采样"可靠得多——很多页面选中后只是控件内部出现一个
		//   小圆点/勾号，大面积背景色完全不变，颜色采样（绿/蓝阈值）必然判不出来。
		//   structReader 不可用（桌面通道/连不上浏览器）或读不到这个字母时，
		//   才回退颜色采样，保持原有兜底行为不变。
		if (expect.option_checked) {
			obs.checkedLetters = await this._detectCheckedViaDom(expect.letter);
			if (obs.checkedLetters === null) {
				obs.checkedLetters = await this._detectChecked(action);
			}
		}

		const verdict = checkExpect(expect, obs);
		if (verdict.satisfied) {
			this.failureStreak.success();
			// 单页多题：这一动验证通过且是本题的最后一步 → 本题真的答完，推进队列。
			// 取题时不推进下标，只有这里推进，才能保证暂停恢复后重做未完成的题。
			if (this._isMultiMode() && this._isLastActionOfQuestion()) {
				this._multiMarkDone(this.state.question);
			}
			// 翻页成功后要清掉旧题号，避免下一题误用
			if (expect.page_changed && obs.progressAfter) {
				this.state.progressBefore = obs.progressAfter;
			}
			// 翻页成功了，解除「已提示过」的锁与降级标记：
			// 下一题重新从最可靠的层一开始尝试。
			if (expect.page_changed) {
				this._navWarnedLayer = null;
				this._navLayerFallback = null;
			}
		} else {
			this.failureStreak.fail(verdict.reason);
			if (this._isNavAction(action)) {
				this._warnNavFallbackOnce();
				// 翻页这一动失败：把当前层标记为不可用，并替换掉待重试的动作，
				// 让重试走下一层而不是原样重发同一个失效坐标。
				this._degradeNavLayer(action);
			}
		}

		// 终止判定（必须有，否则答完最后一题会无限循环）：
		//   ① 这是最后一题（翻页**之前**就已在最后一题）
		//   ② 预算耗尽（token / 题数）
		//   ③ 时间耗尽（单题超时已由求解器处理；这里判总时长）
		//   ④ 翻页后题号连续没变（说明页面卡住 / 已到末尾）
		//
		// ⚠ 判据必须用 progressBefore，不能用 progressAfter。
		//   原写法看翻页之后 `progressAfter[0] >= progressAfter[1]`：
		//   从第 N-1 题点「下一题」之后页面就停在 N/N 了，
		//   于是这一动被判成「到顶」，**第 N 题从来没被作答**。
		//   表现为「跑一跑就结束，最后一题永远是空的」。
		const onLastPage =
			expect.page_changed &&
			Array.isArray(obs.progressBefore) &&
			obs.progressBefore.length === 2 &&
			obs.progressBefore[0] >= obs.progressBefore[1];

		// 最后一题的特殊处理：页面已经没有「下一题」可翻，点下去题号必然不变。
		// 若这里还按「验证失败 → 重试 3 次 → 暂停」处理，就会出现
		// 「已经答完全部题目，却报"验证连续失败"停下」（实测复现）。
		// 语义上：最后一题的点击只要成功执行了，本题就算完成 —— 不需要再翻页。
		if (onLastPage && verdict.satisfied === false && action?.expect?.page_changed) {
			// 把「翻页验证」降级为「本题已答完」：不重试、不报错。
			this.log('已在最后一题，翻页不可用；按本题完成处理', 'info');
			this._apply({
				type: 'VERIFIED',
				verdict: { satisfied: true, reason: 'last_page_no_next', checks: verdict.checks },
				done: true,
			});
			const handledNowLast = Number(this.state?.stats?.handled ?? 0);
			if (handledNowLast > this._lastHandled) {
				this.budget.recordQuestion();
				this._lastHandled = handledNowLast;
			}
			return;
		}

		// 卡住检测只在"翻页"这一动上判定：
		//   pageAttempted = 这一动本来就是翻页
		//   pageSucceeded = 翻页后题号真的变了
		// 点选项这类中间动作不参与 —— 否则多选题（4 个动作）会被误判成卡住。
		const pageAttempted = expect.page_changed === true;
		const pageSucceeded =
			pageAttempted &&
			Array.isArray(obs.progressBefore) &&
			Array.isArray(obs.progressAfter) &&
			(obs.progressBefore[0] !== obs.progressAfter[0] ||
				obs.progressBefore[1] !== obs.progressAfter[1]);

		this._trackStuckRepeats(pageAttempted, pageSucceeded);
		const timeUp = this._totalTimeExceeded();
		if (timeUp) {
			this.log('总时长已达上限，停止', 'warn');
		}

		this._apply({
			type: 'VERIFIED',
			verdict,
			done:
				onLastPage ||
				this.budget.exceeded() ||
				timeUp ||
				this._stuckRepeats >= 3 ||
				// 最后一题不翻页：最后一个动作通过即整场完成
				(verdict.satisfied && !pageAttempted && this.state.actionIndex >= this.state.pendingActions.length - 1 && this._onLastQuestion()),
		});

		// 本题答完才记 question 预算 —— 必须在 _apply 之后，
		// 因为 stats.handled 是 pipeline 在处理 VERIFIED 时增加的。
		// 用增量判断而不是猜"这一动是不是最后一步"：
		// pipeline 才是"本题完成"的唯一判定者，这里只跟随它。
		const handledNow = Number(this.state?.stats?.handled ?? 0);
		if (handledNow > this._lastHandled) {
			this.budget.recordQuestion();
			this._lastHandled = handledNow;
		}
	}

	/** 重新识别题干区域，与当前题题干比较；识别失败按未变化处理。 */
	async _stemChanged() {
		const before = String(this.state.question?.stem ?? '').replace(/\s+/g, '');
		const region = this._regionOf('question');
		if (!before || !region) return false;
		try {
			const res = await this.engine.ocr({ region, offset: [region[0], region[1]], engine: this.profile?.ocr?.engine || 'auto' });
			const after = String(res?.parsed?.stem ?? res?.text ?? '').replace(/\s+/g, '');
			if (!after) return false;
			const n = Math.min(20, before.length, after.length);
			return before.slice(0, n) !== after.slice(0, n) && !after.includes(before.slice(0, n));
		} catch {
			return false;
		}
	}

	/** 整场运行是否超时。0 表示不限。 */
	_totalTimeExceeded() {
		const limit = this.timeLimits.totalMs;
		if (!limit) return false;
		if (!this.startedAtMs) return false;
		return Date.now() - this.startedAtMs >= limit;
	}

	/** 单题是否超时。0 表示不限。返回 true 时应放弃该题转人工。 */
	_questionTimeExceeded() {
		const limit = this.timeLimits.perQuestionMs;
		if (!limit) return false;
		if (!this.questionStartedAtMs) return false;
		return Date.now() - this.questionStartedAtMs >= limit;
	}

	/** 连续 3 次读到同一道题，说明页面没动，不能再点下去。
	 *
	 * ⚠ 只在「本题的所有动作都做完、且题号确实没变」时累积。
	 *
	 *  原实现没有这道门，每验证一个动作就累加一次。而一道题本来就有多个动作：
	 *    单选题 = 点选项 + 点下一题 = 2 个动作
	 *    多选题 = 点 3 个选项 + 点下一题 = 4 个动作
	 *  于是「同一道题的 4 个动作」被当成「同一道题连续读了 4 次」，
	 *  `_stuckRepeats >= 3` 成立 → done=true → **答完 1 题就整场结束**。
	 *  这正好解释了「点两题就又结束了」：多选题（ABD）在第 1~2 题就会触发。
	 *
	 *  正确语义是「翻页之后题号仍没变」才算卡住，所以：
	 *    · 只看收尾那一动（翻页 = page_changed），
	 *    · 且必须真的翻页尝试过（否则纯点击不算卡）。
	 *  未翻页的动作一律返回，不累计也不清零 —— 清零会把前面的累积抹掉。
	 */
	_trackStuckRepeats(pageAttempted, pageSucceeded) {
		// 还没走到"翻页"这一动：既不算卡住，也不该重置累积
		if (!pageAttempted) return;
		const key = this._questionKey(this.state.question);
		if (!key) return;
		if (pageSucceeded) {
			// 确实翻页成功 = 换题了，清零
			this._stuckRepeats = 0;
			this._lastQuestionKey = key;
			this.questionStartedAtMs = Date.now();
			return;
		}
		if (key === this._lastQuestionKey) {
			this._stuckRepeats += 1;
		} else {
			this._stuckRepeats = 0;
			this._lastQuestionKey = key;
			this.questionStartedAtMs = Date.now();
		}
	}

	/** 读题号，失败隔 400ms 再读一次；仍失败时把引擎返回写进日志，便于区分区域偏移与识别失败。 */
	async _readProgressRetry(region, stage) {
		let last = null;
		// 题号位数会变（1/12 → 10/12），按单位数时的宽度圈的区域会把末位截掉；读取时向右放宽
		const [rx, ry, rw, rh] = region;
		const wide = [rx, ry, Math.round(rw * 2.2), rh];
		for (let i = 0; i < 2; i++) {
			try {
				last = await this.engine.readProgress(wide, { engine: this.profile?.ocr?.engine || 'auto' });
				const prog = last?.ok && Array.isArray(last.progress) ? last.progress : null;
				if (prog && this._plausibleProgress(prog)) return prog;
				if (prog) last = { ...last, rejected: `题号 ${prog.join('/')} 与已知总数 ${this._maxTotal} 不符` };
			} catch (err) {
				last = { error: err?.message ?? String(err) };
			}
			if (i === 0) await sleep(400);
		}
		const raw = JSON.stringify(last ?? null).slice(0, 200);
		this.log(`${stage}：读不到题号，区域=${JSON.stringify(region)}，引擎返回=${raw}`, 'warn');
		return null;
	}

	/** 题号合理性：当前题不超过总数，总数不小于已见过的最大总数（截断的「10/1」会被拦下）。 */
	_plausibleProgress(prog) {
		const [cur, total] = prog;
		if (!(cur > 0 && total > 0 && cur <= total)) return false;
		if (this._maxTotal && total < this._maxTotal) return false;
		this._maxTotal = Math.max(this._maxTotal || 0, total);
		return true;
	}

	/**
	 * 启动前的翻页配置体检：选了「点击按钮翻页」却没圈下一题区域时，
	 * 明确告知会依赖页面文案自动定位、失败则退化滚动 —— 而不是运行期
	 * 只表现为「画面无变化」让用户自己猜。
	 */
	_warnNavConfig() {
		const nav = this.profile.navigation ?? {};
		const mode = normalizeNavMode(nav.mode);
		if (mode !== 'paged') return;
		const nextRole = this.profile.actions?.nextRole ?? 'next';
		if (this.zoneMap[nextRole]) return;
		this.log(
			'你选择了「点击按钮翻页」，但还没有圈选「下一题按钮」区域：' +
				'将先按页面里的「下一题/下一页/Next」文案自动定位，找不到时退化为滚动。' +
				'若经常翻页失败，请在面板里手动圈选该按钮区域',
			'warn',
		);
	}

	/** 当前是否单页多题形态。 */
	_isMultiMode() {
		return normalizeNavMode((this.profile.navigation ?? {}).mode) === 'multi';
	}

	/**
	 * 单页多题：从整页队列里取下一题。
	 *
	 * 队列为空时先整页读一次（只读一次，不是每题读）。读成功后把每道题滚到视口内
	 * 再点击——题目在长页面里可能离当前视口很远，不滚动直接点会点到别处。
	 *
	 * 返回 null 表示这条路走不通（连不上 / 一题都没识别出来），由 _parse 回退逐题链路。
	 */
	async _nextMultiQuestion() {
		if (!Array.isArray(this._multiQueue)) {
			const read = await this.allQuestionsReader().catch(() => null);
			if (!read) {
				this.log('整页读题不可用，回退逐题读题', 'warn');
				this._rememberShape(null);
				return null;
			}
			this._rememberShape(read.raw);
			this._pageMetrics = read.metrics ?? null;
			if (!Array.isArray(read.questions) || read.questions.length === 0) {
				this.log('整页读题没识别出任何题目，回退逐题读题', 'warn');
				return null;
			}
			this._multiQueue = read.questions;
			this._multiIndex = 0;
			this.log(`单页多题：整页识别 ${read.questions.length} 题，逐题作答（不翻页）`, 'info');
			this._logQuestionSamples(read.questions);
			// 没拿到自己正文组的题数：这些题会回退到控件自带文本或跳过。
			// 数量偏大说明正文组与控件组对不上（页面结构变化、正文被拆分等），
			// 值得告警——否则表现为"题目少了"却查不出原因。
			if (Number(read.missingTextGroup) > 0) {
				this.log(
					`[struct] 有 ${read.missingTextGroup} 个题没匹配到自己的正文组（已回退控件文本或跳过）` +
						`，请检查页面正文结构`,
					'warn',
				);
			}
			// 题干读不到题号的题数：这些题无法做序号校验，等于「题干配错题」这道
			// 防线对它们整体失效。数量偏大说明页面用的是未支持的编号写法
			// （或根本没有编号），值得告警——否则表现为"全都正常"，实则毫无校验。
			// 只用于告警：不标记、不跳过，题目照常进队列。
			if (Number(read.uncheckedOrdinal) > 0) {
				this.log(
					`[struct] 有 ${read.uncheckedOrdinal} 个题的题干读不到题号，未做序号校验` +
						`（无法确认题干是否配错题，请检查页面编号格式）`,
					'warn',
				);
			}
		}

		if (this._multiIndex >= this._multiQueue.length) {
			// 队列消费完 = 整页答完。用 DONE 结束，不产生任何翻页动作。
			this.log(`单页多题：整页 ${this._multiQueue.length} 题已全部处理，结束`, 'info');
			this._apply({ type: 'DONE' });
			return null;
		}

		// 取题时**不推进**下标：推进必须等到这题真正作答完成（见 _multiMarkDone）。
		// 若在这里就 +1，一旦中途暂停（模型请求被取消、用户点停止），恢复后
		// 会从下一题继续，这道没作答的题就被永久跳过 —— 表现为"历史记录里少一题"。
		const currentQ = this._multiQueue[this._multiIndex];
		this._multiScrollRounds = 0;
		this._lastQuestionKey = currentQ.questionKey ?? null;
		const ordinal = this._multiIndex + 1;
		if (this._track) {
			this._track.prog = [ordinal, this._multiQueue.length];
			this._track.qtype = QTYPE_TEXT[currentQ.qtype] ?? currentQ.qtype ?? '';
		}
		this._step('read', 'done', `整页第 ${ordinal}/${this._multiQueue.length} 题`);
		// 每题作答前打题干前缀：人工核对"队列第 N 题"是否就是页面上正在显示的第 N 题。
		// 整页一次性采集的队列顺序与滚动后的实际位置可能错位，这一行是唯一的对照依据。
		this.log(
			`第 ${ordinal}/${this._multiQueue.length} 题「${String(currentQ.stem ?? '').replace(/\s+/g, ' ').slice(0, 20)}」`,
			'info',
		);
		return {
			...currentQ,
			_complete: true,
			_incompleteReasons: [],
			_scrolled: false,
			_multi: true,
		};
	}

	/** 当前这一动是不是本题的最后一个动作（后面没有待执行动作了）。 */
	_isLastActionOfQuestion() {
		const acts = this.state?.pendingActions ?? [];
		return this.state?.actionIndex >= acts.length - 1;
	}

	/**
	 * 单页多题：标记当前题已完成，把队列下标推进到下一题。
	 *
	 * 只在"这题真的答完"时调用（验证通过 / 最后一题收尾 / 明确跳过）。
	 * 取题时不推进下标，才能保证暂停恢复后重新处理未完成的题。
	 */
	_multiMarkDone(question) {
		if (!Array.isArray(this._multiQueue)) return;
		// 只推进与当前题匹配的那一格，避免重复调用把下标推过头
		const cur = this._multiQueue[this._multiIndex];
		if (cur && question && cur.questionKey && question.questionKey && cur.questionKey !== question.questionKey) {
			return;
		}
		if (this._multiIndex < this._multiQueue.length) this._multiIndex += 1;
	}

	/**
	 * 记录页面形态识别结果，供运行页状态行展示。
	 * 数据来源是签名 + 配方命中情况，随 runState 一起下发，不新开通道。
	 */
	_rememberShape(raw) {
		try {
			const shape = raw ? describeShape(raw) : '未识别';
			// 切换站点时清掉上一站的签名缓存：否则 A 站成功建立的签名会被
			// B 站的连续失败"背锅"降权，两站的记忆互相污染。
			const site = this._siteOf(raw);
			if (site && this._lastShapeSite && site !== this._lastShapeSite) {
				this._lastShapeSignature = null;
			}
			if (site) this._lastShapeSite = site;

			// raw 为空表示"这次根本没读到页面结构"（连不上/注入失败），是最常见的失败形态。
			// 此时没有本次签名，但失败记忆仍然要生效：优先用上一次成功识别到的签名
			// （同一页面在连续重试间签名不变），没有历史就用 'unknown' 单独归类。
			// 若在这里直接置空串，下面 `if (this.recipes && sig)` 恒假，
			// 失败记录就永远不会发生，配方库第 2 层等于死代码。
			const sig = raw ? signatureOf(raw) : this._lastShapeSignature || 'unknown';
			if (raw) this._lastShapeSignature = sig;
			// 命中已学过的读法：说明这个签名此前跑通过，可以优先复用。
			const hit = sig && this.recipes ? this.recipes.best(sig) : null;
			const learned = Boolean(hit);
			this._shapeInfo = {
				shape,
				signature: sig,
				learned,
				// 给前端的现成文案，避免前端再拼一次
				text:
					shape === '未识别'
						? '页面形态：未识别，已回退 OCR'
						: learned
							? `页面形态：${shape} · 已学习`
							: `页面形态：${shape}（未学习）`,
			};
			// 同时写进运行日志：排查时能直接从 .testdata/run.log 看到识别结果，
			// 不必再去面板上找那一行状态。
			const sigText = sig ? `（签名 ${sig}）` : '';
			const stateText =
				shape === '未识别' ? '未识别，已回退 OCR' : learned ? '已学习' : '未学习';
			this.log(
				shape === '未识别'
					? `页面形态：未识别，已回退 OCR${sigText}`
					: `页面形态：${shape} · ${stateText}${sigText}`,
				shape === '未识别' ? 'warn' : 'info',
			);

			// 配方库要真正被写入，否则 learned 永远是 false、第 2 层是死代码。
			// 每次成功识别都要 recordSuccess 累加 hits —— 只在"没记录时写一次"
			// 会让 hits 恒等于 1，而 best() 正是按 hits 降序排序，
			// 于是配方库退化成"见过/没见过"的布尔标记，失去"越用越可信"的意义。
			if (this.recipes && sig) {
				if (shape === '未识别') {
					this.recipes.recordFailure(sig, 'generic', '未识别出题目组');
				} else {
					this.recipes.recordSuccess(sig, { key: 'generic', shape, strategy: 'struct' });
				}
			}
		} catch {
			this._shapeInfo = { shape: '未识别', signature: '', learned: false, text: '页面形态：未识别，已回退 OCR' };
		}
	}

	/**
	 * 从采集结果里取出站点标识（域名）。取不到返回空串。
	 * 只用于判断"是否切换了页面来源"，不参与签名计算——签名必须与域名无关，
	 * 否则同一套模板换域名就学不到东西。
	 * @param {object} raw
	 * @returns {string}
	 */
	_siteOf(raw) {
		try {
			const u = new URL(String(raw?.url ?? ''));
			return u.hostname || '';
		} catch {
			return '';
		}
	}

	/**
	 * 单页多题：滚动执行完之后，重读页面并按新视口坐标重算点击。
	 *
	 * 为什么必须重读：点击坐标是"相对当前滚动位置"的视口坐标，
	 * 滚动一屏后原来的坐标就指向别的题目了。这里重读一次拿到新的
	 * scrollY 与控件矩形，把该题的点击动作按新坐标重建后替换待执行队列。
	 *
	 * 滚到底仍进不了视口时跳过该题并告警——不能反复重试同一个够不到的坐标，
	 * 否则会耗尽 failureStreak 的重试次数，把"坐标够不到"误报成"验证连续失败"。
	 */
	async _recalcAfterScroll() {
		const pending = this._multiPending;
		this._multiPending = null;

		const read = await this.allQuestionsReader().catch(() => null);
		if (!read || !Array.isArray(read.questions)) {
			this.log('滚动后重读失败，跳过该题以免用失效坐标点击', 'warn');
			this._skipMultiQuestion('滚动后重读失败');
			return;
		}
		this._pageMetrics = read.metrics ?? this._pageMetrics;

		// 用 questionKey（控件 name + 题干指纹）严格匹配同一道题。
		// 不拿题干做兜底：题干相近的两道题（如"…下列说法正确的是"）很容易撞上，
		// 匹配错了就会拿别人的坐标去点，表现为"答了但答错题"。
		const target = pending?.questionKey
			? read.questions.find((q) => q.questionKey === pending.questionKey) ?? null
			: null;

		if (!target) {
			this.log('滚动后重读没找到目标题，跳过该题', 'warn');
			this._skipMultiQuestion('重读未命中目标题');
			return;
		}

		// 目标是否真的进入了视口安全区
		const viewH = Number(this._pageMetrics?.viewportHeight) || Number(this.screenSize?.h) || 900;
		const margin = Math.max(100, Math.round(viewH * 0.08));
		const ys = (target.opts ?? []).map((o) => o.viewportY).filter((v) => Number.isFinite(v));
		if (ys.length === 0) {
			this.log('滚动后目标题没有可用坐标，跳过该题', 'warn');
			this._skipMultiQuestion('目标题无坐标');
			return;
		}
		const top = Math.min(...ys);
		const bottom = Math.max(...ys) + 24;
		if (top < 0 || bottom > viewH) {
			// 滚动后仍在视口外：一次滚动不足以走完距离（一格滚多少像素无法预知），
			// 继续再滚一轮，直到进入视口或用尽轮次。轮次用尽才跳过，
			// 避免"距离很远但方向正确"的题被误判为不可达。
			const rounds = Number(this._multiScrollRounds) || 0;
			if (rounds < 30) {
				this._multiScrollRounds = rounds + 1;
				const again = this._multiScrollAction(target, this._pageMetrics);
				if (again) {
					this.log(
						`目标仍在视口外（视口 ${top}~${bottom}，窗口高 ${viewH}），继续第 ${rounds + 1} 轮滚动`,
						'info',
					);
					this._multiPending = target;
					this.state.pendingActions = [again];
					this.state.actionIndex = 0;
					this.state.phase = PHASE.ACT;
					return;
				}
			}
			this.log(
				`滚动 ${rounds + 1} 轮后目标题仍在视口外（视口 ${top}~${bottom}，窗口高 ${viewH}），跳过该题`,
				'warn',
			);
			this._skipMultiQuestion('滚动后仍越界');
			return;
		}

		// 按新视口坐标重建点击动作
		const actions = this._decide(target, this.state.answer);
		if (!Array.isArray(actions) || actions.length === 0) {
			this.log('滚动后重建点击动作失败，跳过该题', 'warn');
			this._skipMultiQuestion('重建动作失败');
			return;
		}

		this._multiScrollRounds = 0;
		const idx = this.state.actionIndex;
		const head = Array.isArray(this.state.pendingActions) ? this.state.pendingActions.slice(0, idx) : [];
		this.state.pendingActions = [...head, ...actions];
		this.state.actionIndex = idx;
		this.state.attempt = 0;
		this.state.phase = PHASE.ACT;
		this.log(`滚动完成，按新视口坐标重算点击（${actions.length} 个动作）`, 'info');
	}

	/** 单页多题：跳过当前这道题，继续下一题，不消耗失败重试次数。 */
	_skipMultiQuestion(reason) {
		this.log(`跳过本题：${reason}`, 'warn');
		this._multiScrollRounds = 0;
		// 必须推进队列下标：否则所有走 skip 的路径都会回到同一题，永远出不去。
		if (Array.isArray(this._multiQueue) && this._multiIndex < this._multiQueue.length) {
			this._multiIndex += 1;
		}
		this.state.pendingActions = [];
		this.state.actionIndex = 0;
		this.state.attempt = 0;
		this.state.phase = PHASE.CAPTURE;
	}

	/**
	 * 整页读题成功后打样：前 3 题与第 50 题的题干摘要 + 选项数。
	 *
	 * 整页多题最容易出的错是"题干串题/雷同"——所有题共用同一个正文组，
	 * 题干一模一样，模型就会给同一个答案。这一行让人一眼看出识别是否正确，
	 * 并顺带检测重复题干（重复率过高说明容器边界或正文匹配有误）。
	 */
	/**
	 * 整页读题后的自检：样本打样 + 串题检测。
	 *
	 * 串题是整页多题最容易出、也最难察觉的错误：某几道题共用了同一个正文组，
	 * 题干一模一样，模型据此给出同样的答案，表面上"跑得很顺"。
	 * 因此**只要出现重复题干就必须告警**，不能设"重复率超过某比例才报"的阈值——
	 * 100 题里坏 6 题只占 6%，却已经意味着 6 题答非所问。
	 */
	_logQuestionSamples(questions) {
		try {
			const picks = [0, 1, 2, 49].filter((i) => i < questions.length);
			const parts = picks.map((i) => {
				const q = questions[i];
				const s = String(q?.stem ?? '').replace(/\s+/g, ' ').trim().slice(0, 24);
				return `第${i + 1}题「${s}」${(q?.opts ?? []).length}选项`;
			});
			if (parts.length) this.log(`[struct] 样本：${parts.join(' / ')}`, 'info');

			const stems = questions.map((q) => String(q?.stem ?? '').replace(/\s+/g, '').trim());
			const empty = stems.filter((s) => !s).length;
			if (empty > 0) {
				this.log(`[struct] 有 ${empty} 题题干为空，可能存在容器边界识别问题`, 'warn');
			}

			// 任何重复题干都告警，并列出具体是哪几题、共用了哪段题干，
			// 便于直接定位到页面结构问题而不是靠猜。
			const byStem = new Map();
			stems.forEach((s, i) => {
				if (!s) return;
				if (!byStem.has(s)) byStem.set(s, []);
				byStem.get(s).push(i + 1);
			});			const dupGroups = [...byStem.entries()].filter(([, idxs]) => idxs.length > 1);
			if (dupGroups.length > 0) {
				const dupCount = dupGroups.reduce((n, [, idxs]) => n + idxs.length, 0);
				// 最多列 3 组，避免日志刷屏；每组给出题干前 30 字与涉及的题号
				const detail = dupGroups
					.slice(0, 3)
					.map(([s, idxs]) => `「${s.slice(0, 30)}」→ 第 ${idxs.join('、')} 题`)
					.join('；');
				const more = dupGroups.length > 3 ? ` 等 ${dupGroups.length} 组` : '';
				this.log(
					`[struct] 题干重复（${dupCount}/${stems.length} 题共用 ${dupGroups.length} 段题干${more}），` +
						`可能串题或正文组匹配错误：${detail}`,
					'warn',
				);
			}

			// 题干序号自检：直接汇总 buildQuestions 已经判定好的 needsReview。
			//
			// 不再用"队列下标 vs 题干序号"重新比对：队列下标是"成功入队的第几题"，
			// 而题干序号是"页面上第几题"——一旦有题因解析失败没入队，两者天然错开，
			// 会造成"序号本身正确却报不一致"的假告警。
			const mismatched = questions
				.filter((q) => q.needsReview)
				.map((q, i) => `第${i + 1}条→${q.reviewReason || '序号不符'}`);
			if (mismatched.length > 0) {
				this.log(
					`[struct] 有 ${mismatched.length} 题的题干序号与题号不一致（题干可能配错题）：` +
						mismatched.slice(0, 5).join('、'),
					'warn',
				);
			}
		} catch {
			/* 诊断日志失败不影响运行 */
		}
	}

	/** 当前题号显示已是最后一题（如 12/12）。 */
	_onLastQuestion() {
		const p = this.state.progressBefore;
		return Array.isArray(p) && p.length === 2 && p[0] > 0 && p[1] > 0 && p[0] >= p[1] && p[1] < Number.MAX_SAFE_INTEGER;
	}

	/** 清掉与「当前题」绑定的跟踪状态。用户手动翻页后旧题号、旧题目标识都不再可信。 */
	_resetQuestionTracking() {
		this._lastQuestionKey = null;
		this._stuckRepeats = 0;
		this.questionStartedAtMs = Date.now();
	}

	/* ── 人工选择 ──────────────────────────────────────
	 * 题库/模型给不出答案而暂停时，监视选项选中态：用户选好后（选中集合连续几次不变）
	 * 由程序点下一题，用户无需自己翻页，避免页面与程序记录的题号错位。
	 */
	_startManualWatch() {
		this._stopManualWatch();
		if (this.profile.answer?.manualAutoNext === false) return;
		const reason = this.state.pauseReason;
		if (reason !== PAUSE_REASON.UNKNOWN_QUESTION && reason !== PAUSE_REASON.LOW_CONFIDENCE) return;
		const pendingQ = this.state.question;
		if (!(pendingQ?.opts ?? []).some((o) => o.sx !== undefined)) return;
		// 多选题要给用户逐个点选的时间
		const multi = /multi|多选/.test(String(pendingQ.qtype ?? ''));
		const need = multi ? MANUAL_STABLE_POLLS_MULTI : MANUAL_STABLE_POLLS;
		let last = '';
		let stable = 0;
		this.log('等待人工选择：选好后程序会自动点下一题', 'info');
		this._manualWatch = setInterval(async () => {
			if (this._manualBusy) return;
			this._manualBusy = true;
			try {
				if (this.state.run !== RUN_STATE.PAUSED || this.state.pauseReason !== reason) {
					this._stopManualWatch();
					return;
				}
				const letters = await this._detectChecked();
				const key = (letters ?? []).slice().sort().join('');
				if (!key) {
					last = '';
					stable = 0;
					return;
				}
				stable = key === last ? stable + 1 : 1;
				last = key;
				if (stable >= need) await this._acceptManualPick(key);
			} catch (err) {
				this.log(`人工选择检测失败：${err?.message ?? err}`, 'warn');
			} finally {
				this._manualBusy = false;
			}
		}, MANUAL_POLL_MS);
		this._manualWatch.unref?.();
	}

	_stopManualWatch() {
		if (this._manualWatch) {
			clearInterval(this._manualWatch);
			this._manualWatch = null;
		}
	}

	async _acceptManualPick(letters) {
		this._stopManualWatch();
		const actions = this._navActions([]);
		this.log(`检测到人工选择：${letters}，自动点下一题`, 'info');
		this._markAnswer({ answer: letters, label: '人工', review: false, confidence: null, reason: '' });
		this._step('click', 'done', `人工 ${letters.split('').join('、')}`);
		this._paused = false;
		this.failureStreak.reset();
		try {
			await this.engine.resume();
		} catch {
			/* ignore */
		}
		this._apply({ type: 'MANUAL_ANSWERED', answer: letters, actions });
		this._emit();
		this._loop = this._runLoop();
		this._loop.catch(() => {});
	}

	_questionKey(q) {
		if (!q) return null;
		const stem = String(q.stem ?? '').trim().slice(0, 80);
		const prog = Array.isArray(q.prog) ? q.prog.join('/') : '';
		return `${prog}|${stem}`;
	}

	/**
	 * 优先用结构化读题重新查一次真实 DOM 选中态（el.checked），
	 * 比颜色采样更可靠——见 _verifyCurrent 里的调用处说明。
	 * 读不到、没有 structReader（桌面通道）、或目标字母本身没出现在
	 * 重读结果里，一律返回 null，交给调用方回退颜色采样，不抛错。
	 *
	 * @param {string} [letter] 本次点击对应的选项字母（来自 action.expect.letter）
	 * @returns {Promise<string[]|null>}
	 */
	async _detectCheckedViaDom(letter) {
		if (!letter) return null;

		// 单页多题：必须按 questionKey 在整页重读结果里定位"当前这道题"。
		// structReader 走的是单题语义（取最靠上的可见组），整页多题时永远返回第 1 题，
		// 于是验证第 N 题读到的是第 1 题的选中态 —— 点击正确却报"没有任何选项处于选中态"。
		if (this._isMultiMode()) {
			if (!this.allQuestionsReader) return null;
			const key = this._lastQuestionKey;
			if (!key) return null;
			try {
				const read = await this.allQuestionsReader().catch(() => null);
				const q = read?.questions?.find?.((x) => x.questionKey === key);
				const opt = q?.opts?.find?.((o) => o.letter === letter);
				if (!opt || typeof opt.checked !== 'boolean') return null;
				return opt.checked ? [letter] : [];
			} catch {
				return null;
			}
		}

		if (!this.structReader) return null;
		try {
			const r = await this.structReader();
			const opt = r?.question?.opts?.find?.((o) => o.letter === letter);
			// 目标字母没出现在重读结果里、或 checked 不是布尔值，都视为读不到：
			// 交给调用方回退颜色采样，不在这里猜。
			if (!opt || typeof opt.checked !== 'boolean') return null;
			return opt.checked ? [letter] : [];
		} catch {
			return null;
		}
	}

	/**
	 * 检测哪些选项处于选中态。
	 *
	 * 判据优先用「和点击前的基线比，颜色变了没有」——任何系统的选中色都算；
	 * 没有基线时（没走过点击流程）才退回写死的绿/蓝判据。
	 */
	async _detectChecked(action) {
		const question = this.state.question;
		const pts = [];
		for (const o of question?.opts ?? []) {
			pts.push(...this._optionSamplePoints(o));
		}
		if (pts.length === 0) return null;

		try {
			const res = await this.engine.probeColors(pts);
			const checked = [];
			const baseSnap = this._optionColorBase;
			// 基线只在 15 秒内有效：太旧的可能是上一题的，拿来比较会误判
			const base = baseSnap && Date.now() - baseSnap.at < 15_000 ? baseSnap.map : null;
			for (const p of res?.points ?? []) {
				if (!p.rgb) continue;
				const [r, g, b] = p.rgb;
				const label = String(p.label || '').replace(/#.*$/, '');
				// ① 和点击前的基线比：变了就是选中了（什么颜色都算）
				const b0 = base?.get(p.label);
				if (b0) {
					const d = Math.abs(r - b0[0]) + Math.abs(g - b0[1]) + Math.abs(b - b0[2]);
					if (d >= 24) {
						if (!checked.includes(label)) checked.push(label);
					}
					continue;
				}
				// ② 没有基线时退回颜色判据：绿色通道明显高于蓝色（绿底），或整体亮度低于基线
				const greenish = g > r + 12 && g > b + 8;
				// 蓝色高亮也算选中（有些系统用蓝底）
				const bluish = b > r + 20 && b > g + 10;
				if (greenish || bluish && !checked.includes(label)) checked.push(label);
			}
			return checked;
		} catch {
			return null;
		}
	}

	/**
	 * 一个选项要采样哪些点。
	 *
	 * 不只采点击点：有的系统选中时只改勾选框那一小块，有的只改整块选项卡的
	 * 底色或文字颜色，还有的把文字高亮 —— 单点会漏判。
	 * 所以**整块选项矩形**都采一遍（3x3 网格 + 点击点），
	 * 任一处像素变了就算选中。这样不管它改哪儿都认得出。
	 */
	_optionSamplePoints(o) {
		const pts = [];
		const push = (x, y, tag) => {
			pts.push({ x: Math.round(x), y: Math.round(y), label: String(o.letter ?? '') + '#' + tag });
		};
		if (o.sx !== undefined && o.sy !== undefined) push(o.sx, o.sy, 'c');
		if (o.rx !== undefined && o.rw && o.rh) {
			const w = o.rw;
			const h = o.rh;
			for (let iy = 1; iy <= 3; iy++) {
				for (let ix = 1; ix <= 3; ix++) {
					push(o.rx + (w * ix) / 4, o.ry + (h * iy) / 4, iy + '_' + ix);
				}
			}
		}
		return pts;
	}

	/**
	 * 点击前记录各选项处的颜色，作为"选中态"的基线。
	 * 只保留 15 秒内的基线：太旧的基线可能来自上一题，拿来比较会误判。
	 */
	async _snapshotOptionColors() {
		try {
			const pts = [];
			for (const o of this.state.question?.opts ?? []) {
				pts.push(...this._optionSamplePoints(o));
			}
			if (!pts.length) {
				this._optionColorBase = null;
				return;
			}
			const res = await this.engine.probeColors(pts);
			const map = new Map();
			for (const p of res?.points ?? []) if (p.rgb) map.set(p.label, p.rgb);
			this._optionColorBase = map.size ? { at: Date.now(), map } : null;
		} catch {
			this._optionColorBase = null;
		}
	}

	/* ── 工具 ─────────────────────────────────────────── */

	/** 把角色动作解析成具体坐标（引擎只认坐标）。 */
	_materialize(action) {
		if (action.action !== 'click_role') return action;
		const z = this.zoneMap[action.params.role];
		if (!z) throw new Error(`配置里没有角色 ${action.params.role}`);
		return {
			...action,
			action: 'click_point',
			params: { x: z.x + Math.floor(z.w / 2), y: z.y + Math.floor(z.h / 2) },
		};
	}

	_regionOf(role) {
		const z = this.zoneMap[role];
		return z ? [z.x, z.y, z.w, z.h] : null;
	}

	/* ── 步骤轨道（悬浮窗用）───────────────────────────────
	 * 每题固定 5 步：读题 → 题库 → 模型 → 点击 → 翻页。
	 * 由 Runner 在每步开始/结束时直接上报，不从日志反推，
	 * 这样「当前正在做哪一步」才准确（模型思考的几十秒也看得见）。
	 */
	_trackBegin() {
		const t = this._track;
		// 同一题重试（上一题还没翻页）不新开轨道，只重置读题这一步。
		//
		// 单页多题没有"翻页"这一步：next 永远不会变成 done，若仍用同一个条件早退，
		// _archiveTrack 就永远不会执行，历史记录一条都不会有。
		// 多题模式下每题都是新题（队列逐题消费），必须直接归档并新开轨道。
		const pendingNext = t && t.steps.find((s) => s.key === 'next')?.status !== 'done';
		if (pendingNext && !this._isMultiMode()) return;
		if (t) this._archiveTrack();
		this._trackSeq += 1;
		this._track = {
			id: this._trackSeq,
			prog: null,
			qtype: '',
			steps: TRACK_STEPS.map(([key, label]) => ({ key, label, status: 'todo', detail: '', startedAt: 0 })),
		};
	}

	_archiveTrack() {
		const t = this._track;
		if (!t) return;
		const a = this._trackAnswer;
		// 题干序号不符被跳过的题：没有答案，但必须在历史里留一条"待确认"，
		// 否则用户看到的就是"这题凭空消失了"。
		const skipped = Boolean(this.state?.question?.needsReview);
		this._history.push({
			prog: t.prog,
			answer: a?.answer ?? null,
			source: a?.label ?? (skipped ? '待确认' : ''),
			review: Boolean(a?.review) || skipped,
			needsReview: skipped,
			reason: skipped ? String(this.state?.question?.reviewReason ?? '题干序号不符') : '',
		});
		if (this._history.length > 50) this._history.shift();
		this._trackAnswer = null;
	}

	_step(key, status, detail = '') {
		const s = this._track?.steps.find((x) => x.key === key);
		if (!s) return;
		if (status === 'active' && s.status !== 'active') s.startedAt = Date.now();
		s.status = status;
		s.detail = String(detail ?? '');
		this._emit();
	}

	/** 记下本题答案；低置信时加入待复核清单。 */
	_markAnswer({ answer, label, review, confidence, reason }) {
		answer = boolAnswerText(this.state?.question?.opts ?? [], answer);
		this._trackAnswer = { answer, label, review };
		const seq = this._track?.id ?? null;
		// 同一题重试会再次求解：先去掉这题的旧记录，避免待复核重复
		if (seq !== null) this._reviews = this._reviews.filter((r) => r.seq !== seq);
		if (!review) return;
		const prog = this._track?.prog ?? this.state.progressBefore ?? null;
		this._reviews.push({
			prog: Array.isArray(prog) && prog[0] > 0 ? prog : null,
			seq: this._track?.id ?? this._reviews.length + 1,
			qtype: this._track?.qtype ?? '',
			answer,
			source: label,
			confidence: confidence ?? null,
			reason: reason ? String(reason).slice(0, 60) : '',
		});
	}

	/** 校准统计：按置信档位累计「模型答案 = 标准答案」的比例，结果写日志 */
	_recordCalib(r, truth) {
		const norm = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z]/g, '').split('').sort().join('');
		const tier = r.tier ?? 'single';
		this._calib ??= {};
		const c = (this._calib[tier] ??= { n: 0, ok: 0 });
		c.n += 1;
		if (norm(r.answer) === norm(truth)) c.ok += 1;
		const NAMES = { agree: '全部一致', majority: '多数一致', split: '各不相同', partial: '有失败', single: '单次' };
		const summary = Object.entries(this._calib)
			.map(([k, v]) => `${NAMES[k] ?? k} ${v.ok}/${v.n}=${((v.ok / v.n) * 100).toFixed(0)}%`)
			.join('；');
		this.log(`[calib] 本题 ${NAMES[tier] ?? tier}：模型 ${r.answer} / 标准 ${truth}。累计：${summary}`);
	}

	_modelLabel(r) {
		return r?.model || this.profile.answer?.model || this.solver?.target?.model || '自动选择';
	}

	_apply(event) {
		const prevLog = this.state?.log ?? [];
		const prevLast = prevLog[prevLog.length - 1];
		const { state } = transition(this.state, event, {
			allowAutoSubmit: this.profile.answer?.allowAutoSubmit === true,
			submitConfirmed: this.ticket.isGranted(),
			budget: this.budget.limits,
			used: this.budget.used,
		});
		this.state = state;
		// 状态机自己的日志（置信度不足 / 暂停原因等）转发到插件日志，面板才看得到。
		// 状态机日志是 200 条的滑动窗口，按"上一轮最后一条"定位新增部分。
		const nextLog = state?.log ?? [];
		let start = 0;
		if (prevLast) {
			const i = nextLog.lastIndexOf(prevLast);
			start = i >= 0 ? i + 1 : 0;
		}
		for (const entry of nextLog.slice(start)) {
			try {
				this.log(`[状态] ${entry.msg}`, 'info');
			} catch {
				/* 日志失败不影响运行 */
			}
		}
	}

	_emit() {
		try {
			this.onState(this.snapshot());
		} catch {
			/* 回调失败不影响运行 */
		}
	}

	snapshot() {
		return {
			runId: this.runId,
			...summarize(this.state),
			budget: this.budget.snapshot(),
			failureStreak: this.failureStreak.count,
			submitGranted: this.ticket.isGranted(),
			channel: this.profile.channel ?? 'screen',
			track: this._track ?? null,
			history: this._historyView(),
			reviews: this._reviews ?? [],
			modelStats: { ...(this._modelStats ?? { calls: 0, failed: 0, tokens: 0 }) },
			// 页面形态识别结果（只读展示）：由签名与配方命中情况决定，
			// 前端据此显示一行状态，不需要额外开通道。
			shape: this._shapeInfo ?? null,
		};
	}

	/**
	 * 历史记录视图：已归档的题 + **当前正在答的这一题**。
	 *
	 * 归档只发生在"下一题开始"那一刻，所以最后一道题在整轮结束时仍在 _track 里、
	 * 没进 _history。若只返回 _history，用户在跑完时看到的历史会永远少最后一条。
	 *
	 * @returns {Array<{prog:any, answer:any, source:string, review:boolean}>}
	 */
	_historyView() {
		const out = (this._history ?? []).slice(-50);
		const t = this._track;
		// 当前题也要并入视图：归档只在"下一题开始"时发生，最后一道题在整轮结束时
		// 仍在 _track 里，只返回 _history 会永远少最后一条。
		// 待确认的题没有答案（_trackAnswer 为空），同样要列出来——否则用户会看到
		// "最后那题凭空消失"。所以判据是"有答案 或 是待确认题"。
		const cur = this.state?.question;
		const curNeedsReview = Boolean(cur?.needsReview);
		if (t && (this._trackAnswer || curNeedsReview)) {
			out.push({
				prog: t.prog,
				answer: this._trackAnswer?.answer ?? null,
				source: this._trackAnswer?.label ?? (curNeedsReview ? '待确认' : ''),
				review: Boolean(this._trackAnswer?.review) || curNeedsReview,
				// 待确认标记与原因必须一并带出，否则悬浮窗会把它显示成普通空答
				needsReview: curNeedsReview,
				reason: curNeedsReview ? String(cur.reviewReason ?? '题干序号不符') : '',
			});
		}
		return out;
	}
}

function unionRegion(a, b) {
	if (!a) return b;
	if (!b) return a;
	const x = Math.min(a[0], b[0]);
	const y = Math.min(a[1], b[1]);
	const x2 = Math.max(a[0] + a[2], b[0] + b[2]);
	const y2 = Math.max(a[1] + a[3], b[1] + b[3]);
	return [x, y, x2 - x, y2 - y];
}

function sleep(ms) {
	return new Promise((r) => setTimeout(r, ms));
}
