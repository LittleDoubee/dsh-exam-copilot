// Runner 集成测试：用假引擎 + 假解题池把完整流程跑一遍。
//
// 这是 S2 最重要的测试 —— 它证明"在无人盯着的情况下，错了会停下来"。
// 全部零 IO：假引擎记录每次调用，断言"该点的点了、不该点的一个没点"。

import assert from 'node:assert/strict';
import test from 'node:test';

import { validateSequence } from '../lib/core/actions.js';
import { RUN_STATE, PAUSE_REASON } from '../lib/core/guardrails.js';
import { PHASE } from '../lib/core/pipeline.js';
import { Runner } from '../lib/core/runner.js';
import { assessCandidateSanity, buildQuestion, saneOrigin, toScreenPoint } from '../lib/core/web-extract.js';

/* ── 假引擎 ─────────────────────────────────────────────
 * 按脚本给出题目序列；记录每次 act 调用，供断言"点了什么"。 */
function fakeEngine({ questions, progressStart = 1, failNext = () => false } = {}) {
	let qIndex = 0;
	let progress = progressStart;
	const calls = { screenshot: 0, ocr: 0, act: [], readProgress: 0, panic: 0, resume: 0, probeColors: 0 };

	const engine = {
		async screenshot() {
			calls.screenshot += 1;
			return { ok: true, hash: `h${calls.screenshot}` };
		},
		async ocr() {
			calls.ocr += 1;
			const q = questions[Math.min(qIndex, questions.length - 1)];
			return { ok: true, ms: 800, engineUsed: 'windows', parsed: q };
		},
		async readProgress() {
			calls.readProgress += 1;
			return { ok: true, progress: [progress, questions.length] };
		},
		async act(envelope) {
			calls.act.push(envelope);
			// 只有"翻页"会推进题号；点选项不会
			const isNext = envelope.action === 'click_point' && envelope.expect?.page_changed;
			if (isNext && !failNext(calls.act.length)) {
				progress += 1;
				qIndex += 1;
			}
			return { ok: true, beforeHash: 'a', afterHash: isNext ? 'b' : 'a', changed: isNext };
		},
		async probeColors(points) {
			calls.probeColors += 1;
			// 第一次调用是「点击前的基线采样」——真实情况下此时全都还没选中，
			// 颜色全是未选中的底色。之后才是点击后的探测，前两点报"选中"。
			// 若基线也返回"选中色"，基线与探测就完全相同，判定永远读不出变化。
			const baseline = calls.probeColors === 1;
			return {
				ok: true,
				points: points.map((p, i) => ({
					label: p.label,
					rgb: !baseline && i < 2 ? [230, 250, 235] : [255, 255, 255],
				})),
			};
		},
		async panic() {
			calls.panic += 1;
			return { ok: true };
		},
		async resume() {
			calls.resume += 1;
			return { ok: true };
		},
	};
	return { engine, calls, getProgress: () => progress };
}

function fakeSolver(answer = 'A', confidence = 0.95) {
	const calls = { solve: 0 };
	return {
		calls,
		async solve() {
			calls.solve += 1;
			return { ok: true, answer, confidence, source: 'model', totalTokens: 30 };
		},
	};
}

function makeProfile(over = {}) {
	return {
		id: 'p1',
		channel: 'screen',
		zones: [
			{ role: 'question', x: 0, y: 0, w: 400, h: 300 },
			{ role: 'options', x: 0, y: 300, w: 400, h: 200 },
			{ role: 'progress', x: 0, y: 500, w: 100, h: 30 },
			{ role: 'next', x: 340, y: 500, w: 60, h: 30 },
		],
		answer: { useModel: true, confidenceThreshold: 0.8, allowAutoSubmit: false },
		actions: { nextRole: 'next', clickIntervalMs: 10 },
		prompts: {},
		...over,
	};
}

const QUESTION = {
	qtype: '单选',
	stem: '测试题目',
	prog: [1, 3],
	opts: [
		{ letter: 'A', text: '甲', sx: 60, sy: 320 },
		{ letter: 'B', text: '乙', sx: 60, sy: 360 },
		{ letter: 'C', text: '丙', sx: 60, sy: 400 },
	],
};

/** 轮询等待运行进入终态（暂停/停止/完成）。
 *
 * 超时后**抛出**而不是静默返回当前状态：调用方随后断言的 `run === PAUSED`
 * 在超时时会拿到 `running`，报出"预期 paused 实际 running"这种看不出根因的错；
 * 而在 CPU 争用下真正的原因只是"还没跑完"。这里直接说明超时与最后状态，
 * 断言本身的严格度不变（仍然要求到达终态），只是把失败原因说清楚。
 *
 * @param {object} runner
 * @param {number} [timeoutMs] 上限；默认放宽到 10s，避免并发跑测试时因抢不到 CPU 而误判
 */
async function settle(runner, timeoutMs = 10000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const st = runner.state.run;
		if (st === RUN_STATE.PAUSED || st === RUN_STATE.STOPPED || st === RUN_STATE.DONE) return runner.state;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`等待运行进入终态超时（${timeoutMs}ms），最后状态：${runner.state.run}`);
}

/** 轮询等待任意条件成立；超时抛错并带上实际值，便于区分"真失败"与"没跑完"。
 *
 * 用于那些期望的不是"运行进终态"的场景（如等读题次数到上限）。
 */
async function waitUntil(pred, timeoutMs = 5000, describe = () => '') {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (pred()) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`等待条件超时（${timeoutMs}ms）：${describe()}`);
}

/* ── 测试 ─────────────────────────────────────────────── */

test('Runner: 正常答完一题并翻页', async () => {
	// 两道题：第 1 题不是最后一题，才会点下一题
	const { engine, calls } = fakeEngine({ questions: [QUESTION, QUESTION] });
	const runner = new Runner({
		engine,
		solver: fakeSolver('A'),
		profile: makeProfile(),
	});
	await runner.start();

	const st = await settle(runner);
	// 点题应包含点选项 + 翻页
	assert.ok(calls.act.length >= 2, `应至少执行 2 个动作，实际 ${calls.act.length}`);
	assert.ok(calls.act[0].action === 'click_point');
	assert.equal(calls.act[0].params.x, 60);
	assert.equal(calls.act[0].params.y, 320);
	assert.equal(st.stats.handled >= 1, true, '应至少完成一题');
	await runner.stop();
});

// 低置信默认改为「照常作答 + 待复核」；旧的「暂停等人」保留为 lowConfidenceMode='pause'
function pauseProfile() {
	const p = makeProfile();
	p.answer = { ...(p.answer ?? {}), lowConfidenceMode: 'pause' };
	return p;
}

test('Runner: 低置信 + pause 模式：不点任何东西，直接暂停等人', async () => {
	const { engine, calls } = fakeEngine({ questions: [QUESTION] });
	const runner = new Runner({
		engine,
		solver: fakeSolver('A', 0.3), // 低于阈值 0.8
		profile: pauseProfile(),
	});
	await runner.start();
	const st = await settle(runner);

	assert.equal(st.run, RUN_STATE.PAUSED);
	assert.equal(st.pauseReason, PAUSE_REASON.LOW_CONFIDENCE);
	assert.equal(calls.act.length, 0, '低置信必须一个动作都不执行');
	await runner.stop();
});

test('Runner: 翻页验证失败 → 重试后暂停（不会一路错下去）', async () => {
	// 必须给 >= 2 题。
	// 原来只给 1 题时 progress 是 [1,1]，本身就是「最后一页」，
	// 点「下一题」翻不动是**正常**的，不会走「验证失败」分支 ——
	// 那样测的其实是「最后一题如何收尾」，不是「翻页失败如何重试」。
	const { engine, calls } = fakeEngine({
		questions: [QUESTION, { ...QUESTION, prog: [2, 3] }, { ...QUESTION, prog: [3, 3] }],
		// 所有翻页点击都"没生效"（题号不变）
		failNext: () => true,
	});
	const runner = new Runner({
		engine,
		solver: fakeSolver('A'),
		profile: makeProfile(),
	});
	await runner.start();
	const st = await settle(runner, 8000);

	assert.equal(st.run, RUN_STATE.PAUSED);
	assert.equal(st.pauseReason, PAUSE_REASON.VERIFY_FAILED);
	// 有重试：翻页点击被反复尝试，但最终停下
	assert.ok(calls.act.length >= 2, '应至少尝试过重试');
	assert.equal(st.stats.handled, 0, '没真正翻页就不该记成完成');
	await runner.stop();
});

test('Runner: 提交被护栏拦住 → 暂停在提交确认', async () => {
	const { engine, calls } = fakeEngine({ questions: [QUESTION] });
	// 让决策层产出 submit：把答案配置成"最后一题"
	const profile = makeProfile({
		zones: [
			{ role: 'question', x: 0, y: 0, w: 400, h: 300 },
			{ role: 'submit', x: 300, y: 500, w: 80, h: 30 },
		],
		answer: { useModel: true, confidenceThreshold: 0.8, allowAutoSubmit: false },
	});
	const runner = new Runner({ engine, solver: fakeSolver('A'), profile });

	// 直接注入一个 submit 动作，验证护栏（绕过决策层）
	runner.state.pendingActions = [{ action: 'submit', params: {}, risk: 'high', expect: {} }];
	runner.state.actionIndex = 0;
	runner.state.run = RUN_STATE.RUNNING;
	await runner._actCurrent();

	assert.equal(runner.state.run, RUN_STATE.PAUSED);
	assert.equal(runner.state.pauseReason, PAUSE_REASON.SUBMIT_GATE);
	assert.equal(
		calls.act.some((a) => a.action === 'submit'),
		false,
		'被拦下的 submit 绝不能真的执行'
	);
	await runner.stop();
});

test('Runner: 确认提交后放行', async () => {
	const { engine, calls } = fakeEngine({ questions: [QUESTION] });
	const profile = makeProfile({
		answer: { useModel: true, confidenceThreshold: 0.8, allowAutoSubmit: true },
	});
	const runner = new Runner({ engine, solver: fakeSolver('A'), profile });
	runner.confirmSubmit('test');

	runner.state.pendingActions = [{ action: 'submit', params: {}, risk: 'high', expect: {} }];
	runner.state.actionIndex = 0;
	runner.state.run = RUN_STATE.RUNNING;
	await runner._actCurrent();

	assert.ok(
		calls.act.some((a) => a.action === 'submit'),
		'开关 + 确认都满足时应真的执行'
	);
	await runner.stop();
});

test('Runner: stop 后不再产生任何动作', async () => {
	const { engine, calls } = fakeEngine({ questions: [QUESTION] });
	const runner = new Runner({ engine, solver: fakeSolver('A'), profile: makeProfile() });
	await runner.start();
	await runner.stop();
	const after = calls.act.length;
	await new Promise((r) => setTimeout(r, 300));
	assert.equal(calls.act.length, after, 'stop 之后不该再有动作');
	assert.equal(runner.state.run, RUN_STATE.STOPPED);
});

test('Runner: pause 会调用引擎 panic（双保险）', async () => {
	const { engine, calls } = fakeEngine({ questions: [QUESTION] });
	const runner = new Runner({ engine, solver: fakeSolver('A'), profile: makeProfile() });
	await runner.start();
	await runner.pause();
	assert.ok(calls.panic >= 1, '暂停时必须让引擎侧也停');
	await runner.stop();
});

test('Runner: 预算耗尽即停', async () => {
	const { engine } = fakeEngine({ questions: [QUESTION, QUESTION, QUESTION] });
	const profile = makeProfile({
		answer: { useModel: true, confidenceThreshold: 0.8, maxQuestions: 1 },
	});
	const runner = new Runner({ engine, solver: fakeSolver('A'), profile });
	await runner.start();
	const st = await settle(runner, 5000);
	// 预算 1 题：做完一题后应结束
	assert.ok(['done', 'paused', 'stopped'].includes(st.run), `预期停下，实际 ${st.run}`);
	await runner.stop();
});

test('Runner: 决策产物能通过 actions 白名单校验', async () => {
	const profile = makeProfile();
	const runner = new Runner({ engine: fakeEngine({ questions: [QUESTION] }).engine, solver: null, profile });
	const actions = runner._decide(QUESTION, 'A');
	const checked = validateSequence(actions, { channel: 'screen', roles: Object.keys(runner.zoneMap) });
	assert.equal(checked.ok, true, `决策产物必须能过白名单: ${JSON.stringify(checked.error)}`);
});

test('Runner: 判断题 T/F 映射到选项位置', () => {
	const profile = makeProfile();
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile });
	const q = {
		qtype: '判断题',
		stem: '对错',
		opts: [
			{ letter: 'A', text: '正确', sx: 50, sy: 100 },
			{ letter: 'B', text: '错误', sx: 50, sy: 140 },
		],
	};
	const t = runner._decide(q, 'T');
	const f = runner._decide(q, 'F');
	assert.equal(t[0].params.y, 100, 'T 应点第一个选项');
	assert.equal(f[0].params.y, 140, 'F 应点第二个选项');
});

test('Runner: 文本答案不会被当成选项字母去点（旧实现静默全错）', () => {
	// 回归点：
	//   旧实现是 `String(answer).split('')`，'北京' 会被拆成 '北''京'
	//   两个"字母"，在选项里一个都找不到 → 一次点击都不产生，
	//   而且**没有任何报错**，表现成"跑完了但全是没作答"。
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile: makeProfile() });
	const q = {
		qtype: '简答题',
		stem: '我国的中央银行是____',
		opts: [],
	};
	const nav = runner._decide(q, '中国人民银行');
	// 不应该产生任何 click_point（没有选项可点）
	assert.ok(
		!nav.some((a) => a.action === 'click_point'),
		'文本答案不该产生选项点击，实际: ' + JSON.stringify(nav)
	);
});

test('Runner: 数字答案同样不会被拆成字母点击', () => {
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile: makeProfile() });
	const q = { qtype: '填空题', stem: '百元券宽度多少毫米', opts: [] };
	const acts = runner._decide(q, '77');
	assert.ok(!acts.some((a) => a.action === 'click_point'), '数字答案不该产生选项点击');
});

test('Runner: 多选字母答案逐一点选（A、C 这种带分隔符的写法）', () => {
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile: makeProfile() });
	const q = {
		qtype: '多选题',
		stem: '多选',
		opts: [
			{ letter: 'A', text: '甲', sx: 10, sy: 100 },
			{ letter: 'B', text: '乙', sx: 10, sy: 130 },
			{ letter: 'C', text: '丙', sx: 10, sy: 160 },
			{ letter: 'D', text: '丁', sx: 10, sy: 190 },
		],
	};
	const acts = runner._decide(q, 'AC');
	const ys = acts.filter((a) => a.action === 'click_point').map((a) => a.params.y);
	assert.deepEqual(ys, [100, 160], '应点 A 和 C 两项');
});

