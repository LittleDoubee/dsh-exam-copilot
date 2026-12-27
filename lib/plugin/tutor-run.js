// 练习辅助悬浮窗的会话状态机 + 动作轮询。由 lib/index.js 的 apply 统一组装，依赖经 d 注入。
//
// 与 lib/plugin/overlay.js（考试辅助）并列，不复用：那边是"引擎自己作答，悬浮窗只读状态"，
// 这边是"用户自己在外部作答，悬浮窗是交互面板"——状态机形状完全不同，见
// engine/tutor_overlay.py 与 lib/core/overlay-view.js 的 buildTutorOverlayState 文件头说明。
//
// 会话状态为什么必须放在服务端（这里）而不是前端 React state：
//   用户点「开始练习」后 DSH 会被最小化，面板 React 组件此时可能完全不渲染/不可见；
//   悬浮窗的交互（选选项、点提示）发生在 DSH 看不见的时候，只有服务端常驻进程能接住。
import { buildTutorOverlayState } from '../core/overlay-view.js';

const POLL_MS = 400;

function initTutorRun() {
	return {
		tutorPollTimer: null,
		// session 为 null 表示未在练习中；否则：
		// { question, bankId, index, matched, origin, source, prog, queue, cursor,
		//   selected, hintLevel, graded, explanation, hintText }
		tutorSession: null,
	};
}

/** 把 session 当前状态推成悬浮窗帧。 */
function pushTutorState($d, note = '') {
	const { state } = $d;
	const client = state.engine?.client;
	const s = state.tutorSession;
	if (!client || !s) return Promise.resolve();
	const payload = buildTutorOverlayState(s.question, {
		source: s.source,
		prog: s.prog,
		selected: s.selected,
		graded: s.graded,
		hintText: s.hintText,
		hintFrom: s.hintFrom,
		explanation: s.explanation,
		explainFrom: s.explainFrom,
		note,
	});
	return client.tutorOverlayUpdate(payload).catch(() => {});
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
		hintText: '',
		hintFrom: '',
		explanation: '',
		explainFrom: '',
	};
	state.tutorSession.prog = computeProg(state.tutorSession);
	try {
		await client.minimizeHost();
	} catch {
		/* 最小化失败不致命：悬浮窗仍可用，只是 DSH 没缩小 */
	}
	const first = buildTutorOverlayState(q, { source: state.tutorSession.source, prog: state.tutorSession.prog });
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
	if (!s) return { active: false };
	return {
		active: true,
		question: s.question,
		bankId: s.bankId,
		index: s.index,
		matched: s.matched,
		origin: s.origin,
		source: s.source,
		prog: s.prog,
		selected: s.selected,
		hintLevel: s.hintLevel,
		graded: s.graded,
		hintText: s.hintText,
		hintFrom: s.hintFrom,
		explanation: s.explanation,
		explainFrom: s.explainFrom,
	};
}

