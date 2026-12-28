// 练习辅助悬浮窗的服务端会话状态机（P7 第②步）：开始/停止、选项作答判分、
// 分级提示、下一题（队列推进 / 重新读题两种来源），用假引擎 + 假 dispatch 跑通整条链路。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTutorRun } from '../lib/plugin/tutor-run.js';

function fakeClient(state) {
	return {
		minimizeHost: async () => {
			state.minimized = true;
			state.calls.push({ name: 'minimizeHost' });
		},
		focusWindow: async (title) => {
			state.calls.push({ name: 'focusWindow', title });
		},
		restoreHost: async () => { state.minimized = false; },
		tutorOverlayShow: async (payload) => { state.shown = true; state.frames.push(payload); },
		tutorOverlayUpdate: async (payload) => { state.frames.push(payload); },
		tutorOverlayHide: async () => { state.shown = false; },
		tutorOverlayActions: async () => ({ actions: state.pendingActions.splice(0) }),
	};
}

function defaultDispatch(endpoint, body) {
	if (endpoint === 'tutor.grade') {
		const correct = body.answer === 'B';
		return { ok: true, value: { correct, kind: 'choice', judgedBy: 'bank', expected: correct ? undefined : 'B' } };
	}
	if (endpoint === 'tutor.hint') {
		return { ok: true, value: { level: body.level, text: body.level >= 4 ? '完整解析文本' : '提示文本 L' + body.level } };
	}
	if (endpoint === 'tutor.read') {
		return { ok: true, value: { question: { qtype: '单选题', stem: '重新读到的下一题', options: [{ letter: 'A', text: '甲' }] }, matched: null } };
	}
	return { ok: false, error: { code: 'UNKNOWN', message: '未知接口' } };
}

function setup(dispatchImpl) {
	const client = {};
	const runtimeState = { minimized: false, shown: false, frames: [], pendingActions: [], calls: [] };
	Object.assign(client, fakeClient(runtimeState));
	const dispatchCalls = [];
	const deps = {
		log: () => {},
		state: { engine: { client } },
		engineClient: async () => client,
		dispatch: async (endpoint, body) => {
			dispatchCalls.push({ endpoint, body });
			if (dispatchImpl) return dispatchImpl(endpoint, body);
			return defaultDispatch(endpoint, body);
		},
	};
	createTutorRun(deps);
	return { deps, runtimeState, dispatchCalls };
}

function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

async function waitFor(pred, timeoutMs = 1000) {
	const start = Date.now();
	while (!pred()) {
		if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
		await new Promise((r) => setTimeout(r, 5));
	}
}

const Q1 = { qtype: '单选题', stem: '第一题', options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }] };

test('开始练习：最小化宿主、显示首帧（题干必须在首帧里）、返回 active', async () => {
	const { deps, runtimeState } = setup();
	const r = await deps.startTutorOverlay({ question: Q1, source: '网页' });
	assert.equal(r.ok, true);
	assert.equal(runtimeState.minimized, true);
	assert.equal(runtimeState.shown, true);
	assert.equal(runtimeState.frames[0].stem, '第一题');
	// 没有 queue 时总数未知，不能传 body.prog 伪造一个总数——prog 永远由服务端
	// 用 computeProg() 自己推算，调用方传的 prog 一律不生效。
	assert.deepEqual(runtimeState.frames[0].prog, [1, null]);
});

test('开始练习：有 queue 时首帧的 prog 带总数，不受调用方传入的 prog 影响', async () => {
	const { deps, runtimeState } = setup();
	const r = await deps.startTutorOverlay({
		question: Q1,
		queue: [{ question: Q1, matched: null }, { question: { stem: '第二题' }, matched: null }],
		cursor: 0,
		prog: [99, 99], // 故意传一个错的，验证确实被忽略
	});
	assert.equal(r.ok, true);
	assert.deepEqual(runtimeState.frames[0].prog, [1, 2], 'prog 必须按 queue 长度/cursor 自己算，不能采信调用方传入的值');
});

test('题号显示（N6 真机反馈的"题目数量一直不变"）：没有 queue 的来源，每次下一题 seq 必须递增', async () => {
	const { deps, runtimeState, dispatchCalls } = setup();
	await deps.startTutorOverlay({ question: Q1, origin: 'web' });
	assert.deepEqual(runtimeState.frames[0].prog, [1, null], '第一题应显示"第 1 题"');
	await deps.handleTutorOverlayAction('next');
	const afterNext = runtimeState.frames[runtimeState.frames.length - 1];
	assert.deepEqual(afterNext.prog, [2, null], '读了下一题后必须显示"第 2 题"，不能停在 1 不变——这正是真机反馈的 bug');
	assert.ok(dispatchCalls.some((c) => c.endpoint === 'tutor.read'));
});

test('没有题目时拒绝开始，不会误最小化宿主', async () => {
	const { deps, runtimeState } = setup();
	const r = await deps.startTutorOverlay({});
	assert.equal(r.ok, false);
	assert.equal(r.code, 'NO_QUESTION');
	assert.equal(runtimeState.minimized, false, '没开始就不该最小化');
});

test('重复开始被拒绝：已有会话时不能叠加第二场', async () => {
	const { deps } = setup();
	await deps.startTutorOverlay({ question: Q1 });
	const r2 = await deps.startTutorOverlay({ question: Q1 });
	assert.equal(r2.ok, false);
	assert.equal(r2.code, 'ALREADY_RUNNING');
});

test('选项作答：choose:B 调 tutor.grade 并把判分结果推回悬浮窗帧', async () => {
	const { deps, runtimeState, dispatchCalls } = setup();
	await deps.startTutorOverlay({ question: Q1, bankId: 'bk1', index: 0 });
	await deps.handleTutorOverlayAction('choose:B');
	const gradeCall = dispatchCalls.find((c) => c.endpoint === 'tutor.grade');
	assert.ok(gradeCall, '必须调用 tutor.grade 判分');
	assert.deepEqual(gradeCall.body, { bankId: 'bk1', index: 0, answer: 'B' });
	const last = runtimeState.frames[runtimeState.frames.length - 1];
	assert.equal(last.selected, 'B');
	assert.equal(last.graded.correct, true);
});

test('选项作答：答错时 graded.correctAnswer 带正确答案（判分失败时 graded 必须是 null，不留旧结果）', async () => {
	const { deps, runtimeState } = setup();
	await deps.startTutorOverlay({ question: Q1, question_marker: true });
	await deps.handleTutorOverlayAction('choose:A'); // 假 dispatch：非 B 判错
	const last = runtimeState.frames[runtimeState.frames.length - 1];
	assert.equal(last.graded.correct, false);
	assert.equal(last.graded.correctAnswer, 'B');
});

