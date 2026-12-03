import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { assessCandidateSanity, buildQuestion, buildQuestions, collectPage, estimateQuestionPitch, filterNonQuestionGroups, normalizeQType, parseProgress, parseStemOrdinal, RE_OPTION_HEAD, textGroupWindow } from '../lib/core/web-extract.js';

const fx = (n) => readFileSync(fileURLToPath(new URL(`./fixtures/${n}`, import.meta.url)), 'utf8');
const R = (x, y) => ({ x, y, w: 100, h: 20 });

// collectPage() 在众合页面上的输出形态（字段与真实页面一致，坐标为示意）
function zhongheRaw({ type, name, stem, opts, section }) {
	return {
		dpr: 1,
		navMax: 10,
		controlGroups: [
			{ name: '', type: 'checkbox', controls: [{ letter: '', label: '标记', visible: true, covered: false, rect: R(500, 1400) }] },
			{
				name, type,
				controls: ['A', 'B', 'C', 'D'].map((l, i) => ({ letter: l, label: l, visible: true, covered: false, rect: R(1400 + i * 60, 1480) })),
			},
		],
		textGroups: [{ visible: true, rect: R(570, 600), stem, items: opts.map((t, i) => ({ text: t, visible: true, rect: R(570, 600 + i * 60) })) }],
		headings: [
			{ text: '单项选择题\n\n1*\n2*\n3*\n4*\n5', y: 370 },
			{ text: '单项选择题', y: 370 },
			{ text: '多项选择题\n\n6*\n7*', y: 520 },
			{ text: '多项选择题', y: 520 },
			{ text: section, y: 430 },
		],
		progressTexts: [/第\s*\d+\s*题/.exec(fx(type === 'radio' ? 'zhonghe-q1.html' : 'zhonghe-q6.html'))[0]],
	};
}

const pOpts = (html) => [...html.matchAll(/<p>([A-D]\.[^<]+)<\/p>/g)].map((m) => m[1]);
const stemOf = (html) => /e1NVmFEclPKzadevSDfY8A==">([^<]+)</.exec(html)[1];

test('众合第1题：radio 单选，过滤「标记」，四选项配对', () => {
	const html = fx('zhonghe-q1.html');
	const r = buildQuestion(zhongheRaw({ type: 'radio', name: 'question37081', stem: stemOf(html), opts: pOpts(html), section: '一、单项选择题。每题所设选项中只有一个正确答案' }));
	assert.equal(r.ok, true, r.reasons.join(';'));
	assert.equal(r.question.qtype, 'single');
	assert.equal(r.question.qtypeHintAgrees, true);
	assert.deepEqual(r.question.opts.map((o) => o.letter), ['A', 'B', 'C', 'D']);
	assert.match(r.question.opts[1].text, /^中国法的现代化进程始于19世纪末/);
	assert.match(r.question.stem, /^关于法律发展的路径与特征/);
	assert.deepEqual(r.question.prog, [1, 10]);
	assert.equal(r.question.questionKey, 'question37081');
	assert.ok(r.question.opts.every((o) => o.click));
});

test('众合第6题：checkbox 多选，导航里的「单项选择题」不干扰', () => {
	const html = fx('zhonghe-q6.html');
	const r = buildQuestion(zhongheRaw({ type: 'checkbox', name: 'question37082', stem: stemOf(html), opts: pOpts(html), section: '二、多项选择题。每题所设选项中至少有两个正确答案' }));
	assert.equal(r.ok, true, r.reasons.join(';'));
	assert.equal(r.question.qtype, 'multi');
	assert.equal(r.question.qtypeHintAgrees, true);
	assert.equal(r.question.opts.length, 4);
	assert.deepEqual(r.question.prog, [6, 10]);
});

test('无原生控件时，题型取离题目最近的分段标题而非导航分组', () => {
	const html = fx('zhonghe-q6.html');
	const raw = zhongheRaw({ type: 'checkbox', name: 'q', stem: stemOf(html), opts: pOpts(html), section: '二、多项选择题。每题所设选项中至少有两个正确答案' });
	raw.controlGroups = [];
	const r = buildQuestion(raw);
	assert.equal(r.question.qtype, 'multi');
	assert.equal(r.ok, false); // 没有可点击控件，不能直接放行
});

test('控件被遮挡 → 不自洽', () => {
	const html = fx('zhonghe-q1.html');
	const raw = zhongheRaw({ type: 'radio', name: 'q', stem: stemOf(html), opts: pOpts(html), section: '' });
	raw.controlGroups[1].controls[2].covered = true;
	const r = buildQuestion(raw);
	assert.equal(r.ok, false);
	assert.ok(r.reasons.some((x) => x.includes('C') && x.includes('遮挡')));
});

test('控件与正文数量不一致 → 不自洽', () => {
	const html = fx('zhonghe-q1.html');
	const raw = zhongheRaw({ type: 'radio', name: 'q', stem: stemOf(html), opts: pOpts(html).slice(0, 3), section: '' });
	assert.equal(buildQuestion(raw).ok, false);
});

test('选项头：常见分隔符都认，"A股" 不认', () => {
	for (const s of ['A.x', 'A、x', 'A，x', 'A,x', 'A：x', '(A) x', '（B）x', 'C．x']) assert.ok(RE_OPTION_HEAD.test(s), s);
	assert.ok(!RE_OPTION_HEAD.test('A股市场'));
});

// 真实复现：mock/struct-filter.html 的选项是 <span class="letter">A</span><span>书面形式</span>，
// innerText 拼接后是 "A书面形式"——半角字母直接跟汉字、完全没有分隔符。RE_OPTION_HEAD 认不出
// 这种写法（和 "A股市场" 结构相同，正则层面无法区分），导致 collectTextGroups() 把它漏掉，
// 表现为"控件 4 个，正文 3 个"的不自洽。真实考试系统确认存在的变种是半角字母+分隔符
// （含空格）、全角字母+分隔符、全角字母+任意内容（含直接跟汉字）——这些都要认；
// "半角字母+汉字完全无分隔符"不在支持范围内（和"A股"结构相同，无法安全区分）。
test('选项头：半角字母+空格、全角字母的各种变种都要认', () => {
	for (const s of ['A 书面形式', 'Ａ 书面形式', 'Ａ－书面形式', 'Ａ·书面形式', 'Ａ书面形式', 'ａ 书面形式']) {
		assert.ok(RE_OPTION_HEAD.test(s), `应该认出：${s}`);
	}
	// 半角字母+汉字完全无分隔符：维持不支持（和 "A股" 结构相同，正则无法安全区分）
	assert.ok(!RE_OPTION_HEAD.test('A书面形式'), '半角字母无分隔符直连汉字不应被认出（避免 "A股" 类误判）');
});

test('题型归一化与题号', () => {
	assert.equal(normalizeQType('1、单项选择题'), 'single');
	assert.equal(normalizeQType('二、多项选择题'), 'multi');
	assert.equal(normalizeQType('不定项选择'), 'multi');
	assert.equal(normalizeQType('判断题'), 'judge');
	assert.deepEqual(parseProgress('4/72'), { index: 4, total: 72 });
	assert.deepEqual(parseProgress('第 1 题'), { index: 1, total: null });
	assert.equal(parseProgress('答题耗时:00:03:03'), null);
});

// ── 语义过滤：排除非考题候选（姓名填写框、部门选择框等）────────────────

/** 一个最简单的"4 选项单选"控件组，可见、字母连续 */
function optionGroup(letters = ['A', 'B', 'C', 'D'], labels) {
	return {
		name: 'q',
		type: 'radio',
		controls: letters.map((l, i) => ({
			letter: l,
			label: labels ? labels[i] : `${l}. 这是一个足够长的正式选项陈述句用于配对测试`,
			visible: true,
			covered: false,
			rect: { x: 100, y: 100 + i * 60, w: 100, h: 20 },
		})),
	};
}

/** 一个用 radio+字母实现、但其实是"部门选择"这类非考题字段的候选组 */
function deptGroup() {
	return optionGroup(['A', 'B', 'C'], ['A.部门：研发部', 'B.部门：市场部', 'C.部门：财务部']);
}

function minimalRaw(controlGroups) {
	return { dpr: 1, navMax: 0, controlGroups, textGroups: [], headings: [], progressTexts: [] };
}

test('filterNonQuestionGroups：关键词表为空时原样返回，不过滤', () => {
	const groups = [deptGroup()];
	assert.deepEqual(filterNonQuestionGroups(groups, []), groups);
	assert.deepEqual(filterNonQuestionGroups(groups, undefined), groups);
});

test('filterNonQuestionGroups：命中关键词的短字段组被过滤', () => {
	const groups = [deptGroup(), optionGroup()];
	const kept = filterNonQuestionGroups(groups, ['部门']);
	assert.equal(kept.length, 1);
	assert.notEqual(kept[0], groups[0]); // 剩下的是正常选项组，不是部门组
});

test('filterNonQuestionGroups：假阳性保护——长句命中关键词不误杀', () => {
	// 选项正文很长，恰好包含"部门"二字（如"所属部门填写错误的说法是"），
	// 不应被当成字段名过滤掉
	const group = optionGroup(['A', 'B', 'C', 'D'], [
		'A. 所属部门填写错误的说法是关于劳动合同的描述',
		'B. 与部门无关的另一种正式表述用于占位对齐长度',
		'C. 第三个选项同样是完整陈述句不涉及字段名误判',
		'D. 第四个选项继续保持陈述句风格避免长度过短',
	]);
	const kept = filterNonQuestionGroups([group], ['部门']);
	assert.equal(kept.length, 1, '长句命中关键词不应整组过滤');
});

test('filterNonQuestionGroups：组内过半才算非考题，不是见一个就杀', () => {
	// 4 个选项里只有 1 个短字段命中关键词（可能是巧合），不应整组过滤
	const group = optionGroup(['A', 'B', 'C', 'D'], [
		'A.部门', // 短，命中关键词
		'B. 这是一个足够长的正式选项陈述句用于配对测试',
		'C. 这是一个足够长的正式选项陈述句用于配对测试',
		'D. 这是一个足够长的正式选项陈述句用于配对测试',
	]);
	const kept = filterNonQuestionGroups([group], ['部门']);
	assert.equal(kept.length, 1, '占比未过半，不应整组过滤');
});

test('filterNonQuestionGroups：groupLabel 命中关键词时整组过滤——即使选项正文完全不含关键词', () => {
	// 复现验收页真实场景：字段标题（"所属部门（请选择）"）在选项之外，
	// 选项正文本身是"研发部""市场部""财务部"，不含"部门"二字——
	// 逐项判断永远匹配不到，必须靠 groupLabel 这个组级信号来过滤。
	const group = {
		...optionGroup(['A', 'B', 'C'], ['A.研发部', 'B.市场部', 'C.财务部']),
		groupLabel: '所属部门（请选择）',
	};
	const kept = filterNonQuestionGroups([group, optionGroup()], ['部门']);
	assert.equal(kept.length, 1);
	assert.notEqual(kept[0], group, '命中 groupLabel 的部门组应被过滤，剩下的是正常选项组');
});

test('filterNonQuestionGroups：长题干被取作 groupLabel 时不得整组剔除（含关键词也只是正文语义）', () => {
	// groupTitleOf 取的是控件组容器内的整段文本，题干正文常常也被它取到：
	// 「关于劳动合同中部门调岗的说法，下列哪一项是正确的？」含关键词"部门"，
	// 但它是一句完整题干，不是字段标题——仅凭 includes 命中就整组删除会把
	// 真正的考题候选清零，导致零候选、回退 OCR、最终转人工。
	const stem = '关于劳动合同中部门调岗的说法，下列哪一项是正确的？';
	assert.ok(stem.length > 12, '前提：该题干长度超过短字段阈值');
	const group = {
		...optionGroup(['A', 'B', 'C', 'D'], [
			'A. 用人单位可单方调岗',
			'B. 必须协商一致并书面变更',
			'C. 只需口头通知即可',
			'D. 调岗后劳动合同自动解除',
		]),
		groupLabel: stem,
	};
	const kept = filterNonQuestionGroups([group], ['部门', '姓名']);
	assert.equal(kept.length, 1, '长题干命中关键词不得整组剔除');
	assert.equal(kept[0], group, '应原样保留该选项组');
});

test('filterNonQuestionGroups：groupLabel 恰好等于短字段阈值时仍按字段标题过滤（边界不退化）', () => {
	// 12 字是"短字段标题"的上限：<= 12 一律按字段标题处理，
	// 保证「字段标题落在选项正文之外」这条过滤能力在边界处不丢失。
	const label = '所属部门及岗位名称说明栏'; // 12 字
	assert.equal(label.length, 12, '前提：该标题正好等于阈值');
	const group = {
		...optionGroup(['A', 'B', 'C'], ['A.研发部', 'B.市场部', 'C.财务部']),
		groupLabel: label,
	};
	const kept = filterNonQuestionGroups([group, optionGroup()], ['部门']);
	assert.equal(kept.length, 1);
	assert.notEqual(kept[0], group, '阈值内的字段标题命中关键词仍应整组过滤');
});

