// 悬浮窗视图模型：把 Runner 快照翻译成"屏幕上要显示什么"。
//
// 为什么单独成模块（而不是留在 index.js 的闭包里）：
//   这段逻辑有真实的判断分支（暂停原因文案、倒计时配色阈值、答案来源标注），
//   而悬浮窗本身是原生窗口、没法在单测里断言。抽成纯函数后可以脱离
//   宿主、脱离 tkinter 直接测 —— 与 core/ 其它模块同一套约定（零 ctx）。
//
// 安全边界（刻意如此）：
//   只出"题号 / 状态 / 答案 / 剩余时间"。
//   **不放题干原文、不放截图、不放配置项** —— 考试时这块屏幕可能被共享
//   或录制，题干和选项出现在悬浮窗上等于把卷子播出去。

import { answerModeOf } from './tutor.js';

/** 暂停原因 → 人话。用户看不懂 low_confidence 这种内部代号。 */
export const PAUSE_TEXT = {
	low_confidence: '置信度不足，请人工确认',
	unknown_question: '无法确定答案，请人工处理',
	verify_failed: '连续验证失败，已暂停',
	submit_gate: '等待确认交卷',
	error: '运行出错，已暂停',
	panic: '已急停',
	budget: '预算已用尽',
	user: '已暂停',
};

/** 悬浮窗步骤流最多显示的行数。 */
export const STEPS_MAX = 6;

/** 单行步骤最长字数，超出截断（悬浮窗宽度有限）。 */
export const STEP_MAX_CHARS = 34;

/**
 * 把一条运行日志转成悬浮窗步骤行；不该上悬浮窗的返回 null。
 * 只认 Runner 的 [run] 日志，去掉前缀与 (info) 等级后缀，并做长度截断。
 */
export function toStepLine(msg) {
	const s = String(msg ?? '');
	if (!s.startsWith('[run] ')) return null;
	let t = s.slice(6).replace(/\s*\((info|warn|error)\)$/, '').replace(/^\[状态\]\s*/, '');
	// 决策行带坐标明细，悬浮窗只留摘要
	t = t.replace(/，选项坐标=.*$/, '').replace(/（click_point@[^）]*）/, '');
	if (t.length > STEP_MAX_CHARS) t = t.slice(0, STEP_MAX_CHARS - 1) + '…';
	return t;
}

/** 剩余时间分级阈值（秒）。 */
export const TIMER_WARN_SECONDS = 300; // 5 分钟：变黄 + 提示
export const TIMER_DANGER_SECONDS = 60; // 1 分钟：变红 + 强提示

/** 秒 → "mm:ss" 或 "h:mm:ss"。负数/非数字返回 ''。 */
export function formatClock(seconds) {
	if (!Number.isFinite(seconds) || seconds < 0) return '';
	const total = Math.floor(seconds);
	const hh = Math.floor(total / 3600);
	const mm = Math.floor((total % 3600) / 60);
	const ss = total % 60;
	const pad = (n) => String(n).padStart(2, '0');
	return hh > 0 ? `${hh}:${pad(mm)}:${pad(ss)}` : `${pad(mm)}:${pad(ss)}`;
}

/** 剩余时间等级：normal / warn / danger。 */
export function timerLevel(seconds) {
	if (!Number.isFinite(seconds) || seconds < 0) return 'normal';
	if (seconds <= TIMER_DANGER_SECONDS) return 'danger';
	if (seconds <= TIMER_WARN_SECONDS) return 'warn';
	return 'normal';
}

/** 答案来源标注。用户要能分辨"题库命中"和"模型猜的"。 */
export function answerSourceLabel(source) {
	const s = String(source ?? '');
	if (s.startsWith('bank:')) {
		const conf = s.slice(5);
		if (conf === 'high') return '题库高置信';
		if (conf === 'medium-high') return '题库中高置信';
		return '题库';
	}
	if (s === 'model') return '模型';
	if (s === 'manual') return '人工';
	return '';
}