function startTutorOverlayActionPolling($d, client) {
	$d.stopTutorOverlayActionPolling();
	const S = $d.tutorRun;
	S.tutorPollTimer = setInterval(async () => {
		if (!$d.state.tutorSession) return;
		try {
			const r = await client.tutorOverlayActions();
			for (const a of r?.actions ?? []) {
				await $d.handleTutorOverlayAction(a.action);
			}
		} catch {
			/* 引擎短暂不可用不算错 */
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
	if (!s) return;
	s.selected = letter;
	await pushTutorState($d); // 先给一帧"已选中但还没判完"的反馈，判分可能要调模型，有延迟
	const body = s.bankId
		? { bankId: s.bankId, index: s.index, answer: letter }
		: { question: s.question, answer: letter };
	const res = await $d.dispatch('tutor.grade', body);
	if (res?.ok) {
		// judgedBy 是 tutor.grade 真实返回的判分来源：'bank'=题库标准答案，'model'=模型猜的。
		// 悬浮窗必须如实标注来源，不能让用户把"模型猜的"当成和题库一样可靠的"正确答案"。
		s.graded = { correct: res.value.correct, correctAnswer: res.value.expected ?? '', source: res.value.judgedBy ?? '' };
	} else {
		s.graded = null;
	}
	await pushTutorState($d, res?.ok ? '' : (res?.error?.message ?? '判分失败'));
}

/** 提示：逐级递增（1→4），到 4 级后再点等价于"看解析"。 */
async function handleHint($d) {
	const { state } = $d;
	const s = state.tutorSession;
	if (!s) return;
	s.hintLevel = Math.min(4, s.hintLevel + 1);
	const body = s.bankId
		? { bankId: s.bankId, index: s.index, level: s.hintLevel }
		: { question: s.question, level: s.hintLevel };
	const res = await $d.dispatch('tutor.hint', body);
	if (res?.ok) {
		// tutor.hint 返回的 from：'bank'（第 4 级命中题库解析）或 'model'。
		if (s.hintLevel >= 4) { s.explanation = res.value.text; s.explainFrom = res.value.from ?? ''; }
		else { s.hintText = res.value.text; s.hintFrom = res.value.from ?? ''; }
	}
	await pushTutorState($d, res?.ok ? '' : (res?.error?.message ?? '获取提示失败'));
}

/** 看解析：直接按第 4 级取（题库题会命中题库解析，不调模型）。 */
async function handleExplain($d) {
	const { state } = $d;
	const s = state.tutorSession;
	if (!s) return;
	s.hintLevel = 4;
	const body = s.bankId ? { bankId: s.bankId, index: s.index, level: 4 } : { question: s.question, level: 4 };
	const res = await $d.dispatch('tutor.hint', body);
	if (res?.ok) { s.explanation = res.value.text; s.explainFrom = res.value.from ?? ''; }
	await pushTutorState($d, res?.ok ? '' : (res?.error?.message ?? '获取解析失败'));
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
	if (!s) return;
	if (s.queue && s.cursor + 1 < s.queue.length) {
		s.cursor += 1;
		const it = s.queue[s.cursor];
		s.question = it.question;
		s.matched = it.matched ?? null;
		s.bankId = it.matched?.bankId ?? null;
		s.index = it.matched?.index ?? null;
	} else if (s.origin === 'web' || s.origin === 'desktop') {
		const res = await $d.dispatch('tutor.read', { channel: s.origin });
		if (!res?.ok) {
			await pushTutorState($d, res?.error?.message ?? '读取下一题失败');
			return;
		}
		s.question = res.value.question;
		s.matched = res.value.matched ?? null;
		s.bankId = res.value.matched?.bankId ?? null;
		s.index = res.value.matched?.index ?? null;
		s.seq += 1;
	} else if (s.origin === 'bank' && s.bankId) {
		const res = await $d.dispatch('tutor.draw', { bankId: s.bankId });
		if (!res?.ok) {
			await pushTutorState($d, res?.error?.message ?? '抽题失败');
			return;
		}
		s.question = res.value.question;
		s.index = res.value.question?.index ?? null;
		s.matched = null;
		s.seq += 1;
	} else {
		await pushTutorState($d, '已经是最后一题');
		return;
	}
	s.prog = computeProg(s);
	s.selected = '';
	s.hintLevel = 0;
	s.graded = null;
	s.hintText = '';
	s.hintFrom = '';
	s.explanation = '';
	s.explainFrom = '';
	await pushTutorState($d);
}

async function handleTutorOverlayAction($d, action) {
	const a = String(action ?? '');
	if (a.startsWith('choose:')) return handleChoose($d, a.slice(7));
	if (a === 'hint') return handleHint($d);
	if (a === 'explain') return handleExplain($d);
	if (a === 'next') return handleNext($d);
	if (a === 'stop_and_back') return $d.stopTutorOverlay({ reason: 'stopped_from_overlay' });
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
	};
	Object.assign($d, api);
	return api;
}