test('filterNonQuestionGroups：groupLabel 为空时退回逐项判断（旧逻辑兜底不受影响）', () => {
	// 没有独立组标题（如真实考题选项组本身），groupLabel 为空字符串/undefined，
	// 应该走原来的「短字段 + 占比过半」逐项统计，不应因为新逻辑而误判。
	const group = { ...deptGroup(), groupLabel: '' };
	const kept = filterNonQuestionGroups([group, optionGroup()], ['部门']);
	assert.equal(kept.length, 1, 'groupLabel 为空时应退回逐项判断，仍能过滤掉旧版 deptGroup');
});

test('buildQuestion：零候选时 suggestScroll 为 zero', () => {
	const r = buildQuestion(minimalRaw([]));
	assert.equal(r.ok, false);
	assert.equal(r.suggestScroll, 'zero');
	assert.ok(r.reasons.some((x) => x.includes('没有可见的选项控件组')));
});

test('buildQuestion：混入部门候选组、未配置关键词表时退化为 multi', () => {
	const raw = minimalRaw([deptGroup(), optionGroup()]);
	const r = buildQuestion(raw);
	assert.equal(r.ok, false);
	assert.equal(r.suggestScroll, 'multi');
});

test('buildQuestion：配置了关键词表后，部门候选组被过滤，恢复可用', () => {
	const raw = minimalRaw([deptGroup(), optionGroup()]);
	raw.textGroups = [{
		visible: true,
		rect: { x: 100, y: 50, w: 400, h: 40 },
		stem: '这是一道用于验证语义过滤生效的测试题干，长度足够通过校验',
		items: ['A', 'B', 'C', 'D'].map((l, i) => ({
			text: `${l}. 这是一个足够长的正式选项陈述句用于配对测试`,
			visible: true,
			rect: { x: 100, y: 100 + i * 60, w: 100, h: 20 },
		})),
	}];
	const r = buildQuestion(raw, ['部门', '姓名', '工号']);
	assert.equal(r.ok, true, r.reasons.join(';'));
	assert.equal(r.suggestScroll, false);
	assert.equal(r.question.opts.length, 4);
});

test('buildQuestion：无原始数据时 suggestScroll 为 false（不建议滚动，是真的没数据）', () => {
	const r = buildQuestion(null);
	assert.equal(r.ok, false);
	assert.equal(r.suggestScroll, false);
});

// ── 真实复现的 bug：groupTitleOf 误吞"紧邻候选组"的标题 ──────────────
// 场景：非考题候选组（如"所属部门"单选干扰）紧跟在真题选项组前面，两者是
// DOM 平级兄弟（真实页面常见布局：干扰字段插在题干和选项之间）。
// 修复前：groupTitleOf 对真题组返回"所属部门（请选择）A.研发部…"（把整个
// 干扰组的文字当成了自己的标题），一旦关键词表命中"部门"，真题组也被一起
// 误杀——两个候选组全部被过滤，变成 suggestScroll:'zero'，而不是预期的
// 'multi'（关键词表为空时）或"仅保留真题组"（配置了关键词表时）。
// 这里直接测 collectPage()（不是 buildQuestion()），因为 bug 发生在
// DOM 采集阶段的 groupTitleOf，buildQuestion() 测不到这一层。
function miniDom(nodes) {
	// 最小 DOM：只实现 collectPage() 实际用到的、且本用例需要的子集。
	function flatten(root) {
		const out = [];
		const walk = (n) => { out.push(n); for (const c of n.children) walk(c); };
		walk(root);
		return out;
	}
	return { flatten };
}
function makeNode(tag, { text = '', attrs = {} } = {}) {
	const node = {
		tagName: tag.toUpperCase(), _attrs: attrs, _text: text, children: [],
		parentElement: null, previousElementSibling: null, nextElementSibling: null,
		type: attrs.type || '', name: attrs.name || '', value: attrs.value || '', checked: !!attrs.checked,
		_rect: { left: 0, top: 0, width: 300, height: 20 },
		getBoundingClientRect() { return this._rect; },
		getAttribute(k) { return this._attrs[k] ?? null; },
		get innerText() { return this._text || this.children.map((c) => c.innerText).join(''); },
		get textContent() { return this.innerText; },
		contains(other) { let n = other; while (n) { if (n === this) return true; n = n.parentElement; } return false; },
		closest(sel) {
			let n = this;
			while (n) {
				if (sel === 'label' && n.tagName === 'LABEL') return n;
				if (sel === '.meta-field' && n._attrs.class === 'meta-field') return n;
				if (sel === 'label,span' && (n.tagName === 'LABEL' || n.tagName === 'SPAN')) return n;
				n = n.parentElement;
			}
			return null;
		},
		querySelector(sel) {
			if (sel !== 'input,[role=radio],[role=checkbox]') return null;
			const all = [];
			const walk = (n) => { all.push(n); for (const c of n.children) walk(c); };
			walk(this);
			return all.find((n) => n !== this && n.tagName === 'INPUT') || null;
		},
	};
	return node;
}
function appendChildren(parent, ...kids) {
	let prev = parent.children[parent.children.length - 1] || null;
	for (const k of kids) {
		k.parentElement = parent;
		k.previousElementSibling = prev;
		if (prev) prev.nextElementSibling = k;
		prev = k;
		parent.children.push(k);
	}
	return parent;
}
function runCollectPage(rootNode, keywords) {
	const all = []; (function walk(n) { all.push(n); for (const c of n.children) walk(c); })(rootNode);
	const inputs = all.filter((n) => n.tagName === 'INPUT');
	const sandboxDocument = {
		querySelectorAll(sel) {
			if (sel === '*') return all;
			if (sel === 'input[type=radio],input[type=checkbox],[role=radio],[role=checkbox]') return inputs;
			if (sel === 'p,div,li,span,label,td' || sel === 'p,div,span,h1,h2,h3,h4,li' || sel === 'div,li,span,a,button') {
				return all.filter((n) => n.tagName !== 'INPUT');
			}
			return [];
		},
		elementFromPoint() { return null; },
	};
	const sandboxWindow = { devicePixelRatio: 1, outerWidth: 1000, innerWidth: 1000, outerHeight: 800, innerHeight: 800, screenX: 0, screenY: 0 };
	const sandboxLocation = { href: 'about:test' };
	const sandboxGetComputedStyle = () => ({ visibility: 'visible', display: 'block', opacity: '1' });
	// eslint-disable-next-line no-new-func
	const fn = new Function(
		'document', 'window', 'location', 'getComputedStyle',
		`return (${collectPage.toString()})(${JSON.stringify(keywords ?? [])});`
	);
	return fn(sandboxDocument, sandboxWindow, sandboxLocation, sandboxGetComputedStyle);
}

function buildDeptAndQuestionDom() {
	// .meta-field（部门干扰组）紧跟在 #opts（真题组）前面，两者是平级兄弟——
	// 和真实验收页 mock/struct-filter.html 第1题的布局完全一致。
	const stem = makeNode('div', { text: '1. 根据《劳动合同法》，用人单位与劳动者订立劳动合同，应当以下列哪种方式为准？', attrs: { class: 'stem' } });

	const metaLabel = makeNode('div', { text: '所属部门（请选择）', attrs: { class: 'meta-label' } });
	const deptLabels = ['A.研发部', 'B.市场部', 'C.财务部'].map((text, i) => {
		const radio = makeNode('input', { attrs: { type: 'radio', name: 'dept1', value: 'ABC'[i] } });
		const lbl = makeNode('label', {});
		appendChildren(lbl, radio, makeNode('span', { text }));
		return lbl;
	});
	const metaField = makeNode('div', { attrs: { class: 'meta-field' } });
	appendChildren(metaField, metaLabel, ...deptLabels);

	const optLabels = [['A', '书面形式'], ['B', '口头形式'], ['C', '均可，无强制要求'], ['D', '微信聊天记录即可']].map(([letter, body]) => {
		const radio = makeNode('input', { attrs: { type: 'radio', name: 'q1', value: letter } });
		const lbl = makeNode('label', { attrs: { class: 'opt' } });
		appendChildren(lbl, radio, makeNode('span', { text: letter, attrs: { class: 'letter' } }), makeNode('span', { text: body }));
		return lbl;
	});
	const optsBox = makeNode('div', { attrs: { class: 'opts', id: 'opts' } });
	appendChildren(optsBox, ...optLabels);

	const bodyBox = makeNode('div', { attrs: { class: 'body' } });
	appendChildren(bodyBox, stem, metaField, optsBox);
	return bodyBox;
}

test('collectPage：真题选项组紧邻非考题候选组时，不应误吞对方的 groupLabel', () => {
	const root = buildDeptAndQuestionDom();
	const result = runCollectPage(root, []);
	const q1 = result.controlGroups.find((g) => g.name === 'q1');
	const dept1 = result.controlGroups.find((g) => g.name === 'dept1');
	assert.ok(q1, '真题组必须被采集到');
	assert.ok(dept1, '部门干扰组必须被采集到');
	// 核心断言：真题组的 groupLabel 不应包含部门组的任何文字
	assert.ok(!q1.groupLabel.includes('研发部'), `真题组 groupLabel 不该混入部门组文字，实际：${q1.groupLabel}`);
	assert.ok(!q1.groupLabel.includes('所属部门'), `真题组 groupLabel 不该混入部门组标题，实际：${q1.groupLabel}`);
	assert.equal(dept1.groupLabel, '所属部门（请选择）');
});

test('collectPage + filterNonQuestionGroups：关键词表为空时两组都保留（multi），配置后仅保留真题组', () => {
	const root = buildDeptAndQuestionDom();

	const emptyKw = runCollectPage(root, []);
	const rawGroupsEmpty = emptyKw.controlGroups.filter((g) => g.controls.length >= 2 && g.controls.every((c) => /^[A-H]$/.test(c.letter)));
	const filteredEmpty = filterNonQuestionGroups(rawGroupsEmpty, []);
	assert.equal(filteredEmpty.length, 2, '关键词表为空时，两个候选组都应保留（multi 场景）');

	const withKw = runCollectPage(root, ['部门', '姓名', '工号', '联系方式', '手机号']);
	const rawGroupsWithKw = withKw.controlGroups.filter((g) => g.controls.length >= 2 && g.controls.every((c) => /^[A-H]$/.test(c.letter)));
	const filteredWithKw = filterNonQuestionGroups(rawGroupsWithKw, ['部门', '姓名', '工号', '联系方式', '手机号']);
	assert.equal(filteredWithKw.length, 1, '配置了关键词表后，应只剩真题组');
	assert.equal(filteredWithKw[0].name, 'q1');
});


/* ── 第 0 层：通用结构识别 ─────────────────────────────
 * 不认类名，只认结构：
 *   · 控件隐藏时向上找"有尺寸的可见祖先"作为点击代理
 *   · 选项文字取自"只承载这一个控件、且有文字"的祖先
 *   · 字母从文本前缀提取，整组都提不到时按 DOM 顺序赋 A/B/C…
 *   · 题干取容器内第一个控件之前最长的一段文本
 * 这些用例用一套更完整的沙箱（带 querySelectorAll / offsetWidth），
 * 因为新逻辑依赖它们做结构判定。
 */
function structNode(tag, { text = '', attrs = {}, rect = { left: 0, top: 0, width: 300, height: 20 }, hidden = false } = {}) {
	const node = {
		tagName: tag.toUpperCase(), _attrs: attrs, _text: text, children: [],
		parentElement: null, previousElementSibling: null, nextElementSibling: null,
		type: attrs.type || '', name: attrs.name || '', value: attrs.value || '', checked: !!attrs.checked,
		_rect: hidden ? { left: 0, top: 0, width: 0, height: 0 } : rect,
		_hidden: hidden,
		get offsetWidth() { return this._hidden ? 0 : this._rect.width; },
		get offsetHeight() { return this._hidden ? 0 : this._rect.height; },
		getBoundingClientRect() { return this._rect; },
		getAttribute(k) { return this._attrs[k] ?? null; },
		get innerText() { return this._text || this.children.map((c) => c.innerText).join(''); },
		get textContent() { return this.innerText; },
		contains(other) { let n = other; while (n) { if (n === this) return true; n = n.parentElement; } return false; },
		closest(sel) {
			let n = this;
			while (n) {
				const ok = sel.split(',').some((part) => {
					const p = part.trim();
					if (p === 'label') return n.tagName === 'LABEL';
					if (p === 'span') return n.tagName === 'SPAN';
					if (p === 'label,span') return n.tagName === 'LABEL' || n.tagName === 'SPAN';
					if (p.startsWith('.')) return n._attrs.class === p.slice(1);
					return false;
				});
				if (ok) return n;
				n = n.parentElement;
			}
			return null;
		},
		querySelector(sel) {
			const all = []; (function walk(n) { all.push(n); for (const c of n.children) walk(c); })(this);
			const match = (n) => {
				if (n === this) return false;
				if (/input\[type=radio\]/.test(sel) && n.tagName === 'INPUT' && n.type === 'radio') return true;
				if (/input\[type=checkbox\]/.test(sel) && n.tagName === 'INPUT' && n.type === 'checkbox') return true;
				if (/\[role=radio\]/.test(sel) && n._attrs.role === 'radio') return true;
				if (/\[role=checkbox\]/.test(sel) && n._attrs.role === 'checkbox') return true;
				if (sel === 'input,[role=radio],[role=checkbox]' && n.tagName === 'INPUT') return true;
				return false;
			};
			return all.find(match) || null;
		},
		querySelectorAll(sel) {
			const all = []; (function walk(n) { all.push(n); for (const c of n.children) walk(c); })(this);
			return all.filter((n) => {
				if (n === this) return false;
				if (sel === 'input[type=radio],input[type=checkbox],[role=radio],[role=checkbox]') {
					return n.tagName === 'INPUT' || n._attrs.role === 'radio' || n._attrs.role === 'checkbox';
				}
				return false;
			});
		},
	};
	return node;
}
function appendStruct(parent, ...kids) {
	let prev = parent.children[parent.children.length - 1] || null;
	for (const k of kids) {
		k.parentElement = parent;
		k.previousElementSibling = prev;
		if (prev) prev.nextElementSibling = k;
		prev = k;
		parent.children.push(k);
	}
	return parent;
}
function runStructPage(rootNode, keywords) {
	const all = []; (function walk(n) { all.push(n); for (const c of n.children) walk(c); })(rootNode);
	const CTRL = 'input[type=radio],input[type=checkbox],[role=radio],[role=checkbox]';
	const sandboxDocument = {
		querySelectorAll(sel) {
			if (sel === '*') return all;
			if (sel === CTRL) return all.filter((n) => n.tagName === 'INPUT' || n._attrs.role === 'radio' || n._attrs.role === 'checkbox');
			if (sel === 'p,div,li,span,label,td' || sel === 'p,div,span,h1,h2,h3,h4,li' || sel === 'div,li,span,a,button') {
				return all.filter((n) => n.tagName !== 'INPUT');
			}
			if (sel === 'button,a,[role=button]') return all.filter((n) => n.tagName === 'BUTTON' || n.tagName === 'A');
			if (sel === 'div,span') return all.filter((n) => n.tagName === 'DIV' || n.tagName === 'SPAN');
			return [];
		},
		elementFromPoint() { return null; },
	};
	const sandboxWindow = { devicePixelRatio: 1, outerWidth: 1000, innerWidth: 1000, outerHeight: 800, innerHeight: 800, screenX: 0, screenY: 0 };
	const sandboxLocation = { href: 'about:test' };
	const sandboxGetComputedStyle = (el) => ({
		visibility: 'visible',
		display: el && el._hidden ? 'none' : 'block',
		opacity: '1',
	});
	// eslint-disable-next-line no-new-func
	const fn = new Function('document', 'window', 'location', 'getComputedStyle',
		`return (${collectPage.toString()})(${JSON.stringify(keywords ?? [])});`);
	return fn(sandboxDocument, sandboxWindow, sandboxLocation, sandboxGetComputedStyle);
}