test('提示：逐级递增，1~3 级写 hintText，第 4 级写 explanation，不混着放', async () => {
	const { deps, runtimeState, dispatchCalls } = setup();
	await deps.startTutorOverlay({ question: Q1 });
	await deps.handleTutorOverlayAction('hint');
	let last = runtimeState.frames[runtimeState.frames.length - 1];
	assert.equal(dispatchCalls.filter((c) => c.endpoint === 'tutor.hint')[0].body.level, 1);
	assert.equal(last.hintText, '提示文本 L1');
	assert.equal(last.explanation, '');

	await deps.handleTutorOverlayAction('hint');
	await deps.handleTutorOverlayAction('hint');
	await deps.handleTutorOverlayAction('hint'); // 第 4 次触到级别上限 4
	last = runtimeState.frames[runtimeState.frames.length - 1];
	assert.equal(last.explanation, '完整解析文本', '第 4 级应该落进 explanation 而不是 hintText');
});

test('看解析：直接跳到第 4 级，不需要先点 3 次提示', async () => {
	const { deps, runtimeState, dispatchCalls } = setup();
	await deps.startTutorOverlay({ question: Q1 });
	await deps.handleTutorOverlayAction('explain');
	assert.equal(dispatchCalls.find((c) => c.endpoint === 'tutor.hint').body.level, 4);
	const last = runtimeState.frames[runtimeState.frames.length - 1];
	assert.equal(last.explanation, '完整解析文本');
});

test('下一题：有 queue 时从队列推进，不重新调 tutor.read（整批来源一次读完，读不了"下一题"）', async () => {
	const { deps, runtimeState, dispatchCalls } = setup();
	const Q2 = { qtype: '单选题', stem: '第二题', options: [] };
	await deps.startTutorOverlay({ question: Q1, origin: 'file', queue: [{ question: Q1, matched: null }, { question: Q2, matched: null }], cursor: 0 });
	await deps.handleTutorOverlayAction('next');
	assert.equal(dispatchCalls.some((c) => c.endpoint === 'tutor.read'), false, '队列没用完不该调 tutor.read');
	const last = runtimeState.frames[runtimeState.frames.length - 1];
	assert.equal(last.stem, '第二题');
});

test('下一题：队列用完、来源是 web/desktop 时重新调 tutor.read 读新题', async () => {
	const { deps, runtimeState, dispatchCalls } = setup();
	await deps.startTutorOverlay({ question: Q1, origin: 'web' });
	await deps.handleTutorOverlayAction('next');
	assert.ok(dispatchCalls.some((c) => c.endpoint === 'tutor.read' && c.body.channel === 'web'));
	const last = runtimeState.frames[runtimeState.frames.length - 1];
	assert.equal(last.stem, '重新读到的下一题');
});

test('下一题：换题后清空上一题的选中/判分/提示状态，不留到新题上', async () => {
	const { deps, runtimeState } = setup();
	await deps.startTutorOverlay({ question: Q1, bankId: 'bk1', index: 0, origin: 'web' });
	await deps.handleTutorOverlayAction('choose:B');
	await deps.handleTutorOverlayAction('hint');
	await deps.handleTutorOverlayAction('next');
	const last = runtimeState.frames[runtimeState.frames.length - 1];
	assert.equal(last.selected, '', '新题不应继承上一题选中的字母');
	assert.equal(last.graded, null, '新题不应继承上一题的判分结果');
	assert.equal(last.hintText, '', '新题不应继承上一题的提示文字');
});

test('下一题：既没有 queue 也不是 web/desktop（如粘贴来源单题）时提示已是最后一题，不报错也不崩', async () => {
	const { deps, runtimeState } = setup();
	await deps.startTutorOverlay({ question: Q1, origin: 'paste' });
	const before = runtimeState.frames.length;
	await deps.handleTutorOverlayAction('next');
	assert.ok(runtimeState.frames.length > before, '仍应推一帧告知用户');
	const last = runtimeState.frames[runtimeState.frames.length - 1];
	assert.equal(last.stem, '第一题', '题目不应被清空或替换成空');
});

test('停止：隐藏悬浮窗、恢复宿主、清空会话，之后可以重新开始', async () => {
	const { deps, runtimeState } = setup();
	await deps.startTutorOverlay({ question: Q1 });
	await deps.handleTutorOverlayAction('stop_and_back');
	assert.equal(runtimeState.shown, false);
	assert.equal(runtimeState.minimized, false);
	const r2 = await deps.startTutorOverlay({ question: Q1 });
	assert.equal(r2.ok, true, '停止后应能重新开始一场新的');
});

test('停止是幂等的：没有会话时调用不报错', async () => {
	const { deps } = setup();
	await assert.doesNotReject(deps.stopTutorOverlay({}));
});

test('状态查询：开始后 active=true，从悬浮窗本身「停止并返回」结束后 active=false（补齐前端同步的缺口）', async () => {
	const { deps } = setup();
	assert.equal(deps.tutorOverlayStatus().active, false, '还没开始时应为 false');
	await deps.startTutorOverlay({ question: Q1 });
	assert.equal(deps.tutorOverlayStatus().active, true);
	// 模拟用户直接在悬浮窗上点「停止并返回」，而不是回到面板点「停止练习」——
	// 面板那边不会收到任何推送，必须靠轮询这个状态接口才能发现练习已经结束。
	await deps.handleTutorOverlayAction('stop_and_back');
	assert.equal(deps.tutorOverlayStatus().active, false, '悬浮窗自行停止后，状态查询必须如实反映已结束');
});

/* ── 提示累积（1~3 级并存，第 4 级进 explanation） ──────────────── */

test('提示累积：1→2→3 后三条都在，第 4 级进 explanation 且 hints 仍为 1..3', async () => {
	const { deps, runtimeState } = setup();
	await deps.startTutorOverlay({ question: Q1 });
	await deps.handleTutorOverlayAction('hint');
	await deps.handleTutorOverlayAction('hint');
	await deps.handleTutorOverlayAction('hint');
	let last = runtimeState.frames[runtimeState.frames.length - 1];
	assert.equal(last.hints.length, 3, '1~3 级提示必须累积，不能只保留最后一条');
	assert.deepEqual(last.hints.map((h) => h.level), [1, 2, 3]);
	assert.equal(last.hints[0].text, '提示文本 L1', '最早的第 1 条提示不能被后续级别顶掉');
	assert.ok(last.hints.every((h) => h.label));
	assert.equal(last.hintText, '提示文本 L3', '兼容字段取最近一条 1~3 级提示');
	assert.match(last.hintPanel, /提示文本 L1[\s\S]*提示文本 L2[\s\S]*提示文本 L3/);

	await deps.handleTutorOverlayAction('hint');
	last = runtimeState.frames[runtimeState.frames.length - 1];
	assert.equal(last.explanation, '完整解析文本');
	assert.deepEqual(last.hints.map((h) => h.level), [1, 2, 3], '第 4 级不该混进 hints 数组');
	assert.ok(last.hintPanel.includes('完整解析文本'), 'hintPanel 应把第 4 级解析接在提示之后');
});