/**
 * 构造悬浮窗状态。
 *
 * @param {object} snap Runner.snapshot()（可为 null）
 * @param {object} extra { modeLabel, timerSeconds }
 */
export function buildOverlayState(snap, extra = {}) {
	const run = snap?.run ?? 'idle';
	const paused = run === 'paused';
	const done = run === 'done' || run === 'stopped';
	const timerSeconds = Number.isFinite(extra.timerSeconds) ? extra.timerSeconds : null;

	const prog = Array.isArray(snap?.current?.prog) ? snap.current.prog : null;
	const handled = Number(snap?.stats?.handled ?? 0);
	const failed = Number(snap?.stats?.failed ?? 0);

	let title = extra.modeLabel || '考试助手';
	if (done) title = '考试助手 · 已结束';
	else if (paused) title = '考试助手 · 已暂停';

	const noteParts = [];
	if (paused && snap?.pauseReason) {
		noteParts.push(PAUSE_TEXT[snap.pauseReason] ?? String(snap.pauseReason));
	}
	if (done) noteParts.push('已完成。核对完待复核后点「停止并返回」退出');

	const level = timerLevel(timerSeconds);
	// 时间提醒优先级最高：它会盖掉普通 note
	if (level === 'danger') noteParts.unshift('⚠ 剩余时间不足 1 分钟！');
	else if (level === 'warn') noteParts.unshift('⚠ 剩余时间不足 5 分钟');

	return {
		run,
		title,
		prog,
		handled,
		failed,
		answer: snap?.answer ?? null,
		answerSource: answerSourceLabel(snap?.source),
		note: noteParts.join(' · '),
		timerText: formatClock(timerSeconds),
		timerLevel: level,
		done,
		// 步骤流：最近几步进度（读题 / 题库 / 模型 / 点击 / 翻页），旧的在上、新的在下。
		// 只放步骤摘要，不放题干原文（见文件头安全边界）。
		steps: Array.isArray(extra.steps) ? extra.steps.slice(-STEPS_MAX) : [],
		// 步骤轨道：当前题固定 5 步（status: todo/active/done/warn/skip）。
		// startedAt 交给悬浮窗自己计秒，插件不必每秒推送。
		track: snap?.track
			? {
					prog: snap.track.prog ?? null,
					qtype: snap.track.qtype ?? '',
					steps: (snap.track.steps ?? []).map((s) => ({
						label: s.label,
						status: s.status,
						detail: String(s.detail ?? '').slice(0, STEP_MAX_CHARS),
						startedAt: s.startedAt || 0,
					})),
			  }
			: null,
		// 已答历史：运行中悬浮窗只显示最近 3 题；暂停/结束后可用滚轮翻看全部（最多 50）
		history: (snap?.history ?? []).slice(-50).map((h) => ({
			prog: h.prog ?? null,
			answer: h.answer ?? null,
			// 别截太短：「模型 deepseek-chat 0.92」截到 20 字会把 0.92 截成 0.9
		source: String(h.source ?? '').slice(0, 40),
			review: Boolean(h.review),
			// 题干序号不符而跳过的题：显示为「待确认」，与已答/未答区分开
			needsReview: Boolean(h.needsReview),
			reason: String(h.reason ?? '').slice(0, 60),
		})),
		// 待复核：悬浮窗只要数量和清单（字母 / 来源 / 置信度，不含题干）
		reviewCount: (snap?.reviews ?? []).length,
		reviews: (snap?.reviews ?? []).map((r) => ({
			no: Array.isArray(r.prog) ? r.prog[0] : r.seq,
			qtype: r.qtype ?? '',
			answer: r.answer ?? null,
			source: String(r.source ?? '').slice(0, 40),
			confidence: r.confidence ?? null,
		})),
	};
}

