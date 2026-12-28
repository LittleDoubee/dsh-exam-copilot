/**
 * 练习界面的展示逻辑（纯函数，无 IO、无 React）：
 *  - 当前题从哪来（来源标签）
 *  - 这批题做到哪了
 *  - 做完一题之后，下一步按钮该是什么
 *
 * 抽出来是为了让「界面该显示什么」可以直接单测，而不是靠渲染测试去验证文案。
 * 前端 client.js 里有一份等价的内联实现（插件前端是单文件注入，不能 import 本模块），
 * 改这里必须同步改前端，test/tutor-view.test.mjs 会对两者做一致性检查。
 */

/** 来源 → 标签与是否「整批」。整批 = 一次读完全部题，只能上一题 / 下一题，不能「读下一题」。 */
export const ORIGINS = {
	web: { label: '网页', batch: false },
	desktop: { label: '桌面窗口', batch: false },
	file: { label: '文件', batch: true },
	image: { label: '图片', batch: true },
	paste: { label: '粘贴的文字', batch: true },
	bank: { label: '练习题库', batch: false },
	mistake: { label: '错题本', batch: true },
};

/** 来源是否是一次读完的整批。未知来源按实时来源处理。 */
export function isBatchOrigin(origin) {
	return ORIGINS[origin]?.batch === true;
}

/**
 * 当前来源的一行描述。
 * @param {{origin?:string, fileName?:string}|null} cur 当前题
 * @param {{list:Array,cursor:number}|null} queue 一次读到的多题队列
 * @returns {{label:string, detail:string, progress:string}}
 */
export function describeSource(cur, queue) {
	if (!cur) return { label: '', detail: '', progress: '' };
	const o = ORIGINS[cur.origin] ?? ORIGINS.bank;
	const detail = cur.fileName ? String(cur.fileName) : '';
	const progress = queue && queue.list?.length > 1 ? `第 ${queue.cursor + 1} / ${queue.list.length} 题` : '';
	return { label: o.label, detail, progress };
}

/**
 * 一题做完之后，下一步该给什么。只会返回一种动作，界面不再并排摆几个相近的按钮。
 *  - prev   队列里有上一题
 *  - next   队列里还有下一题（带进度）
 *  - 队列走完后：整批来源 → done（提示换来源）；题库题 → draw（抽下一题）；网页 / 桌面 → read（读下一题）
 */
export function nextAction(cur, queue) {
	const out = { prev: !!(queue && queue.cursor > 0), next: null, tail: null };
	if (queue && queue.cursor < queue.list.length - 1) {
		out.next = { label: `下一题（${queue.cursor + 2} / ${queue.list.length}）`, to: queue.cursor + 1 };
		return out;
	}
	if (!cur) return out;
	if (cur.bankId && !cur.matchedRead) out.tail = { kind: 'draw', label: '下一题' };
	else if (isBatchOrigin(cur.origin)) out.tail = { kind: 'done', text: (queue ? '这批题已做完。' : '这道题做完了。') + '要继续请去「读题来源」换一份题。' };
	else out.tail = { kind: 'read', label: '读下一题' };
	return out;
}

/** 做题页没有题时的引导：根据有没有题库给不同的下一步。 */
export function emptyHint({ hasBank = false } = {}) {
	return hasBank
		? '还没有题。去「读题来源」读取页面 / 窗口 / 文件 / 图片里的题，或直接从练习题库抽一道。'
		:'还没有题。去「读题来源」读取页面 / 窗口 / 文件 / 图片里的题；想用标准答案判分，先在「练习题库」建库并导入。';
}