/** 造一个"input 隐藏、外层 div 承载字母与正文"的选项（自定义控件的常见写法） */
function hiddenInputOption({ name, value, letter, body, y, containerClass = 'opt-item' }) {
	const input = structNode('input', { attrs: { type: 'radio', name, value }, hidden: true });
	const dot = structNode('span', { rect: { left: 20, top: y, width: 18, height: 18 } });
	appendStruct(dot, input);
	const container = structNode('div', {
		text: `${letter}. ${body}`,
		attrs: { class: containerClass },
		rect: { left: 10, top: y, width: 400, height: 28 },
	});
	appendStruct(container, dot);
	return container;
}

test('第0层：input 隐藏时用外层可见容器取文字与字母', () => {
	// 控件本身 display:none、rect 全 0；字母与正文都在外层 div 上。
	const a = hiddenInputOption({ name: 'q3', value: '', letter: 'A', body: '一级市场', y: 100 });
	const b = hiddenInputOption({ name: 'q3', value: '', letter: 'B', body: '二级市场', y: 140 });
	const group = structNode('div', { attrs: { class: 'ui-controlgroup' } });
	appendStruct(group, a, b);
	const field = structNode('div', { attrs: { class: 'field' } });
	const label = structNode('div', { text: '1、证券发行市场又被称为（ ）。', rect: { left: 10, top: 40, width: 600, height: 24 } });
	appendStruct(field, label, group);

	const res = runStructPage(field, []);
	assert.equal(res.controlGroups.length, 1, '应识别出 1 个控件组');
	const g = res.controlGroups[0];
	assert.equal(g.name, 'q3');
	assert.equal(g.controls.length, 2);
	assert.deepEqual(g.controls.map((c) => c.letter), ['A', 'B'], '字母应从外层容器文本前缀提取');
	assert.match(g.controls[0].label, /一级市场/);
	assert.equal(g.controls[0].visible, true, '控件隐藏但外层容器可见，应判为可见');
	assert.ok(g.controls[0].rect && g.controls[0].rect.w > 0, '点击坐标应取可见容器的 rect');
});

test('第0层：字母前缀支持 A. / A、/ A) 三种写法', () => {
	const variants = [['A', 'A. 甲'], ['B', 'B、乙'], ['C', 'C) 丙']];
	const opts = variants.map(([letter, text], i) => {
		const input = structNode('input', { attrs: { type: 'radio', name: 'q1' }, hidden: true });
		const box = structNode('div', { text, rect: { left: 10, top: 100 + i * 30, width: 300, height: 24 } });
		appendStruct(box, input);
		return box;
	});
	const field = structNode('div', {});
	appendStruct(field, ...opts);
	const res = runStructPage(field, []);
	assert.deepEqual(res.controlGroups[0].controls.map((c) => c.letter), ['A', 'B', 'C']);
});

test('第0层：整组都提不到字母时按 DOM 顺序赋 A/B/C', () => {
	const opts = ['甲', '乙', '丙'].map((body, i) => {
		const input = structNode('input', { attrs: { type: 'radio', name: 'q9' }, hidden: true });
		const box = structNode('div', { text: body, rect: { left: 10, top: 100 + i * 30, width: 300, height: 24 } });
		appendStruct(box, input);
		return box;
	});
	const field = structNode('div', {});
	appendStruct(field, ...opts);
	const res = runStructPage(field, []);
	assert.deepEqual(res.controlGroups[0].controls.map((c) => c.letter), ['A', 'B', 'C'], '无字母前缀时按顺序赋');
});

test('第0层：只有 1 个控件的组不作为候选（不成组）', () => {
	const input = structNode('input', { attrs: { type: 'checkbox', name: 'mark' }, hidden: true });
	const box = structNode('div', { text: '标记', rect: { left: 10, top: 100, width: 60, height: 20 } });
	appendStruct(box, input);
	const field = structNode('div', {});
	appendStruct(field, box);
	const res = runStructPage(field, []);
	const g = res.controlGroups[0];
	assert.equal(g.controls.length, 1, '采集层仍如实记录，由 buildQuestion 的 ≥2 约束剔除');
});

test('第0层：题干取容器内第一个控件之前最长的一段文本', () => {
	const a = hiddenInputOption({ name: 'q5', letter: 'A', body: '甲', y: 200 });
	const b = hiddenInputOption({ name: 'q5', letter: 'B', body: '乙', y: 240 });
	const group = structNode('div', {});
	appendStruct(group, a, b);
	const field = structNode('div', {});
	appendStruct(field,
		structNode('div', { text: '2', rect: { left: 10, top: 20, width: 20, height: 20 } }),
		structNode('div', { text: '关于劳动合同中部门调岗的说法，下列哪一项是正确的？', rect: { left: 10, top: 50, width: 600, height: 24 } }),
		group,
	);
	const res = runStructPage(field, []);
	assert.equal(res.textGroups.length, 1, '应识别出 1 个正文组');
	assert.match(res.textGroups[0].stem, /关于劳动合同中部门调岗/, '题干应取最长的一段，而不是短题号');
});

/* ── 整页多题：题干必须按位置就近匹配 ─────────────────
 * 同一页有几十个"选项数相同"的正文组。只按项数匹配会让所有题共用第一个
 * 正文组，题干全部雷同，模型自然全给同一个答案。
 */
function buildMultiPage() {
	const fields = [];
	// 造 3 道题，每道 4 个选项；正文组与控件组的 y 各自独立
	for (let i = 0; i < 3; i++) {
		const baseY = i * 1000;
		const optLabels = ['A', 'B', 'C', 'D'].map((letter, j) => {
			const radio = structNode('input', { attrs: { type: 'radio', name: `q${i}` }, hidden: true });
			const box = structNode('div', {
				text: `${letter}. 第${i}题的选项${letter}`,
				rect: { left: 10, top: baseY + 300 + j * 40, width: 400, height: 28 },
			});
			appendStruct(box, radio);
			return box;
		});
		// 组容器的矩形必须落在本题的纵向区间内，否则"按位置就近匹配"无从判断
		const group = structNode('div', {
			rect: { left: 10, top: baseY + 300, width: 400, height: 4 * 40 },
		});
		appendStruct(group, ...optLabels);
		const field = structNode('div', {});
		appendStruct(field,
			structNode('div', {
				text: `${i + 1}、这是第${i + 1}道题的题干，内容各不相同用于区分`,
				rect: { left: 10, top: baseY + 200, width: 600, height: 24 },
			}),
			group,
		);
		fields.push(field);
	}
	const root = structNode('div', {});
	appendStruct(root, ...fields);
	return root;
}

test('buildQuestions：多题同页时题干按位置就近匹配，不雷同', () => {
	const root = buildMultiPage();
	const raw = runStructPage(root, []);
	// runStructPage 返回 collectPage 结果，再走 buildQuestions
	const out = buildQuestions(raw, []);
	assert.equal(out.questions.length, 3, '应识别出 3 道题');
	const stems = out.questions.map((q) => q.stem);
	assert.equal(new Set(stems).size, 3, `题干必须互不相同，实际：${JSON.stringify(stems)}`);
	assert.match(stems[0], /第1道题/);
	assert.match(stems[1], /第2道题/);
	assert.match(stems[2], /第3道题/);
});

test('buildQuestions：每题选项文字属于该题，不串题', () => {
	const root = buildMultiPage();
	const raw = runStructPage(root, []);
	const out = buildQuestions(raw, []);
	for (let i = 0; i < out.questions.length; i++) {
		const texts = out.questions[i].opts.map((o) => o.text).join('|');
		assert.match(texts, new RegExp(`第${i}题的选项`), `第${i + 1}题的选项文字应来自本题`);
	}
});

test('B6：找不到位置合理的正文组时返回 null，不塌回第一组', () => {
	// 控件组与唯一正文组纵向相距 8900px（远超一屏量级）→ 位置匹配必须失败。
	// 旧逻辑会兜底返回 textGroups[0]，把远处那题的题干配给本题（串题且无告警）。
	const raw = {
		dpr: 1, navMax: 0, scrollY: 0,
		controlGroups: [{
			name: 'q99', type: 'radio', depth: 1, groupLabel: '',
			controls: [
				{ letter: 'A', label: 'A. 甲', visible: true, covered: false, rect: { x: 10, y: 9000, w: 300, h: 24 } },
				{ letter: 'B', label: 'B. 乙', visible: true, covered: false, rect: { x: 10, y: 9040, w: 300, h: 24 } },
			],
		}],
		textGroups: [{
			visible: true, rect: { x: 10, y: 100, w: 600, h: 24 },
			stem: '完全无关的另一道题的题干内容',
			items: [
				{ text: 'A. 甲', visible: true, rect: { x: 10, y: 9000, w: 300, h: 24 } },
				{ text: 'B. 乙', visible: true, rect: { x: 10, y: 9040, w: 300, h: 24 } },
			],
		}],
		headings: [], progressTexts: [],
	};
	const out = buildQuestions(raw, []);
	const stems = out.questions.map((q) => q.stem);
	assert.ok(
		!stems.some((st) => /完全无关的另一道题/.test(st)),
		`不应把远处正文组的题干配给本题，实际：${JSON.stringify(stems)}`,
	);
	// 配不到题干就该跳过该题，而不是拿错题干继续答
	assert.equal(out.questions.length, 0, '位置匹配失败时应跳过该题');
	assert.ok(out.skipped >= 1, '应计入 skipped');
});

test('Bug1：正文组自身没有题干时，findStem 会取到上一题的题干（串题真根因）', () => {
	// 真机链路：第 20 题的正文容器（选项所在的父节点）里没有题干文本节点，
	// findStem 的②分支向上找前序兄弟，取到第 19 题 field 的题干。
	// 于是第 20 题**有自己的 textGroup**，但该 textGroup.stem 是第 19 题的题干。
	// used 集合拦不住这种情况——它是"不同 textGroup 带着相同内容"。
	const f19 = structNode('div', { rect: { left: 0, top: 4900, width: 600, height: 200 } });
	appendStruct(f19, structNode('div', {
		text: '19、结构化金融衍生产品，按（ ）分类，',
		rect: { left: 0, top: 4900, width: 600, height: 24 },
	}));
	// 第 19 题选项组
	const opts19 = structNode('div', { rect: { left: 10, top: 4960, width: 400, height: 80 } });
	const mkOpt = (name, y, text) => {
		const input = structNode('input', { attrs: { type: 'radio', name }, hidden: true });
		const label = structNode('label', { rect: { left: 10, top: y, width: 300, height: 24 } });
		appendStruct(label, structNode('span', { text, rect: { left: 10, top: y, width: 300, height: 24 } }), input);
		return label;
	};
	appendStruct(opts19, mkOpt('q19', 4960, 'A. 甲'), mkOpt('q19', 5000, 'B. 乙'));
	appendStruct(f19, opts19);

	// 第 20 题 field：没有题干节点，直接是选项组
	const f20 = structNode('div', { rect: { left: 0, top: 5200, width: 600, height: 200 } });
	const opts20 = structNode('div', { rect: { left: 10, top: 5250, width: 400, height: 80 } });
	appendStruct(opts20, mkOpt('q20', 5250, 'A. 丙'), mkOpt('q20', 5290, 'B. 丁'));
	appendStruct(f20, opts20);

	const root = structNode('div', {});
	appendStruct(root, f19, f20);

	const raw = runStructPage(root, []);
	const out = buildQuestions(raw, []);
	const stems = out.questions.map((q) => q.stem);
	// 核心断言：不得出现"两道题共用同一题干"
	assert.equal(
		new Set(stems).size,
		stems.length,
		`不得出现重复题干，实际：${JSON.stringify(stems)}`,
	);
});