test('Runner: 题目不完整时拒绝交给模型作答（长题截断防线）', async () => {
	const { engine, calls } = fakeEngine({ questions: [] });
	const solver = fakeSolver('A');
	const runner = new Runner({ engine, solver, profile: makeProfile() });

	const incomplete = {
		qtype: '单选题',
		stem: '题干',
		opts: [
			{ letter: 'A', text: '甲' },
			{ letter: 'B', text: '乙' },
		],
		_complete: false,
		_incompleteReasons: ['单选题至少 3 个选项，只有 2 个'],
	};

	const r = await runner._resolve(incomplete);
	assert.equal(r.answer, null, '不完整的题不能给出答案');
	assert.equal(r.source, 'incomplete');
	assert.equal(r.lowConfidence, true, '应触发转人工');
	assert.equal(solver.calls.solve, 0, '绝不能调用模型');
	assert.equal(calls.act.length, 0);
});

test('Runner: 完整题目才交给模型', async () => {
	const { engine } = fakeEngine({ questions: [] });
	const solver = fakeSolver('A');
	const runner = new Runner({ engine, solver, profile: makeProfile() });

	const complete = {
		qtype: '单选题',
		stem: '题干',
		opts: [
			{ letter: 'A', text: '甲' },
			{ letter: 'B', text: '乙' },
			{ letter: 'C', text: '丙' },
		],
		_complete: true,
	};

	const r = await runner._resolve(complete);
	assert.equal(solver.calls.solve, 1, '完整题目应调用模型');
	assert.equal(r.answer, 'A');
});

test('Runner: paged 模式用 next 按钮 + 题号验证', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'paged' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile });
	const q = {
		qtype: '单选题',
		stem: '题目',
		opts: [
			{ letter: 'A', text: '甲', sx: 10, sy: 10 },
			{ letter: 'B', text: '乙', sx: 10, sy: 40 },
			{ letter: 'C', text: '丙', sx: 10, sy: 70 },
		],
	};
	const acts = runner._decide(q, 'A');
	const last = acts[acts.length - 1];
	assert.equal(last.action, 'click_role', 'paged 应点 next 按钮');
	assert.deepEqual(last.expect, { page_changed: true }, '必须有题号验证');
});

test('Runner: 单页多题不产生翻页动作（整页题目排队消费）', () => {
	// 单页多题下"翻页"这个概念不存在：题目已一次性读出并排队，
	// 每题只做"滚到位置 + 点选项"，不能出现 click_role 或滚动推进。
	const profile = makeProfile();
	profile.navigation = { mode: 'multi', scrollStepPx: 600 };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile });
	const q = {
		qtype: '单选题',
		stem: '题目',
		opts: [
			{ letter: 'A', text: '甲', sx: 10, sy: 10 },
			{ letter: 'B', text: '乙', sx: 10, sy: 40 },
			{ letter: 'C', text: '丙', sx: 10, sy: 70 },
		],
	};
	const acts = runner._decide(q, 'A');
	assert.ok(acts.length > 0, '仍应产生点击选项的动作');
	assert.ok(!acts.some((a) => a.action === 'click_role'), '不能有翻页点击');
	assert.ok(!acts.some((a) => a.action === 'scroll'), '题目已在视口内时不该有多余滚动');
	assert.equal(acts[0].action, 'click_point', '直接点选项');
});

test('Runner: 单页多题滚动推进路径被禁用（即便没有整页读题器）', () => {
	// 多题模式下 _navActions 直接返回，不落到"退化成滚动"的老分支——
	// 那条分支是给"多题但读不到整页"的降级场景留的，不该由决策阶段触发。
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile });
	assert.deepEqual(runner._navActions([]), []);
});

test('Runner: 单页多题滚动落点用视口中心，且滚轮单位方向正确', () => {
	// 引擎的 scroll 是 winio.scroll(x, y, dy)：先把指针移到 (x,y) 再滚轮。
	// x/y 必须落在内容区（视口中心），不能用 (0,0)——长页面左上角可能是页头/侧栏。
	// dy 是 Windows 滚轮单位：正数向上、负数向下，所以"内容要往下走"应给负值。
	const profile = makeProfile();
	profile.navigation = { mode: 'multi', scrollStepPx: 600 };
	const runner = new Runner({
		engine: fakeEngine({}).engine,
		solver: null,
		profile,
		screenSize: { w: 1200, h: 900 },
	});
	runner._pageMetrics = { scrollY: 0, viewportWidth: 1200, viewportHeight: 900, scrollHeight: 23830 };
	// 目标在文档 y=3000（视口外下方）
	const q = {
		qtype: '单选题',
		stem: '题目',
		opts: [
			{ letter: 'A', text: '甲', docY: 3000, viewportY: 3000, sx: 10, sy: 3000 },
			{ letter: 'B', text: '乙', docY: 3040, viewportY: 3040, sx: 10, sy: 3040 },
		],
	};
	const acts = runner._decide(q, 'A');
	assert.equal(acts.length, 1, '本阶段只发滚动，点击要等重读后再生成');
	const scroll = acts[0];
	assert.equal(scroll.action, 'scroll');
	// 标记必须放在 expect 里：validateSequence 只按白名单重建信封，
	// 顶层自定义字段会被丢掉，导致 _verifyCurrent 认不出这是"为定位而滚"。
	assert.equal(scroll.expect.nav_scroll_for, 'multi', '需标记为"为定位而滚"，供重读逻辑识别');

	const checked = validateSequence([scroll], { channel: 'screen' });
	assert.equal(checked.ok, true, `scroll 动作必须通过校验，实际：${checked.ok ? '' : checked.error.message}`);
	assert.equal(checked.actions[0].params.x, 600, 'x 应为视口水平中心');
	assert.equal(checked.actions[0].params.y, 450, 'y 应为视口垂直中心');
	assert.ok(checked.actions[0].params.dy < 0, '内容需向下走，滚轮 dy 应为负（Windows 约定）');
});

test('Runner: 层三兜底滚动同样带 x/y 并通过校验', () => {
	const profile = makeProfile({ zones: [{ role: 'question', x: 0, y: 0, w: 400, h: 300 }] });
	profile.navigation = { mode: 'paged', scrollStepPx: 480 };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile });
	runner._navCandidates = [];
	const acts = runner._navActions([]);
	const scroll = acts[acts.length - 1];
	assert.equal(scroll.action, 'scroll');

	const checked = validateSequence([scroll], { channel: 'screen' });
	assert.equal(checked.ok, true, `层三滚动也必须通过校验，实际：${checked.ok ? '' : checked.error.message}`);
	// 滚动落点必须在内容区/屏幕内，不能是 (0,0)——窗口不在屏幕原点时
	// 那里是桌面或别的应用，滚轮事件落不到页面上。
	assert.ok(checked.actions[0].params.x > 0, 'x 不应为 0（会滚到窗口外）');
	assert.ok(checked.actions[0].params.y > 0, 'y 不应为 0（会滚到窗口外）');
});

test('Runner: 没配 next 按钮时退化为滚动（不会什么都不做就卡住）', () => {
	const profile = makeProfile({ zones: [{ role: 'question', x: 0, y: 0, w: 400, h: 300 }] });
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile });
	const q = {
		qtype: '单选题',
		stem: '题目',
		opts: [
			{ letter: 'A', text: '甲', sx: 10, sy: 10 },
			{ letter: 'B', text: '乙', sx: 10, sy: 40 },
			{ letter: 'C', text: '丙', sx: 10, sy: 70 },
		],
	};
	const acts = runner._decide(q, 'A');
	assert.ok(acts.length >= 2, '至少有点选项 + 推进两个动作');
	assert.equal(acts[acts.length - 1].action, 'scroll', '没有 next 时应退化滚动');
});

/* ── 翻页三层方案 ─────────────────────────────────────
 * 层一 click_role（人工圈选的 next 区域）
 * 层二 click_point（按页面「下一题」文案现算坐标，抵消页面高度变化导致的漂移）
 * 层三 scroll（前两层都拿不到目标时兜底）
 */
function navQuestion() {
	return {
		qtype: '单选题',
		stem: '题目',
		opts: [
			{ letter: 'A', text: '甲', sx: 10, sy: 10 },
			{ letter: 'B', text: '乙', sx: 10, sy: 40 },
			{ letter: 'C', text: '丙', sx: 10, sy: 70 },
		],
	};
}

test('Runner 翻页层二：没圈 next 区域时按页面文案定位的坐标点击', () => {
	const profile = makeProfile({ zones: [{ role: 'question', x: 0, y: 0, w: 400, h: 300 }] });
	profile.navigation = { mode: 'paged' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile });
	runner._navCandidates = [{ text: '下一题', sx: 640, sy: 980 }];

	const acts = runner._decide(navQuestion(), 'A');
	const last = acts[acts.length - 1];
	assert.equal(last.action, 'click_point', '层二应发坐标点击');
	assert.deepEqual(last.params, { x: 640, y: 980 }, '坐标应来自页面实时定位的按钮中心');
	assert.deepEqual(last.expect, { page_changed: true }, '层二同样用题号验证翻页');
	assert.equal(runner._navLayer, 'dom');
});

test('Runner 翻页层一优先：圈了 next 区域时不走文案定位', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'paged' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile });
	// 即使页面里也扫到了按钮，人工圈选的固定区域仍然优先
	runner._navCandidates = [{ text: '下一题', sx: 640, sy: 980 }];

	const acts = runner._decide(navQuestion(), 'A');
	const last = acts[acts.length - 1];
	assert.equal(last.action, 'click_role', '层一命中时不该退化到坐标点击');
	assert.equal(runner._navLayer, 'role');
});

test('Runner 翻页层三兜底：既没圈区域也没扫到按钮时退化为滚动', () => {
	const profile = makeProfile({ zones: [{ role: 'question', x: 0, y: 0, w: 400, h: 300 }] });
	profile.navigation = { mode: 'paged', scrollStepPx: 480 };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile });
	runner._navCandidates = [];

	const acts = runner._decide(navQuestion(), 'A');
	const last = acts[acts.length - 1];
	assert.equal(last.action, 'scroll', '前两层都不可用时应退化为滚动');
	assert.equal(Math.abs(last.params.dy), 480);
	assert.deepEqual(last.expect, { any_change: true });
	assert.equal(runner._navLayer, 'scroll');
});

test('Runner：读题结果里的按钮候选被缓存下来供翻页使用', () => {
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile: makeProfile() });
	runner._rememberNavCandidates({ nextButtonCandidates: [{ text: '下一题', sx: 100, sy: 200 }] });
	assert.deepEqual(runner._pickNextButtonCandidate(), { text: '下一题', sx: 100, sy: 200 });

	// 读题失败（null）时不清空：上一题的位置仍比"没有"更有用
	runner._rememberNavCandidates(null);
	assert.equal(runner._pickNextButtonCandidate()?.sx, 100);

	// 坐标非数值的候选一律丢弃，避免发出非法点击
	runner._rememberNavCandidates({ nextButtonCandidates: [{ text: 'x', sx: undefined, sy: 3 }] });
	assert.equal(runner._pickNextButtonCandidate(), null);
});

test('Runner 早期提示：paged 模式未圈 next 区域时启动即给出明确提示', () => {
	const logs = [];
	const profile = makeProfile({ zones: [{ role: 'question', x: 0, y: 0, w: 400, h: 300 }] });
	profile.navigation = { mode: 'paged' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile, log: (m) => logs.push(m) });
	runner._warnNavConfig();
	assert.equal(logs.length, 1, '缺少 next 区域必须提示，不能沉默');
	assert.match(logs[0], /下一题按钮/);
	assert.match(logs[0], /圈选/);
});

test('Runner 早期提示：已圈 next 区域或 scroll 模式时不再提示', () => {
	const logs = [];
	const paged = makeProfile();
	paged.navigation = { mode: 'paged' };
	new Runner({ engine: fakeEngine({}).engine, solver: null, profile: paged, log: (m) => logs.push(m) })._warnNavConfig();
	assert.equal(logs.length, 0, '层一可用时不该提示');

	const scrollProfile = makeProfile({ zones: [{ role: 'question', x: 0, y: 0, w: 400, h: 300 }] });
	scrollProfile.navigation = { mode: 'scroll' };
	new Runner({ engine: fakeEngine({}).engine, solver: null, profile: scrollProfile, log: (m) => logs.push(m) })._warnNavConfig();
	assert.equal(logs.length, 0, 'scroll 模式本来就不需要 next 按钮');
});

test('Runner：翻页失败提示按层给出不同建议，且同一层只报一次', () => {
	const logs = [];
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile: makeProfile(), log: (m) => logs.push(m) });

	runner._navLayer = 'dom';
	runner._warnNavFallbackOnce();
	runner._warnNavFallbackOnce();
	assert.equal(logs.length, 1, '同一层重复失败不应刷屏');
	assert.match(logs[0], /圈选/);

	// 层一（人工圈选过）失败说明固定坐标漂移，提示的是「改用文案动态定位」，
	// 而不是让用户再去圈一次已经圈过的区域。
	runner._navLayer = 'role';
	runner._warnNavFallbackOnce();
	assert.equal(logs.length, 2, '层一失败也应给出降级提示');
	assert.match(logs[1], /固定坐标未生效/);
	assert.match(logs[1], /动态定位/);
});

/* ── 层一失效后降级到层二 ─────────────────────────────
 * 层一的固定坐标会随页面总高度漂移而失效。失效后若仍原样重发同一坐标，
 * 重试多少次都是同一个结果，最终「验证连续失败，暂停」。
 * 这里验证失败路径确实切换到下一层，而不是原地重发。
 */
test('Runner 翻页降级：层一验证失败后，下一次翻页改发层二的 click_point', () => {
	const logs = [];
	const profile = makeProfile();
	profile.navigation = { mode: 'paged' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile, log: (m) => logs.push(m) });
	// 页面里已按文案定位到按钮（层二可用）
	runner._navCandidates = [{ text: '下一题', sx: 640, sy: 980 }];

	// 第一次决策：层一优先，发 click_role
	const first = runner._decide(navQuestion(), 'A');
	const firstNav = first[first.length - 1];
	assert.equal(firstNav.action, 'click_role', '初始应优先走层一');
	assert.equal(runner._navLayer, 'role');

	// 模拟这一动验证失败（题号未变）——应触发降级并把待重试动作换掉。
	// DECIDED 只在 RUNNING 态生效，先把状态置为运行中。
	runner.state.run = RUN_STATE.RUNNING;
	runner._apply({ type: 'DECIDED', actions: first });
	runner.state.actionIndex = first.length - 1;
	runner._navLayer = 'role';
	runner._degradeNavLayer(runner.state.pendingActions[runner.state.actionIndex]);

	const pending = runner.state.pendingActions[runner.state.actionIndex];
	assert.equal(pending.action, 'click_point', '降级后待重试的动作必须换成层二坐标点击，不能仍是 click_role');
	assert.deepEqual(pending.params, { x: 640, y: 980 }, '坐标应来自层二缓存的按钮候选');
	assert.deepEqual(pending.expect, { page_changed: true }, '仍用题号验证翻页');

	// 再次生成动作时也应跳过层一
	const after = runner._navActions([]);
	const afterNav = after[after.length - 1];
	assert.equal(afterNav.action, 'click_point', '降级标记生效后不应再回层一');
	assert.equal(runner._navLayer, 'dom');
});

