// 练习辅助悬浮窗的会话状态机 + 动作轮询。由 lib/index.js 的 apply 统一组装，依赖经 d 注入。
//
// 与 lib/plugin/overlay.js（考试辅助）并列，不复用：那边是"引擎自己作答，悬浮窗只读状态"，
// 这边是"用户自己在外部作答，悬浮窗是交互面板"——状态机形状完全不同，见
// engine/tutor_overlay.py 与 lib/core/overlay-view.js 的 buildTutorSessionView 文件头说明。
//
// 会话状态为什么必须放在服务端（这里）而不是前端 React state：
//   用户点「开始练习」后 DSH 会被最小化，面板 React 组件此时可能完全不渲染/不可见；
//   悬浮窗的交互（选选项、点提示）发生在 DSH 看不见的时候，只有服务端常驻进程能接住。
import { buildTutorSessionView } from '../core/overlay-view.js';
import { answerModeOf, sameQuestion } from '../core/tutor.js';

const POLL_MS = 400;

function initTutorRun() {
	return {
		tutorPollTimer: null,
		// session 为 null 表示未在练习中；否则：
		// { question, bankId, index, matched, origin, source, prog, queue, cursor,
		//   seq, selected, hintLevel, graded, hints, explanation, explainFrom,
		//   hintText, hintFrom, busy, opSeq }
		// busy 非空表示有一个异步动作（grade/hint/explain/next）在途，其余动作一律忽略；
		// opSeq 每次动作入口自增，await 回来后据此判断结果是否已过期（停止/换题/新动作）。
		tutorSession: null,
		// 停止时留下的快照 { view, meta }，供面板/悬浮窗恢复展示；下一场开始时清空。
		tutorLast: null,
	};
}

/** 把 session 当前状态推成悬浮窗帧。按 session 串行发送，避免轮询间隔内快速动作乱序覆盖。 */
function pushTutorState($d, note = '') {
	const { state } = $d;
	const client = state.engine?.client;
	const s = state.tutorSession;
	if (!client || !s) return Promise.resolve();
	const payload = buildTutorSessionView(s, { note });
	const prev = s._pushChain || Promise.resolve();
	const p = prev
		.then(() => (state.tutorSession === s ? client.tutorOverlayUpdate(payload) : null))
		.catch(() => {});
	s._pushChain = p;
	return p;
}

/** 当前题的进度标注：有 queue（整批读完的列表）就是"第 cursor+1/总数"；
 * 没有 queue 的来源（网页/桌面逐题读、题库抽题、粘贴单题）不知道总数，
 * 用 seq 这个递增计数只显示"第 N 题"——不能因为没有总数就什么都不显示，
 * 那会被误读成"题号一直不变"的 bug（§一 N6 真实反馈过一次）。 */
function computeProg(s) {
	if (s.queue) return [s.cursor + 1, s.queue.length];
	return [s.seq, null];
}

/**
 * 开始练习悬浮窗：最小化 DSH，显示首帧，开始轮询用户交互。
 * body: { question, matched, bankId, index, origin, source, queue, cursor }
 *   queue（可选）：整批来源（文件/图片/粘贴）预读出的题目列表 [{question, matched}]，
 *   "下一题"时从这里取，而不是重新调 tutor.read——那些来源是一次性读完的，无法"读下一题"。
 *   不接受调用方传 prog——总是由 computeProg() 内部推算，避免两处各算一份导致不同步。
 */