/* ── 单飞：慢请求期间重复动作被忽略 ─────────────────────────────── */

test('慢判分期间再发 choose/hint 被忽略且不重复 dispatch，返回后结果生效、busy 清空', async () => {
	const gate = deferred();
	const { deps, runtimeState, dispatchCalls } = setup(async (endpoint, body) => {
		if (endpoint === 'tutor.grade') return gate.promise;
		return defaultDispatch(endpoint, body);
	});
	await deps.startTutorOverlay({ question: Q1 });
	const p1 = deps.handleTutorOverlayAction('choose:A');
	await waitFor(() => dispatchCalls.some((c) => c.endpoint === 'tutor.grade'));
	const busyFrame = runtimeState.frames[runtimeState.frames.length - 1];
	assert.equal(busyFrame.busy, 'grade');
	assert.equal(busyFrame.busyText, '正在判分…');

	await deps.handleTutorOverlayAction('choose:B');
	await deps.handleTutorOverlayAction('hint');
	assert.equal(dispatchCalls.filter((c) => c.endpoint === 'tutor.grade').length, 1, '判分在途时重复 choose 不能再发一次');
	assert.equal(dispatchCalls.filter((c) => c.endpoint === 'tutor.hint').length, 0, '判分在途时 hint 必须被忽略');
	assert.equal(runtimeState.frames[runtimeState.frames.length - 1].busy, 'grade');

	gate.resolve({ ok: true, value: { correct: false, expected: 'B', judgedBy: 'bank' } });
	await p1;
	const last = runtimeState.frames[runtimeState.frames.length - 1];
	assert.equal(last.selected, 'A');
	assert.equal(last.graded.correct, false);
	assert.equal(last.graded.correctAnswer, 'B');
	assert.equal(last.busy, '', '判分返回后 busy 必须清空');
	assert.equal(last.busyText, '');
});

test('hint 连发两下（不 await 直接连续调用）只 dispatch 一次、level 只 +1', async () => {
	const gate = deferred();
	const { deps, dispatchCalls } = setup(async (endpoint, body) => {
		if (endpoint === 'tutor.hint') return gate.promise;
		return defaultDispatch(endpoint, body);
	});
	await deps.startTutorOverlay({ question: Q1 });
	const p1 = deps.handleTutorOverlayAction('hint');
	const p2 = deps.handleTutorOverlayAction('hint');
	await waitFor(() => dispatchCalls.some((c) => c.endpoint === 'tutor.hint'));
	assert.equal(deps.tutorOverlayStatus().hintLevel, 1, '第二次连发必须被 busy 忽略，level 只加 1');
	gate.resolve({ ok: true, value: { level: 1, text: '提示文本 L1', from: 'model' } });
	await Promise.all([p1, p2]);
	assert.equal(dispatchCalls.filter((c) => c.endpoint === 'tutor.hint').length, 1);
	const st = deps.tutorOverlayStatus();
	assert.equal(st.busy, '');
	assert.equal(st.hints.length, 1);
	assert.equal(st.hints[0].text, '提示文本 L1\n（模型判断，仅供参考，不保证正确）');
});

/* ── 乱序守卫：停止 / 换题后的迟到响应不得写回 ─────────────────────── */

test('停止后迟到判分响应不写回且不推帧', async () => {
	const gate = deferred();
	const { deps, runtimeState, dispatchCalls } = setup(async (endpoint, body) => {
		if (endpoint === 'tutor.grade') return gate.promise;
		return defaultDispatch(endpoint, body);
	});
	await deps.startTutorOverlay({ question: Q1 });
	const p = deps.handleTutorOverlayAction('choose:A');
	await waitFor(() => dispatchCalls.some((c) => c.endpoint === 'tutor.grade'));
	await deps.handleTutorOverlayAction('stop_and_back');
	const framesAtStop = runtimeState.frames.length;
	gate.resolve({ ok: true, value: { correct: false, expected: 'B', judgedBy: 'bank' } });
	await p;
	assert.equal(deps.tutorOverlayStatus().active, false);
	assert.equal(runtimeState.frames.length, framesAtStop, '停止后的迟到响应不得再推帧');
});

test('换题（重开新会话）后旧题迟到响应不写回新题', async () => {
	const gate = deferred();
	const { deps, runtimeState, dispatchCalls } = setup(async (endpoint, body) => {
		if (endpoint === 'tutor.grade') return gate.promise;
		return defaultDispatch(endpoint, body);
	});
	await deps.startTutorOverlay({ question: Q1 });
	const p = deps.handleTutorOverlayAction('choose:A');
	await waitFor(() => dispatchCalls.some((c) => c.endpoint === 'tutor.grade'));
	await deps.handleTutorOverlayAction('stop_and_back');
	const Q2 = { qtype: '单选题', stem: '新一题', options: [{ letter: 'A', text: '甲' }] };
	await deps.startTutorOverlay({ question: Q2 });
	const framesAfterNew = runtimeState.frames.length;
	gate.resolve({ ok: true, value: { correct: false, expected: 'B', judgedBy: 'bank' } });
	await p;
	const st = deps.tutorOverlayStatus();
	assert.equal(st.active, true);
	assert.equal(st.question.stem, '新一题');
	assert.equal(st.graded, null, '旧题的判分结果不能写到新题上');
	assert.equal(st.selected, '');
	assert.equal(runtimeState.frames.length, framesAfterNew, '旧题迟到响应不得为新题推帧');
	assert.equal(runtimeState.frames[runtimeState.frames.length - 1].stem, '新一题');
});

/* ── 状态查询：views 字段与最近一次帧一致 ──────────────────────────── */