test('Runner 翻页降级：层一成功时行为不变，下一题仍优先层一', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'paged' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile });
	runner._navCandidates = [{ text: '下一题', sx: 640, sy: 980 }];

	const acts = runner._navActions([]);
	assert.equal(acts[acts.length - 1].action, 'click_role', '层一可用且未失效时应保持原行为');
	assert.equal(runner._navLayer, 'role');
});

test('Runner 翻页降级：层二也没有候选时退到 scroll', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'paged', scrollStepPx: 480 };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile });
	runner._navCandidates = [];
	// 层一已判定失效
	runner._navLayerFallback = 'dom';

	const acts = runner._navActions([]);
	const last = acts[acts.length - 1];
	assert.equal(last.action, 'scroll', '层二无候选时应退到滚动兜底');
	assert.equal(Math.abs(last.params.dy), 480);
	assert.deepEqual(last.expect, { any_change: true });
	assert.equal(runner._navLayer, 'scroll');
});

test('Runner 翻页降级：翻页验证成功后清除降级标记，恢复优先层一', async () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'paged' };
	// structReader 返回新题号，让真实的 _verifyCurrent 走 satisfied 分支
	const structReader = async () => ({ ok: true, question: { prog: [3, 4], opts: [] }, nextButtonCandidates: [] });
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile, structReader });
	runner._navLayerFallback = 'dom';
	runner._navLayer = 'dom';
	runner.state.run = RUN_STATE.RUNNING;
	runner.state.progressBefore = [2, 4];
	runner.state.pendingActions = [{ action: 'click_point', params: { x: 1, y: 1 }, expect: { page_changed: true } }];
	runner.state.actionIndex = 0;
	runner._lastAct = { beforeHash: 'a', afterHash: 'b' };

	await runner._verifyCurrent();

	assert.equal(runner._navLayerFallback, null, '翻页成功后应解除降级标记');
	const next = runner._navActions([]);
	assert.equal(next[next.length - 1].action, 'click_role', '恢复后应重新优先层一');
});

/* ── 单页多题：整页一次读题，逐题作答 ─────────────── */

/** 造一个整页读题器：返回固定题目列表，并记录被调用次数 */
function fakeAllReader(questions) {
	const calls = { n: 0 };
	return {
		calls,
		reader: async () => {
			calls.n += 1;
			return { questions, skipped: 0, total: questions.length, raw: null };
		},
	};
}
function multiQuestion(i) {
	return {
		qtype: 'single',
		stem: `第 ${i} 题题干`,
		opts: [
			{ letter: 'A', text: '甲', sx: 100, sy: 200, click: { x: 90, y: 200, w: 200, h: 24 } },
			{ letter: 'B', text: '乙', sx: 100, sy: 240, click: { x: 90, y: 240, w: 200, h: 24 } },
		],
		questionKey: `q${i}`,
	};
}

test('Runner 单页多题：整页只读一次，逐题返回且不重复读', async () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const { calls, reader } = fakeAllReader([multiQuestion(1), multiQuestion(2), multiQuestion(3)]);
	const runner = new Runner({
		engine: fakeEngine({}).engine, solver: null, profile, allQuestionsReader: reader,
		screenSize: { w: 1200, h: 900 },
	});

	const a = await runner._parse();
	assert.ok(a, '应返回第一题');
	assert.equal(a.stem, '第 1 题题干');
	// 队列下标在"作答完成"时才推进（见 _multiMarkDone），这里手动标记以模拟完成
	runner._multiMarkDone(a);
	const b = await runner._parse();
	assert.equal(b.stem, '第 2 题题干');
	runner._multiMarkDone(b);
	const c = await runner._parse();
	assert.equal(c.stem, '第 3 题题干');
	assert.equal(calls.n, 1, '整页只能读一次，不能每题重读');
});

test('Runner 单页多题：队列消费完后结束，不产生翻页', async () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const { reader } = fakeAllReader([multiQuestion(1)]);
	const runner = new Runner({
		engine: fakeEngine({ questions: [QUESTION] }).engine, solver: null, profile, allQuestionsReader: reader,
		screenSize: { w: 1200, h: 900 },
	});
	runner.state.run = RUN_STATE.RUNNING;

	const first = await runner._parse();
	assert.ok(first);
	assert.deepEqual(runner._navActions([]), [], '多题模式下不能有翻页动作');
	runner._multiMarkDone(first);

	const after = await runner._parse();
	assert.equal(after, null, '队列空后不再返回题目');
	assert.equal(runner.state.run, RUN_STATE.DONE, '整页处理完应直接结束');
});

test('Runner 单页多题：整页读题失败时回退逐题链路（保留 OCR 兜底）', async () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const runner = new Runner({
		engine: fakeEngine({ questions: [QUESTION] }).engine, solver: null, profile,
		allQuestionsReader: async () => null,
	});
	// 没有 structReader，应落到 OCR 分支而不是直接失败
	const q = await runner._parse();
	assert.ok(q, '整页读题失败后应回退到 OCR 拿到题目');
});

test('Runner 单页多题：题目在视口外时只发滚动，并记下待补点击的题', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi', scrollStepPx: 600 };
	const runner = new Runner({
		engine: fakeEngine({}).engine, solver: null, profile, screenSize: { w: 1200, h: 900 },
	});
	runner._pageMetrics = { scrollY: 0, viewportWidth: 1200, viewportHeight: 900, scrollHeight: 23830 };
	const q = {
		qtype: '单选题', stem: '题目',
		opts: [
			{ letter: 'A', text: '甲', docY: 5000, viewportY: 5000, sx: 10, sy: 5000 },
			{ letter: 'B', text: '乙', docY: 5040, viewportY: 5040, sx: 10, sy: 5040 },
		],
	};
	const acts = runner._decide(q, 'A');
	assert.equal(acts.length, 1, '滚动阶段不能同时带点击（坐标已失效）');
	assert.equal(acts[0].action, 'scroll');
	assert.ok(runner._multiPending, '必须记下这道题，滚动后据此重算点击');
	assert.equal(runner._multiPending.stem, '题目');
});

test('Runner 单页多题：题目已在视口内时不产生多余滚动', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const runner = new Runner({
		engine: fakeEngine({}).engine, solver: null, profile, screenSize: { w: 1200, h: 900 },
	});
	const q = {
		qtype: '单选题', stem: '题目',
		opts: [
			{ letter: 'A', text: '甲', sx: 10, sy: 200, click: { x: 10, y: 200, w: 100, h: 24 } },
			{ letter: 'B', text: '乙', sx: 10, sy: 240, click: { x: 10, y: 240, w: 100, h: 24 } },
		],
	};
	const acts = runner._decide(q, 'A');
	assert.ok(!acts.some((a) => a.action === 'scroll'), '已在视口内不该滚动');
	assert.equal(acts[0].action, 'click_point');
});

test('Runner 页面形态：识别结果随状态下发，含"已学习/未学习"文案', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile });

	// 单页多题：两个候选组
	runner._rememberShape({
		controlGroups: [
			{ name: 'q1', controls: [{ letter: 'A', visible: true, rect: { x: 0, y: 0, w: 10, h: 10 } }, { letter: 'B', visible: true, rect: { x: 0, y: 20, w: 10, h: 10 } }] },
			{ name: 'q2', controls: [{ letter: 'A', visible: true, rect: { x: 0, y: 100, w: 10, h: 10 } }, { letter: 'B', visible: true, rect: { x: 0, y: 120, w: 10, h: 10 } }] },
		],
	});
	assert.equal(runner._shapeInfo.shape, '单页多题');
	assert.match(runner._shapeInfo.text, /页面形态：单页多题/);
	assert.match(runner._shapeInfo.text, /未学习/);

	// 未识别
	runner._rememberShape(null);
	assert.equal(runner._shapeInfo.shape, '未识别');
	assert.match(runner._shapeInfo.text, /已回退 OCR/);
});

/* ── 单页多题：视口坐标换算 ─────────────────────────
 * 长页面里 DOM 给的是"采集那一刻的视口坐标"，离屏的题直接点会超屏。
 * 这里验证：视口内不滚、视口下正向滚、视口上反向滚、滚后按新 scrollY 重算、滚到底跳过。
 */
function multiMetrics(over = {}) {
	return { scrollY: 0, viewportWidth: 1200, viewportHeight: 900, scrollHeight: 23830, ...over };
}
function docQuestion({ topDoc, bottomDoc }) {
	return {
		qtype: 'single',
		stem: '题目',
		questionKey: 'q1',
		opts: [
			{ letter: 'A', text: '甲', docY: topDoc, viewportY: topDoc, sx: 10, sy: topDoc },
			{ letter: 'B', text: '乙', docY: bottomDoc, viewportY: bottomDoc, sx: 10, sy: bottomDoc },
		],
	};
}

test('单页多题视口：目标已在视口内 → 不产生 scroll，直接点', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile, screenSize: { w: 1200, h: 900 } });
	runner._pageMetrics = multiMetrics({ scrollY: 0 });

	// 文档 y=300，落在 100~800 的安全区内
	const acts = runner._decide(docQuestion({ topDoc: 300, bottomDoc: 340 }), 'A');
	assert.equal(acts.length, 1);
	assert.equal(acts[0].action, 'click_point', '在视口内应直接点击，不插滚动');
	assert.equal(runner._multiPending, null, '不需要滚动时不该留下待补点击');
});

test('单页多题视口：目标在视口下方 → 产生向下的滚动（滚轮 dy 为负）', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile, screenSize: { w: 1200, h: 900 } });
	runner._pageMetrics = multiMetrics({ scrollY: 0 });

	const acts = runner._decide(docQuestion({ topDoc: 3000, bottomDoc: 3040 }), 'A');
	assert.equal(acts.length, 1, '只发滚动');
	assert.equal(acts[0].action, 'scroll');
	assert.ok(acts[0].params.dy < 0, '内容要往下走，Windows 滚轮应为负值');
	assert.equal(acts[0].params.x, 600, 'x 应为视口中心而非 0');
	assert.equal(acts[0].params.y, 450, 'y 应为视口中心而非 0');
});

test('单页多题视口：目标在视口上方 → 产生向上的滚动（滚轮 dy 为正）', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile, screenSize: { w: 1200, h: 900 } });
	// 已经滚到 5000，但目标题在文档 y=1000（视口上方）
	runner._pageMetrics = multiMetrics({ scrollY: 5000 });

	const acts = runner._decide(docQuestion({ topDoc: 1000, bottomDoc: 1040 }), 'A');
	assert.equal(acts[0].action, 'scroll');
	assert.ok(acts[0].params.dy > 0, '内容要往上走，Windows 滚轮应为正值');
});

test('单页多题视口：滚动后按新 scrollY 重算点击坐标', async () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	// 重读返回：目标题已滚进视口（viewportY 变成 300 附近）
	const reread = {
		metrics: multiMetrics({ scrollY: 2700 }),
		questions: [
			{
				qtype: 'single', stem: '题目', questionKey: 'q1',
				opts: [
					{ letter: 'A', text: '甲', docY: 3000, viewportY: 300, sx: 100, sy: 300 },
					{ letter: 'B', text: '乙', docY: 3040, viewportY: 340, sx: 100, sy: 340 },
				],
			},
		],
		skipped: 0,
		total: 1,
	};
	const runner = new Runner({
		engine: fakeEngine({}).engine, solver: null, profile,
		allQuestionsReader: async () => reread,
		screenSize: { w: 1200, h: 900 },
	});
	runner._pageMetrics = multiMetrics({ scrollY: 0 });
	runner.state.run = RUN_STATE.RUNNING;
	runner.state.answer = 'A';

	// 先决策：应只发滚动并记下待补题
	const acts = runner._decide(docQuestion({ topDoc: 3000, bottomDoc: 3040 }), 'A');
	assert.equal(acts[0].action, 'scroll');
	runner.state.pendingActions = acts;
	runner.state.actionIndex = 0;

	// 模拟滚动执行完 → 验证阶段触发重算
	await runner._verifyCurrent();

	const pending = runner.state.pendingActions[runner.state.actionIndex];
	assert.ok(pending, '重算后应有待执行动作');
	assert.equal(pending.action, 'click_point', '应按新视口坐标生成点击');
	assert.deepEqual(pending.params, { x: 100, y: 300 }, '坐标应来自重读后的 viewportY，而非旧的文档坐标');
	assert.equal(runner._multiPending, null, '重算后应清掉待补标记');
});

test('单页多题视口：滚到底仍够不到 → 跳过该题并告警，不反复重试', async () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const logs = [];
	// 重读后目标仍在视口外（viewportY 远超窗口高）
	const reread = {
		metrics: multiMetrics({ scrollY: 23830 - 900 }),
		questions: [
			{
				qtype: 'single', stem: '题目', questionKey: 'q1',
				opts: [
					{ letter: 'A', text: '甲', docY: 24000, viewportY: 5000, sx: 100, sy: 5000 },
					{ letter: 'B', text: '乙', docY: 24040, viewportY: 5040, sx: 100, sy: 5040 },
				],
			},
		],
		skipped: 0,
		total: 1,
	};
	const runner = new Runner({
		engine: fakeEngine({}).engine, solver: null, profile,
		allQuestionsReader: async () => reread,
		screenSize: { w: 1200, h: 900 },
		log: (m) => logs.push(m),
	});
	runner._pageMetrics = multiMetrics({ scrollY: 23830 - 900 });
	runner.state.run = RUN_STATE.RUNNING;
	runner.state.answer = 'A';
	runner._multiPending = docQuestion({ topDoc: 24000, bottomDoc: 24040 });
	runner.state.pendingActions = [{ action: 'scroll', params: { dy: -120 }, expect: { any_change: true, nav_scroll_for: 'multi' } }];
	runner.state.actionIndex = 0;

	await runner._verifyCurrent();

	assert.equal(runner.state.pendingActions.length, 0, '够不到就清空动作，不能反复重试同一坐标');
	assert.ok(logs.some((m) => /跳过本题|仍在视口外/.test(m)), '必须留下可排查的告警');
	assert.equal(runner.state.attempt, 0, '跳过不应消耗失败重试次数');
});

/* ── 单页多题：滚动后必须真的点击 ───────────────────
 * 回归重点：validateSequence 只按白名单重建动作信封（action/params/expect/
 * timeout_ms/risk/note），写在顶层的自定义标记会被丢掉。标记一旦丢失，
 * _verifyCurrent 就把"滚动成功"当成"本题验证通过"，点击被丢弃，
 * 表现为"每题只滚一下就算答完"。
 */
test('单页多题：经过 validateSequence 后标记仍存活，滚动不会被误判为本题完成', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile, screenSize: { w: 1200, h: 900 } });
	runner._pageMetrics = { scrollY: 0, viewportWidth: 1200, viewportHeight: 900, scrollHeight: 23830 };

	const raw = runner._decide(docQuestion({ topDoc: 3000, bottomDoc: 3040 }), 'A');
	const checked = validateSequence(raw, { channel: 'screen' });
	assert.equal(checked.ok, true);
	// 关键：信封重建后标记必须还在 expect 里
	assert.equal(checked.actions[0].expect.nav_scroll_for, 'multi', '标记必须能在信封重建后存活');
});