async function startTutorOverlay($d, body) {
	const { state } = $d;
	if (state.tutorSession) return { ok: false, code: 'ALREADY_RUNNING', message: '已经在练习中，先停止当前这场' };
	let client;
	try {
		client = await $d.engineClient();
	} catch (e) {
		return { ok: false, code: 'NO_ENGINE', message: e?.message ?? String(e) };
	}
	const q = body?.question;
	if (!q?.stem) return { ok: false, code: 'NO_QUESTION', message: '没有题目，先去「② 读题来源」读一道' };
	state.tutorSession = {
		question: q,
		bankId: body?.bankId ?? null,
		index: Number.isInteger(body?.index) ? body.index : null,
		matched: body?.matched ?? null,
		origin: String(body?.origin ?? ''),
		source: String(body?.source ?? ''),
		queue: Array.isArray(body?.queue) ? body.queue : null,
		cursor: Number.isInteger(body?.cursor) ? body.cursor : 0,
		seq: 1,
		prog: null,
		selected: '',
		hintLevel: 0,
		graded: null,
		hints: [],
		hintText: '',
		hintFrom: '',
		explanation: '',
		explainFrom: '',
		fileName: String(body?.fileName ?? ''),
		matchedRead: Boolean(body?.matchedRead),
		stats: { answered: 0, correct: 0, wrong: 0, hintsUsed: 0, questionsSeen: 1 },
		_pushChain: null,
		busy: '',
		opSeq: 0,
	};
	state.tutorSession.prog = computeProg(state.tutorSession);
	state.tutorLast = null;
	try {
		await client.minimizeHost();
	} catch {
		/* 最小化失败不致命：悬浮窗仍可用，只是 DSH 没缩小 */
	}
	// 最小化宿主后把答题目标窗口带到前台；失败静默，不影响开始练习
	const focusTitle = String(body?.focusTitle ?? '');
	if (focusTitle) {
		try {
			await client.focusWindow?.(focusTitle);
		} catch {
			/* 聚焦失败不致命：用户自己切窗口即可 */
		}
	}
	const first = buildTutorSessionView(state.tutorSession);
	try {
		await client.tutorOverlayShow(first);
	} catch (e) {
		state.tutorSession = null;
		return { ok: false, code: 'OVERLAY_FAILED', message: e?.message ?? String(e) };
	}
	$d.startTutorOverlayActionPolling(client);
	return { ok: true, value: { active: true } };
}

/** 停止练习：隐藏悬浮窗、恢复 DSH、停轮询、清会话。幂等。 */
async function stopTutorOverlay($d, { reason = 'user' } = {}) {
	const { state } = $d;
	$d.stopTutorOverlayActionPolling();
	const client = state.engine?.client;
	if (state.tutorSession) state.tutorLast = snapshotTutorLast(state.tutorSession);
	state.tutorSession = null;
	try {
		await client?.tutorOverlayHide?.();
	} catch {
		/* ignore */
	}
	try {
		await client?.restoreHost?.();
	} catch {
		/* ignore */
	}
	$d.log?.(`练习辅助悬浮窗已停止（${reason}）`);
	return { ok: true };
}

/**
 * 练习是否仍在进行，以及当前的完整状态。供面板轮询——
 * ① 用户点悬浮窗自带的「停止并返回」结束练习时，面板的按钮状态（本地 React state）
 *   收不到任何推送通知，只能靠轮询这个接口才能把「停止练习」按钮换回「开始练习」；
 * ② 更根本的问题：面板一旦点了「开始练习」就不再是作答的唯一入口——用户在悬浮窗里
 *   选选项、翻下一题，这些都只改了服务端 tutorSession，面板自己的 React state（cur/ans/
 *   result/hints）完全不知道，停留在刚点「开始练习」那一刻。用户切回面板会看到一个
 *   "卡在第一题"的旧画面，以为程序出 bug"重置"了。所以不能只回 active 这一个布尔值，
 *   必须把当前题目/选中项/判分/提示整个状态带出去，面板才能把自己渲染成服务端的镜像，
 *   而不是停在开始练习那一刻的快照。
 */
