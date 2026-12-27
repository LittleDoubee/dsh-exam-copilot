// 练习辅助悬浮窗的服务端会话状态机（P7 第②步）：开始/停止、选项作答判分、
// 分级提示、下一题（队列推进 / 重新读题两种来源），用假引擎 + 假 dispatch 跑通整条链路。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTutorRun } from '../lib/plugin/tutor-run.js';

function fakeClient(state) {
	return {
		minimizeHost: async () => { state.minimized = true; },
		restoreHost: async () => { state.minimized = false; },
		tutorOverlayShow: async (payload) => { state.shown = true; state.frames.push(payload); },
		tutorOverlayUpdate: async (payload) => { state.frames.push(payload); },
		tutorOverlayHide: async () => { state.shown = false; },
		tutorOverlayActions: async () => ({ actions: state.pendingActions.splice(0) }),
	};
}

function setup() {
	const client = {};
	const runtimeState = { minimized: false, shown: false, frames: [], pendingActions: [] };
	Object.assign(client, fakeClient(runtimeState));
	const dispatchCalls = [];
	const deps = {
		log: () => {},
		state: { engine: { client } },
		engineClient: async () => client,
		dispatch: async (endpoint, body) => {
			dispatchCalls.push({ endpoint, body });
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
		},
	};
	createTutorRun(deps);
	return { deps, runtimeState, dispatchCalls };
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