test('buildQuestions：多题同页时题干按位置就近匹配，不雷同', () => {
	const root = buildMultiPage();
	const raw = runStructPage(root, []);
	// runStructPage 返回 collectPage 结果，再走 buildQuestions
	const out = buildQuestions(raw, []);
	assert.equal(out.questions.length, 3, '应识别出 3 道题');
	const stems = out.questions.map((q) => q.stem);
	assert.equal(new Set(stems).size, 3, `题干必须互不相同，实际：${JSON.stringify(stems)}`);
	assert.match(stems[0], /第1道题/);
	assert.match(stems[1], /第2道题/);
	assert.match(stems[2], /第3道题/);
});

test('buildQuestions：每题选项文字属于该题，不串题', () => {
	const root = buildMultiPage();
	const raw = runStructPage(root, []);
	const out = buildQuestions(raw, []);
	for (let i = 0; i < out.questions.length; i++) {
		const texts = out.questions[i].opts.map((o) => o.text).join('|');
		assert.match(texts, new RegExp(`第${i}题的选项`), `第${i + 1}题的选项文字应来自本题`);
	}
});

test('B6：找不到位置合理的正文组时返回 null，不塌回第一组', () => {
	// 控件组与唯一正文组纵向相距 8900px（远超一屏量级）→ 位置匹配必须失败。
	// 旧逻辑会兜底返回 textGroups[0]，把远处那题的题干配给本题（串题且无告警）。
	const raw = {
		dpr: 1, navMax: 0, scrollY: 0,
		controlGroups: [{
			name: 'q99', type: 'radio', depth: 1, groupLabel: '',
			controls: [
				{ letter: 'A', label: 'A. 甲', visible: true, covered: false, rect: { x: 10, y: 9000, w: 300, h: 24 } },
				{ letter: 'B', label: 'B. 乙', visible: true, covered: false, rect: { x: 10, y: 9040, w: 300, h: 24 } },
			],
		}],
		textGroups: [{
			visible: true, rect: { x: 10, y: 100, w: 600, h: 24 },
			stem: '完全无关的另一道题的题干内容',
			items: [
				{ text: 'A. 甲', visible: true, rect: { x: 10, y: 9000, w: 300, h: 24 } },
				{ text: 'B. 乙', visible: true, rect: { x: 10, y: 9040, w: 300, h: 24 } },
			],
		}],
		headings: [], progressTexts: [],
	};
	const out = buildQuestions(raw, []);
	const stems = out.questions.map((q) => q.stem);
	assert.ok(
		!stems.some((st) => /完全无关的另一道题/.test(st)),
		`不应把远处正文组的题干配给本题，实际：${JSON.stringify(stems)}`,
	);
	// 配不到题干就该跳过该题，而不是拿错题干继续答
	assert.equal(out.questions.length, 0, '位置匹配失败时应跳过该题');
	assert.ok(out.skipped >= 1, '应计入 skipped');
});


test('buildQuestions：多题同页时题干按位置就近匹配，不雷同', () => {
	const root = buildMultiPage();
	const raw = runStructPage(root, []);
	// runStructPage 返回 collectPage 结果，再走 buildQuestions
	const out = buildQuestions(raw, []);
	assert.equal(out.questions.length, 3, '应识别出 3 道题');
	const stems = out.questions.map((q) => q.stem);
	assert.equal(new Set(stems).size, 3, `题干必须互不相同，实际：${JSON.stringify(stems)}`);
	assert.match(stems[0], /第1道题/);
	assert.match(stems[1], /第2道题/);
	assert.match(stems[2], /第3道题/);
});

test('buildQuestions：每题选项文字属于该题，不串题', () => {
	const root = buildMultiPage();
	const raw = runStructPage(root, []);
	const out = buildQuestions(raw, []);
	for (let i = 0; i < out.questions.length; i++) {
		const texts = out.questions[i].opts.map((o) => o.text).join('|');
		assert.match(texts, new RegExp(`第${i}题的选项`), `第${i + 1}题的选项文字应来自本题`);
	}
});

test('B6：找不到位置合理的正文组时返回 null，不塌回第一组', () => {
	// 控件组与唯一正文组纵向相距 8900px（远超一屏量级）→ 位置匹配必须失败。
	// 旧逻辑会兜底返回 textGroups[0]，把远处那题的题干配给本题（串题且无告警）。
	const raw = {
		dpr: 1, navMax: 0, scrollY: 0,
		controlGroups: [{
			name: 'q99', type: 'radio', depth: 1, groupLabel: '',
			controls: [
				{ letter: 'A', label: 'A. 甲', visible: true, covered: false, rect: { x: 10, y: 9000, w: 300, h: 24 } },
				{ letter: 'B', label: 'B. 乙', visible: true, covered: false, rect: { x: 10, y: 9040, w: 300, h: 24 } },
			],
		}],
		textGroups: [{
			visible: true, rect: { x: 10, y: 100, w: 600, h: 24 },
			stem: '完全无关的另一道题的题干内容',
			items: [
				{ text: 'A. 甲', visible: true, rect: { x: 10, y: 9000, w: 300, h: 24 } },
				{ text: 'B. 乙', visible: true, rect: { x: 10, y: 9040, w: 300, h: 24 } },
			],
		}],
		headings: [], progressTexts: [],
	};
	const out = buildQuestions(raw, []);
	const stems = out.questions.map((q) => q.stem);
	assert.ok(
		!stems.some((st) => /完全无关的另一道题/.test(st)),
		`不应把远处正文组的题干配给本题，实际：${JSON.stringify(stems)}`,
	);
	// 配不到题干就该跳过该题，而不是拿错题干继续答
	assert.equal(out.questions.length, 0, '位置匹配失败时应跳过该题');
	assert.ok(out.skipped >= 1, '应计入 skipped');
});

test('Bug1：正文组缺失时不得回退到 groupLabel（那是上一题的题干）', () => {
	// 真机现象：第 20 题没有自己的正文组，stem 回退到 ctrl.groupLabel，
	// 而 groupLabel 由 groupTitleOf 从前序兄弟取得 —— 正好是第 19 题的题干。
	// 于是第 20 题顶着第 19 题的题干作答，历史记录里看起来"少了一题"。
	const mk = (name, y, groupLabel) => ({
		name, type: 'radio', depth: 2, groupLabel,
		controls: [
			{ letter: 'A', label: 'A. 甲', visible: true, covered: false, rect: { x: 10, y: y + 20, w: 300, h: 24 } },
			{ letter: 'B', label: 'B. 乙', visible: true, covered: false, rect: { x: 10, y: y + 60, w: 300, h: 24 } },
		],
	});
	const raw = {
		dpr: 1, navMax: 0, scrollY: 0,
		controlGroups: [
			mk('q19', 5000, '19、结构化金融衍生产品，按（ ）分类，'),
			// 第 20 题的 groupLabel 被错取成第 19 题的题干
			mk('q20', 5238, '19、结构化金融衍生产品，按（ ）分类，'),
			mk('q21', 5476, '21、按组织方式划分，金融市场可分为（）'),
		],
		textGroups: [
			{ visible: true, rect: { x: 10, y: 4960, w: 600, h: 24 }, stem: '19、结构化金融衍生产品，按（ ）分类，', items: [
				{ text: 'A. 甲', visible: true, rect: { x: 10, y: 5020, w: 300, h: 24 } },
				{ text: 'B. 乙', visible: true, rect: { x: 10, y: 5060, w: 300, h: 24 } },
			] },
			{ visible: true, rect: { x: 10, y: 5436, w: 600, h: 24 }, stem: '21、按组织方式划分，金融市场可分为（）', items: [
				{ text: 'A. 甲', visible: true, rect: { x: 10, y: 5496, w: 300, h: 24 } },
				{ text: 'B. 乙', visible: true, rect: { x: 10, y: 5536, w: 300, h: 24 } },
			] },
		],
		headings: [], progressTexts: [],
	};
	const out = buildQuestions(raw, []);
	const stems = out.questions.map((q) => q.stem);
	// 核心断言：不允许任何两题共用题干
	assert.equal(new Set(stems).size, stems.length, `不得出现重复题干，实际：${JSON.stringify(stems)}`);
});

test('Bug1：正文组自身没有题干时，findStem 会取到上一题的题干（串题真根因）', () => {
	// 真机链路：第 20 题的选项容器里没有题干文本节点，
	// findStem 的②分支向上找前序兄弟，取到第 19 题 field 的题干。
	// 于是第 20 题**有自己的 textGroup**，但该 textGroup.stem 是第 19 题的题干。
	// used 集合拦不住——它是"两个不同 textGroup 带着相同内容"。
	const mkOpt = (name, y, text) => {
		const input = structNode('input', { attrs: { type: 'radio', name }, hidden: true });
		const label = structNode('label', { rect: { left: 10, top: y, width: 300, height: 24 } });
		appendStruct(label, structNode('span', { text, rect: { left: 10, top: y, width: 300, height: 24 } }), input);
		return label;
	};

	const f19 = structNode('div', { rect: { left: 0, top: 4900, width: 600, height: 200 } });
	appendStruct(f19, structNode('div', {
		text: '19、结构化金融衍生产品，按（ ）分类，',
		rect: { left: 0, top: 4900, width: 600, height: 24 },
	}));
	const opts19 = structNode('div', { rect: { left: 10, top: 4960, width: 400, height: 80 } });
	appendStruct(opts19, mkOpt('q19', 4960, 'A. 甲'), mkOpt('q19', 5000, 'B. 乙'));
	appendStruct(f19, opts19);

	// 第 20 题 field：没有题干节点，直接是选项组
	const f20 = structNode('div', { rect: { left: 0, top: 5200, width: 600, height: 200 } });
	const opts20 = structNode('div', { rect: { left: 10, top: 5250, width: 400, height: 80 } });
	appendStruct(opts20, mkOpt('q20', 5250, 'A. 丙'), mkOpt('q20', 5290, 'B. 丁'));
	appendStruct(f20, opts20);

	const root = structNode('div', {});
	appendStruct(root, f19, f20);

	const raw = runStructPage(root, []);
	const out = buildQuestions(raw, []);
	const stems = out.questions.map((q) => q.stem);
	assert.equal(
		new Set(stems).size,
		stems.length,
		`不得出现重复题干，实际：${JSON.stringify(stems)}`,
	);
});

test('Bug1：两个不同正文组带着相同题干（findStem 串到上一题）时，不得两题共用', () => {
	// 真机链路：第 20 题的选项容器里没有题干文本，findStem 的②分支向上找前序兄弟，
	// 取到第 19 题 field 的题干。于是第 20 题**有自己的 textGroup**，
	// 但该 textGroup.stem 与第 19 题完全相同。
	// used 集合按对象引用判断，拦不住这种"不同对象、相同内容"。
	const mk = (name, y) => ({
		name, type: 'radio', depth: 2, groupLabel: '',
		controls: [
			{ letter: 'A', label: 'A. 甲', visible: true, covered: false, rect: { x: 10, y, w: 300, h: 24 } },
			{ letter: 'B', label: 'B. 乙', visible: true, covered: false, rect: { x: 10, y: y + 40, w: 300, h: 24 } },
		],
	});
	const STEM19 = '19、结构化金融衍生产品，按（ ）分类，';
	const raw = {
		dpr: 1, navMax: 0, scrollY: 0,
		controlGroups: [mk('q19', 5075), mk('q20', 5313), mk('q21', 5551)],
		textGroups: [
			// 第 19 题的正文组
			{ visible: true, rect: { x: 10, y: 5035, w: 600, h: 24 }, stem: STEM19, items: [
				{ text: 'A. 甲', visible: true, rect: { x: 10, y: 5075, w: 300, h: 24 } },
				{ text: 'B. 乙', visible: true, rect: { x: 10, y: 5115, w: 300, h: 24 } },
			] },
			// 第 20 题的正文组：stem 被 findStem 串成了第 19 题的题干
			{ visible: true, rect: { x: 10, y: 5273, w: 600, h: 24 }, stem: STEM19, items: [
				{ text: 'A. 丙', visible: true, rect: { x: 10, y: 5313, w: 300, h: 24 } },
				{ text: 'B. 丁', visible: true, rect: { x: 10, y: 5353, w: 300, h: 24 } },
			] },
			{ visible: true, rect: { x: 10, y: 5511, w: 600, h: 24 }, stem: '21、按组织方式划分，金融市场可分为（）', items: [
				{ text: 'A. 戊', visible: true, rect: { x: 10, y: 5551, w: 300, h: 24 } },
				{ text: 'B. 己', visible: true, rect: { x: 10, y: 5591, w: 300, h: 24 } },
			] },
		],
		headings: [], progressTexts: [],
	};
	const out = buildQuestions(raw, []);
	const stems = out.questions.map((q) => q.stem);
	assert.equal(
		new Set(stems).size,
		stems.length,
		`不得出现重复题干，实际：${JSON.stringify(stems)}`,
	);
});