function tutorOverlayStatus($d) {
	const s = $d.state.tutorSession;
	if (!s) {
		const last = $d.state.tutorLast;
		return last ? { active: false, last } : { active: false };
	}
	return {
		active: true,
		...buildTutorSessionView(s),
		question: s.question,
		bankId: s.bankId,
		index: s.index,
		matched: s.matched,
		origin: s.origin,
		fileName: s.fileName ?? '',
		matchedRead: Boolean(s.matchedRead),
		hintLevel: s.hintLevel,
		stats: s.stats,
	};
}

/** 练习小结：作答数 / 正确数 / 错误数 / 提示次数 / 见过题数 / 正确率（百分比取整）。 */
function summarizeStats(s) {
	const st = s?.stats ?? {};
	const answered = Number(st.answered) || 0;
	const correct = Number(st.correct) || 0;
	const wrong = Number(st.wrong) || 0;
	const hintsUsed = Number(st.hintsUsed) || 0;
	const questionsSeen = Number(st.questionsSeen) || 0;
	return {
		answered,
		correct,
		wrong,
		hintsUsed,
		questionsSeen,
		accuracy: answered > 0 ? Math.round((correct / answered) * 100) : 0,
	};
}

/** 停止时的会话快照：视图 + 恢复所需的元信息 + 本场小结。 */
function snapshotTutorLast(s) {
	return {
		view: buildTutorSessionView(s),
		summary: summarizeStats(s),
		meta: {
			question: s.question,
			matchedRead: Boolean(s.matchedRead),
			fileName: s.fileName ?? '',
			bankId: s.bankId,
			index: s.index,
			matched: s.matched,
			origin: s.origin,
			source: s.source,
			queue: s.queue,
			cursor: s.cursor,
			seq: s.seq,
			selected: s.selected,
			hintLevel: s.hintLevel,
			hints: s.hints,
			hintText: s.hintText,
			hintFrom: s.hintFrom,
			explanation: s.explanation,
			explainFrom: s.explainFrom,
			graded: s.graded,
		},
	};
}

function startTutorOverlayActionPolling($d, client) {
	$d.stopTutorOverlayActionPolling();
	const S = $d.tutorRun;
	// 非重入标志只覆盖「取动作」这一段网络往返：动作处理（可能 await 模型）放在标志外，
	// 否则慢判分会把 stop_and_back 堵到请求结束才处理。
	let fetching = false;
	S.tutorPollTimer = setInterval(async () => {
		if (!$d.state.tutorSession) return;
		if (fetching) return;
		fetching = true;
		let actions = [];
		try {
			const r = await client.tutorOverlayActions();
			actions = Array.isArray(r?.actions) ? r.actions : [];
		} catch {
			/* 引擎短暂不可用不算错 */
		} finally {
			fetching = false;
		}
		// 不 await：handler 同步入口就会置 busy / 清会话，同一批里的后续动作立刻按最新状态判定；
		// 慢请求在后台跑完，靠 session/opSeq 守卫决定是否写回。
		for (const a of actions) {
			try {
				Promise.resolve($d.handleTutorOverlayAction(a)).catch(() => {});
			} catch {
				/* 单个动作失败不影响后续轮询 */
			}
		}
	}, POLL_MS);
	S.tutorPollTimer.unref?.();
}

function stopTutorOverlayActionPolling($d) {
	const S = $d.tutorRun;
	if (S.tutorPollTimer) {
		clearInterval(S.tutorPollTimer);
		S.tutorPollTimer = null;
	}
}