test('单页多题：滚动验证后必须产出 click_point，而不是直接判完成', async () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	// 重读后目标已进入视口
	const reread = {
		metrics: { scrollY: 2700, viewportWidth: 1200, viewportHeight: 900, scrollHeight: 23830 },
		questions: [{
			qtype: 'single', stem: '题目', questionKey: 'q1',
			opts: [
				{ letter: 'A', text: '甲', docY: 3000, viewportY: 300, sx: 100, sy: 300 },
				{ letter: 'B', text: '乙', docY: 3040, viewportY: 340, sx: 100, sy: 340 },
			],
		}],
		skipped: 0, total: 1,
	};
	const runner = new Runner({
		engine: fakeEngine({}).engine, solver: null, profile,
		allQuestionsReader: async () => reread,
		screenSize: { w: 1200, h: 900 },
	});
	runner._pageMetrics = { scrollY: 0, viewportWidth: 1200, viewportHeight: 900, scrollHeight: 23830 };
	runner.state.run = RUN_STATE.RUNNING;
	runner.state.answer = 'A';

	// 走完整链路：决策 → 信封校验 → 验证
	const raw = runner._decide(docQuestion({ topDoc: 3000, bottomDoc: 3040 }), 'A');
	const checked = validateSequence(raw, { channel: 'screen' });
	assert.equal(checked.ok, true);
	runner.state.pendingActions = checked.actions;
	runner.state.actionIndex = 0;

	await runner._verifyCurrent();

	const pending = runner.state.pendingActions[runner.state.actionIndex];
	assert.ok(pending, '滚动后必须留下待执行动作');
	assert.equal(pending.action, 'click_point', '必须是点击，不能是"无事可做"');
	assert.equal(runner.state.phase, PHASE.ACT, '必须回到 ACT 阶段真正执行点击');
});

test('单页多题：重读后 questionKey 匹配不到 → 跳过而非误答', async () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const logs = [];
	// 重读结果里没有目标题（questionKey 全不同）——模拟队列与实际页面错位
	const reread = {
		metrics: { scrollY: 2700, viewportWidth: 1200, viewportHeight: 900, scrollHeight: 23830 },
		questions: [{
			qtype: 'single', stem: '完全不同的另一道题', questionKey: 'qOTHER#abc',
			opts: [
				{ letter: 'A', text: '甲', docY: 3000, viewportY: 300, sx: 100, sy: 300 },
				{ letter: 'B', text: '乙', docY: 3040, viewportY: 340, sx: 100, sy: 340 },
			],
		}],
		skipped: 0, total: 1,
	};
	const runner = new Runner({
		engine: fakeEngine({}).engine, solver: null, profile,
		allQuestionsReader: async () => reread,
		screenSize: { w: 1200, h: 900 },
		log: (m) => logs.push(m),
	});
	runner._pageMetrics = { scrollY: 0, viewportWidth: 1200, viewportHeight: 900, scrollHeight: 23830 };
	runner.state.run = RUN_STATE.RUNNING;
	runner.state.answer = 'A';
	// 目标题是 q1，但重读结果里只有 qOTHER
	runner._multiPending = { ...docQuestion({ topDoc: 3000, bottomDoc: 3040 }), questionKey: 'q1#xyz' };
	runner.state.pendingActions = [{ action: 'scroll', params: { dy: -120 }, expect: { any_change: true, nav_scroll_for: 'multi' } }];
	runner.state.actionIndex = 0;

	await runner._verifyCurrent();

	assert.equal(runner.state.pendingActions.length, 0, '匹配不到就不能留下点击动作');
	assert.equal(runner.state.phase, PHASE.CAPTURE, '应回到 CAPTURE 继续下一题');
	assert.ok(logs.some((m) => /没找到目标题|跳过本题/.test(m)), '必须留下可排查的告警');
});

test('单页多题：滚动量不超调（目标落在视口 40% 附近，不越过）', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile, screenSize: { w: 1200, h: 900 } });
	runner._pageMetrics = { scrollY: 0, viewportWidth: 1200, viewportHeight: 900, scrollHeight: 23830 };

	// 目标 docY=3000，视口 900，期望落在 40% → 360
	const q = docQuestion({ topDoc: 3000, bottomDoc: 3040 });
	const act = runner._multiScrollAction(q, runner._pageMetrics);
	assert.ok(act, '应产生滚动');
	const wheel = act.params.dy;
	// 滚轮向下为负；换算回像素后不应超过所需距离
	const scrolledPx = (-wheel / 120) * 120;
	const neededPx = 3000 - 0 - Math.round(900 * 0.4);
	assert.ok(scrolledPx <= neededPx + 120, `滚动量 ${scrolledPx}px 不应明显超过所需 ${neededPx}px（超调会导致反向回滚）`);
	assert.ok(scrolledPx > 0, '应向下滚');
});

/* ── multi 返修：陈旧坐标 / 验证读错题 / 越界 / 通道 ──── */

test('B1：multi 下点击坐标由 docY − 当前 scrollY 实时推导，不用陈旧 sx/sy', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile, screenSize: { w: 2560, h: 1600 } });
	// 采集时 scrollY=0；之后用户已经滚到 1000
	runner._pageMetrics = { scrollY: 1000, collectedScrollY: 0, viewportWidth: 1036, viewportHeight: 906, scrollHeight: 23831, originX: 0, originY: 0, dpr: 1 };

	// 队列里缓存的是采集那一刻的视口坐标（sy=2637，早已失效），docY 才是真值
	const q = {
		qtype: 'single', stem: '题目', questionKey: 'q5#x',
		opts: [
			{ letter: 'A', text: '甲', docY: 1642, viewportY: 1642, sx: 798, sy: 2637 },
			{ letter: 'B', text: '乙', docY: 1700, viewportY: 1700, sx: 798, sy: 2695 },
		],
	};
	// 目标已"看似在视口内"（因为 1642-1000=642 落在安全区），所以不会触发滚动
	const acts = runner._decide(q, 'A');
	const click = acts.find((a) => a.action === 'click_point');
	assert.ok(click, '应直接产生点击');
	assert.equal(click.params.y, 642, '必须用 docY(1642) − scrollY(1000) = 642，而不是陈旧的 2637');
});

test('B1：窗口不在屏幕原点时，点击坐标要叠加 origin 与 dpr', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile, screenSize: { w: 2560, h: 1600 } });
	runner._pageMetrics = { scrollY: 500, collectedScrollY: 0, viewportWidth: 1000, viewportHeight: 800, scrollHeight: 20000, originX: 100, originY: 50, dpr: 2 };

	const q = {
		qtype: 'single', stem: '题目', questionKey: 'q1#x',
		opts: [
			{ letter: 'A', text: '甲', docY: 900, viewportY: 900, sx: 10, sy: 900 },
			{ letter: 'B', text: '乙', docY: 940, viewportY: 940, sx: 10, sy: 940 },
		],
	};
	const acts = runner._decide(q, 'A');
	const click = acts.find((a) => a.action === 'click_point');
	assert.ok(click);
	// 视口 y = 900-500 = 400；屏幕 y = (50 + 400) * 2 = 900
	assert.equal(click.params.y, 900, '应叠加 originY 并乘 dpr');
});

test('B2：multi 下 option_checked 按 questionKey 在整页结果里定位，不读第 1 题', async () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	// 整页重读：第 1 题未选中，第 6 题已选中
	const read = {
		metrics: { scrollY: 1000, viewportWidth: 1000, viewportHeight: 800, scrollHeight: 20000 },
		questions: [
			{ questionKey: 'q1#a', opts: [{ letter: 'A', checked: false }] },
			{ questionKey: 'q6#b', opts: [{ letter: 'A', checked: true }] },
		],
	};
	const runner = new Runner({
		engine: fakeEngine({}).engine, solver: null, profile,
		allQuestionsReader: async () => read,
	});
	runner._lastQuestionKey = 'q6#b';

	const checked = await runner._detectCheckedViaDom('A');
	assert.deepEqual(checked, ['A'], '应读到第 6 题（当前题）的选中态，而不是第 1 题的未选中');
});

test('B2：multi 下 questionKey 对不上时返回 null，不猜', async () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const read = { metrics: {}, questions: [{ questionKey: 'q1#a', opts: [{ letter: 'A', checked: true }] }] };
	const runner = new Runner({
		engine: fakeEngine({}).engine, solver: null, profile,
		allQuestionsReader: async () => read,
	});
	runner._lastQuestionKey = 'q6#zzz';
	assert.equal(await runner._detectCheckedViaDom('A'), null, '找不到目标题应返回 null 交给兜底');
});

test('B4：滚动 dy 夹紧到动作参数表允许的 [-5000, 5000]', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile, screenSize: { w: 1000, h: 800 } });
	// 用户先把页面滚到底，再答第一题：距离远超上限
	runner._pageMetrics = { scrollY: 22930, viewportWidth: 1000, viewportHeight: 800, scrollHeight: 23831, originX: 0, originY: 0, dpr: 1 };
	const q = { qtype: 'single', stem: 'x', questionKey: 'q1#x', opts: [
		{ letter: 'A', text: 'a', docY: 598, viewportY: 598 },
		{ letter: 'B', text: 'b', docY: 650, viewportY: 650 },
	] };
	const act = runner._multiScrollAction(q, runner._pageMetrics);
	assert.ok(act, '应产生滚动');
	assert.ok(act.params.dy >= -5000 && act.params.dy <= 5000, `dy=${act.params.dy} 必须在 [-5000,5000] 内`);
	const v = validateSequence([act], { channel: 'screen' });
	assert.equal(v.ok, true, `夹紧后必须过校验，实际：${v.ok ? '' : v.error.message}`);
});

test('B3：multi + 非网页通道（无整页读题器）→ 明确失败，不死循环', async () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	profile.channel = 'screen';
	const logs = [];
	const runner = new Runner({
		engine: fakeEngine({ questions: [QUESTION] }).engine,
		solver: null, profile,
		allQuestionsReader: null, // 桌面通道没有这个能力
		log: (m) => logs.push(m),
	});
	runner.state.run = RUN_STATE.RUNNING;

	const q = await runner._parse();
	assert.equal(q, null, '不应继续产出题目（否则会反复读同一题）');
	assert.equal(runner.state.run, RUN_STATE.PAUSED, '应明确失败并暂停');
	assert.ok(logs.some((m) => /单页多题需要网页通道|仅支持网页通道/.test(m)), '必须给出可执行的提示');
});

/* ── 坐标净化与配方失败记录 ─────────────────────────
 * 浏览器窗口最小化/被隐藏时 screenX/screenY 会返回哨兵值（实测 -21333）。
 * 这类值一旦进入坐标计算就会把点击算到屏幕外；而 raw 缺失时若不记录失败，
 * 配方库的"失败记忆"就等于不存在。
 */

test('saneOrigin：哨兵值归零，合理值保留', () => {
	assert.equal(saneOrigin(-21333), 0, '远负哨兵应归零');
	assert.equal(saneOrigin(10001), 0, '超上界应归零');
	assert.equal(saneOrigin(-10001), 0, '超下界应归零');
	assert.equal(saneOrigin(NaN), 0, '非数值应归零');
	assert.equal(saneOrigin(undefined), 0, 'undefined 应归零');
	assert.equal(saneOrigin(null), 0, 'null 应归零');
	// 边界内保留：多屏桌面确实会有负坐标，不能一刀切
	assert.equal(saneOrigin(-9999), -9999);
	assert.equal(saneOrigin(10000), 10000);
	assert.equal(saneOrigin(0), 0);
	assert.equal(saneOrigin(1920), 1920);
});

test('toScreenPoint：origin 为哨兵值时不再污染 sx（源头净化）', () => {
	// rect 中心 (240, 300)，origin 是 -21333 的哨兵
	const pt = toScreenPoint({ x: 200, y: 280, w: 80, h: 40 }, { origin: { x: -21333, y: -21333 }, dpr: 1 });
	assert.equal(pt.sx, 240, `sx 应为 rect 中心 240，实际 ${pt.sx}`);
	assert.equal(pt.sy, 300, `sy 应为 rect 中心 300，实际 ${pt.sy}`);
});

test('toScreenPoint：origin 正常时照常叠加', () => {
	const pt = toScreenPoint({ x: 200, y: 280, w: 80, h: 40 }, { origin: { x: 100, y: 50 }, dpr: 2 });
	assert.equal(pt.sx, (100 + 240) * 2);
	assert.equal(pt.sy, (50 + 300) * 2);
});

test('_multiLivePoint：有 docX 时按 docX 推导横向坐标', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile });
	runner._pageMetrics = { scrollY: 0, scrollX: 0, dpr: 1, originX: 0, originY: 0 };

	const pt = runner._multiLivePoint({ letter: 'A', docX: 500, docY: 300, sx: 9999, sy: 9999 });
	assert.equal(pt.x, 500, '应优先用 docX 而非 sx');
	assert.equal(pt.y, 300);
});

test('A1：真实链路（哨兵 origin + sx 由 toScreenPoint 现算）下坐标不会被污染', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile, screenSize: { w: 2560, h: 1600 } });

	const raw = { origin: { x: -21333, y: -21333 }, dpr: 1 };
	const rect = { x: 200, y: 280, w: 80, h: 40 };
	// sx 必须由 toScreenPoint 现算，不能写死——否则源头一坏输入也不坏，测试就成了自证循环
	const pt0 = toScreenPoint(rect, raw);
	runner._pageMetrics = { scrollY: 0, dpr: 1, originX: raw.origin.x, originY: raw.origin.y };

	const pt = runner._multiLivePoint({ letter: 'A', docY: 300, sx: pt0.sx, sy: pt0.sy });
	assert.ok(pt, '源头净化后应能得到有效坐标');
	assert.equal(pt.x, 240, `横向应为 rect 中心 240，实际 ${pt.x}`);
});

test('A1：上游给来未净化的脏 sx 时，输出校验必须拦下（不再原样透传）', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile, screenSize: { w: 2560, h: 1600 } });
	runner._pageMetrics = { scrollY: 0, dpr: 1, originX: -21333, originY: -21333 };

	// 直接喂真实会出现的脏值（上游未净化时的输出）
	const pt = runner._multiLivePoint({ letter: 'A', docY: 300, sx: -21093, sy: 300 });
	assert.equal(pt, null, '明显不可能的坐标必须判为无效，而不是交给引擎');
});

test('A1：paged 模式下脏 sx 同样被输出校验拦下', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'paged' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile, screenSize: { w: 2560, h: 1600 } });
	assert.equal(runner._multiLivePoint({ letter: 'A', sx: -21093, sy: 300 }), null, 'paged 也不能原样透传脏坐标');
	assert.deepEqual(runner._multiLivePoint({ letter: 'A', sx: 640, sy: 300 }), { x: 640, y: 300 }, '正常坐标不受影响');
});