test('状态查询：views 字段与最近一次推送帧一致（含 hints/hintPanel/busy/busyText）', async () => {
	const { deps, runtimeState } = setup();
	await deps.startTutorOverlay({ question: Q1, source: '网页', origin: 'web' });
	await deps.handleTutorOverlayAction('choose:B');
	await deps.handleTutorOverlayAction('hint');
	const last = runtimeState.frames[runtimeState.frames.length - 1];
	const st = deps.tutorOverlayStatus();
	for (const k of Object.keys(last)) {
		assert.deepEqual(st[k], last[k], `status.${k} 必须与最近一次帧一致`);
	}
	assert.equal(st.hintLevel, 1);
	assert.equal(st.question.stem, '第一题');
	assert.equal(st.active, true);
});

/* ── 轮询：取动作阶段的非重入标志不阻塞 stop_and_back ───────────────── */

test('轮询：慢判分在途时 stop_and_back 仍被立即处理（取动作标志不覆盖 await 模型的动作）', async () => {
	const gate = deferred();
	const { deps, runtimeState, dispatchCalls } = setup(async (endpoint, body) => {
		if (endpoint === 'tutor.grade') return gate.promise;
		return defaultDispatch(endpoint, body);
	});
	await deps.startTutorOverlay({ question: Q1 });
	runtimeState.pendingActions.push({ action: 'choose:A' });
	await waitFor(() => dispatchCalls.some((c) => c.endpoint === 'tutor.grade'), 2000);
	runtimeState.pendingActions.push({ action: 'stop_and_back' });
	await waitFor(() => deps.tutorOverlayStatus().active === false, 2000);
	assert.equal(runtimeState.shown, false);
});

/* ── 异常路径：dispatch reject 不得让 busy 永久残留 ─────────────────── */

for (const c of [
	{ action: 'choose:A', label: '判分' },
	{ action: 'hint', label: '提示' },
	{ action: 'explain', label: '解析' },
	{ action: 'next', label: '下一题' },
]) {
	test(`异常路径：${c.action} 的 dispatch reject 后 busy 清空、帧带错误信息且可继续操作`, async () => {
		let shouldReject = true;
		const { deps, runtimeState } = setup(async (endpoint, body) => {
			if (shouldReject) throw new Error(`${c.label}后端异常`);
			return defaultDispatch(endpoint, body);
		});
		await deps.startTutorOverlay({ question: Q1, origin: 'web' });
		await deps.handleTutorOverlayAction(c.action);
		let st = deps.tutorOverlayStatus();
		assert.equal(st.busy, '', `${c.action} 抛异常后 busy 必须清空，不能卡死`);
		const last = runtimeState.frames[runtimeState.frames.length - 1];
		assert.match(last.note, /后端异常/, '错误帧必须带异常信息');
		assert.equal(last.busy, '');
		shouldReject = false;
		// 继续操作：能让下一动作重新 dispatch 并成功
		const before = runtimeState.frames.length;
		await deps.handleTutorOverlayAction('hint');
		assert.ok(runtimeState.frames.length > before, '异常恢复后应能继续推帧');
		st = deps.tutorOverlayStatus();
		assert.equal(st.busy, '');
		assert.equal(st.note, '', '下一次成功动作应清掉旧错误 note');
	});
}

test('异常路径：停止后迟到 reject 不清新 session 也不推帧', async () => {
	const gate = deferred();
	const { deps, runtimeState, dispatchCalls } = setup(async (endpoint, body) => {
		if (endpoint === 'tutor.grade') return gate.promise;
		return defaultDispatch(endpoint, body);
	});
	await deps.startTutorOverlay({ question: Q1 });
	const p = deps.handleTutorOverlayAction('choose:A');
	await waitFor(() => dispatchCalls.some((c) => c.endpoint === 'tutor.grade'));
	await deps.handleTutorOverlayAction('stop_and_back');
	const Q2 = { qtype: '单选题', stem: '新会话的题', options: [] };
	await deps.startTutorOverlay({ question: Q2 });
	const framesAfterNew = runtimeState.frames.length;
	gate.reject(new Error('旧请求迟到失败'));
	await p;
	const st = deps.tutorOverlayStatus();
	assert.equal(st.active, true);
	assert.equal(st.question.stem, '新会话的题');
	assert.equal(st.busy, '');
	assert.equal(runtimeState.frames.length, framesAfterNew, '迟到 reject 不得为新会话推帧');
});

test('异常路径：hint 失败后 hintLevel 回退，下一次仍从原级别请求', async () => {
	let failHint = true;
	const { deps, dispatchCalls } = setup(async (endpoint, body) => {
		if (endpoint === 'tutor.hint' && failHint) return { ok: false, error: { code: 'X', message: '提示后端失败' } };
		return defaultDispatch(endpoint, body);
	});
	await deps.startTutorOverlay({ question: Q1 });
	await deps.handleTutorOverlayAction('hint');
	assert.equal(dispatchCalls.filter((c) => c.endpoint === 'tutor.hint')[0].body.level, 1);
	assert.equal(deps.tutorOverlayStatus().hintLevel, 0, '失败后级别必须回退到动作前的 0');
	assert.equal(deps.tutorOverlayStatus().busy, '');
	failHint = false;
	await deps.handleTutorOverlayAction('hint');
	const calls = dispatchCalls.filter((c) => c.endpoint === 'tutor.hint');
	assert.equal(calls[1].body.level, 1, '重试仍应请求第 1 级，不能跳到第 2 级');
	assert.equal(deps.tutorOverlayStatus().hintLevel, 1);
});

test('异常路径：hint 抛异常后 hintLevel 回退，重试请求同一级别', async () => {
	let failHint = true;
	const { deps, dispatchCalls } = setup(async (endpoint, body) => {
		if (endpoint === 'tutor.hint' && failHint) throw new Error('提示网络异常');
		return defaultDispatch(endpoint, body);
	});
	await deps.startTutorOverlay({ question: Q1 });
	await deps.handleTutorOverlayAction('hint');
	assert.equal(deps.tutorOverlayStatus().hintLevel, 0);
	assert.equal(deps.tutorOverlayStatus().busy, '');
	failHint = false;
	await deps.handleTutorOverlayAction('hint');
	const calls = dispatchCalls.filter((c) => c.endpoint === 'tutor.hint');
	assert.equal(calls[1].body.level, 1);
});