/** 选项按钮：letter 即用户的作答，复用 tutor.grade 判分，结果推回悬浮窗。 */
async function handleChoose($d, letter) {
	const { state } = $d;
	const s = state.tutorSession;
	if (!s || s.busy) return;
	// 已判分即锁定：判分成功后不再接受重判（失败时 graded 仍为 null，可重试）
	if (s.graded) return;
	const mode = answerModeOf(s.question);
	let value = String(letter ?? '').trim();
	if (mode === 'text') return;
	if (mode === 'judge') {
		const up = value.toUpperCase();
		if (/^(对|正确|√|T|TRUE|Y|YES|是)$/.test(up)) value = '对';
		else if (/^(错|错误|×|X|F|FALSE|N|NO|否)$/.test(up)) value = '错';
		else return;
	} else if (mode === 'single') {
		const choices = buildTutorSessionView({ question: s.question }).choices;
		if (!choices.some((c) => c.value === value)) return;
	} else {
		// multi：允许字母串，提交前先归一为升序去重
		const choices = buildTutorSessionView({ question: s.question }).choices;
		const valid = new Set(choices.map((c) => c.value));
		const letters = [...new Set(value.toUpperCase().replace(/[^A-H]/g, '').split(''))].filter((ch) => valid.has(ch));
		if (letters.length === 0) return;
		value = letters.sort().join('');
	}
	s.busy = 'grade';
	const seq = ++s.opSeq;
	const alive = () => state.tutorSession === s && s.opSeq === seq;
	let note = '';
	try {
		s.selected = value;
		// 先给一帧"已选中但还没判完"的反馈，判分可能要调模型，有延迟
		await pushTutorState($d);
		if (!alive()) return;
		const body = s.bankId
			? { bankId: s.bankId, index: s.index, answer: value }
			: { question: s.question, answer: value };
		const res = await $d.dispatch('tutor.grade', body);
		if (!alive()) return;
		if (res?.ok) {
			// judgedBy 是 tutor.grade 真实返回的判分来源：'bank'=题库标准答案，'model'=模型猜的。
			// 悬浮窗必须如实标注来源，不能让用户把"模型猜的"当成和题库一样可靠的"正确答案"。
			s.graded = { correct: res.value.correct, correctAnswer: res.value.expected ?? '', source: res.value.judgedBy ?? '' };
			s.stats.answered += 1;
			if (res.value.correct) s.stats.correct += 1;
			else s.stats.wrong += 1;
		} else {
			// 失败时保留已有判分（不把上一轮结果抹掉），错误文案只进 note
			note = res?.error?.message ?? '判分失败';
		}
	} catch (e) {
		note = e?.message ?? '判分失败';
	} finally {
		// 异常或提前返回时也必须清 busy，否则会话会卡在忙碌态、后续动作全被忽略
		if (alive()) {
			s.busy = '';
			try {
				await pushTutorState($d, note);
			} catch {
				/* 视图构造或推送失败不能把会话卡在忙碌态 */
			}
		}
	}
}

/** 多选题勾选/取消：只改选中字母串并推帧，不判分；已判分后锁定。 */
function handleToggle($d, value) {
	const { state } = $d;
	const s = state.tutorSession;
	if (!s || s.busy || s.graded) return;
	if (answerModeOf(s.question) !== 'multi') return;
	const choices = buildTutorSessionView({ question: s.question }).choices;
	const v = String(value ?? '');
	if (!choices.some((c) => c.value === v)) return;
	const cur = new Set(String(s.selected ?? '').split(''));
	if (cur.has(v)) cur.delete(v);
	else cur.add(v);
	s.selected = [...cur].sort().join('');
	void pushTutorState($d);
}

/** 多选题提交：把当前选中字母串交给判分；未选任何选项时只提示不派发。 */
async function handleSubmit($d) {
	const { state } = $d;
	const s = state.tutorSession;
	if (!s || s.busy) return;
	if (answerModeOf(s.question) !== 'multi') return;
	if (s.graded) return;
	if (!String(s.selected ?? '')) {
		await pushTutorState($d, '请先选择至少一个选项');
		return;
	}
	return handleChoose($d, s.selected);
}