test('_multiLivePoint：origin 正常时叠加 origin×dpr', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile });
	runner._pageMetrics = { scrollY: 0, dpr: 2, originX: 100, originY: 50 };

	// 无 docX，sx=480 → 视口 x = 480/2 - 100 = 140 → 屏幕 = (100+140)*2 = 480
	const pt = runner._multiLivePoint({ letter: 'A', docY: 300, sx: 480, sy: 700 });
	assert.equal(pt.x, 480);
	assert.equal(pt.y, (50 + 300) * 2, '纵向走 docY 并叠加 origin×dpr');
});

test('_multiLivePoint：paged 模式原样返回 sx/sy，不做任何换算', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'paged' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile });
	runner._pageMetrics = { scrollY: 999, dpr: 2, originX: 100, originY: 50 };

	const pt = runner._multiLivePoint({ letter: 'A', docX: 1, docY: 2, sx: 640, sy: 480 });
	assert.deepEqual(pt, { x: 640, y: 480 }, 'paged 必须原样返回，不受 multi 逻辑影响');
});

test('配方库：raw 为 null（连不上/注入失败）时也记录失败，不再恒不执行', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const calls = { failure: [], success: [] };
	const fakeRecipes = {
		best: () => null,
		recordFailure: (sig, key, reason) => { calls.failure.push({ sig, key, reason }); },
		recordSuccess: (sig, v) => { calls.success.push({ sig, v }); },
	};
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile, recipes: fakeRecipes });

	runner._rememberShape(null);
	assert.equal(calls.failure.length, 1, 'raw=null 必须记录一次失败');
	assert.equal(calls.failure[0].sig, 'unknown', '无历史签名时归入 unknown');

	// 先成功识别一次，之后 raw=null 应沿用上次签名
	calls.failure.length = 0;
	runner._rememberShape({
		controlGroups: [{ name: 'q1', controls: [{ letter: 'A', visible: true, rect: { x: 0, y: 0, w: 10, h: 10 } }, { letter: 'B', visible: true, rect: { x: 0, y: 20, w: 10, h: 10 } }] }],
	});
	const learnedSig = runner._lastShapeSignature;
	assert.ok(learnedSig && learnedSig !== 'unknown', '成功识别后应缓存签名');

	runner._rememberShape(null);
	assert.equal(calls.failure.length, 1);
	assert.equal(calls.failure[0].sig, learnedSig, 'raw 缺失时应归到上次成功识别的签名上');
});

/* ── 串题告警 / 配方库累加 / paged 学习 ───────────────── */

test('A4：任何重复题干都必须告警，并列出题号与题干片段', () => {
	const logs = [];
	const profile = makeProfile();
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile, log: (m) => logs.push(m) });

	// 100 题里坏 6 题（重复率 6%）：旧阈值 90% 不会报，新逻辑必须报
	const qs = Array.from({ length: 100 }, (_, i) => ({
		stem: i < 6 ? '被复用的同一段题干内容用于测试串题检测' : `第${i}题独有的题干内容各不相同`,
		opts: [{ letter: 'A' }],
	}));
	runner._logQuestionSamples(qs);

	const warn = logs.find((m) => /题干重复/.test(m));
	assert.ok(warn, `重复率仅 6% 也必须告警，实际日志：${JSON.stringify(logs)}`);
	assert.match(warn, /第 1、2、3、4、5、6 题/, '必须列出涉及的题号');
	assert.match(warn, /被复用的同一段题干内容/, '必须给出题干片段便于定位');
});

test('A4：missingTextGroup 被消费，产生 warn 日志', async () => {
	const logs = [];
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const read = {
		metrics: { scrollY: 0, viewportWidth: 1000, viewportHeight: 800, scrollHeight: 20000 },
		questions: [{ stem: 'x', questionKey: 'q1#a', opts: [{ letter: 'A', docY: 100, viewportY: 100 }] }],
		skipped: 0, total: 1,
		missingTextGroup: 3, // 有 3 个题没匹配到自己的正文组
	};
	const runner = new Runner({
		engine: fakeEngine({}).engine, solver: null, profile,
		allQuestionsReader: async () => read,
		log: (m) => logs.push(m),
	});
	runner.state.run = RUN_STATE.RUNNING;
	await runner._nextMultiQuestion();

	assert.ok(logs.some((m) => /没匹配到自己的正文组/.test(m)), `missingTextGroup 必须被消费并告警，实际：${JSON.stringify(logs)}`);
});

test('A4：uncheckedOrdinal 被消费，产生 warn 日志，但不改判定', async () => {
	// 无编号题 = 序号校验整体失效，必须在日志里可见；
	// 但它是"防线缺失"而不是"这题可疑"，所以不得标记 needsReview、不得跳过。
	const logs = [];
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const qs = [
		{ qtype: 'single', stem: '没有编号的题干一', questionKey: 'q1#a', opts: [{ letter: 'A', docY: 100, viewportY: 100 }] },
		{ qtype: 'single', stem: '没有编号的题干二', questionKey: 'q2#b', opts: [{ letter: 'A', docY: 300, viewportY: 300 }] },
	];
	const read = {
		metrics: { scrollY: 0, viewportWidth: 1000, viewportHeight: 800, scrollHeight: 20000 },
		questions: qs,
		skipped: 0, total: 2, missingTextGroup: 0,
		uncheckedOrdinal: 2,
	};
	const runner = new Runner({
		engine: fakeEngine({}).engine, solver: null, profile,
		allQuestionsReader: async () => read,
		log: (m) => logs.push(m),
	});
	runner.state.run = RUN_STATE.RUNNING;
	const q = await runner._nextMultiQuestion();

	assert.ok(
		logs.some((m) => /读不到题号，未做序号校验/.test(m) && /2/.test(m)),
		`uncheckedOrdinal 必须被消费并告警，实际：${JSON.stringify(logs)}`,
	);
	// 判定路径零变更
	assert.equal(runner._multiQueue.length, 2, '不得因未校验而减少队列题目数');
	assert.ok(!q.needsReview, '无编号只是无法校验，不是可疑，不得标 needsReview');
});

test('A4：uncheckedOrdinal 为 0 时不写告警（避免正常页面刷屏）', async () => {
	const logs = [];
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const read = {
		metrics: { scrollY: 0, viewportWidth: 1000, viewportHeight: 800, scrollHeight: 20000 },
		questions: [{ qtype: 'single', stem: '1、有编号的题干', questionKey: 'q1#a', opts: [{ letter: 'A', docY: 100, viewportY: 100 }] }],
		skipped: 0, total: 1, missingTextGroup: 0,
		uncheckedOrdinal: 0,
	};
	const runner = new Runner({
		engine: fakeEngine({}).engine, solver: null, profile,
		allQuestionsReader: async () => read,
		log: (m) => logs.push(m),
	});
	runner.state.run = RUN_STATE.RUNNING;
	await runner._nextMultiQuestion();

	assert.ok(
		!logs.some((m) => /读不到题号/.test(m)),
		`计数为 0 时不应告警，实际：${JSON.stringify(logs)}`,
	);
});

test('B2：连续 3 次成功识别，配方库 hits 累加到 3', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const fakeRecipes = {
		data: {},
		best(sig) {
			const v = this.data[sig];
			return v ? { key: 'generic', hits: v.hits } : null;
		},
		recordSuccess(sig) {
			this.data[sig] = this.data[sig] || { hits: 0 };
			this.data[sig].hits += 1;
		},
		recordFailure() {},
	};
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile, recipes: fakeRecipes });
	const raw = {
		url: 'https://ks.wjx.com/x.aspx',
		controlGroups: [{ name: 'q1', controls: [
			{ letter: 'A', visible: true, rect: { x: 0, y: 0, w: 10, h: 10 } },
			{ letter: 'B', visible: true, rect: { x: 0, y: 20, w: 10, h: 10 } },
		] }],
	};
	runner._rememberShape(raw);
	runner._rememberShape(raw);
	runner._rememberShape(raw);

	const sig = runner._lastShapeSignature;
	assert.ok(sig);
	assert.equal(fakeRecipes.data[sig].hits, 3, 'hits 必须累加到 3，而不是停在 1');
});

test('B3：paged 路径成功读题后也写入配方库', async () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'paged' };
	const calls = { success: 0, failure: 0 };
	const fakeRecipes = {
		best: () => null,
		recordSuccess: () => { calls.success += 1; },
		recordFailure: () => { calls.failure += 1; },
	};
	const raw = {
		url: 'https://ks.wjx.com/x.aspx',
		controlGroups: [{ name: 'q1', controls: [
			{ letter: 'A', visible: true, rect: { x: 0, y: 0, w: 10, h: 10 } },
			{ letter: 'B', visible: true, rect: { x: 0, y: 20, w: 10, h: 10 } },
		] }],
		textGroups: [],
	};
	const runner = new Runner({
		engine: fakeEngine({}).engine, solver: null, profile, recipes: fakeRecipes,
		structReader: async () => ({
			ok: true,
			raw,
			question: { qtype: 'single', stem: '题干内容足够长', opts: [{ letter: 'A' }, { letter: 'B' }], questionKey: 'q1#a' },
		}),
	});
	await runner._parse();

	assert.ok(calls.success > 0, `paged 成功读题也必须写配方库，实际 success=${calls.success}`);
});

test('切站：域名变化时清空签名缓存，避免跨站污染', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile });
	const mk = (url) => ({
		url,
		controlGroups: [{ name: 'q1', controls: [
			{ letter: 'A', visible: true, rect: { x: 0, y: 0, w: 10, h: 10 } },
			{ letter: 'B', visible: true, rect: { x: 0, y: 20, w: 10, h: 10 } },
		] }],
	});

	runner._rememberShape(mk('https://a.example.com/x'));
	const sigA = runner._lastShapeSignature;
	assert.ok(sigA);

	runner._rememberShape(mk('https://b.example.com/y'));
	assert.equal(runner._lastShapeSignature !== null, true, 'B 站应重新建立签名');
	assert.equal(runner._lastShapeSite, 'b.example.com');
});

test('题干序号自检：汇总 needsReview 条目并告警', () => {
	const logs = [];
	const profile = makeProfile();
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile, log: (m) => logs.push(m) });

	// 直接构造带 needsReview 的题目（判定由 buildQuestions 完成，这里只验证汇总与告警）
	const qs = Array.from({ length: 25 }, (_, i) => ({
		stem: `${i + 1}、第${i + 1}题`,
		opts: [{ letter: 'A' }],
		needsReview: i === 19,
		reviewReason: i === 19 ? '题干序号19与位置20不符' : '',
	}));
	runner._logQuestionSamples(qs);

	const warn = logs.find((m) => /题干序号与题号不一致/.test(m));
	assert.ok(warn, `有待确认题时必须告警，实际：${JSON.stringify(logs)}`);
	assert.match(warn, /题干序号19与位置20不符/, '必须带上具体原因');
});

test('题干序号自检：编号一致时不误报', () => {
	const logs = [];
	const profile = makeProfile();
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile, log: (m) => logs.push(m) });

	const qs = Array.from({ length: 25 }, (_, i) => ({
		stem: `${i + 1}、第${i + 1}题题干内容`,
		opts: [{ letter: 'A' }],
	}));
	runner._logQuestionSamples(qs);

	assert.ok(!logs.some((m) => /题干序号与题号不一致/.test(m)), '编号一致时不应告警');
});

/* ── 历史记录：每题都必须进历史 ───────────────────── */

test('Bug2：单页多题连续作答，每题都必须进历史记录', () => {
	// 根因：_archiveTrack 只在 _trackBegin 里被调用，而 _trackBegin 的早退条件是
	// 「上一题的 next 步骤还没 done」。单页多题从不执行翻页，next 永远不 done，
	// 于是 _trackBegin 每次早退、_archiveTrack 从不执行 —— 历史永远是空的。
	const runner = new Runner({
		engine: fakeEngine({}).engine, solver: null,
		profile: { navigation: { mode: 'multi' }, actions: {}, answer: {} },
	});
	runner.state.run = RUN_STATE.RUNNING;

	for (let i = 1; i <= 5; i += 1) {
		runner._trackBegin();
		runner.state.question = { stem: `第${i}题`, questionKey: `q${i}`, opts: [{ letter: 'A' }] };
		runner._markAnswer({ answer: 'A', label: '模型', review: false, confidence: 0.9, reason: '' });
	}

	const view = runner.snapshot().history;
	assert.equal(view.length, 5, `5 题都该出现在历史里，实际 ${view.length} 条`);
});

test('Bug2：历史记录保留每题答案，不因 track 未翻页而丢', () => {
	const runner = new Runner({
		engine: fakeEngine({}).engine, solver: null,
		profile: { navigation: { mode: 'multi' }, actions: {}, answer: {} },
	});
	runner.state.run = RUN_STATE.RUNNING;

	const answers = ['A', 'B', 'C', 'D', 'A'];
	answers.forEach((ans, i) => {
		runner._trackBegin();
		runner.state.question = { stem: `第${i + 1}题`, questionKey: `q${i + 1}`, opts: [{ letter: ans }] };
		runner._markAnswer({ answer: ans, label: '模型', review: false, confidence: 0.9, reason: '' });
	});

	assert.deepEqual(
		runner.snapshot().history.map((h) => h.answer),
		answers,
		`历史里的答案应与作答顺序一致，实际 ${JSON.stringify(runner.snapshot().history)}`,
	);
});

test('Bug2 真实路径：走完 _verifyCurrent 后队列才推进（不靠手动 markDone）', async () => {
	// 这条用例必须走 _verifyCurrent 的真实触发路径：
	// 把 runner.js 里 `_multiMarkDone(this.state.question)` 那一行注释掉，本用例必须失败。
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const qs = [
		{ qtype: 'single', stem: '1、第一题', questionKey: 'q1#a', opts: [{ letter: 'A', text: '甲', docY: 100, viewportY: 100, sx: 100, sy: 100 }] },
		{ qtype: 'single', stem: '2、第二题', questionKey: 'q2#b', opts: [{ letter: 'A', text: '乙', docY: 300, viewportY: 300, sx: 100, sy: 300 }] },
	];
	const read = { metrics: { scrollY: 0, viewportWidth: 1000, viewportHeight: 800, scrollHeight: 20000 }, questions: qs, skipped: 0, total: 2, missingTextGroup: 0 };
	const runner = new Runner({
		engine: fakeEngine({}).engine, solver: null, profile,
		allQuestionsReader: async () => read,
		// 选中态读回"已选中"，让 option_checked 验证通过
		structReader: null,
		log: () => {},
		screenSize: { w: 1000, h: 800 },
	});
	runner.state.run = RUN_STATE.RUNNING;

	const q1 = await runner._nextMultiQuestion();
	assert.equal(q1.stem, '1、第一题');

	// 构造"本题最后一个动作已执行完"的真实状态：单动作 + 验证通过
	runner.state.question = q1;
	runner.state.pendingActions = [
		{ action: 'click_point', params: { x: 100, y: 100 }, expect: { option_checked: true, letter: 'A' } },
	];
	runner.state.actionIndex = 0;
	// 让选中态检测直接返回"已选中 A"，使 checkExpect 判 satisfied
	runner._detectCheckedViaDom = async () => ['A'];

	await runner._verifyCurrent();

	// 真实路径跑完后，队列下标应已推进 → 下一次取到第 2 题
	const next = await runner._nextMultiQuestion();
	assert.equal(
		next?.stem,
		'2、第二题',
		`_verifyCurrent 验证通过后队列应推进到第 2 题，实际取到「${next?.stem}」`,
	);
});