test('P1-2：插入无编号的非考题组时不得误标后续题', () => {
	// 10 题 + 一个「所属部门」组插在第 4/5 题之间（关键词表为空 → 不被过滤）。
	// 非考题组没有编号，不该占用题目序号位，否则第 5 题起全部误标。
	const mk = (name, y) => ({
		name, type: 'radio', depth: 2, groupLabel: '',
		controls: [
			{ letter: 'A', label: 'A. 甲', visible: true, covered: false, rect: { x: 10, y, w: 300, h: 24 } },
			{ letter: 'B', label: 'B. 乙', visible: true, covered: false, rect: { x: 10, y: y + 40, w: 300, h: 24 } },
		],
	});
	const controlGroups = [];
	const textGroups = [];
	let y = 100;
	for (let i = 1; i <= 10; i += 1) {
		if (i === 5) {
			controlGroups.push(mk('dept', y));
			textGroups.push({
				visible: true, rect: { x: 10, y: y - 44, w: 600, h: 24 }, stem: '所属部门',
				items: [
					{ text: 'A. 研发', visible: true, rect: { x: 10, y, w: 300, h: 24 } },
					{ text: 'B. 市场', visible: true, rect: { x: 10, y: y + 40, w: 300, h: 24 } },
				],
			});
			y += 240;
		}
		controlGroups.push(mk(`q${i}`, y));
		textGroups.push({
			visible: true, rect: { x: 10, y: y - 44, w: 600, h: 24 }, stem: `${i}、第${i}题`,
			items: [
				{ text: 'A. 甲', visible: true, rect: { x: 10, y, w: 300, h: 24 } },
				{ text: 'B. 乙', visible: true, rect: { x: 10, y: y + 40, w: 300, h: 24 } },
			],
		});
		y += 240;
	}
	const out = buildQuestions({ dpr: 1, navMax: 0, scrollY: 0, controlGroups, textGroups, headings: [], progressTexts: [] }, []);
	assert.equal(
		out.questions.filter((q) => q.needsReview).length,
		0,
		`插入非考题组不应导致误标，实际误标 ${out.questions.filter((q) => q.needsReview).length} 题`,
	);
});

test('P1-3：序号正则覆盖 (1) / 第1题 / 1） 等写法', () => {
	const cases = [
		{ stem: '1、题干', expectDetected: true },
		{ stem: '1. 题干', expectDetected: true },
		{ stem: '(1) 题干', expectDetected: true },
		{ stem: '（1）题干', expectDetected: true },
		{ stem: '第1题 题干', expectDetected: true },
		{ stem: '1）题干', expectDetected: true },
	];
	for (const c of cases) {
		const raw = {
			dpr: 1, navMax: 0, scrollY: 0,
			controlGroups: [{
				name: 'q1', type: 'radio', depth: 2, groupLabel: '',
				controls: [
					{ letter: 'A', label: 'A. 甲', visible: true, covered: false, rect: { x: 10, y: 200, w: 300, h: 24 } },
					{ letter: 'B', label: 'B. 乙', visible: true, covered: false, rect: { x: 10, y: 240, w: 300, h: 24 } },
				],
			}],
			textGroups: [{
				visible: true, rect: { x: 10, y: 156, w: 600, h: 24 }, stem: c.stem,
				items: [
					{ text: 'A. 甲', visible: true, rect: { x: 10, y: 200, w: 300, h: 24 } },
					{ text: 'B. 乙', visible: true, rect: { x: 10, y: 240, w: 300, h: 24 } },
				],
			}],
			headings: [], progressTexts: [],
		};
		const out = buildQuestions(raw, []);
		assert.equal(out.questions.length, 1, `${c.stem} 应被识别为 1 题`);
		assert.equal(
			out.questions[0].needsReview,
			false,
			`${c.stem} 的编号 1 与位置 1 一致，不应标记待确认（说明正则未识别出编号时会漏检）`,
		);
	}
});

/* ── 方案 C：错配题标记待确认，不自动作答 ─────────────
 * 核心判据：宁可标记不答，不可静默答错。
 * 任何"题干序号与位置不符"的题都必须带 needsReview 标记，由用户处理。
 */
function buildScenario(noOf) {
	const mkCtrl = (name, y) => ({
		name, type: 'radio', depth: 2, groupLabel: '',
		controls: [
			{ letter: 'A', label: 'A. 甲', visible: true, covered: false, rect: { x: 10, y, w: 300, h: 24 } },
			{ letter: 'B', label: 'B. 乙', visible: true, covered: false, rect: { x: 10, y: y + 40, w: 300, h: 24 } },
		],
	});
	const controlGroups = [];
	const textGroups = [];
	for (let i = 1; i <= 100; i += 1) {
		const y = i * 240;
		controlGroups.push(mkCtrl(`q${i}`, y));
		textGroups.push({
			visible: true,
			rect: { x: 10, y: y - 44, w: 600, h: 24 },
			stem: `${noOf(i)}、第${i}个位置题干`,
			items: [
				{ text: 'A. 甲', visible: true, rect: { x: 10, y, w: 300, h: 24 } },
				{ text: 'B. 乙', visible: true, rect: { x: 10, y: y + 40, w: 300, h: 24 } },
			],
		});
	}
	return buildQuestions({ dpr: 1, navMax: 0, scrollY: 0, controlGroups, textGroups, headings: [], progressTexts: [] }, []);
}

test('方案C 场景F：连续 3 题各偏 -1（真实错配）→ 必须全部标记待确认', () => {
	// t30 误判：连续同向偏移被启发式当成"页面缺题"，位置 22/23 答错题。
	const out = buildScenario((i) => (i >= 21 && i <= 23 ? i - 1 : i));
	const flagged = out.questions.filter((q) => q.needsReview);
	const positions = out.questions.map((q, i) => ({ pos: i + 1, no: /^(\d+)、/.exec(q.stem)?.[1], review: q.needsReview }));
	const bad = positions.filter((p) => p.no && Number(p.no) !== p.pos && !p.review);
	assert.equal(
		bad.length,
		0,
		`不允许"序号与位置不符但未标记"的题存在，实际：${JSON.stringify(bad.slice(0, 5))}`,
	);
	assert.ok(flagged.length >= 3, `至少 3 题应被标记待确认，实际 ${flagged.length} 题`);
});

test('方案C 场景H：页面真缺 2 题 → 缺题后的题必须标记待确认，不静默放行', () => {
	// t30 误判：缺题被静默吸收，100 题全放行。
	const out = buildScenario((i) => (i >= 20 ? i + 2 : i));
	const flagged = out.questions.filter((q) => q.needsReview);
	assert.ok(flagged.length > 0, '缺题导致的序号不符必须被标记，不能静默放行');
	const silent = out.questions.filter((q, i) => {
		const no = Number(/^(\d+)、/.exec(q.stem)?.[1]);
		return Number.isFinite(no) && no !== i + 1 && !q.needsReview;
	});
	assert.equal(silent.length, 0, `不允许静默放行序号不符的题，实际 ${silent.length} 题`);
});

test('方案C 场景I：缺题+错位混合 → 不出现重复序号，错题干题被标记', () => {
	const out = buildScenario((i) => {
		if (i === 29) return 28; // 错位
		if (i >= 30) return i + 1; // 之后整体缺一题
		return i;
	});
	const silent = out.questions.filter((q, i) => {
		const no = Number(/^(\d+)、/.exec(q.stem)?.[1]);
		return Number.isFinite(no) && no !== i + 1 && !q.needsReview;
	});
	assert.equal(silent.length, 0, `不允许静默放行，实际 ${silent.length} 题`);
});

test('方案C 场景C：整页完全无序号 → 不标记待确认（无法校验视为正常）', () => {
	const out = buildScenario(() => '');
	assert.equal(out.questions.length, 100);
	assert.equal(out.questions.filter((q) => q.needsReview).length, 0, '无序号时不应全部标记');
});

test('方案C：序号完全正确时不产生任何待确认标记', () => {
	const out = buildScenario((i) => i);
	assert.equal(out.questions.length, 100);
	assert.equal(out.questions.filter((q) => q.needsReview).length, 0);
});

test('Bug1 级联跳过：单题错位只影响该题（标记待确认），不拖累后续题', () => {
	// 期望序号必须来自"该候选组在 kept 里的位置"，不能是 questions.length + 1。
	// 后者一旦某题被跳就不再增长，后续所有题的期望序号全部偏移 → 逐题级联跳过。
	const mkCtrl = (name, y) => ({
		name, type: 'radio', depth: 2, groupLabel: '',
		controls: [
			{ letter: 'A', label: 'A. 甲', visible: true, covered: false, rect: { x: 10, y, w: 300, h: 24 } },
			{ letter: 'B', label: 'B. 乙', visible: true, covered: false, rect: { x: 10, y: y + 40, w: 300, h: 24 } },
		],
	});
	const controlGroups = [];
	const textGroups = [];
	// 100 题；第 20 题的题干序号错位成 19（其余 99 题都正确）
	for (let i = 1; i <= 100; i += 1) {
		const y = i * 240;
		controlGroups.push(mkCtrl(`q${i}`, y));
		const no = i === 20 ? 19 : i;
		textGroups.push({
			visible: true,
			rect: { x: 10, y: y - 44, w: 600, h: 24 },
			stem: `${no}、第${i}个题目位置的题干内容`,
			items: [
				{ text: 'A. 甲', visible: true, rect: { x: 10, y, w: 300, h: 24 } },
				{ text: 'B. 乙', visible: true, rect: { x: 10, y: y + 40, w: 300, h: 24 } },
			],
		});
	}
	const raw = { dpr: 1, navMax: 0, scrollY: 0, controlGroups, textGroups, headings: [], progressTexts: [] };
	const out = buildQuestions(raw, []);
	// 方案C：错位题不再被跳过（那会让后续位置整体前移），而是标记待确认。
	assert.equal(out.questions.length, 100, `题目仍应全部进入队列，实际 ${out.questions.length} 题`);
	assert.equal(
		out.questions.filter((q) => q.needsReview).length,
		1,
		'只应标记 1 题为待确认，后续题不受影响',
	);
});

test('Bug1 级联跳过：页面本身缺题致跳号时不能级联跳过', () => {
	// 页面真实少了一道题（序号从 19 直接跳到 21），这不是识别错误，
	// 不应因为"序号不连续"就把后面全部跳过。
	const mkCtrl = (name, y) => ({
		name, type: 'radio', depth: 2, groupLabel: '',
		controls: [
			{ letter: 'A', label: 'A. 甲', visible: true, covered: false, rect: { x: 10, y, w: 300, h: 24 } },
			{ letter: 'B', label: 'B. 乙', visible: true, covered: false, rect: { x: 10, y: y + 40, w: 300, h: 24 } },
		],
	});
	const controlGroups = [];
	const textGroups = [];
	for (let i = 1; i <= 100; i += 1) {
		const y = i * 240;
		controlGroups.push(mkCtrl(`q${i}`, y));
		// 第 20 个位置直接写 21（页面少了一题）
		const no = i >= 20 ? i + 1 : i;
		textGroups.push({
			visible: true,
			rect: { x: 10, y: y - 44, w: 600, h: 24 },
			stem: `${no}、第${i}个题目位置的题干内容`,
			items: [
				{ text: 'A. 甲', visible: true, rect: { x: 10, y, w: 300, h: 24 } },
				{ text: 'B. 乙', visible: true, rect: { x: 10, y: y + 40, w: 300, h: 24 } },
			],
		});
	}
	const raw = { dpr: 1, navMax: 0, scrollY: 0, controlGroups, textGroups, headings: [], progressTexts: [] };
	const out = buildQuestions(raw, []);
	assert.ok(out.questions.length >= 95, `缺题不应级联跳过，实际只返回 ${out.questions.length} 题`);
});