test('异常路径：explain 失败后 hintLevel 回退，下一次 hint 从原级别递进', async () => {
	let failExplain = true;
	const { deps, dispatchCalls } = setup(async (endpoint, body) => {
		if (endpoint === 'tutor.hint' && body.level === 4 && failExplain) {
			return { ok: false, error: { code: 'X', message: '解析后端失败' } };
		}
		return defaultDispatch(endpoint, body);
	});
	await deps.startTutorOverlay({ question: Q1 });
	await deps.handleTutorOverlayAction('hint');
	assert.equal(deps.tutorOverlayStatus().hintLevel, 1);
	await deps.handleTutorOverlayAction('explain');
	assert.equal(deps.tutorOverlayStatus().hintLevel, 1, 'explain 失败不应把 hintLevel 留在 4');
	assert.equal(deps.tutorOverlayStatus().busy, '');
	failExplain = false;
	await deps.handleTutorOverlayAction('hint');
	const levels = dispatchCalls.filter((c) => c.endpoint === 'tutor.hint').map((c) => c.body.level);
	assert.deepEqual(levels, [1, 4, 2], 'explain 失败后下一次 hint 应请求第 2 级');
	assert.equal(deps.tutorOverlayStatus().hintLevel, 2);
});

/* ── 多选题：toggle 勾选、submit 判分、判分后锁定 ─────────────────────── */

const Q_MULTI = {
	qtype: '多选题',
	stem: '多选：下列哪些正确？',
	options: [
		{ letter: 'A', text: '甲' },
		{ letter: 'B', text: '乙' },
		{ letter: 'C', text: '丙' },
		{ letter: 'D', text: '丁' },
	],
};

const multiDispatch = (endpoint, body) => {
	if (endpoint === 'tutor.grade') {
		return { ok: true, value: { correct: body.answer === 'C', judgedBy: 'bank', expected: body.answer === 'C' ? 'C' : undefined } };
	}
	return defaultDispatch(endpoint, body);
};

test('多选：toggle 增删并按字母升序重组，submit 把选中串交给判分', async () => {
	const { deps, runtimeState, dispatchCalls } = setup(multiDispatch);
	await deps.startTutorOverlay({ question: Q_MULTI });
	await deps.handleTutorOverlayAction({ action: 'toggle', value: 'A' });
	await waitFor(() => runtimeState.frames.some((f) => f.selected === 'A'));
	await deps.handleTutorOverlayAction({ action: 'toggle', value: 'C' });
	await waitFor(() => runtimeState.frames.some((f) => f.selected === 'AC'));
	await deps.handleTutorOverlayAction({ action: 'toggle', value: 'A' });
	await waitFor(() => runtimeState.frames.some((f) => f.selected === 'C'));
	assert.equal(runtimeState.frames[runtimeState.frames.length - 1].selected, 'C');
	assert.equal(dispatchCalls.filter((c) => c.endpoint === 'tutor.grade').length, 0, 'toggle 不判分');

	await deps.handleTutorOverlayAction({ action: 'submit' });
	const gradeCall = dispatchCalls.find((c) => c.endpoint === 'tutor.grade');
	assert.ok(gradeCall, 'submit 必须调用判分');
	assert.equal(gradeCall.body.answer, 'C');
	assert.equal(gradeCall.body.question.stem, Q_MULTI.stem);
	const last = runtimeState.frames[runtimeState.frames.length - 1];
	assert.equal(last.graded.correct, true);
	assert.equal(last.graded.judgedBy, 'bank');
	assert.equal(last.busy, '');
});

test('多选：判分后 toggle 与 submit 均被忽略（已锁定）', async () => {
	const { deps, runtimeState, dispatchCalls } = setup(multiDispatch);
	await deps.startTutorOverlay({ question: Q_MULTI });
	await deps.handleTutorOverlayAction({ action: 'toggle', value: 'C' });
	await deps.handleTutorOverlayAction({ action: 'submit' });
	const gradeCount = dispatchCalls.filter((c) => c.endpoint === 'tutor.grade').length;
	assert.equal(gradeCount, 1);
	const framesBefore = runtimeState.frames.length;
	await deps.handleTutorOverlayAction({ action: 'toggle', value: 'A' });
	await deps.handleTutorOverlayAction({ action: 'submit' });
	assert.equal(deps.tutorOverlayStatus().selected, 'C', '判分后 toggle 不得再改选中项');
	assert.equal(dispatchCalls.filter((c) => c.endpoint === 'tutor.grade').length, gradeCount, '判分后 submit 不得重复派发');
	assert.equal(runtimeState.frames.length, framesBefore, '被忽略的 toggle/submit 不应推帧');
});

test('多选：submit 时 selected 为空只提示、不派发不置 busy', async () => {
	const { deps, runtimeState, dispatchCalls } = setup(multiDispatch);
	await deps.startTutorOverlay({ question: Q_MULTI });
	await deps.handleTutorOverlayAction({ action: 'submit' });
	assert.equal(dispatchCalls.filter((c) => c.endpoint === 'tutor.grade').length, 0);
	const last = runtimeState.frames[runtimeState.frames.length - 1];
	assert.match(last.note, /请先选择/);
	assert.equal(last.busy, '');
	assert.equal(deps.tutorOverlayStatus().selected, '');
});

/* ── 判断题 ──────────────────────────────────────────────────── */

const Q_JUDGE = { qtype: '判断题', stem: '判断题：地球是圆的。', options: [] };

test('判断：choose 传 对/错 直接判分，judgedBy 为 bank', async () => {
	const { deps, runtimeState, dispatchCalls } = setup(async (endpoint, body) => {
		if (endpoint === 'tutor.grade') {
			return { ok: true, value: { correct: body.answer === '错', judgedBy: 'bank', expected: body.answer === '错' ? '错' : undefined } };
		}
		return defaultDispatch(endpoint, body);
	});
	await deps.startTutorOverlay({ question: Q_JUDGE });
	await deps.handleTutorOverlayAction({ action: 'choose', value: '错' });
	const gradeCall = dispatchCalls.find((c) => c.endpoint === 'tutor.grade');
	assert.equal(gradeCall.body.answer, '错');
	const last = runtimeState.frames[runtimeState.frames.length - 1];
	assert.equal(last.selected, '错');
	assert.equal(last.graded.correct, true);
	assert.equal(last.graded.judgedBy, 'bank');
	assert.equal(last.graded.label, '题库标准答案');
});

test('判断：T/√ 归到 对，F/× 归到 错', async () => {
	const { deps, dispatchCalls } = setup(async (endpoint, body) => {
		if (endpoint === 'tutor.grade') return { ok: true, value: { correct: true, judgedBy: 'bank' } };
		return defaultDispatch(endpoint, body);
	});
	await deps.startTutorOverlay({ question: Q_JUDGE });
	await deps.handleTutorOverlayAction({ action: 'choose', value: 'T' });
	assert.equal(dispatchCalls.find((c) => c.endpoint === 'tutor.grade').body.answer, '对');
	await deps.stopTutorOverlay({});
	await deps.startTutorOverlay({ question: Q_JUDGE });
	await deps.handleTutorOverlayAction({ action: 'choose', value: 'F' });
	assert.equal(dispatchCalls.filter((c) => c.endpoint === 'tutor.grade')[1].body.answer, '错');
});