/**
 * 构造练习辅助悬浮窗状态。
 *
 * 与 buildOverlayState 的安全边界刻意相反：那边不放题干（怕被共享屏幕录进去，
 * 引擎自己在点击作答）；这里**必须放题干 + 选项**——用户在外部网页/软件里
 * 自己作答，悬浮窗不显示题目就完全失去存在意义。
 *
 * 兼容旧签名：question + extra（source/prog/selected/graded/hintText/hintFrom/
 * explanation/explainFrom/done/note，可选 hints 数组）。实际视图由
 * buildTutorSessionView 统一构造，字段契约只在那一处定义。
 *
 * 免责说明统一在这里组好文字再交给悬浮窗显示（Python 侧只贴文字、不做业务判断，
 * 见 tutor_overlay.py._render 的约定）——不能让用户以为悬浮窗里出现的"正确答案"
 * 和"解析"都和练习题库一样可靠；没有命中题库时，那只是模型的猜测。
 *
 * @param {object|null} question {qtype, stem, options:[{letter,text}]}，没题时传 null
 * @param {object} extra 视图字段（见 buildTutorSessionView）
 */
export function buildTutorOverlayState(question, extra = {}) {
	return buildTutorSessionView({ ...extra, question }, {});
}

/** 模型来源的免责说明：未命中题库时，模型给出的判分/提示/解析都要带上。 */
export const MODEL_CAVEAT = '（模型判断，仅供参考，不保证正确）';

/** 练习悬浮窗在选项区直接展示的选项条数；超出部分由悬浮窗提示折叠/滚动。 */
export const TUTOR_VISIBLE_OPTIONS = 8;

/** 分级提示的段标题：1~3 为累积提示，4 为完整解析。 */
export const TUTOR_HINT_LABELS = {
	1: '① 思路方向',
	2: '② 关键线索',
	3: '③ 分步讲解',
	4: '④ 完整解析',
};

/** 单飞进行中的忙碌文案（空串表示空闲）。 */
export const TUTOR_BUSY_TEXT = {
	grade: '正在判分…',
	hint: '正在生成提示…',
	explain: '正在获取解析…',
	next: '正在读取下一题…',
};

function appendTutorCaveat(text, from) {
	const t = String(text ?? '');
	return t && from === 'model' ? `${t}\n${MODEL_CAVEAT}` : t;
}

/** 按作答模式生成可点击的选项列表：判断题恒为「对/错」，不依赖页面是否带 A/B 选项。 */
function buildTutorChoices(answerMode, options) {
	if (answerMode === 'judge') {
		return [
			{ value: '对', label: '对', text: '' },
			{ value: '错', label: '错', text: '' },
		];
	}
	if (answerMode === 'single' || answerMode === 'multi') {
		return options.map((o, i) => {
			const value = String(o.letter || String.fromCharCode(65 + i));
			return { value, label: value, text: String(o.text ?? '') };
		});
	}
	return [];
}

/**
 * 归一化 1~3 级提示：只留合法级别，同级别后者覆盖前者，按 level 升序。
 * 空文本不进入面板，避免显示一行只有标题的提示。
 */
function normalizeTutorHints(raw) {
	const byLevel = new Map();
	for (const h of Array.isArray(raw) ? raw : []) {
		const level = Number(h?.level);
		// 只接受整数 1/2/3；'1' 经 Number 转换可接受，1.5、0、4、'x' 等非整数或越界级别一律丢弃
		if (!Number.isInteger(level) || level < 1 || level > 3) continue;
		const text = String(h?.text ?? '');
		if (!text) continue;
		const from = String(h?.from ?? '');
		byLevel.set(level, {
			level,
			label: TUTOR_HINT_LABELS[level],
			text: appendTutorCaveat(text, from),
			from,
		});
	}
	return [...byLevel.values()].sort((a, b) => a.level - b.level);
}