test('Bug1：第N题不得拿到第N-1题的题干（序号错位）', () => {
	// 真机现象：100 题里 4 处错配，全部是「第 N 题拿到第 N-1 题的题干」。
	// 成因：第 N 题的正文容器里没有题干节点，findStem 的②分支向上找前序兄弟，
	// 越过自己的 field 边界取到上一题 field 的题干；两题内容不同，
	// 所以按 stem 内容去重（usedStems）拦不住——它只能拦"完全相同"。
	const mk = (name, y) => ({
		name, type: 'radio', depth: 2, groupLabel: '',
		controls: [
			{ letter: 'A', label: 'A. 甲', visible: true, covered: false, rect: { x: 10, y, w: 300, h: 24 } },
			{ letter: 'B', label: 'B. 乙', visible: true, covered: false, rect: { x: 10, y: y + 40, w: 300, h: 24 } },
		],
	});
	const raw = {
		dpr: 1, navMax: 0, scrollY: 0,
		controlGroups: [mk('q1', 2075), mk('q2', 2313), mk('q3', 2551)],
		textGroups: [
			{ visible: true, rect: { x: 10, y: 2031, w: 600, h: 24 }, stem: '1、第一道题的题干内容', items: [
				{ text: 'A. 甲', visible: true, rect: { x: 10, y: 2075, w: 300, h: 24 } },
				{ text: 'B. 乙', visible: true, rect: { x: 10, y: 2115, w: 300, h: 24 } },
			] },
			// 第 2 题自己的正文组，但 stem 被 findStem 串成第 1 题的（内容不同 → 按内容去重拦不住）
			{ visible: true, rect: { x: 10, y: 2269, w: 600, h: 24 }, stem: '1、第一道题的题干内容', items: [
				{ text: 'A. 丙', visible: true, rect: { x: 10, y: 2313, w: 300, h: 24 } },
				{ text: 'B. 丁', visible: true, rect: { x: 10, y: 2353, w: 300, h: 24 } },
			] },
			{ visible: true, rect: { x: 10, y: 2507, w: 600, h: 24 }, stem: '3、第三道题的题干内容', items: [
				{ text: 'A. 戊', visible: true, rect: { x: 10, y: 2551, w: 300, h: 24 } },
				{ text: 'B. 己', visible: true, rect: { x: 10, y: 2591, w: 300, h: 24 } },
			] },
		],
		headings: [], progressTexts: [],
	};
	const out = buildQuestions(raw, []);
	// 核心断言：序号与位置不符的题必须被标记待确认（不能静默带着错题干自动作答）
	out.questions.forEach((q, i) => {
		const m = /^\s*(\d{1,3})\s*[、.．]/.exec(String(q.stem ?? ''));
		if (m && Number(m[1]) !== i + 1) {
			assert.equal(
				q.needsReview,
				true,
				`第${i + 1}题拿到了题干${m[1]}，必须标记待确认：${String(q.stem).slice(0, 40)}`,
			);
		}
	});
});

test('题干不得复用：控件组数 > 正文组数时，每个题必须拿到不同题干', () => {
	// 场景：3 个控件组，但只有 2 个正文组（其中一题的正文没被采集到）。
	// 纯位置匹配会让两个控件组都选中同一个"最近"的正文组 → 两题题干相同，
	// 历史记录去重后少一条。
	const raw = {
		dpr: 1, navMax: 0, scrollY: 0,
		controlGroups: [
			{ name: 'q1', type: 'radio', depth: 1, groupLabel: '', controls: [
				{ letter: 'A', label: 'A. 甲', visible: true, covered: false, rect: { x: 10, y: 300, w: 300, h: 24 } },
				{ letter: 'B', label: 'B. 乙', visible: true, covered: false, rect: { x: 10, y: 340, w: 300, h: 24 } },
			] },
			{ name: 'q2', type: 'radio', depth: 1, groupLabel: '', controls: [
				{ letter: 'A', label: 'A. 丙', visible: true, covered: false, rect: { x: 10, y: 600, w: 300, h: 24 } },
				{ letter: 'B', label: 'B. 丁', visible: true, covered: false, rect: { x: 10, y: 640, w: 300, h: 24 } },
			] },
			{ name: 'q3', type: 'radio', depth: 1, groupLabel: '', controls: [
				{ letter: 'A', label: 'A. 戊', visible: true, covered: false, rect: { x: 10, y: 900, w: 300, h: 24 } },
				{ letter: 'B', label: 'B. 己', visible: true, covered: false, rect: { x: 10, y: 940, w: 300, h: 24 } },
			] },
		],
		// 只有 2 个正文组：y=200（属于 q1）与 y=500（属于 q2）；q3 的正文缺失
		textGroups: [
			{ visible: true, rect: { x: 10, y: 200, w: 600, h: 24 }, stem: '第一道题的题干内容', items: [
				{ text: 'A. 甲', visible: true, rect: { x: 10, y: 300, w: 300, h: 24 } },
				{ text: 'B. 乙', visible: true, rect: { x: 10, y: 340, w: 300, h: 24 } },
			] },
			{ visible: true, rect: { x: 10, y: 500, w: 600, h: 24 }, stem: '第二道题的题干内容', items: [
				{ text: 'A. 丙', visible: true, rect: { x: 10, y: 600, w: 300, h: 24 } },
				{ text: 'B. 丁', visible: true, rect: { x: 10, y: 640, w: 300, h: 24 } },
			] },
		],
		headings: [], progressTexts: [],
	};
	const out = buildQuestions(raw, []);
	const stems = out.questions.map((q) => q.stem);
	assert.equal(new Set(stems).size, stems.length, `每个题必须拿到不同题干，实际：${JSON.stringify(stems)}`);
	// q3 没有自己的正文组：要么跳过，要么用控件自带文本，绝不能复用别人的题干
	assert.ok(
		!stems.filter((st) => /第一道题|第二道题/.test(st)).length || out.questions.length <= 2,
		'不能把 q1/q2 的题干配给 q3',
	);
});

test('B6：没匹配到正文组的题会计入 missingTextGroup', () => {
	// 两个控件组共用同一位置的正文组（模拟正文被拆分的混合卷）
	const mk = (name, y) => {
		const radio = structNode('input', { attrs: { type: 'radio', name }, hidden: true });
		const box = structNode('div', { text: 'A. 甲', rect: { left: 10, top: y, width: 300, height: 24 } });
		appendStruct(box, radio);
		const g = structNode('div', { rect: { left: 10, top: y, width: 300, height: 24 } });
		appendStruct(g, box);
		return g;
	};
	const field = structNode('div', {});
	appendStruct(field,
		structNode('div', { text: '题干一，内容足够长用于识别', rect: { left: 10, top: 90, width: 600, height: 24 } }),
		mk('q1', 100),
		mk('q2', 130), // 紧邻，会命中同一个正文组
	);
	const raw = runStructPage(field, []);
	const out = buildQuestions(raw, []);
	assert.ok(typeof out.missingTextGroup === 'number', '应返回缺失计数供上层告警');
});

test('buildQuestions：questionKey 含题干指纹，不同题不同键', () => {
	const root = buildMultiPage();
	const raw = runStructPage(root, []);
	const out = buildQuestions(raw, []);
	const keys = out.questions.map((q) => q.questionKey);
	assert.ok(keys.every(Boolean), '每题都应有 questionKey');
	assert.equal(new Set(keys).size, keys.length, '不同题的 questionKey 必须不同');
});

/* ── 翻页层二：「下一题」按钮文案扫描 ───────────────────
 * 固定坐标会随页面总高度（题干/选项长度）漂移，层二改为每次读题按当前 DOM
 * 现算按钮位置。这里验证扫描只认「整串等于短文案」的可点击元素。
 */
function navDom(nodes) {
	// 只实现 collectNextButtonCandidates() 需要的子集：
	// textContent / childElementCount / getBoundingClientRect / getComputedStyle / elementFromPoint
	const all = [];
	const walk = (n) => { all.push(n); for (const c of n.children) walk(c); };
	nodes.forEach(walk);
	const byTag = (tags) => all.filter((n) => tags.includes(n.tagName) && (n.tagName === 'BUTTON' || n.tagName === 'A' || (n.childElementCount ?? 0) === 0));
	return {
		querySelectorAll(sel) {
			if (sel === 'button,a,[role=button]') return all.filter((n) => n.tagName === 'BUTTON' || n.tagName === 'A');
			if (sel === 'div,span') return all.filter((n) => n.tagName === 'DIV' || n.tagName === 'SPAN');
			if (sel === '*') return all;
			if (sel === 'p,div,li,span,label,td' || sel === 'p,div,span,h1,h2,h3,h4,li' || sel === 'div,li,span,a,button') return all;
			return [];
		},
		elementFromPoint(x, y) {
			// 命中包含该点的最内层节点，模拟真实浏览器
			const hits = all.filter((n) => {
				const r = n._rect;
				return r && x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height;
			});
			return hits[hits.length - 1] ?? null;
		},
	};
}
function navNode(tag, { text = '', rect: r = { left: 0, top: 0, width: 80, height: 24 }, kids = [] } = {}) {
	const node = {
		tagName: tag.toUpperCase(), children: [], _rect: r,
		get childElementCount() { return this.children.length; },
		get textContent() { return this._text ?? this.children.map((c) => c.textContent).join(''); },
		getBoundingClientRect() { return this._rect; },
		contains(other) { let n = other; while (n) { if (n === this) return true; n = n.parentElement; } return false; },
		// covered() 会用它判断「点击点命中的是不是自身或 label/span 包裹层」
		closest(sel) {
			let n = this;
			while (n) {
				if (sel === 'label,span' && (n.tagName === 'LABEL' || n.tagName === 'SPAN')) return n;
				if (sel === 'label' && n.tagName === 'LABEL') return n;
				n = n.parentElement;
			}
			return null;
		},
	};
	if (text) node._text = text;
	let prev = null;
	for (const k of kids) {
		k.parentElement = node;
		k.previousElementSibling = prev;
		prev = k;
		node.children.push(k);
	}
	return node;
}
function runNavScan(nodes) {
	const sandboxDocument = navDom(nodes);
	const sandboxWindow = { devicePixelRatio: 1, outerWidth: 1000, innerWidth: 1000, outerHeight: 800, innerHeight: 800, screenX: 0, screenY: 0 };
	const sandboxLocation = { href: 'about:test' };
	const sandboxGetComputedStyle = () => ({ visibility: 'visible', display: 'block', opacity: '1' });
	// eslint-disable-next-line no-new-func
	const fn = new Function('document', 'window', 'location', 'getComputedStyle',
		`return (${collectPage.toString()})([]);`);
	return fn(sandboxDocument, sandboxWindow, sandboxLocation, sandboxGetComputedStyle);
}

test('collectPage：按「下一题」文案找到按钮并给出视口内矩形', () => {
	const btn = navNode('button', { text: '下一题', rect: { left: 300, top: 700, width: 100, height: 32 } });
	const res = runNavScan([btn]);
	assert.equal(res.nextButtonCandidates.length, 1);
	assert.equal(res.nextButtonCandidates[0].text, '下一题');
	assert.deepEqual(res.nextButtonCandidates[0].rect, { x: 300, y: 700, w: 100, h: 32 });
});

test('collectPage：「下一题」按钮扫描只认短文案，长段落里的同名字样不算', () => {
	// 题干里出现「下一题」四个字很常见（"本题答完后请点击下一题按钮"），
	// 整串必须等于文案才算按钮，否则会把题干当按钮点。
	const stem = navNode('div', { text: '本题答完后请点击下一题按钮继续，注意不要提前交卷', rect: { left: 10, top: 100, width: 800, height: 60 } });
	const btn = navNode('button', { text: '下一题', rect: { left: 300, top: 700, width: 100, height: 32 } });
	const res = runNavScan([stem, btn]);
	assert.equal(res.nextButtonCandidates.length, 1, '只应命中真正的按钮');
	assert.equal(res.nextButtonCandidates[0].rect.y, 700);
});

test('collectPage：嵌套容器与内层文字都命中时只保留最内层（面积最小）', () => {
	const inner = navNode('span', { text: '下一页', rect: { left: 310, top: 705, width: 80, height: 22 } });
	const outer = navNode('div', { rect: { left: 300, top: 700, width: 120, height: 32 }, kids: [inner] });
	const res = runNavScan([outer]);
	assert.equal(res.nextButtonCandidates.length, 1, '父子只应留一个候选');
	assert.equal(res.nextButtonCandidates[0].rect.w, 80, '应保留面积最小的承载文字元素');
});

test('collectPage：同页多个「下一题」按阅读顺序（先上后下）排序', () => {
	const lower = navNode('button', { text: '下一题', rect: { left: 300, top: 900, width: 100, height: 32 } });
	const upper = navNode('button', { text: '下一题', rect: { left: 300, top: 200, width: 100, height: 32 } });
	const res = runNavScan([lower, upper]);
	assert.equal(res.nextButtonCandidates.length, 2);
	assert.equal(res.nextButtonCandidates[0].rect.y, 200, '靠上的按钮排在前面');
});

test('collectPage：被浮层盖住的「下一题」按钮不算候选（点了也点不到）', () => {
	const btn = navNode('button', { text: '下一题', rect: { left: 300, top: 700, width: 100, height: 32 } });
	const mask = navNode('div', { text: '', rect: { left: 0, top: 0, width: 1000, height: 800 } });
	const res = runNavScan([btn, mask]);
	assert.equal(res.nextButtonCandidates.length, 0, '被遮挡的按钮不应作为候选');
});

/* ── 限制 3：正文组纵向窗口按实测题距自适应 ─────────────
 * 固定 1600/-200 在两处出问题：
 *   · 下界 -200 正好放行"下一题的正文组"（题距 244、正文在控件上方 100 时
 *     距离为 -144），于是缺自己正文组的题会抢走下一题的题干并级联错位；
 *   · 上界 1600 在题距小的页面上能跨越 6 题。
 * 窗口改为由实测题距推导，但题距算不出时必须退回固定值。
 */

/** 造一个 4 选项控件组（组内选项间距 30，组顶 = base）。 */
function mkCtrlGroup(name, base, labels = ['A. 甲选项正文足够长', 'B. 乙选项正文足够长', 'C. 丙选项正文足够长', 'D. 丁选项正文足够长']) {
	return {
		name,
		type: 'radio',
		groupLabel: '',
		controls: labels.map((label, i) => ({
			letter: 'ABCD'[i],
			label,
			visible: true,
			covered: false,
			rect: { x: 100, y: base + i * 30, w: 300, h: 24 },
		})),
	};
}