/* ── 动作兼容与合法性校验 ────────────────────────────────────── */

test('旧 choose:B 仍工作；非法选项值不派发', async () => {
	const { deps, dispatchCalls } = setup();
	await deps.startTutorOverlay({ question: Q1 });
	await deps.handleTutorOverlayAction('choose:B');
	assert.equal(dispatchCalls.filter((c) => c.endpoint === 'tutor.grade').length, 1);
	await deps.stopTutorOverlay({});
	await deps.startTutorOverlay({ question: Q1 });
	await deps.handleTutorOverlayAction({ action: 'choose', value: 'Z' });
	await deps.handleTutorOverlayAction('choose:X');
	assert.equal(dispatchCalls.filter((c) => c.endpoint === 'tutor.grade').length, 1, '不在 choices 里的值不得派发');
});

test('填空题（text）不做选项判分：choose/toggle/submit 均不派发', async () => {
	const { deps, dispatchCalls } = setup();
	const Q_TEXT = { qtype: '填空题', stem: '一加一等于＿＿。', options: [] };
	await deps.startTutorOverlay({ question: Q_TEXT });
	await deps.handleTutorOverlayAction({ action: 'choose', value: '2' });
	await deps.handleTutorOverlayAction({ action: 'toggle', value: 'A' });
	await deps.handleTutorOverlayAction({ action: 'submit' });
	assert.equal(dispatchCalls.filter((c) => c.endpoint === 'tutor.grade').length, 0);
	assert.equal(deps.tutorOverlayStatus().selected, '');
	assert.equal(deps.tutorOverlayStatus().busy, '');
});

/* ── 停止快照 tutorLast ──────────────────────────────────────── */

test('停止快照：status 返回 active:false 带 last，meta 完整且 last.view 与最后帧一致', async () => {
	const { deps, runtimeState } = setup();
	await deps.startTutorOverlay({ question: Q_MULTI, origin: 'web', source: '网页', fileName: 'f.docx', matchedRead: true });
	await deps.handleTutorOverlayAction({ action: 'toggle', value: 'A' });
	await deps.handleTutorOverlayAction({ action: 'toggle', value: 'C' });
	await deps.handleTutorOverlayAction({ action: 'hint' });
	const lastFrame = runtimeState.frames[runtimeState.frames.length - 1];
	await deps.handleTutorOverlayAction('stop_and_back');
	const st = deps.tutorOverlayStatus();
	assert.equal(st.active, false);
	assert.ok(st.last, '停止后应带 last 快照');
	assert.deepEqual(st.last.view, lastFrame, 'last.view 必须与最后推送帧一致');
	const m = st.last.meta;
	assert.equal(m.question.stem, Q_MULTI.stem);
	assert.equal(m.selected, 'AC');
	assert.equal(m.hintLevel, 1);
	assert.equal(m.hints.length, 1);
	assert.equal(m.fileName, 'f.docx');
	assert.equal(m.matchedRead, true);
	assert.equal(m.origin, 'web');
	assert.equal(m.source, '网页');
	assert.equal(m.seq, 1);
	assert.equal(m.graded, null);
	assert.deepEqual(deps.tutorLastSnapshot(), st.last);
});

test('停止快照：再次开始清空 last；无会话时重复 stop 不清 last', async () => {
	const { deps } = setup();
	await deps.startTutorOverlay({ question: Q1 });
	await deps.handleTutorOverlayAction('stop_and_back');
	const first = deps.tutorOverlayStatus().last;
	assert.ok(first);
	await deps.stopTutorOverlay({});
	assert.deepEqual(deps.tutorOverlayStatus().last, first, '无会话时 stop 不得清 last');
	await deps.startTutorOverlay({ question: Q1 });
	assert.equal(deps.tutorLastSnapshot(), null, '再次开始应清空上一场快照');
	assert.deepEqual(deps.tutorOverlayStatus().last, undefined, '进行中 status 不带 last');
});

/* ── 下一题同题校验 ──────────────────────────────────────────── */

test('web 下一题：读回同一道题时不推进、不重置，只推提示帧', async () => {
	const { deps, runtimeState } = setup(async (endpoint, body) => {
		if (endpoint === 'tutor.read') {
			return { ok: true, value: { question: Q1, matched: null } };
		}
		return defaultDispatch(endpoint, body);
	});
	await deps.startTutorOverlay({ question: Q1, origin: 'web' });
	await deps.handleTutorOverlayAction('choose:B');
	await deps.handleTutorOverlayAction('hint');
	const before = deps.tutorOverlayStatus();
	await deps.handleTutorOverlayAction('next');
	const lastFrame = runtimeState.frames[runtimeState.frames.length - 1];
	assert.match(lastFrame.note, /还是这道题/);
	assert.deepEqual(lastFrame.prog, [1, null], '同题时 seq 不得推进');
	assert.equal(lastFrame.selected, 'B', '同题时不清选中');
	assert.ok(lastFrame.graded, '同题时不清判分');
	assert.equal(lastFrame.hintText, before.hintText, '同题时不清提示');
	assert.equal(deps.tutorOverlayStatus().seq, before.seq, 'seq 未 +1');
});

test('web 下一题：读回不同题时正常推进并重置', async () => {
	const { deps, runtimeState } = setup(async (endpoint, body) => {
		if (endpoint === 'tutor.read') {
			return { ok: true, value: { question: { qtype: '单选题', stem: '另一道题', options: [{ letter: 'A', text: '甲' }] }, matched: null } };
		}
		return defaultDispatch(endpoint, body);
	});
	await deps.startTutorOverlay({ question: Q1, origin: 'web' });
	await deps.handleTutorOverlayAction('choose:B');
	await deps.handleTutorOverlayAction('next');
	const lastFrame = runtimeState.frames[runtimeState.frames.length - 1];
	assert.equal(lastFrame.stem, '另一道题');
	assert.deepEqual(lastFrame.prog, [2, null]);
	assert.equal(lastFrame.selected, '');
	assert.equal(lastFrame.graded, null);
});

/* ── 推送串行：快速 toggle 帧序不乱 ──────────────────────────── */