/* ── 方案 C：待确认的题不自动作答 ─────────────────── */

test('P2-3：needsReview 题不调模型，且 _decide 带答案也返回空', async () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const solverCalls = { n: 0 };
	const solver = {
		async solve() {
			solverCalls.n += 1;
			return { ok: true, answer: 'A', confidence: 0.95, source: 'model', totalTokens: 10 };
		},
	};
	const runner = new Runner({ engine: fakeEngine({}).engine, solver, profile, log: () => {} });
	runner.state.run = RUN_STATE.RUNNING;

	const q = {
		stem: '19、错位的题干',
		questionKey: 'q20#x',
		qtype: 'single',
		needsReview: true,
		reviewReason: '题干序号19与位置20不符',
		opts: [{ letter: 'A', text: '甲', sx: 100, sy: 100, docY: 100, viewportY: 100 }],
	};
	const resolved = await runner._resolve(q);
	assert.equal(resolved.answer, null, '待确认的题不应产出答案');
	assert.equal(resolved.reviewSkip, true, '必须带 reviewSkip 信号供 pipeline 识别');
	assert.equal(solverCalls.n, 0, `不应调用模型，实际调了 ${solverCalls.n} 次`);

	// 关键：即使**有答案**，_decide 也必须返回空（这是第二道防线，不是靠 !answer 提前返回）
	const actions = runner._decide(q, 'A');
	assert.deepEqual(actions, [], '待确认题即使传入答案也不能产生点击');
});

/* ── 方案 C 流程闭环：待确认题必须被跳过并推进队列 ─────
 * 数据层打 needsReview 只是第一步；流程层若不消费它，队列会卡在同一题上死锁。
 */
function reviewQueue(n) {
	return Array.from({ length: n }, (_, i) => ({
		qtype: 'single',
		stem: `${i + 1}、第${i + 1}题`,
		questionKey: `q${i + 1}#k`,
		needsReview: i < 3, // 前 3 题待确认
		reviewReason: i < 3 ? `题干序号${i + 1}与位置${i + 1}不符` : '',
		opts: [{ letter: 'A', text: '甲', docY: 100 * (i + 1), viewportY: 100 * (i + 1) }],
	}));
}

test('方案C 闭环：连续 3 题待确认时队列必须推进到底（不能死锁）', async () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const qs = reviewQueue(10);
	const read = {
		metrics: { scrollY: 0, viewportWidth: 1000, viewportHeight: 800, scrollHeight: 20000 },
		questions: qs, skipped: 0, total: 10, missingTextGroup: 0,
	};
	const runner = new Runner({
		engine: fakeEngine({}).engine, solver: fakeSolver('A'), profile,
		allQuestionsReader: async () => read,
		log: () => {},
		screenSize: { w: 1000, h: 800 },
	});
	runner.state.run = RUN_STATE.RUNNING;

	// 模拟真实主循环：读题 → 求解 → 应用 RESOLVED → 决策 → 验证通过，最多 40 轮。
	// 正常题需要走完"决策+验证"才算完成（_multiMarkDone 在验证通过时触发）。
	for (let round = 0; round < 40; round += 1) {
		if (runner.state.run !== RUN_STATE.RUNNING) break;
		const q = await runner._nextMultiQuestion();
		if (!q) break;
		runner.state.question = q;
		const resolved = await runner._resolve(q);
		runner._apply({ type: 'RESOLVED', ...resolved });
		if (runner.state.run === RUN_STATE.PAUSED) break;
		if (runner.state.phase !== PHASE.DECIDE) continue;
		// 正常题：生成动作并视为验证通过
		const actions = runner._decide(q, resolved.answer);
		runner.state.pendingActions = actions.length ? actions : [{ action: 'wait', params: { ms: 1 }, expect: {} }];
		runner.state.actionIndex = runner.state.pendingActions.length - 1;
		runner._multiMarkDone(q);
		runner.state.phase = PHASE.CAPTURE;
	}

	assert.equal(
		runner._multiIndex,
		10,
		`队列必须推进到底（10），实际停在 ${runner._multiIndex}（说明待确认题卡住了）`,
	);
	assert.equal(runner.state.run, RUN_STATE.DONE, `应正常结束，实际 ${runner.state.run}`);
});

test('方案C 闭环：待确认题不调模型，但队列仍推进', async () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const solverCalls = { n: 0 };
	const solver = {
		async solve() {
			solverCalls.n += 1;
			return { ok: true, answer: 'A', confidence: 0.95, source: 'model', totalTokens: 10 };
		},
	};
	const qs = reviewQueue(5);
	const read = {
		metrics: { scrollY: 0, viewportWidth: 1000, viewportHeight: 800, scrollHeight: 20000 },
		questions: qs, skipped: 0, total: 5, missingTextGroup: 0,
	};
	const runner = new Runner({
		engine: fakeEngine({}).engine, solver, profile,
		allQuestionsReader: async () => read,
		log: () => {},
		screenSize: { w: 1000, h: 800 },
	});
	runner.state.run = RUN_STATE.RUNNING;

	for (let round = 0; round < 20; round += 1) {
		if (runner.state.run !== RUN_STATE.RUNNING) break;
		const q = await runner._nextMultiQuestion();
		if (!q) break;
		runner.state.question = q;
		const resolved = await runner._resolve(q);
		runner._apply({ type: 'RESOLVED', ...resolved });
		if (runner.state.run === RUN_STATE.PAUSED) break;
		if (runner.state.phase !== PHASE.DECIDE) continue;
		// 正常题：决策 + 视为验证通过，让队列继续推进
		const actions = runner._decide(q, resolved.answer);
		runner.state.pendingActions = actions.length ? actions : [{ action: 'wait', params: { ms: 1 }, expect: {} }];
		runner.state.actionIndex = runner.state.pendingActions.length - 1;
		runner._multiMarkDone(q);
		runner.state.phase = PHASE.CAPTURE;
	}

	// 前 3 题待确认不该调模型；后 2 题正常应调
	assert.equal(solverCalls.n, 2, `只有非待确认的 2 题应调模型，实际 ${solverCalls.n} 次`);
	assert.equal(runner._multiIndex, 5, `队列应推进到底，实际 ${runner._multiIndex}`);
});

test('P1-1：_decide 对 needsReview 题必须返回空（即使有答案）', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile });
	const q = {
		stem: '19、错位', questionKey: 'q#x', needsReview: true, reviewReason: 'x',
		opts: [{ letter: 'A', text: '甲', sx: 100, sy: 100 }],
	};
	assert.deepEqual(runner._decide(q, 'A'), [], '待确认题即使有答案也不能产生点击');
});

test('P0-3：_skipMultiQuestion 必须推进 _multiIndex（否则永远回到同一题）', () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const runner = new Runner({ engine: fakeEngine({}).engine, solver: null, profile });
	runner._multiQueue = [{ stem: 'a' }, { stem: 'b' }, { stem: 'c' }];
	runner._multiIndex = 0;
	runner._skipMultiQuestion('测试跳过');
	assert.equal(runner._multiIndex, 1, `跳过后下标应前进到 1，实际 ${runner._multiIndex}`);
});

/* ── 暂停恢复：必须重新处理当前题，不能跳过 ─────────── */

test('Bug2：读题后暂停再恢复，必须重新处理该题而非跳到下一题', async () => {
	// 根因：_multiIndex 在"取出题目"时就递增，而不是作答完成后。
	// 暂停发生在读题之后、作答之前 → 恢复后从 _multiIndex 继续 = 跳过未作答的题。
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const qs = [
		{ qtype: 'single', stem: '1、第一题', questionKey: 'q1#a', opts: [{ letter: 'A', text: '甲', docY: 100, viewportY: 100 }] },
		{ qtype: 'single', stem: '2、第二题', questionKey: 'q2#b', opts: [{ letter: 'A', text: '乙', docY: 300, viewportY: 300 }] },
		{ qtype: 'single', stem: '3、第三题', questionKey: 'q3#c', opts: [{ letter: 'A', text: '丙', docY: 500, viewportY: 500 }] },
	];
	const read = { metrics: { scrollY: 0, viewportWidth: 1000, viewportHeight: 800, scrollHeight: 20000 }, questions: qs, skipped: 0, total: 3, missingTextGroup: 0 };
	const runner = new Runner({
		engine: fakeEngine({}).engine, solver: null, profile,
		allQuestionsReader: async () => read,
		log: () => {},
		screenSize: { w: 1000, h: 800 },
	});
	runner.state.run = RUN_STATE.RUNNING;

	const first = await runner._nextMultiQuestion();
	assert.equal(first.stem, '1、第一题');

	// 模拟"第 1 题读完后暂停"：作答未完成，答案丢失
	runner._apply({ type: 'PAUSE', reason: PAUSE_REASON.USER });
	assert.equal(runner.state.run, RUN_STATE.PAUSED);

	// 恢复
	runner.state.run = RUN_STATE.RUNNING;
	const resumed = await runner._nextMultiQuestion();
	assert.equal(
		resumed?.stem,
		'1、第一题',
		`恢复后应重新处理第 1 题，实际取到了「${resumed?.stem}」（说明未作答的题被跳过了）`,
	);
});

test('Bug2：已完成的题不应重复处理', async () => {
	const profile = makeProfile();
	profile.navigation = { mode: 'multi' };
	const qs = [
		{ qtype: 'single', stem: '1、第一题', questionKey: 'q1#a', opts: [{ letter: 'A', docY: 100, viewportY: 100 }] },
		{ qtype: 'single', stem: '2、第二题', questionKey: 'q2#b', opts: [{ letter: 'A', docY: 300, viewportY: 300 }] },
	];
	const read = { metrics: { scrollY: 0, viewportWidth: 1000, viewportHeight: 800, scrollHeight: 20000 }, questions: qs, skipped: 0, total: 2, missingTextGroup: 0 };
	const runner = new Runner({
		engine: fakeEngine({}).engine, solver: null, profile,
		allQuestionsReader: async () => read,
		log: () => {},
		screenSize: { w: 1000, h: 800 },
	});
	runner.state.run = RUN_STATE.RUNNING;

	const q1 = await runner._nextMultiQuestion();
	assert.equal(q1.stem, '1、第一题');
	// 标记该题已完成（正常流程里由 VERIFIED 触发）
	runner._multiMarkDone(q1);

	const q2 = await runner._nextMultiQuestion();
	assert.equal(q2.stem, '2、第二题', '已完成的题不应重复处理');
});

/* ── S3：题库优先 ─────────────────────────────────────── */

test('Runner: 题库高置信命中时不调用模型（省钱省时间）', async () => {
	const { engine } = fakeEngine({ questions: [] });
	const solver = fakeSolver('A');
	const bankMatcher = () => ({
		ok: true,
		answer: 'C',
		confidence: 'high',
		reason: '题干一致 + 选项吻合',
		bankId: 'b1',
	});
	const runner = new Runner({ engine, solver, profile: makeProfile(), bankMatcher });

	const q = {
		qtype: '单选题',
		stem: '题库里有这题',
		opts: [
			{ letter: 'A', text: '甲' },
			{ letter: 'B', text: '乙' },
			{ letter: 'C', text: '丙' },
		],
		_complete: true,
	};

	const r = await runner._resolve(q);
	assert.equal(r.answer, 'C', '应使用题库答案');
	assert.equal(r.source, 'bank:high');
	assert.equal(solver.calls.solve, 0, '高置信命中绝不该调模型');
	assert.equal(r.lowConfidence, false);
});

test('Runner: 低置信 + review 模式（默认）：照常作答并记入待复核', async () => {
	const { engine } = fakeEngine({ questions: [] });
	const runner = new Runner({ engine, solver: fakeSolver('A', 0.3), profile: makeProfile() });
	const r = await runner._resolve({
		qtype: '单选题',
		stem: '题',
		opts: [
			{ letter: 'A', text: '甲' },
			{ letter: 'B', text: '乙' },
		],
		_complete: true,
	});
	assert.equal(r.answer, 'A');
	assert.equal(r.lowConfidence, false, 'review 模式不应转人工');
	assert.equal(runner.snapshot().reviews.length, 1, '必须记入待复核');
});

test('Runner: 题库低置信 + pause 模式：转人工（不采用）', async () => {
	const { engine } = fakeEngine({ questions: [] });
	const solver = fakeSolver('A');
	const bankMatcher = () => ({
		ok: true,
		answer: 'B',
		confidence: 'low',
		reason: '题干近似但选项不吻合',
	});
	const runner = new Runner({ engine, solver, profile: pauseProfile(), bankMatcher });

	const r = await runner._resolve({
		qtype: '单选题',
		stem: '题',
		opts: [
			{ letter: 'A', text: '甲' },
			{ letter: 'B', text: '乙' },
			{ letter: 'C', text: '丙' },
		],
		_complete: true,
	});
	assert.equal(r.lowConfidence, true, '低置信必须转人工');
});

test('Runner: 题库未命中则回落到模型', async () => {
	const { engine } = fakeEngine({ questions: [] });
	const solver = fakeSolver('A');
	const bankMatcher = () => ({ ok: false, reason: '没找到' });
	const runner = new Runner({ engine, solver, profile: makeProfile(), bankMatcher });

	const r = await runner._resolve({
		qtype: '单选题',
		stem: '题库没有这题',
		opts: [
			{ letter: 'A', text: '甲' },
			{ letter: 'B', text: '乙' },
			{ letter: 'C', text: '丙' },
		],
		_complete: true,
	});
	assert.equal(solver.calls.solve, 1, '题库未命中应回落到模型');
	assert.equal(r.answer, 'A');
	assert.match(r.source, /model/);
});

test('Runner: 题库 matcher 抛异常时不影响主流程', async () => {
	const { engine } = fakeEngine({ questions: [] });
	const solver = fakeSolver('A');
	const bankMatcher = () => {
		throw new Error('题库炸了');
	};
	const runner = new Runner({ engine, solver, profile: makeProfile(), bankMatcher });

	const r = await runner._resolve({
		qtype: '单选题',
		stem: '题',
		opts: [
			{ letter: 'A', text: '甲' },
			{ letter: 'B', text: '乙' },
			{ letter: 'C', text: '丙' },
		],
		_complete: true,
	});
	// 不该崩，应回落到模型
	assert.equal(r.answer, 'A');
	assert.equal(solver.calls.solve, 1);
});