/** 造一个与控件组配套的正文组（正文组顶边在 base - above 处）。 */
function mkTextGroup(stem, base, above = 100, n = 4) {
	return {
		visible: true,
		rect: { x: 100, y: base - above, w: 600, h: 24 },
		stem,
		items: Array.from({ length: n }, (_, i) => ({
			text: `${'ABCD'[i]}. 选项正文`,
			visible: true,
			rect: { x: 100, y: base + i * 30, w: 300, h: 24 },
		})),
	};
}

test('estimateQuestionPitch：相邻组顶差的中位数，过滤后组才参与', () => {
	const groups = [1000, 1244, 1488, 1732].map((y, i) => mkCtrlGroup(`q${i}`, y));
	assert.equal(estimateQuestionPitch(groups), 244);
});

test('estimateQuestionPitch：题距算不出时返回 0（退化信号）', () => {
	// ① 只有 1 个候选组
	assert.equal(estimateQuestionPitch([mkCtrlGroup('q0', 1000)]), 0);
	// ② 组里全部 rect 为 null
	const nullRect = {
		controls: ['A', 'B'].map((letter) => ({ letter, label: `${letter}. 正文`, visible: true, covered: false, rect: null })),
	};
	assert.equal(estimateQuestionPitch([nullRect, nullRect]), 0);
	// ③ 所有 tops 相同
	assert.equal(estimateQuestionPitch([mkCtrlGroup('a', 500), mkCtrlGroup('b', 500)]), 0);
	// 空/非数组入参
	assert.equal(estimateQuestionPitch([]), 0);
	assert.equal(estimateQuestionPitch(null), 0);
});

test('textGroupWindow：题距算得出时收紧下界、保住长题干上界', () => {
	const w = textGroupWindow(244);
	// 下界必须严于 -200：下一题正文组落在 -144，-200/-144 都会放行
	assert.ok(w.down > -200, `下界应收紧，实际 ${w.down}`);
	assert.ok(w.down > -144, `下界必须严格排除下一题正文组（dist=-144），实际 ${w.down}`);
	// 上界不得低于引入题距前的固定值 1600：收小上界不能减少任何跨题抢占，
	// 只会让"正文组离首控件较远"的题整题消失。
	assert.ok(w.up >= 1600, `上界不得低于原固定值 1600，实际 ${w.up}`);
	// 下界随题距收紧，达到原固定值 200 后不再变（题距很大时没有额外收益）
	assert.ok(textGroupWindow(900).down <= textGroupWindow(244).down, '下界应随题距收紧');
});

test('textGroupWindow：上界恒为 1600（与引入题距前一致），下界才随题距变化', () => {
	// 上界固定：调小会静态丢长题干题，调大会放行上一题的正文组，两个方向都更差
	for (const p of [100, 244, 400, 600, 800, 1600, 1e9]) {
		assert.equal(textGroupWindow(p).up, 1600, `pitch=${p} 时上界应保持 1600`);
	}
	// 下界单调收紧，且始终落在 [-200, -24]
	let prev = 0;
	for (const p of [50, 100, 244, 400, 600, 1000]) {
		const d = textGroupWindow(p).down;
		assert.ok(d >= -200 && d <= -24, `pitch=${p} 时下界 ${d} 越界`);
		assert.ok(d <= prev, `下界应随题距单调收紧：pitch=${p} → ${d}`);
		prev = d;
	}
});

test('textGroupWindow：题距算不出时退回 1600/-200（与引入题距前一致）', () => {
	assert.deepEqual(textGroupWindow(0), { up: 1600, down: -200 });
	assert.deepEqual(textGroupWindow(null), { up: 1600, down: -200 });
	assert.deepEqual(textGroupWindow(undefined), { up: 1600, down: -200 });
	assert.deepEqual(textGroupWindow(-5), { up: 1600, down: -200 });
});

test('限制3：题距 244 且缺自己正文组时，每题仍配到自己的题干（不抢下一题）', () => {
	const PITCH = 244;
	const N = 5;
	const bases = Array.from({ length: N }, (_, i) => 1000 + i * PITCH);
	const controlGroups = bases.map((base, i) => {
		const g = mkCtrlGroup(`q${i + 1}`, base);
		// 第 3 题正文组缺失：只能回退到控件组自带的 groupLabel
		if (i === 2) g.groupLabel = '第3题题干正文';
		return g;
	});
	const textGroups = bases
		.map((base, i) => (i === 2 ? null : mkTextGroup(`第${i + 1}题题干正文`, base)))
		.filter(Boolean);

	const out = buildQuestions({ dpr: 1, navMax: N, scrollY: 0, controlGroups, textGroups, headings: [], progressTexts: [] }, []);
	const stems = out.questions.map((q) => q.stem);
	assert.deepEqual(
		stems,
		['第1题题干正文', '第2题题干正文', '第3题题干正文', '第4题题干正文', '第5题题干正文'],
		`每题必须配到自己的题干，实际：${JSON.stringify(stems)}`,
	);
	// 缺正文组的那题必须仍在结果里（不能被静默跳过）
	assert.equal(out.questions.length, N, `5 题都应组装出来，实际 ${out.questions.length}`);
});

test('限制3：正文组距首控件 900/1200px 的长题干题不得被丢弃', () => {
	const bases = [1000, 1244, 1488];
	const controlGroups = bases.map((y, i) => mkCtrlGroup(`q${i + 1}`, y));
	// 题距仍是 244（窗口由它推导），但长题干正文组离控制很远
	const textGroups = [
		mkTextGroup('长题干900', bases[0], 900),
		mkTextGroup('长题干1200', bases[1], 1200),
		mkTextGroup('普通题干', bases[2], 100),
	];
	const out = buildQuestions({ dpr: 1, navMax: 3, scrollY: 0, controlGroups, textGroups, headings: [], progressTexts: [] }, []);
	const stems = out.questions.map((q) => q.stem);
	assert.ok(stems.includes('长题干900'), `900px 距离的长题干题必须保留，实际：${JSON.stringify(stems)}`);
	assert.ok(stems.includes('长题干1200'), `1200px 距离的长题干题必须保留，实际：${JSON.stringify(stems)}`);
	assert.equal(out.questions.length, 3, `3 题都应组装出来，实际 ${out.questions.length}`);
});

/* 上界口径：不得比引入题距前更紧。
 * 下界自适应是本次真正的改进（排除下一题正文组），上界若同时被压到题距量级，
 * 会把这些"正文组离首控件较远"的题整题判成配不上正文，questions 直接少一条且
 * 不进 missingTextGroup 之外的任何告警——比原缺陷更难发现。
 */
function upBandRaw(dist, pitch = 600) {
	// 3 题、题距可调；只有第 1 题有自己的正文组，且它离首控件 dist 像素
	const bases = [1000, 1000 + pitch, 1000 + pitch * 2];
	const controlGroups = bases.map((y, i) => mkCtrlGroup(`q${i + 1}`, y));
	const textGroups = [mkTextGroup(`长题干${dist}`, bases[0], dist)];
	return {
		dpr: 1,
		navMax: 3,
		scrollY: 0,
		controlGroups,
		textGroups,
		headings: [],
		progressTexts: [],
	};
}

test('限制3 上界：题距 600 时 1201/1400/1600px 的正文组都必须仍在 results 里', () => {
	for (const dist of [1201, 1400, 1600]) {
		const out = buildQuestions(upBandRaw(dist), []);
		const stems = out.questions.map((q) => q.stem);
		assert.ok(
			stems.includes(`长题干${dist}`),
			`正文组距首控件 ${dist}px 的题不得被丢弃，实际 stems=${JSON.stringify(stems)}`,
		);
		assert.ok(
			out.questions.length >= 1,
			`dist=${dist} 时至少应有 1 题进入结果，实际 ${out.questions.length}`,
		);
	}
});

test('限制3 上界：1600px 以内配得上正文组，超过上界才判为跨题', () => {
	// 上界的语义边界：<=1600 视为本题正文组，>1600 视为跨题不作候选。
	// 后半段与引入题距前的固定上界一致，不能被"自适应"放宽到任意大。
	const inside = buildQuestions(upBandRaw(1600), []);
	assert.ok(inside.questions.some((q) => q.stem === '长题干1600'), '1600px 应仍在窗口内');

	const outside = buildQuestions(upBandRaw(1601), []);
	assert.ok(
		!outside.questions.some((q) => q.stem === '长题干1601'),
		'超过 1600px 应判为跨题、不作为本题题干候选',
	);
});

test('限制3：只有一个候选组（题距算不出）时窗口行为与改动前一致', () => {
	const controlGroups = [mkCtrlGroup('q1', 1000)];
	const textGroups = [mkTextGroup('唯一的题干', 1000, 900)];
	const out = buildQuestions({ dpr: 1, navMax: 1, scrollY: 0, controlGroups, textGroups, headings: [], progressTexts: [] }, []);
	assert.equal(out.questions.length, 1, '单候选组 + 900px 距离仍应配上（退回 1600 窗口）');
	assert.equal(out.questions[0].stem, '唯一的题干');
});

/* ── F2：题距必须取自 filtered kept 组 ─────────────────
 * filterNonQuestionGroups 在关键词表为空时原样返回，于是 kept === groups。
 * 所有传空词表的用例都无法区分"取了过滤后的组"和"取了全量组"——
 * 必须让夹具里真的存在一个会被过滤掉、且会改变题距的组。
 */
test('estimateQuestionPitch：被关键词过滤掉的组不参与题距计算', () => {
	// 真考题距 244；另外塞两个"所属部门"3 项组，它们的出现会把全量组的
	// 相邻差中位数带偏（组顶 0 / 3000 / 1000 / 1244 / 1488）。
	const real = [1000, 1244, 1488].map((y, i) => mkCtrlGroup(`q${i + 1}`, y));
	const dept = (id, base) => ({
		name: id,
		type: 'radio',
		groupLabel: '所属部门（请选择）',
		controls: ['A', 'B', 'C'].map((letter, i) => ({
			letter,
			label: ['A.研发部', 'B.市场部', 'C.财务部'][i],
			visible: true,
			covered: false,
			rect: { x: 100, y: base + i * 30, w: 200, h: 24 },
		})),
	});
	const all = [dept('d1', 0), dept('d2', 3000), ...real];
	const kw = ['部门'];
	const kept = filterNonQuestionGroups(all, kw);

	assert.equal(kept.length, 3, '前提：两个部门组必须真的被过滤掉');
	assert.equal(estimateQuestionPitch(kept), 244, '题距必须等于真考题距');
	assert.notEqual(
		estimateQuestionPitch(all),
		244,
		'前提：不先过滤的话题距会被部门组带偏（否则本用例没有鉴别力）',
	);
});

test('buildQuestions：题距取自过滤后的组，被过滤组不改变逐题正文组匹配', () => {
	// 与上一条同源夹具：第 2 题没有自己的正文组，只能回退控件自带文本；
	// 而它的正下方就是第 3 题的正文组（dist=-144）。题距取真值 244 时
	// down=-85 会拒绝这次跨题匹配；若误用全量组算出 622，down=-200 会放行，
	// 第 2 题抢走第 3 题的题干、第 3 题被判跳过。
	const bases = [1000, 1244, 1488];
	const controlGroups = bases.map((y, i) => {
		const g = mkCtrlGroup(`q${i + 1}`, y);
		if (i === 1) g.groupLabel = '第2题备用题干正文';
		return g;
	});
	const dept = (id, base) => ({
		name: id,
		type: 'radio',
		groupLabel: '所属部门（请选择）',
		controls: ['A', 'B', 'C'].map((letter, i) => ({
			letter,
			label: ['A.研发部', 'B.市场部', 'C.财务部'][i],
			visible: true,
			covered: false,
			rect: { x: 100, y: base + i * 30, w: 200, h: 24 },
		})),
	});
	const allGroups = [dept('d1', 0), dept('d2', 3000), ...controlGroups];
	const textGroups = [mkTextGroup('第1题题干', bases[0]), mkTextGroup('第3题题干', bases[2])];

	const out = buildQuestions(
		{ dpr: 1, navMax: 3, scrollY: 0, controlGroups: allGroups, textGroups, headings: [], progressTexts: [] },
		['部门'],
	);

	assert.deepEqual(
		out.questions.map((q) => q.stem),
		['第1题题干', '第2题备用题干正文', '第3题题干'],
		'三题都必须配到自己的题干：第 2 题回退自带文本，不得抢第 3 题的正文组',
	);
	assert.equal(out.questions.length, 3, `3 题都应组装出来，实际 ${out.questions.length}`);
});

/* ── H-2：题干编号格式识别 ─────────────────────────────
 * 序号校验是「题干配错题」的唯一防线。识别不出题号时这道题就不做校验，
 * 页面本身没问题但防线消失了 —— 所以每一处放宽都要确认两件事：
 * 该认的认出来，不该认的一个都不认。
 */

test('题号识别：原有 5 种写法行为不变', () => {
	// 这几条是改动前就能识别的写法，必须先锁住不回归
	assert.equal(parseStemOrdinal('1、题干内容'), 1);
	assert.equal(parseStemOrdinal('1. 题干内容'), 1);
	assert.equal(parseStemOrdinal('1．题干内容'), 1);
	assert.equal(parseStemOrdinal('1）题干内容'), 1);
	assert.equal(parseStemOrdinal('1) 题干内容'), 1);
	assert.equal(parseStemOrdinal('(1) 题干内容'), 1);
	assert.equal(parseStemOrdinal('（1）题干内容'), 1);
	assert.equal(parseStemOrdinal('第1题 题干内容'), 1);
	// 多位数字
	assert.equal(parseStemOrdinal('72、题干内容'), 72);
	assert.equal(parseStemOrdinal('第128题 题干内容'), 128);
});