test('连续 toggle 的帧按调用顺序串行发送', async () => {
	const { deps, runtimeState } = setup(multiDispatch);
	await deps.startTutorOverlay({ question: Q_MULTI });
	const gate = deferred();
	const update = deps.state.engine.client.tutorOverlayUpdate;
	deps.state.engine.client.tutorOverlayUpdate = async (payload) => {
		if (payload.selected === 'A') await gate.promise;
		return update(payload);
	};
	deps.handleTutorOverlayAction({ action: 'toggle', value: 'A' });
	deps.handleTutorOverlayAction({ action: 'toggle', value: 'C' });
	await new Promise((r) => setTimeout(r, 5));
	gate.resolve();
	await waitFor(() => runtimeState.frames.some((f) => f.selected === 'AC'));
	const selectedOrder = runtimeState.frames.map((f) => f.selected).filter(Boolean);
	assert.deepEqual(selectedOrder, ['A', 'AC']);
});

/* ── 已判分锁定（handleChoose 入口守卫） ───────────────────────── */

test('判分成功后再发 choose（对象或旧字符串）被忽略，不重复派发也不推帧', async () => {
	const { deps, runtimeState, dispatchCalls } = setup();
	await deps.startTutorOverlay({ question: Q1 });
	await deps.handleTutorOverlayAction('choose:B');
	assert.equal(deps.tutorOverlayStatus().graded.correct, true);
	const gradeCount = dispatchCalls.filter((c) => c.endpoint === 'tutor.grade').length;
	const framesBefore = runtimeState.frames.length;
	await deps.handleTutorOverlayAction({ action: 'choose', value: 'A' });
	await deps.handleTutorOverlayAction('choose:A');
	assert.equal(dispatchCalls.filter((c) => c.endpoint === 'tutor.grade').length, gradeCount, '已判分后不得重判');
	assert.equal(runtimeState.frames.length, framesBefore, '被忽略的 choose 不应推帧');
	assert.equal(deps.tutorOverlayStatus().selected, 'B', '选中项保持首次作答');
	assert.equal(deps.tutorOverlayStatus().graded.correct, true);
});

test('判分失败（graded 仍为 null）后仍可重新 choose 判分', async () => {
	let fail = true;
	const { deps, dispatchCalls } = setup(async (endpoint, body) => {
		if (endpoint === 'tutor.grade' && fail) return { ok: false, error: { code: 'X', message: '判分后端失败' } };
		return defaultDispatch(endpoint, body);
	});
	await deps.startTutorOverlay({ question: Q1 });
	await deps.handleTutorOverlayAction('choose:A');
	assert.equal(deps.tutorOverlayStatus().graded, null, '判分失败不写 graded');
	fail = false;
	await deps.handleTutorOverlayAction('choose:B');
	const grades = dispatchCalls.filter((c) => c.endpoint === 'tutor.grade');
	assert.equal(grades.length, 2, '失败后允许重新判分');
	assert.equal(deps.tutorOverlayStatus().graded.correct, true);
});

/* ── 换题后 matchedRead 与 matched 一致 ────────────────────────── */

test('web 下一题换题后 matchedRead 跟随新题的 matched：无匹配→false，有匹配→true', async () => {
	let next = { question: { qtype: '单选题', stem: '无匹配的新题', options: [{ letter: 'A', text: '甲' }] }, matched: null };
	const { deps } = setup(async (endpoint, body) => {
		if (endpoint === 'tutor.read') return { ok: true, value: next };
		return defaultDispatch(endpoint, body);
	});
	await deps.startTutorOverlay({ question: Q1, origin: 'web', matchedRead: true, bankId: 'bk1', index: 0 });
	assert.equal(deps.tutorOverlayStatus().matchedRead, true);
	await deps.handleTutorOverlayAction('next');
	assert.equal(deps.tutorOverlayStatus().matchedRead, false, '新题无匹配时 matchedRead 必须重置为 false');
	assert.equal(deps.tutorOverlayStatus().matched, null);
	next = {
		question: { qtype: '单选题', stem: '有匹配的新题', options: [{ letter: 'A', text: '甲' }] },
		matched: { bankId: 'bk2', index: 3 },
	};
	await deps.handleTutorOverlayAction('next');
	assert.equal(deps.tutorOverlayStatus().matchedRead, true, '新题有匹配时 matchedRead 为 true');
	assert.equal(deps.tutorOverlayStatus().bankId, 'bk2');
});

test('queue 下一题后 matchedRead 随队列项的 matched 变化', async () => {
	const Q2 = { qtype: '单选题', stem: '队列第二题', options: [] };
	const { deps } = setup();
	await deps.startTutorOverlay({
		question: Q1,
		origin: 'file',
		matchedRead: true,
		queue: [{ question: Q1, matched: { bankId: 'b1', index: 0 } }, { question: Q2, matched: null }],
		cursor: 0,
	});
	await deps.handleTutorOverlayAction('next');
	assert.equal(deps.tutorOverlayStatus().matchedRead, false);
});

/* ── 练习 stats / summary（W2-4） ─────────────────────────────── */

test('stats：答对记 answered/correct，答错记 wrong，判分失败不计数', async () => {
	let failGrade = false;
	const { deps, dispatchCalls } = setup(async (endpoint, body) => {
		if (endpoint === 'tutor.grade' && failGrade) return { ok: false, error: { code: 'X', message: '判分失败' } };
		return defaultDispatch(endpoint, body);
	});
	await deps.startTutorOverlay({ question: Q1 });
	assert.deepEqual(deps.tutorOverlayStatus().stats, { answered: 0, correct: 0, wrong: 0, hintsUsed: 0, questionsSeen: 1 });
	await deps.handleTutorOverlayAction('choose:B');
	assert.equal(deps.tutorOverlayStatus().stats.answered, 1);
	assert.equal(deps.tutorOverlayStatus().stats.correct, 1);
	assert.equal(deps.tutorOverlayStatus().stats.wrong, 0);

	await deps.stopTutorOverlay({});
	await deps.startTutorOverlay({ question: Q1 });
	// 判分失败不计数，且 graded 仍为空可重试
	failGrade = true;
	await deps.handleTutorOverlayAction('choose:A');
	assert.equal(deps.tutorOverlayStatus().graded, null);
	assert.equal(deps.tutorOverlayStatus().stats.answered, 0, '判分失败不累计 answered');
	failGrade = false;
	await deps.handleTutorOverlayAction('choose:A');
	assert.equal(deps.tutorOverlayStatus().stats.answered, 1);
	assert.equal(deps.tutorOverlayStatus().stats.wrong, 1);
	assert.equal(deps.tutorOverlayStatus().stats.correct, 0);
	assert.ok(dispatchCalls.length >= 2, '既有 dispatch 记录不受影响');
});