/**
 * 构造练习辅助会话的统一视图：悬浮窗帧、tutorOverlayStatus、面板镜像共用这一份字段。
 *
 * @param {object|null} session 会话状态（tutorSession 或 { question, source, prog, ... }）
 * @param {object} extra 覆盖字段（如 note）；也兼容旧调用把 selected/graded/hintText 等放在 extra 里
 * @returns {{
 *   run: 'active'|'idle'|'done', title: string, source: string, prog: number[]|null,
 *   qtype: string, stem: string, options: {letter:string,text:string}[], selected: string,
 *   answerMode: string, choices: {value:string,label:string,text:string}[],
 *   hintLevel: number, canHint: boolean, hiddenOptions: number,
 *   graded: {correct:boolean,correctAnswer:string,judgedBy:string,label:string,note:string}|null,
 *   hints: {level:number,label:string,text:string,from:string}[],
 *   explanation: string, hintPanel: string, hintText: string,
 *   busy: string, busyText: string, done: boolean, note: string
 * }}
 */
export function buildTutorSessionView(session, extra = {}) {
	const src = session ?? {};
	const question = src.question ?? null;
	const done = Boolean(extra.done ?? src.done);
	const run = done ? 'done' : question ? 'active' : 'idle';
	const options = (Array.isArray(question?.options) ? question.options : [])
		.filter((o) => o && typeof o === 'object')
		.map((o) => ({ letter: String(o.letter ?? ''), text: String(o.text ?? '') }));
	const answerMode = question ? answerModeOf(question) : '';
	const choices = buildTutorChoices(answerMode, options);
	const rawHintLevel = Number(src.hintLevel ?? 0);
	const hintLevel = Number.isFinite(rawHintLevel) ? Math.min(4, Math.max(0, Math.trunc(rawHintLevel))) : 0;
	const canHint = Boolean(question) && !done && hintLevel < 3;
	const hiddenOptions = Math.max(0, options.length - TUTOR_VISIBLE_OPTIONS);
	const gradedRaw = src.graded ?? null;
	const gradedSource = String(gradedRaw?.source ?? '');
	const graded = gradedRaw
		? {
				correct: Boolean(gradedRaw.correct),
				correctAnswer: String(gradedRaw.correctAnswer ?? gradedRaw.expected ?? ''),
				judgedBy: gradedSource === 'bank' || gradedSource === 'model' ? gradedSource : '',
				label: gradedSource === 'bank' ? '题库标准答案' : gradedSource === 'model' ? '模型判断 · 仅供参考' : '',
				note: gradedSource === 'model' ? MODEL_CAVEAT : '',
		  }
		: null;
	const hints = normalizeTutorHints(src.hints);
	const explanation = appendTutorCaveat(src.explanation, src.explainFrom);
	// hints 为空时回退旧的单条 hintText，保持旧客户端/旧调用可读
	const hintText = hints.length > 0
		? hints[hints.length - 1].text
		: appendTutorCaveat(src.hintText, src.hintFrom);
	const panelParts = hints.map((h) => `${h.label}：${h.text}`);
	if (explanation) panelParts.push(`${TUTOR_HINT_LABELS[4]}：${explanation}`);
	const rawBusy = String(src.busy ?? '');
	const busy = Object.prototype.hasOwnProperty.call(TUTOR_BUSY_TEXT, rawBusy) ? rawBusy : '';
	return {
		run,
		title: '练习辅助',
		source: String(src.source ?? ''),
		prog: Array.isArray(src.prog) ? src.prog : null,
		qtype: String(question?.qtype ?? ''),
		stem: String(question?.stem ?? ''),
		options,
		answerMode,
		choices,
		hintLevel,
		canHint,
		hiddenOptions,
		selected: String(src.selected ?? ''),
		graded,
		hints,
		explanation,
		hintPanel: panelParts.join('\n\n'),
		hintText,
		busy,
		busyText: busy ? TUTOR_BUSY_TEXT[busy] : '',
		done,
		note: String(extra.note ?? src.note ?? ''),
	};
}