test('Runner: useBank=false 时跳过题库', async () => {
	const { engine } = fakeEngine({ questions: [] });
	const solver = fakeSolver('A');
	let called = 0;
	const bankMatcher = () => {
		called += 1;
		return { ok: true, answer: 'C', confidence: 'high', reason: '' };
	};
	const profile = makeProfile({ answer: { useModel: true, useBank: false, confidenceThreshold: 0.8 } });
	const runner = new Runner({ engine, solver, profile, bankMatcher });

	const r = await runner._resolve({
		qtype: '单选题',
		stem: '题',
		opts: [
			{ letter: 'A', text: '甲' },
			{ letter: 'B', text: '乙' },
			{ letter: 'C', text: '丙' },
		],
		_complete: true,
	});
	assert.equal(called, 0, 'useBank=false 不该调题库');
	assert.equal(solver.calls.solve, 1);
});

/* ── S4：DOM 补救 ─────────────────────────────── */

test('Runner: OCR 正常时不调用 domReader（不能每题都连浏览器）', async () => {
	let domCalled = 0;
	const { engine } = fakeEngine({});
	const runner = new Runner({
		engine,
		solver: null,
		profile: makeProfile(),
		domReader: async (q) => {
			domCalled++;
			return { stem: 'DOM 题干', options: [{ letter: 'A', text: 'DOM 选项' }] };
		},
	});
	// 一个完整、正常的题目
	const q = {
		stem: '人民币的货币符号是什么？',
		opts: [
			{ letter: 'A', text: '人民币符号是¥' },
			{ letter: 'B', text: '美元符号是$' },
			{ letter: 'C', text: '欧元符号是€' },
			{ letter: 'D', text: '英镑符号是£' },
		],
		_complete: true,
	};
	const merged = await runner._applyDomAssist(q);
	assert.equal(domCalled, 0, 'OCR 正常时不该连浏览器');
	assert.equal(merged, q, '应原样返回');
});

test('Runner: OCR 结果可疑时调用 domReader 并合并', async () => {
	let domCalled = 0;
	const { engine } = fakeEngine({});
	const runner = new Runner({
		engine,
		solver: null,
		profile: makeProfile(),
		domReader: async () => {
			domCalled++;
			return {
				stem: '人民币的货币符号是什么？（DOM 真实文本）',
				options: [
					{ letter: 'A', text: '¥' },
					{ letter: 'B', text: '$' },
				],
			};
		},
	});
	const bad = {
		stem: '人民币的货币符叨是（', // 有误识 + 不完整
		opts: [],
		_complete: false,
	};
	const merged = await runner._applyDomAssist(bad);
	assert.equal(domCalled, 1, '可疑时应调用一次');
	assert.equal(merged._domAssisted, true, '应标记已用 DOM 纠正');
	assert.match(merged.stem, /DOM 真实文本/);
});

test('Runner: domReader 抛异常不影响主流程（补救不能变成故障点）', async () => {
	const { engine } = fakeEngine({});
	const runner = new Runner({
		engine,
		solver: null,
		profile: makeProfile(),
		domReader: async () => {
			throw new Error('浏览器连不上');
		},
	});
	const bad = { stem: '可疑题干内容', opts: [], _complete: false };
	const out = await runner._applyDomAssist(bad);
	assert.equal(out, bad, '异常时应原样返回 OCR 结果');
});

test('Runner: domReader 返回 null 时保持 OCR 结果', async () => {
	const { engine } = fakeEngine({});
	const runner = new Runner({
		engine,
		solver: null,
		profile: makeProfile(),
		domReader: async () => null,
	});
	const bad = { stem: '可疑题干内容', opts: [], _complete: false };
	const out = await runner._applyDomAssist(bad);
	assert.equal(out, bad);
});

test('Runner: 没注入 domReader 时完全不尝试 DOM（桌面场景）', async () => {
	const { engine } = fakeEngine({});
	const runner = new Runner({ engine, solver: null, profile: makeProfile() });
	const bad = { stem: '可疑题干', opts: [], _complete: false };
	const out = await runner._applyDomAssist(bad);
	assert.equal(out, bad, '没有 domReader 就直接返回');
});

test('Runner: channel=web + domAssist=true 时强制纠正（即使 OCR 看着正常）', async () => {
	let called = 0;
	const { engine } = fakeEngine({});
	const profile = makeProfile();
	profile.channel = 'web';
	profile.answer = { ...(profile.answer || {}), domAssist: true };
	const runner = new Runner({
		engine,
		solver: null,
		profile,
		domReader: async () => {
			called++;
			return { stem: '强制纠正后的题干', options: [{ letter: 'A', text: '甲' }] };
		},
	});
	const good = {
		stem: '人民币的货币符号是什么？',
		opts: [
			{ letter: 'A', text: '人民币符号是¥' },
			{ letter: 'B', text: '美元符号是$' },
		],
		_complete: true,
	};
	const out = await runner._applyDomAssist(good);
	assert.equal(called, 1, '强制模式应调用');
	assert.equal(out._domAssisted, true);
});

/* ── S5：结构化读题 + 语义过滤（零候选滚动重试 / 多候选降级 review） ─── */

const STRUCT_OK = {
	ok: true,
	reasons: [],
	suggestScroll: false,
	question: {
		source: 'dom-struct',
		stem: '结构化读题成功的题干',
		opts: [{ letter: 'A', text: '甲', click: null }],
		qtype: 'single',
		qtypeHintAgrees: false,
		prog: [1, 5],
		questionKey: 'q1',
		dpr: 1,
	},
};

function structReaderStub(firstResult, { scrollRetryResult } = {}) {
	const calls = { read: 0, scrollRetry: 0 };
	const fn = async () => {
		calls.read += 1;
		return firstResult;
	};
	fn.scrollRetry = async () => {
		calls.scrollRetry += 1;
		return scrollRetryResult ?? null;
	};
	return { structReader: fn, calls };
}

/** 带读次数上限的结构化读题桩：到上限即请求停止，保证退化实现不会挂死测试。 */
function cappedStructReader(runner, result, cap) {
	const calls = { read: 0, scrollRetry: 0 };
	const fn = async () => {
		calls.read += 1;
		if (calls.read >= cap) runner._stopRequested = true;
		return result;
	};
	fn.scrollRetry = async () => {
		calls.scrollRetry += 1;
		return null;
	};
	return { structReader: fn, calls };
}

test('Runner: 零候选 → 滚动重试成功 → 直接返回结构化结果，不回退 OCR', async () => {
	const { engine, calls: engineCalls } = fakeEngine({ questions: [QUESTION] });
	const { structReader, calls } = structReaderStub(
		{ ok: false, reasons: ['没有可见的选项控件组'], suggestScroll: 'zero' },
		{ scrollRetryResult: STRUCT_OK },
	);
	const profile = makeProfile();
	profile.channel = 'web';
	const runner = new Runner({ engine, solver: null, profile, structReader });

	const q = await runner._parse();

	assert.equal(calls.read, 1, '应先正常读一次');
	assert.equal(calls.scrollRetry, 1, '零候选应触发一次滚动重试');
	assert.equal(engineCalls.ocr, 0, '滚动重试成功不该回退 OCR');
	assert.equal(q.stem, STRUCT_OK.question.stem);
	assert.equal(q.needsReview, false, '零候选滚动重试成功 → 不是待确认题');
	assert.equal(q._complete, true);
});

// 真实复现：原生 radio/checkbox 选中后往往只是控件内部出现一个小圆点/勾号，
// 大面积背景色完全不变——_detectChecked 的颜色采样（绿/蓝阈值）在这类页面上
// 必然判不出"已选中"，表现为"点击成功但验证一直说没选中"，连续重试后暂停。
// 修复：option_checked 校验优先用 structReader 重新读一次真实 DOM checked 状态，
// 比颜色采样可靠；structReader 不可用/读不到时才回退颜色采样。
test('Runner: option_checked 校验优先用结构化读题查真实 DOM 选中态，不依赖颜色采样', async () => {
	const stemText = '验证优先走 DOM 的题干';
	const baseOpts = [
		{ letter: 'A', text: '甲', click: { x: 1, y: 1 } },
		{ letter: 'B', text: '乙', click: { x: 2, y: 2 } },
	];
	// 第一次读题：A 还没选中（答题前）；第二次读题（验证阶段重读）：A 已选中
	let readCount = 0;
	const structReader = async () => {
		readCount += 1;
		const checkedLetter = readCount >= 2 ? 'A' : null;
		return {
			ok: true,
			reasons: [],
			suggestScroll: false,
			question: {
				source: 'dom-struct',
				stem: stemText,
				opts: baseOpts.map((o) => ({ ...o, sx: o.click.x, sy: o.click.y, checked: o.letter === checkedLetter })),
				qtype: 'single',
				qtypeHintAgrees: true,
				prog: [1, 5],
				questionKey: 'q1',
				dpr: 1,
			},
		};
	};
	const { engine, calls } = fakeEngine({ questions: [{ stem: stemText, opts: [], qtype: 'single' }] });
	const profile = makeProfile();
	profile.channel = 'web';
	const solver = { solve: async () => ({ ok: true, answer: 'A', confidence: 0.95, totalTokens: 10 }) };
	const runner = new Runner({ engine, solver, profile, structReader });

	await runner._runLoop();

	// 颜色采样完全没被调用——证明验证走的是 DOM 而不是像素颜色
	assert.equal(calls.probeColors, 0, 'DOM 验证成功时不该回退到颜色采样');
	assert.notEqual(runner.state.run, 'paused', '选中态验证通过后不该暂停等人工');
});

test('Runner: 零候选 → 滚动重试仍失败 → 回退 OCR', async () => {
	const { engine, calls: engineCalls } = fakeEngine({ questions: [QUESTION] });
	const { structReader, calls } = structReaderStub(
		{ ok: false, reasons: ['没有可见的选项控件组'], suggestScroll: 'zero' },
		{ scrollRetryResult: null },
	);
	const profile = makeProfile();
	profile.channel = 'web';
	const runner = new Runner({ engine, solver: null, profile, structReader });

	const q = await runner._parse();

	assert.equal(calls.scrollRetry, 1, '应尝试过一次滚动重试');
	assert.ok(engineCalls.ocr >= 1, '重试仍失败应回退 OCR');
	assert.equal(q.stem, QUESTION.stem, '应使用 OCR 识别结果');
});

test('Runner: allowScroll=false 时零候选不触发滚动重试，直接回退 OCR', async () => {
	const { engine, calls: engineCalls } = fakeEngine({ questions: [QUESTION] });
	const { structReader, calls } = structReaderStub(
		{ ok: false, reasons: ['没有可见的选项控件组'], suggestScroll: 'zero' },
		{ scrollRetryResult: STRUCT_OK },
	);
	const profile = makeProfile({ actions: { nextRole: 'next', clickIntervalMs: 10, allowScroll: false } });
	profile.channel = 'web';
	const runner = new Runner({ engine, solver: null, profile, structReader });

	await runner._parse();

	assert.equal(calls.scrollRetry, 0, 'allowScroll=false 不该滚动');
	assert.ok(engineCalls.ocr >= 1, '应直接回退 OCR');
});

/* ── B-13：多候选降级前的健全性检查 ──────────────────
 * 单页单题（paged）时同一视口混着多个候选组（如"所属部门"3 项 + 真题 4 项），
 * buildQuestion 取 visibleGroups[0] 只是位置猜测。若照旧把候选交给作答链路，
 * 模型会基于错的选项集合给出越界答案（现场：3 项候选给了 "N"，被判成判断题误答 B）。
 *
 * 判据全部来自 buildQuestion 已算出的 hazards；可疑时不调模型、不点击，
 * 标 needsReview/reviewReason 并转人工。
 */

/** 3 选项的"所属部门"字段组：排在真题组前面，最容易被当成当前题。 */
function deptGroup3() {
	const labels = ['A.研发部', 'B.市场部', 'C.财务部'];
	return {
		name: 'dept',
		type: 'radio',
		groupLabel: '所属部门（请选择）',
		controls: labels.map((label, i) => ({
			letter: 'ABCD'[i],
			label,
			visible: true,
			covered: false,
			rect: { x: 100, y: 300 + i * 30, w: 200, h: 24 },
		})),
	};
}

/** 4 选项的真题组：真正的当前题。 */
function realGroup4() {
	const labels = ['A. 甲说法正确', 'B. 乙说法正确', 'C. 丙说法正确', 'D. 丁说法正确'];
	return {
		name: 'q7',
		type: 'radio',
		groupLabel: '',
		controls: labels.map((label, i) => ({
			letter: 'ABCD'[i],
			label,
			visible: true,
			covered: false,
			rect: { x: 100, y: 600 + i * 30, w: 400, h: 24 },
		})),
	};
}

/** B-13 复现夹具的原始采集结果（关键词表为空 → 部门组不会被语义过滤掉）。 */
function b13Raw() {
	return {
		dpr: 1,
		navMax: 10,
		scrollY: 0,
		controlGroups: [deptGroup3(), realGroup4()],
		textGroups: [
			{
				visible: true,
				rect: { x: 100, y: 200, w: 600, h: 24 },
				stem: '7、关于劳动合同中部门调岗的说法，下列哪一项是正确的？',
				items: ['A', 'B', 'C', 'D'].map((l, i) => ({
					text: `${l}. 第${i + 1}个说法`,
					visible: true,
					rect: { x: 100, y: 600 + i * 30, w: 400, h: 24 },
				})),
			},
		],
		headings: [],
		progressTexts: [],
	};
}

/** 形态健全的多候选结果：两个候选组项数一致、选项/控件/题干都完整。 */
function healthyMultiResult() {
	return {
		ok: false,
		reasons: ['可见选项控件组有 2 个，无法确定当前题'],
		hazards: [],
		suggestScroll: 'multi',
		question: {
			...STRUCT_OK.question,
			stem: '形态健全的多候选题干',
			opts: [
				{ letter: 'A', text: '甲', click: { x: 10, y: 10 } },
				{ letter: 'B', text: '乙', click: { x: 10, y: 40 } },
				{ letter: 'C', text: '丙', click: { x: 10, y: 70 } },
			],
		},
	};
}

test('B-13 判据：部门 A/B/C + 真题 A/B/C/D 判为可疑，3/4/2 项的完整题不误拦', () => {
	const out = buildQuestion(b13Raw(), []);
	assert.equal(out.suggestScroll, 'multi', '夹具前提：两个可见候选组');
	const sanity = assessCandidateSanity(out);
	assert.equal(sanity.suspect, true, `B-13 现场形态必须判为可疑，实际 codes=${JSON.stringify(sanity.codes)}`);
	assert.match(sanity.reason, /项数不一致/);

	// 不误拦：3 选项 / 4 选项 / 2 项判断题都必须是"形态健全"
	const mk = (letters, labels) => ({
		name: 'q1',
		type: letters.length === 2 ? 'radio' : 'radio',
		groupLabel: '',
		controls: letters.map((l, i) => ({
			letter: l,
			label: labels ? labels[i] : `${l}. 这是一个足够长的正式选项陈述句`,
			visible: true,
			covered: false,
			rect: { x: 10, y: 100 + i * 30, w: 300, h: 24 },
		})),
	});
	const rawFor = (group, n) => ({
		dpr: 1,
		navMax: n,
		scrollY: 0,
		controlGroups: [group],
		textGroups: [
			{
				visible: true,
				rect: { x: 10, y: 40, w: 600, h: 24 },
				stem: '1、这是一道用于验证健全性检查不会误拦的正常题干',
				items: group.controls.map((c, i) => ({
					text: `${c.letter}. 选项${i + 1}`,
					visible: true,
					rect: { x: 10, y: 100 + i * 30, w: 300, h: 24 },
				})),
			},
		],
		headings: [],
		progressTexts: [],
	});

	for (const [letters, labels, name] of [
		[['A', 'B', 'C'], null, '3 选项题'],
		[['A', 'B', 'C', 'D'], null, '4 选项题'],
		[['A', 'B'], ['A. 正确', 'B. 错误'], '2 项判断题'],
	]) {
		const r = buildQuestion(rawFor(mk(letters, labels), letters.length), []);
		const s = assessCandidateSanity(r);
		assert.equal(s.suspect, false, `${name} 不应被拦，实际 codes=${JSON.stringify(s.codes)}`);
	}
});