test('stats：hint 2 次 + explain 1 次记 hintsUsed 3；失败不计数', async () => {
	let failHint = true;
	const { deps } = setup(async (endpoint, body) => {
		if (endpoint === 'tutor.hint' && failHint) return { ok: false, error: { code: 'X', message: '提示失败' } };
		return defaultDispatch(endpoint, body);
	});
	await deps.startTutorOverlay({ question: Q1 });
	await deps.handleTutorOverlayAction('hint');
	assert.equal(deps.tutorOverlayStatus().stats.hintsUsed, 0, '失败的提示不计入 hintsUsed');
	failHint = false;
	await deps.handleTutorOverlayAction('hint');
	await deps.handleTutorOverlayAction('hint');
	await deps.handleTutorOverlayAction('explain');
	assert.equal(deps.tutorOverlayStatus().stats.hintsUsed, 3);
});

test('stats：换题 questionsSeen+1；同题提示不增；stop 后 last.summary 完整且 accuracy 取整', async () => {
	let readCount = 0;
	const { deps, runtimeState } = setup(async (endpoint, body) => {
		if (endpoint === 'tutor.read') {
			readCount += 1;
			if (readCount === 1) return { ok: true, value: { question: Q1, matched: null } }; // 同题
			return { ok: true, value: { question: { qtype: '单选题', stem: `新题${readCount}`, options: [{ letter: 'A', text: '甲' }, { letter: 'B', text: '乙' }] }, matched: null } };
		}
		return defaultDispatch(endpoint, body);
	});
	await deps.startTutorOverlay({ question: Q1, origin: 'web' });
	await deps.handleTutorOverlayAction('next');
	assert.equal(deps.tutorOverlayStatus().stats.questionsSeen, 1, '同题不增 questionsSeen');
	assert.match(runtimeState.frames[runtimeState.frames.length - 1].note, /还是这道题/);

	// 第 2 题：答对
	await deps.handleTutorOverlayAction('choose:B');
	await deps.handleTutorOverlayAction('next'); // 第 3 题
	assert.equal(deps.tutorOverlayStatus().stats.questionsSeen, 2);
	// 第 3 题：答错
	await deps.handleTutorOverlayAction('choose:A');
	await deps.handleTutorOverlayAction('hint');
	await deps.handleTutorOverlayAction('next'); // 第 4 题
	assert.equal(deps.tutorOverlayStatus().stats.questionsSeen, 3);
	// 第 4 题：答对
	await deps.handleTutorOverlayAction('choose:B');
	assert.equal(deps.tutorOverlayStatus().stats.answered, 3);
	assert.equal(deps.tutorOverlayStatus().stats.correct, 2);
	assert.equal(deps.tutorOverlayStatus().stats.wrong, 1);

	await deps.stopTutorOverlay({});
	const last = deps.tutorOverlayStatus().last;
	assert.deepEqual(last.summary, { answered: 3, correct: 2, wrong: 1, hintsUsed: 1, questionsSeen: 3, accuracy: 67 });
	assert.ok(last.view, 'summary 与 view/meta 并列');
	assert.ok(last.meta);
});

test('stats：换场后归零，last 清空（新 summary 从 0 开始）', async () => {
	const { deps } = setup();
	await deps.startTutorOverlay({ question: Q1 });
	await deps.handleTutorOverlayAction('choose:B');
	await deps.handleTutorOverlayAction('hint');
	await deps.stopTutorOverlay({});
	const prev = deps.tutorOverlayStatus().last.summary;
	assert.equal(prev.answered, 1);
	assert.equal(prev.accuracy, 100);
	assert.equal(deps.tutorLastSnapshot().summary.hintsUsed, 1);

	await deps.startTutorOverlay({ question: Q1 });
	assert.equal(deps.tutorLastSnapshot(), null);
	assert.deepEqual(deps.tutorOverlayStatus().stats, { answered: 0, correct: 0, wrong: 0, hintsUsed: 0, questionsSeen: 1 });
});

test('summary：无作答时 accuracy 为 0（不出现 NaN）', async () => {
	const { deps } = setup();
	await deps.startTutorOverlay({ question: Q1 });
	await deps.stopTutorOverlay({});
	assert.deepEqual(deps.tutorOverlayStatus().last.summary, { answered: 0, correct: 0, wrong: 0, hintsUsed: 0, questionsSeen: 1, accuracy: 0 });
});

/* ── 聚焦答题窗口（W3-3） ─────────────────────────────────────── */

test('startTutorOverlay：focusTitle 非空时在 minimizeHost 之后调 focusWindow；无 focusTitle 时不调', async () => {
	const a = setup();
	await a.deps.startTutorOverlay({ question: Q1, focusTitle: '考试软件 - Exam' });
	assert.deepEqual(a.runtimeState.calls.map((c) => c.name), ['minimizeHost', 'focusWindow'], 'focusWindow 必须在 minimizeHost 之后');
	assert.equal(a.runtimeState.calls[1].title, '考试软件 - Exam');

	const b = setup();
	await b.deps.startTutorOverlay({ question: Q1 });
	assert.deepEqual(b.runtimeState.calls.map((c) => c.name), ['minimizeHost'], '没有 focusTitle 不调 focusWindow');

	const c = setup();
	await c.deps.startTutorOverlay({ question: Q1, focusTitle: '' });
	assert.equal(c.runtimeState.calls.some((x) => x.name === 'focusWindow'), false, '空串不调 focusWindow');
});

test('startTutorOverlay：focusWindow 抛错仍返回 ok:true 并正常推首帧', async () => {
	const { deps, runtimeState } = setup();
	deps.state.engine.client.focusWindow = async () => { throw new Error('聚焦失败'); };
	const r = await deps.startTutorOverlay({ question: Q1, focusTitle: '考试软件' });
	assert.equal(r.ok, true);
	assert.equal(runtimeState.shown, true);
	assert.equal(deps.tutorOverlayStatus().active, true);
	assert.equal(deps.tutorOverlayStatus().stem, '第一题');
});

test('startTutorOverlay：旧引擎客户端没有 focusWindow 方法时不报错', async () => {
	const { deps, runtimeState } = setup();
	delete deps.state.engine.client.focusWindow;
	const r = await deps.startTutorOverlay({ question: Q1, focusTitle: '考试软件' });
	assert.equal(r.ok, true);
	assert.equal(runtimeState.shown, true);
	assert.equal(deps.tutorOverlayStatus().active, true);
});