/** 提示：逐级递增（1→4），到 4 级后再点等价于"看解析"。 */
async function handleHint($d) {
	const { state } = $d;
	const s = state.tutorSession;
	if (!s || s.busy) return;
	s.busy = 'hint';
	const seq = ++s.opSeq;
	const alive = () => state.tutorSession === s && s.opSeq === seq;
	const prevLevel = s.hintLevel;
	let note = '';
	try {
		s.hintLevel = Math.min(4, s.hintLevel + 1);
		const level = s.hintLevel;
		await pushTutorState($d);
		if (!alive()) return;
		const body = s.bankId
			? { bankId: s.bankId, index: s.index, level }
			: { question: s.question, level };
		const res = await $d.dispatch('tutor.hint', body);
		if (!alive()) return;
		if (res?.ok) {
			// tutor.hint 返回的 from：'bank'（第 4 级命中题库解析）或 'model'。
			const text = String(res.value?.text ?? '');
			const from = res.value?.from ?? '';
			s.stats.hintsUsed += 1;
			if (level >= 4) {
				s.explanation = text;
				s.explainFrom = from;
			} else {
				// 1~3 级按 level 累积：同级别替换，升序保存；hintText/hintFrom 作派生兼容值同步最近一条
				s.hints = [...(s.hints ?? []).filter((h) => h.level !== level), { level, text, from }].sort((a, b) => a.level - b.level);
				s.hintText = text;
				s.hintFrom = from;
			}
		} else {
			note = res?.error?.message ?? '获取提示失败';
		}
	} catch (e) {
		note = e?.message ?? '获取提示失败';
	} finally {
		if (alive()) {
			// 失败时回退级别，避免下一次「提示」跳过失败的那一级
			if (note) s.hintLevel = prevLevel;
			s.busy = '';
			try {
				await pushTutorState($d, note);
			} catch {
				/* 视图构造或推送失败不能把会话卡在忙碌态 */
			}
		}
	}
}

/** 看解析：直接按第 4 级取（题库题会命中题库解析，不调模型）。 */
async function handleExplain($d) {
	const { state } = $d;
	const s = state.tutorSession;
	if (!s || s.busy) return;
	s.busy = 'explain';
	const seq = ++s.opSeq;
	const alive = () => state.tutorSession === s && s.opSeq === seq;
	const prevLevel = s.hintLevel;
	let note = '';
	try {
		s.hintLevel = 4;
		await pushTutorState($d);
		if (!alive()) return;
		const body = s.bankId ? { bankId: s.bankId, index: s.index, level: 4 } : { question: s.question, level: 4 };
		const res = await $d.dispatch('tutor.hint', body);
		if (!alive()) return;
		if (res?.ok) {
			s.explanation = String(res.value?.text ?? '');
			s.explainFrom = res.value?.from ?? '';
			s.stats.hintsUsed += 1;
		} else {
			note = res?.error?.message ?? '获取解析失败';
		}
	} catch (e) {
		note = e?.message ?? '获取解析失败';
	} finally {
		if (alive()) {
			if (note) s.hintLevel = prevLevel;
			s.busy = '';
			try {
				await pushTutorState($d, note);
			} catch {
				/* 视图构造或推送失败不能把会话卡在忙碌态 */
			}
		}
	}
}

/**
 * 下一题：优先从 queue（整批来源一次读完的列表）取；queue 用完或没有 queue 时，
 * web/desktop 这类"读一题是一题"的来源重新调 tutor.read；bank（练习题库抽题）
 * 来源重新调 tutor.draw 再抽一道——原来这里漏了这一分支，练习题库抽题进了悬浮窗后
 * 永远卡在第一题，"下一题"只会说"已经是最后一题"。
 */