test('Runner: 多候选但形态健全 → 不回退 OCR，照旧降级作答（needsReview=false）', async () => {
	const { engine, calls: engineCalls } = fakeEngine({ questions: [QUESTION] });
	const multiResult = healthyMultiResult();
	const { structReader, calls } = structReaderStub(multiResult);
	const profile = makeProfile();
	profile.channel = 'web';
	const runner = new Runner({ engine, solver: null, profile, structReader });

	const q = await runner._parse();

	assert.equal(calls.scrollRetry, 0, '多候选不该走滚动重试（视口里本来就混了多个候选）');
	assert.equal(engineCalls.ocr, 0, '多候选不该整体回退 OCR');
	assert.equal(q.needsReview, false, '形态健全的候选应继续自动作答');
	assert.equal(q._complete, true, '标记为 complete——继续自动作答，不暂停流程');
	assert.deepEqual(q._incompleteReasons, multiResult.reasons);
	assert.equal(q.stem, multiResult.question.stem, '应直接采用已有候选（位置优先取到的那个）');
});

test('Runner: 结构化读题成功时 needsReview 为 false', async () => {
	const { engine } = fakeEngine({ questions: [QUESTION] });
	const { structReader } = structReaderStub(STRUCT_OK);
	const profile = makeProfile();
	profile.channel = 'web';
	const runner = new Runner({ engine, solver: null, profile, structReader });

	const q = await runner._parse();

	assert.equal(q.needsReview, false);
	assert.equal(q._complete, true);
});

test('B-13：paged 下可疑候选不调模型、不点击，转人工暂停（reads 有界）', async () => {
	const { engine, calls: engineCalls } = fakeEngine({ questions: [QUESTION] });
	const out = buildQuestion(b13Raw(), []);
	const multiResult = {
		ok: false,
		reasons: out.reasons,
		hazards: out.hazards,
		suggestScroll: 'multi',
		question: out.question,
	};
	const solverCalls = { n: 0 };
	const solver = {
		abortAll: () => 0,
		async solve() {
			solverCalls.n += 1;
			return { ok: true, answer: 'N', confidence: 0.9, source: 'model', totalTokens: 5 };
		},
	};
	const profile = makeProfile();
	profile.channel = 'web';
	profile.actions = { nextRole: 'next', clickIntervalMs: 5, allowScroll: false };
	const runner = new Runner({ engine, solver, profile, log: () => {} });
	// 读题次数封顶：即使实现退化成"跳过式空转"，用例也会在 12 次后自己停下，
	// 不会真的无限循环（否则测试进程永远不退出）。
	const stub = cappedStructReader(runner, multiResult, 12);
	runner.structReader = stub.structReader;

	await runner.start();
	await settle(runner, 2000);

	// 先断言读题次数：跳过式实现（不暂停）会在这里先炸，报出空转的真实次数
	assert.ok(stub.calls.read <= 3, `paged 下必须立刻停止重读，实际 reads=${stub.calls.read}`);
	assert.equal(solverCalls.n, 0, `形态可疑时不得调用模型，实际调用 ${solverCalls.n} 次`);
	assert.equal(engineCalls.act.length, 0, '形态可疑时不得产生任何点击动作');
	assert.equal(runner.state.run, RUN_STATE.PAUSED, `可疑候选必须暂停转人工，实际 run=${runner.state.run}`);
	// 引擎侧动作非 0（急停）：证明走的是"暂停"这条真实链路，而不是原地空转。
	// 注意这里刻意不是点击动作——形态可疑时按设计不点击任何东西。
	assert.ok(engineCalls.panic >= 1, '暂停链路必须真的停下引擎，不能是空转');
	// 待确认的题必须在历史里留痕，否则用户看到的就是"这题凭空消失"
	assert.ok(
		runner._historyView().some((h) => h.needsReview),
		`待确认题必须出现在历史里，实际 ${JSON.stringify(runner._historyView())}`,
	);
	assert.equal(
		runner.state.pauseReason,
		PAUSE_REASON.UNKNOWN_QUESTION,
		`应复用既有"无法确定答案"暂停原因，实际 ${runner.state.pauseReason}`,
	);
	await runner.stop();
});

test('B-13 反证：可疑分支若改成「标记后跳过」（不暂停），paged 会越过 reads 上限且零副作用', async () => {
	// 锁住"为什么必须暂停而不是跳过"：pipeline 的 reviewSkip 分支直接回 CAPTURE，
	// 不经过 DECIDE，因此不产生任何翻页/点击；paged 下页面不动，下一轮读到同一个
	// 可疑候选 → 无限空转（reads 无界、acts 恒为 0）。
	// 这里把 _resolve 换成"跳过式"实现来反证：上一条用例的 reads≤3 断言必须失败。
	const out = buildQuestion(b13Raw(), []);
	const multiResult = {
		ok: false,
		reasons: out.reasons,
		hazards: out.hazards,
		suggestScroll: 'multi',
		question: out.question,
	};
	const { engine, calls: engineCalls } = fakeEngine({ questions: [QUESTION] });
	const profile = makeProfile();
	profile.channel = 'web';
	profile.actions = { nextRole: 'next', clickIntervalMs: 5, allowScroll: false };
	const runner = new Runner({ engine, solver: null, profile, log: () => {} });
	const stub = cappedStructReader(runner, multiResult, 12);
	runner.structReader = stub.structReader;
	// 模拟"标 needsReview 后走 reviewSkip 跳过"
	runner._resolve = async () => ({ answer: null, source: 'needs-review', reviewSkip: true, reason: 'x' });

	await runner.start();
	// 这条用例期望"空转直到读题达上限"，不是"进入终态"：跳过式实现不会自己停，
	// 由 cappedStructReader 在第 12 次读题时请求停止。所以等的是读次数，不是终态。
	await waitUntil(() => stub.calls.read >= 12, 5000, () => `读题次数只到 ${stub.calls.read}`);

	assert.ok(
		stub.calls.read > 3,
		`跳过式实现必然越过 reads≤3（实际 ${stub.calls.read}）；该断言成立即证明上一条用例有鉴别力`,
	);
	assert.equal(engineCalls.act.length, 0, '跳过式实现不产生任何点击，页面不会前进');
	await runner.stop();
});

/* ── 「点开始立刻已结束」的回归─────
 * 用户按面板提示把「最多处理题数」填 0（0 表示不限），
 * 结果点开始立刻显示「已结束」，一题都不跑。
 *
 * 注意：本题组要 >= 2 题。只给 1 题时题号会是 [1,1]，
 * reachedLast 判定成立、正常 DONE —— 那是另一回事，会掩盖本 bug。
 */
test('Runner: maxQuestions=0（不限）时不能开局就结束', async () => {
	const q2 = { ...QUESTION, prog: [1, 2] };
	const { engine, calls } = fakeEngine({ questions: [QUESTION, q2] });
	const runner = new Runner({
		engine,
		solver: fakeSolver('A'),
		profile: makeProfile({ answer: { useModel: true, confidenceThreshold: 0.8, maxQuestions: 0 } }),
	});
	await runner.start();
	const st = await settle(runner);

	assert.ok(calls.ocr >= 1, `maxQuestions=0 被当成上限，开局即结束（ocr 调用 ${calls.ocr} 次）`);
	await runner.stop();
});

test('Runner: maxTotalTokens=0（不限）时不能开局就结束', async () => {
	const q2 = { ...QUESTION, prog: [1, 2] };
	const fe = fakeEngine({ questions: [QUESTION, q2] });
	const runner = new Runner({
		engine: fe.engine,
		solver: fakeSolver('A'),
		profile: makeProfile({ answer: { useModel: true, maxTotalTokens: 0 } }),
	});
	await runner.start();
	const st = await settle(runner);
	assert.ok(fe.calls.ocr >= 1, 'maxTotalTokens=0 被当成上限，开局即结束');
	await runner.stop();
});

/* ── 多选导致「点两题就结束」的回归────────────
 * 现场：跑第 1~2 题后整场结束。示例第 2 题答案是 'ABD'（3 个字母）。
 *
 * 根因：_trackStuckRepeats() 每验证**一个动作**就累加一次。
 *   多选题 = 点 3 个选项 + 点下一题 = 4 个动作，
 *   于是同一道题的 4 个动作被当成「同一道题连续读了 4 次」，
 *   `_stuckRepeats >= 3` 成立 → done=true → 整场结束。
 *   单选题只有 2 个动作，所以第 1 题能过、第 2 题（多选）就挂。
 */
test('Runner: 多选题（3 个答案 → 4 个动作）不能因"卡住"提前结束', async () => {
	const N = 4;
	let probeCalls = 0;
	const mkQ = (i) => ({
		qtype: '多选',
		stem: `多选题${i}`,
		prog: [i, N],
		opts: [0, 1, 2, 3].map((k) => ({
			letter: String.fromCharCode(65 + k),
			text: `选项${k}`,
			sx: 600,
			sy: 500 + k * 45,
		})),
	});
	let idx = 1;
	const engine = {
		async screenshot() {
			return { ok: true, hash: 'h' + Math.random() };
		},
		async ocr() {
			return { ok: true, parsed: mkQ(idx), ms: 1, engineUsed: 'windows' };
		},
		async readProgress() {
			return { ok: true, progress: [idx, N] };
		},
		async act(env) {
			if (env.expect?.page_changed && idx < N) idx += 1;
			return { ok: true, changed: true, beforeHash: 'a', afterHash: 'b' };
		},
		async probeColors(p) {
			// 第一次是点击前的基线采样（此时都还没选中），
			// 之后才是点击后的探测 —— 基线与探测颜色相同就永远读不出变了。
			probeCalls += 1;
			// 调用序列是「基线,探测,基线,探测,…」（每次点击前后各一次），
			// 奇数次=基线（点击前，还没选中）、偶数次=探测（点击后）。
			const baseline = probeCalls % 2 === 1;
			return {
				ok: true,
				points: p.map((x) => ({ label: x.label, rgb: baseline ? [255, 255, 255] : [226, 248, 234] })),
			};
		},
		async panic() {
			return { ok: true };
		},
		async resume() {
			return { ok: true };
		},
	};
	const runner = new Runner({
		engine,
		solver: { async solve() { return { ok: true, answer: 'ABC', confidence: 0.95, source: 'model', totalTokens: 5 }; } },
		profile: {
			id: 'p',
			channel: 'screen',
			zones: [
				{ role: 'question', x: 0, y: 0, w: 400, h: 300 },
				{ role: 'progress', x: 0, y: 500, w: 100, h: 30 },
				{ role: 'next', x: 340, y: 500, w: 60, h: 30 },
			],
			answer: { useModel: true, confidenceThreshold: 0.8 },
			actions: { nextRole: 'next', clickIntervalMs: 2 },
			navigation: { mode: 'paged' },
			prompts: {},
		},
	});
	await runner.start();
	const st = await settle(runner, 10000);
	assert.equal(
		st.stats.handled,
		N,
		`多选题应在 ${N} 题全部答完，实际只答了 ${st.stats.handled}（stuckRepeats=${runner._stuckRepeats}）`
	);
	await runner.stop();
});

/* ── 最后一题不能被跳过────────────────────────
 * 原判据用 progressAfter：从第 N-1 题点「下一题」后页面就停在 N/N，
 * 于是这一动被判「到顶」，第 N 题从来没被作答。
 */
test('Runner: 最后一题必须真的作答，不能在进入它之前就结束', async () => {
	const N = 3;
	let probeCalls = 0;
	const mkQ = (i) => ({
		qtype: '单选',
		stem: `第${i}题`,
		prog: [i, N],
		opts: [
			{ letter: 'A', text: '甲', sx: 600, sy: 500 },
			{ letter: 'B', text: '乙', sx: 600, sy: 545 },
			{ letter: 'C', text: '丙', sx: 600, sy: 590 },
		],
	});
	let idx = 1;
	const ocrProgs = [];
	const engine = {
		async screenshot() {
			return { ok: true, hash: 'h' + Math.random() };
		},
		async ocr() {
			ocrProgs.push(idx);
			return { ok: true, parsed: mkQ(idx), ms: 1, engineUsed: 'windows' };
		},
		async readProgress() {
			return { ok: true, progress: [idx, N] };
		},
		async act(env) {
			if (env.expect?.page_changed && idx < N) idx += 1;
			return { ok: true, changed: true, beforeHash: 'a', afterHash: 'b' };
		},
		async probeColors(p) {
			// 第一次是点击前的基线采样（此时都还没选中），
			// 之后才是点击后的探测 —— 基线与探测颜色相同就永远读不出变了。
			probeCalls += 1;
			// 调用序列是「基线,探测,基线,探测,…」（每次点击前后各一次），
			// 奇数次=基线（点击前，还没选中）、偶数次=探测（点击后）。
			const baseline = probeCalls % 2 === 1;
			return {
				ok: true,
				points: p.map((x) => ({ label: x.label, rgb: baseline ? [255, 255, 255] : [226, 248, 234] })),
			};
		},
		async panic() {
			return { ok: true };
		},
		async resume() {
			return { ok: true };
		},
	};
	const runner = new Runner({
		engine,
		solver: { async solve() { return { ok: true, answer: 'A', confidence: 0.95, source: 'model', totalTokens: 5 }; } },
		profile: {
			id: 'p',
			channel: 'screen',
			zones: [
				{ role: 'question', x: 0, y: 0, w: 400, h: 300 },
				{ role: 'progress', x: 0, y: 500, w: 100, h: 30 },
				{ role: 'next', x: 340, y: 500, w: 60, h: 30 },
			],
			answer: { useModel: true, confidenceThreshold: 0.8 },
			actions: { nextRole: 'next', clickIntervalMs: 2 },
			navigation: { mode: 'paged' },
			prompts: {},
		},
	});
	await runner.start();
	const st = await settle(runner, 10000);
	assert.ok(ocrProgs.includes(N), `最后一题（第 ${N} 题）从未被识别，实际识别过: ${ocrProgs.join(',')}`);
	assert.equal(st.stats.handled, N, `应完成 ${N} 题，实际 ${st.stats.handled}`);
	assert.notEqual(st.pauseReason, 'verify_failed', '最后一题不应因「翻页验证失败」报错停下');
	await runner.stop();
});