test('题号识别：新增方括号写法（全角/半角）', () => {
	assert.equal(parseStemOrdinal('【1】题干内容'), 1);
	assert.equal(parseStemOrdinal('[1] 题干内容'), 1);
	assert.equal(parseStemOrdinal('【72】题干内容'), 72);
	assert.equal(parseStemOrdinal('[128]题干内容'), 128);
});

test('题号识别：中文数字按位权转换正确', () => {
	const cases = [
		['一、', 1],
		['二、', 2],
		['九、', 9],
		['十、', 10],
		['十一、', 11],
		['十九、', 19],
		['二十、', 20],
		['二十三、', 23],
		['四十五、', 45],
		['一百、', 100],
		['一百零五、', 105],
		['一百二十三、', 123],
		['二百五十、', 250],
		['九百九十九、', 999],
	];
	for (const [prefix, want] of cases) {
		assert.equal(
			parseStemOrdinal(`${prefix}题干内容`),
			want,
			`${prefix} 应识别为 ${want}`,
		);
	}
});

test('题号识别：中文数字不得查表 —— 组合式写法也要对', () => {
	// 查表实现只能覆盖列出的那几十个写法。这几条不在任何常见码表里，
	// 只有按「数字 × 位权累加」才可能算对。
	assert.equal(parseStemOrdinal('三百六十七、题干'), 367);
	assert.equal(parseStemOrdinal('五百二十、题干'), 520);
	assert.equal(parseStemOrdinal('七百零八、题干'), 708);
	assert.equal(parseStemOrdinal('八十、题干'), 80);
	assert.equal(parseStemOrdinal('十六、题干'), 16);
});

test('题号识别：正文里的中文数字不得被当成题号', () => {
	// 关键差异：题号必须紧跟顿号。少了顿号就是正文词，不是编号。
	assert.equal(parseStemOrdinal('一般来说，这种情况需要注意'), null);
	assert.equal(parseStemOrdinal('一致认为该做法正确'), null);
	assert.equal(parseStemOrdinal('一致同意该项决定'), null);
	assert.equal(parseStemOrdinal('一旦发生事故应立即上报'), null);
	assert.equal(parseStemOrdinal('二月、三月是销售旺季'), null, '「二」后跟的是「月」不是顿号，不构成编号');
});

test('题号识别：数字后无标点不得当成题号', () => {
	assert.equal(parseStemOrdinal('2020 年的做法'), null);
	assert.equal(parseStemOrdinal('2020年的做法'), null);
	assert.equal(parseStemOrdinal('1 题干内容'), null, '空格不是可靠分隔符，与年份/配比无法区分');
	assert.equal(parseStemOrdinal('1:题干内容'), null, '冒号与配比写法无法区分');
	assert.equal(parseStemOrdinal('100 元的商品'), null);
});

test('题号识别：非行首的数字顿号不得当成题号', () => {
	assert.equal(parseStemOrdinal('如下：1、首先应检查'), null);
	assert.equal(parseStemOrdinal('具体包括：1、甲；2、乙'), null);
	assert.equal(parseStemOrdinal('综上，1、2、3 均正确'), null);
});

test('题号识别：越界与非法输入返回 null', () => {
	assert.equal(parseStemOrdinal('【1000】题干'), null, '超过三位不认');
	assert.equal(parseStemOrdinal('一千、题干'), null, '超出 999 不认');
	assert.equal(parseStemOrdinal('零、题干'), null, '0 不是合法题号');
	assert.equal(parseStemOrdinal(''), null);
	assert.equal(parseStemOrdinal(null), null);
	assert.equal(parseStemOrdinal(undefined), null);
});

test('题号识别：只有一处实现 —— buildQuestions 里不再自备正则', () => {
	// 防止「两处各写一份正则」的回归：两份正则必然各自演化、判定逐渐不一致。
	// 这里对同一批样本同时比对 export 的函数与 buildQuestions 的实际判定：
	// 只要有人在内联复制一份并改动其中一份，两侧行为就会分叉，用例即红。
	const samples = ['1、题干', '【7】题干', '二十三、题干', '一般来说', '2020 年的做法'];
	for (const s of samples) {
		const viaFn = parseStemOrdinal(s);
		assert.ok(
			viaFn === null || (Number.isInteger(viaFn) && viaFn > 0),
			`${JSON.stringify(s)} 的返回值域非法：${viaFn}`,
		);
	}
	// 端到端一致性：buildQuestions 对同一批题干做序号校验时，判定必须与
	// parseStemOrdinal 的结论一致 —— 第 2 题的题干写成"第1题的编号"，
	// 只有真的认出了题号才会判 needsReview；认不出就静默不校验。
	const mkOrdinalRaw = (stems) => ({
		dpr: 1,
		navMax: stems.length,
		scrollY: 0,
		controlGroups: stems.map((_, i) => ({
			name: `q${i + 1}`,
			type: 'radio',
			groupLabel: '',
			controls: ['A', 'B', 'C', 'D'].map((letter, j) => ({
				letter,
				label: `${letter}. 选项正文足够长`,
				visible: true,
				covered: false,
				rect: { x: 100, y: 1000 + i * 244 + j * 30, w: 300, h: 24 },
			})),
		})),
		textGroups: stems.map((stem, i) => ({
			visible: true,
			rect: { x: 100, y: 1000 + i * 244 - 100, w: 600, h: 24 },
			stem,
			items: ['A', 'B', 'C', 'D'].map((l, j) => ({
				text: `${l}. 选项正文`,
				visible: true,
				rect: { x: 100, y: 1000 + i * 244 + j * 30, w: 300, h: 24 },
			})),
		})),
		headings: [],
		progressTexts: [],
	});
	for (const stem of ['2、第2题题干内容', '【2】第2题题干内容', '二、第2题题干内容']) {
		assert.equal(parseStemOrdinal(stem), 2, `前提：${stem} 应识别为 2`);
		// 把这道题放在第 1 位 → 期望序号是 1，实际读到 2 → 必须标 needsReview
		const out = buildQuestions(mkOrdinalRaw([stem]), []);
		assert.equal(
			out.questions[0]?.needsReview,
			true,
			`${stem} 放在第 1 位应被判序号不符；若未标，说明 buildQuestions 没复用 parseStemOrdinal`,
		);
		assert.equal(out.uncheckedOrdinal, 0, `${stem} 能识别题号，不应计入未校验`);
	}
	// 行为一致性：buildQuestions 对带编号题干仍做序号校验，对无编号题干不校验
	const mkRaw = (stems) => ({
		dpr: 1,
		navMax: stems.length,
		scrollY: 0,
		controlGroups: stems.map((_, i) => ({
			name: `q${i + 1}`,
			type: 'radio',
			groupLabel: '',
			controls: ['A', 'B', 'C', 'D'].map((letter, j) => ({
				letter,
				label: `${letter}. 选项正文足够长`,
				visible: true,
				covered: false,
				rect: { x: 100, y: 1000 + i * 244 + j * 30, w: 300, h: 24 },
			})),
		})),
		textGroups: stems.map((stem, i) => ({
			visible: true,
			rect: { x: 100, y: 1000 + i * 244 - 100, w: 600, h: 24 },
			stem,
			items: ['A', 'B', 'C', 'D'].map((l, j) => ({
				text: `${l}. 选项正文`,
				visible: true,
				rect: { x: 100, y: 1000 + i * 244 + j * 30, w: 300, h: 24 },
			})),
		})),
		headings: [],
		progressTexts: [],
	});

	// 三种编号写法都要被当成"有编号"从而参与校验：序号与位置不符 → needsReview
	for (const prefix of ['1、', '【1】', '一、']) {
		const out = buildQuestions(mkRaw([`${prefix}第1题题干内容`, '2、第2题题干内容']), []);
		assert.equal(out.questions[0]?.needsReview, false, `${prefix} 第1题序号正确，不应标记`);
		assert.equal(out.uncheckedOrdinal, 0, `${prefix} 两题都能识别题号，未校验计数应为 0`);
	}
});

/* ── H-2：未校验可观测 ─────────────────────────────── */

function ordinalRaw(stems) {
	return {
		dpr: 1,
		navMax: stems.length,
		scrollY: 0,
		controlGroups: stems.map((_, i) => ({
			name: `q${i + 1}`,
			type: 'radio',
			groupLabel: '',
			controls: ['A', 'B', 'C', 'D'].map((letter, j) => ({
				letter,
				label: `${letter}. 选项正文足够长`,
				visible: true,
				covered: false,
				rect: { x: 100, y: 1000 + i * 244 + j * 30, w: 300, h: 24 },
			})),
		})),
		textGroups: stems.map((stem, i) => ({
			visible: true,
			rect: { x: 100, y: 1000 + i * 244 - 100, w: 600, h: 24 },
			stem,
			items: ['A', 'B', 'C', 'D'].map((l, j) => ({
				text: `${l}. 选项正文`,
				visible: true,
				rect: { x: 100, y: 1000 + i * 244 + j * 30, w: 300, h: 24 },
			})),
		})),
		headings: [],
		progressTexts: [],
	};
}

test('未校验可观测：无编号题干会计入 uncheckedOrdinal，但不标记也不跳过', () => {
	const out = buildQuestions(ordinalRaw(['这是没有编号的题干内容一', '这也是没有编号的题干内容二']), []);
	assert.equal(out.uncheckedOrdinal, 2, `两题都没有题号，未校验计数应为 2，实际 ${out.uncheckedOrdinal}`);
	// 关键：仍然进入结果、不标 needsReview、不跳过
	assert.equal(out.questions.length, 2, '无编号的题仍必须进入队列，不能跳过');
	assert.equal(out.skipped, 0, '无编号不应被计入 skipped');
	assert.ok(
		out.questions.every((q) => q.needsReview === false),
		'无编号只是无法校验，不是可疑，不得标记 needsReview',
	);
});

test('未校验可观测：有编号的题不计入 uncheckedOrdinal', () => {
	const out = buildQuestions(ordinalRaw(['1、第1题题干内容', '2、第2题题干内容']), []);
	assert.equal(out.uncheckedOrdinal, 0, '两题都有题号，未校验计数应为 0');
	assert.equal(out.questions.length, 2);
});

test('未校验可观测：混合页面只统计无编号的那几题', () => {
	const out = buildQuestions(
		ordinalRaw(['1、第1题题干内容', '这是没有编号的题干', '3、第3题题干内容', '另一道没有编号的题干']),
		[],
	);
	assert.equal(out.uncheckedOrdinal, 2, `4 题里 2 题无编号，实际 ${out.uncheckedOrdinal}`);
	assert.equal(out.questions.length, 4, '混合页面仍应组装出全部 4 题');
});

test('未校验可观测：既有调用方拿到的对象多了字段但不缺字段', () => {
	// dom-reader 用 `...out` 展开后继续读 questions/skipped/total/missingTextGroup，
	// 新增字段必须是追加式，不能改名或删除既有字段。
	const out = buildQuestions(ordinalRaw(['1、第1题题干内容']), []);
	for (const key of ['questions', 'skipped', 'total', 'missingTextGroup', 'uncheckedOrdinal']) {
		assert.ok(key in out, `返回对象必须含 ${key}`);
	}
	assert.ok(Array.isArray(out.questions));
	assert.equal(typeof out.skipped, 'number');
	assert.equal(typeof out.total, 'number');
	assert.equal(typeof out.missingTextGroup, 'number');
	assert.equal(typeof out.uncheckedOrdinal, 'number');
});

/* ── F4：畸形中文数字不当作题号 ───────────────────────
 * 按位权累加本身对合法写法是对的，但畸形输入（「十十」「二十三十」「一一」）
 * 会算出 20/50/1 这种看起来合理的题号 —— 一旦被当成题号，seqNo 与 expectedNo
 * 就整体错位，把后面所有题误标成「序号不符」。这类连错比「认不出」严重得多，
 * 所以畸形组合一律返回 null（当作没有题号，该题不做序号校验）。
 */
test('题号识别：畸形中文数字返回 null，不当作题号', () => {
	for (const bad of ['零一、', '十十、', '二十三十、', '一一、', '百百、', '十百、']) {
		assert.equal(
			parseStemOrdinal(`${bad}题干`),
			null,
			`${bad} 是畸形写法，不得被当成题号（否则会连锁误标后续所有题）`,
		);
	}
});

test('题号识别：畸形判定不影响合法组合式写法', () => {
	// 与上一条成对：收紧判定后，所有合法写法必须仍然正确
	const legal = [
		['一、', 1], ['十、', 10], ['十一、', 11], ['十六、', 16],
		['二十、', 20], ['二十三、', 23], ['四十五、', 45], ['八十、', 80],
		['一百、', 100], ['一百零五、', 105], ['一百二十三、', 123],
		['二百五十、', 250], ['三百六十七、', 367], ['七百零八、', 708],
		['九百九十九、', 999],
	];
	for (const [prefix, want] of legal) {
		assert.equal(parseStemOrdinal(`${prefix}题干`), want, `${prefix} 应为 ${want}`);
	}
});