async function handleNext($d) {
	const { state } = $d;
	const s = state.tutorSession;
	if (!s || s.busy) return;
	s.busy = 'next';
	const seq = ++s.opSeq;
	const alive = () => state.tutorSession === s && s.opSeq === seq;
	let note = '';
	try {
		await pushTutorState($d);
		if (!alive()) return;
		if (s.queue && s.cursor + 1 < s.queue.length) {
			s.cursor += 1;
			const it = s.queue[s.cursor];
			s.question = it.question;
			s.matched = it.matched ?? null;
			s.matchedRead = Boolean(it.matched);
			s.bankId = it.matched?.bankId ?? null;
			s.index = it.matched?.index ?? null;
		} else if (s.origin === 'web' || s.origin === 'desktop') {
			const res = await $d.dispatch('tutor.read', { channel: s.origin });
			if (!alive()) return;
			if (!res?.ok) {
				note = res?.error?.message ?? '读取下一题失败';
				return;
			}
			if (sameQuestion(res.value.question, s.question)) {
				note = '页面上还是这道题，请先在原页面翻页，再点「下一题」';
				return;
			}
			s.question = res.value.question;
			s.matched = res.value.matched ?? null;
			s.matchedRead = Boolean(res.value.matched);
			s.bankId = res.value.matched?.bankId ?? null;
			s.index = res.value.matched?.index ?? null;
			s.seq += 1;
		} else if (s.origin === 'bank' && s.bankId) {
			const res = await $d.dispatch('tutor.draw', { bankId: s.bankId });
			if (!alive()) return;
			if (!res?.ok) {
				note = res?.error?.message ?? '抽题失败';
				return;
			}
			s.question = res.value.question;
			s.index = res.value.question?.index ?? null;
			s.matched = null;
			s.matchedRead = false;
			s.seq += 1;
		} else {
			note = '已经是最后一题';
			return;
		}
		s.stats.questionsSeen += 1;
		s.prog = computeProg(s);
		s.selected = '';
		s.hintLevel = 0;
		s.graded = null;
		s.hints = [];
		s.hintText = '';
		s.hintFrom = '';
		s.explanation = '';
		s.explainFrom = '';
	} catch (e) {
		note = e?.message ?? '读取下一题失败';
	} finally {
		if (alive()) {
			s.busy = '';
			try {
				await pushTutorState($d, note);
			} catch {
				/* 视图构造或推送失败不能把会话卡在忙碌态 */
			}
		}
	}
}

/**
 * 动作入口：兼容旧字符串（'choose:B' / 'hint' / 'explain' / 'next' / 'stop_and_back'）
 * 与对象 { action, value }。stop_and_back 不受 busy 限制，其余在会话不存在或忙碌时忽略。
 */
async function handleTutorOverlayAction($d, actionOrString) {
	const isObj = actionOrString && typeof actionOrString === 'object';
	const action = String(isObj ? actionOrString.action ?? '' : actionOrString ?? '');
	const value = isObj ? actionOrString.value : undefined;
	if (action === 'stop_and_back') return $d.stopTutorOverlay({ reason: 'stopped_from_overlay' });
	const s = $d.state.tutorSession;
	if (!s || s.busy) return;
	if (action.startsWith('choose:')) return handleChoose($d, action.slice(7));
	if (action === 'choose') return handleChoose($d, value);
	if (action === 'toggle') return handleToggle($d, value);
	if (action === 'submit') return handleSubmit($d);
	if (action === 'hint') return handleHint($d);
	if (action === 'explain') return handleExplain($d);
	if (action === 'next') return handleNext($d);
}

export function createTutorRun($d) {
	$d.tutorRun = initTutorRun();
	const api = {
		startTutorOverlay: (...a) => startTutorOverlay($d, ...a),
		stopTutorOverlay: (...a) => stopTutorOverlay($d, ...a),
		tutorOverlayStatus: (...a) => tutorOverlayStatus($d, ...a),
		startTutorOverlayActionPolling: (...a) => startTutorOverlayActionPolling($d, ...a),
		stopTutorOverlayActionPolling: (...a) => stopTutorOverlayActionPolling($d),
		handleTutorOverlayAction: (...a) => handleTutorOverlayAction($d, ...a),
		tutorLastSnapshot: () => $d.state.tutorLast || null,
	};
	Object.assign($d, api);
	return api;
}
