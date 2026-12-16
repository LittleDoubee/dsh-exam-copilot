// 宿主半边（lib/index.js）的 handler 冒烟测试。
//
// 为什么必须单独有这一组：
//   `banks.match` 里写成了 `normalizeStem(question.stem)`，而文件顶部只
//   import 了它（修复前甚至没 import，只在别的 handler 里做过局部解构别名）。
//   于是每次调用都抛 `ReferenceError: normalizeStem is not defined`。
//
//   这个 bug 的特征是致命的：
//     * 287 项单测全绿 —— 因为没有任何一项调用过 lib/index.js 的 handler
//     * import 正常 —— 错误在运行期才炸，模块加载阶段看不出来
//     * 只有实际点击才暴露，而面板上没有任何入口会直接调 banks.match
//
// 所以这里补的是**结构性盲区**：所有 handler 都至少被调用一次。
//
// 两个刻意的设计：
//   ① 名单不手写。从源码正则抓 handler 名 + 抓 handler 体，
//      「体内出现 engineClient( / browserLauncher」就自动跳过 ——
//      手写清单正是这类 bug 的温床（新增 handler 会漏）。
//   ② 判据只认「代码级错误」（is not defined / is not a function）。
//      NOT_FOUND / NO_PROFILE / ENGINE_UNAVAILABLE 都是**正常业务返回**，
//      因为这个测试刻意不提供引擎、模型、配置。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findUndefinedCalls } from './_static-udf.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
// 示例题库由使用者自备（不随仓库发布）；缺失时跳过依赖它的用例
const SAMPLE_BANK = path.join(ROOT, 'mock', 'mock-12.json');
const HAS_SAMPLE = fs.existsSync(SAMPLE_BANK);
const INDEX_SRC = path.join(ROOT, 'lib', 'index.js');
/** 插件主体源码：index.js 加上拆出去的 handlers/*.js 与 plugin/*.js，按顺序拼接。 */
function readPluginSrc() {
	const parts = [fs.readFileSync(INDEX_SRC, 'utf8')];
	for (const sub of ['handlers', 'plugin']) {
		const dir = path.join(ROOT, 'lib', sub);
		for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.js')).sort()) {
			parts.push(fs.readFileSync(path.join(dir, f), 'utf8'));
		}
	}
	return parts.join('\n');
}


/**
 * 从源码里抓出每个 handler 的名字与函数体。
 *
 * 为什么要解析函数体而不是维护「跳过清单」：
 *   跳过清单会随代码演进失效，而真正的判据是「这个 handler 会不会起外部进程」，
 *   那个信息就写在体内（engineClient / browserLauncher）。
 */
/** 从 i（左花括号之后）开始做括号配对，返回函数体结束位置（跳过字符串内的括号）。 */
function bodyEnd(src, i) {
	let depth = 1;
	let q = null;
	while (i < src.length && depth > 0) {
		const c = src[i];
		if (q) {
			if (c === q && src[i - 1] !== '\\') q = null;
		} else if (c === '"' || c === "'" || c === '`') {
			q = c;
		} else if (c === '{') {
			depth += 1;
		} else if (c === '}') {
			depth -= 1;
		}
		i += 1;
	}
	return i;
}

function scanHandlers(src) {
	const out = [];
	// 处理函数表：'name': (...a) => hName(d, ...a)，函数体在文件内的独立函数里
	const tableRe = /^\t\t'?([a-zA-Z.]+)'?: \(\.\.\.a\) => (\w+)\(d, \.\.\.a\),$/gm;
	let t;
	while ((t = tableRe.exec(src))) {
		const fnRe = new RegExp('function ' + t[2] + '\\([^)]*\\)\\s*\\{');
		const fm = fnRe.exec(src);
		if (!fm) continue;
		const bodyStart = fm.index + fm[0].length;
		out.push({ name: t[1], body: src.slice(bodyStart, bodyEnd(src, bodyStart) - 1) });
	}
	const re = /async '([a-zA-Z.]+)'\([^)]*\)\s*\{/g;
	let m;
	while ((m = re.exec(src))) {
		const name = m[1];
		const bodyStart = m.index + m[0].length;
		// 括号配对，取出完整函数体（跳过字符串内的括号）
		let depth = 1;
		let i = bodyStart;
		let q = null;
		while (i < src.length && depth > 0) {
			const c = src[i];
			if (q) {
				if (c === q && src[i - 1] !== '\\') q = null;
			} else if (c === '"' || c === "'" || c === '`') {
				q = c;
			} else if (c === '{') {
				depth += 1;
			} else if (c === '}') {
				depth -= 1;
			}
			i += 1;
		}
		out.push({ name, body: src.slice(bodyStart, i - 1) });
	}
	return out;
}

/**
 * 给每个 handler 一份「能推进到实现体」的最小合法 body。
 *
 * 为什么需要（踩过）：空 body 会在入口的前置校验被拦下，
 *   例如 banks.match 的 `if (!id) return fail('NO_BANK', ...)`，
 *   此时 normalizeStem 那行压根没执行，测试绿着、bug 还在。
 *   实测回退修复后空 body 版本仍全绿 —— 它只证明「handler 不崩」。
 *
 * 这里按名字给最小入参。给不准的（不存在的 id / 空数组）没关系：
 * 目标是让流程**走进实现体**，随后正常返回 NOT_FOUND 等业务错误。
 * 判据只认代码级错误，所以业务错误完全不算失败。
 */
function minimalBody(name) {
	const bankId = 'bank-nonexistent';
	const base = { id: bankId, bankIds: [bankId], profileId: 'profile-nonexistent' };
	switch (name) {
		// ── 题库：必须同时给 id + question，否则走不到匹配实现 ──
		case 'banks.match':
			return {
				...base,
				question: {
					stem: '这是一道用于冒烟测试的题干',
					qtype: '单选题',
					opts: [
						{ letter: 'A', text: '甲' },
						{ letter: 'B', text: '乙' },
					],
				},
			};
		case 'banks.search':
			return { ...base, q: '冒烟' };
		case 'banks.fillMiss':
			return { ...base, question: { stem: '冒烟题干', options: [] }, answer: 'A' };
		case 'banks.import':
			// 不给 filePath/fileBytes：走「没内容可导入」分支，但会先跑完类型分派
			return { bankId, dryRun: true };
		case 'banks.get':
		case 'banks.delete':
		case 'banks.sources':
		case 'banks.removeSource':
		case 'banks.misses':
		case 'banks.clear':
			return base;
		case 'profiles.get':
		case 'profiles.delete':
			return { id: 'profile-nonexistent' };
		case 'profiles.save':
			return { profile: { id: 'profile-smoke', name: 'smoke', zones: [] } };
		case 'settings.save':
			return { patch: {} };
		case 'run.act':
			return { ...base, envelope: { action: 'wait', params: { ms: 1 } } };
		case 'run.pause':
			return { reason: 'smoke' };
		case 'run.confirmSubmit':
			return { reason: 'smoke' };
		case 'ocr.read':
			return { region: null, engine: 'auto' };
		case 'screen.preview':
		case 'screen.previewCached':
			return { region: null, maxWidth: 100 };
		case 'zones.preview':
			return { regions: [], timeoutMs: 1 };
		default:
			return base;
	}
}

/** 起一个最小宿主，返回 { rpc, cleanup }。数据目录是临时目录，跑完即删。 */
async function bootHost() {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dshec-h-'));
	const home = path.join(tmp, 'dsh-home');
	fs.mkdirSync(home, { recursive: true });

	const routes = new Map();
	const ctx = {
		logger: { info: () => {}, warn: () => {} },
		dsh: { home },
		effect: (fn) => {
			const dispose = fn?.();
			return typeof dispose === 'function' ? dispose : () => {};
		},
		inject: (deps, cb) => {
			if (deps.includes('webServer')) {
				cb({
					webServer: {
						register: (spec) => {
							routes.set(spec.path, spec.handler);
							return () => {};
						},
					},
					effect: (fn) => {
						const dispose = fn?.();
						return typeof dispose === 'function' ? dispose : () => {};
					},
				});
			} else if (deps.includes('tools')) {
				cb({ tools: { register: () => {} } });
			}
			// llm 刻意不注入：测试不需要真模型，缺了插件也必须能加载
		},
	};

	const mod = await import('../lib/index.js');
	mod.apply(ctx);

	const handler = routes.get('/plugins/dsh-exam-copilot/exam-copilot');
	if (!handler) throw new Error('HTTP 路由没挂上：' + [...routes.keys()].join(','));

	/** 模拟宿主 req/res 调一次 RPC。超时不判失败（见上方 ②）。 */
	function rpc(endpoint, payload = {}, timeoutMs = 5000) {
		return new Promise((resolve) => {
			const body = Buffer.from(JSON.stringify({ endpoint, payload }), 'utf8');
			let done = false;
			const finish = (v) => {
				if (done) return;
				done = true;
				resolve(v);
			};
			const timer = setTimeout(() => finish({ __timeout: true }), timeoutMs);
			timer.unref?.();

			const req = {
				method: 'POST',
				headers: { host: '127.0.0.1:11246', 'content-type': 'application/json' },
				on: (ev, fn) => {
					if (ev === 'data') fn(body);
					else if (ev === 'end') fn();
					return req;
				},
				destroy: () => {},
			};
			const chunks = [];
			const res = {
				statusCode: 0,
				setHeader: () => {},
				end: (s) => {
					if (s) chunks.push(String(s));
				},
			};
			Promise.resolve(handler(req, res))
				.then(() => {
					clearTimeout(timer);
					const text = chunks.join('');
					try {
						finish(JSON.parse(text));
					} catch {
						finish({ __bad: text.slice(0, 200) });
					}
				})
				.catch((err) => {
					clearTimeout(timer);
					finish({ __thrown: err?.message ?? String(err) });
				});
		});
	}

	// dataDir 一并返回：部分用例需要直接落盘（如构造 miss 记录固件）
	const dataDir = path.join(home, 'exam-copilot');
	return { rpc, dataDir, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

test('handler 扫描器：能抓到足够多的 handler（防止正则失效后本组静默空跑）', () => {
	const src = readPluginSrc();
	const handlers = scanHandlers(src);
	assert.ok(handlers.length >= 30, `只抓到 ${handlers.length} 个 handler，正则可能失效`);
	// 抽查几个必须存在的，确认名字抓对了
	const names = handlers.map((h) => h.name);
	for (const must of ['banks.match', 'banks.import', 'run.state', 'profiles.list', 'zones.meta']) {
		assert.ok(names.includes(must), `漏了 handler: ${must}`);
	}
});

test('静态：handler 里不能调用未声明的标识符（抓 is not defined）', () => {
	// 这条是本组里**唯一真正可靠**地抓住本次事故的检查。
	//
	// 为什么另外两种写法都不行（都实测过）：
	//   ① 空 body 调 handler → banks.match 在 `if (!id) return fail('NO_BANK')`
	//      就返回，normalizeStem 那行压根没执行 → 绿着、bug 还在。
	//   ② 按名字给最小合法 body → 又卡在 getBankIndex(id) 返回 null 的
	//      NOT_FOUND 上 → 还是绿。调用式冒烟永远只覆盖到第一个 return 之前。
	// 而 `x is not defined` 是**纯静态**性质，与运行时能否走到无关。
	const src = readPluginSrc();
	const bad = findUndefinedCalls(src);
	assert.deepEqual(
		bad.map((b) => b.name),
		[],
		`lib/index.js 调用了未声明的标识符（运行期必抛 is not defined）：${bad.map((b) => b.name).join(', ')}`
	);

	// 自检：分析器必须真的能判别，而不是永远返回空数组。
	// 这里构造一个「只删掉 import」的版本，必须被抓到 —— 等价于本次事故。
	const reverted = src.replaceAll(
		/import \{ AUTO_ACCEPT, BankIndex, CONFIDENCE, matchQuestion, normalizeStem \} from '\.{1,2}\/core\/bank\.js';/g,
		"import { AUTO_ACCEPT, BankIndex, CONFIDENCE, matchQuestion } from './core/bank.js';"
	);
	assert.notEqual(reverted, src, '自检失败：找不到那行 import，分析器可能已与实际代码脱节');
	assert.ok(
		findUndefinedCalls(reverted).some((b) => b.name === 'normalizeStem'),
		'自检失败：分析器抓不到「删除 import 后的 normalizeStem」，说明它不可信'
	);
});

test('引擎客户端必须与 Runner 的调用面一致（resume 缺失导致整个自动答题跑不起来）', async () => {
	// run.start 直接失败
	//   "无法放行引擎动作：this.engine.resume is not a function"
	// 引擎侧 /v1/resume 一直存在，但 EngineClient 从没包装过它。
	// 单测全绿是因为单测用**假引擎**，假引擎有 resume，真引擎没有 ——
	// 这类"接口面不对齐"用运行时测不出来，只能静态比对。
	const { EngineClient } = await import('../lib/core/engine-client.js');
	const runnerSrc = fs.readFileSync(path.join(ROOT, 'lib', 'core', 'runner.js'), 'utf8');

	// 抓 runner 里所有 this.engine.xxx( 的调用
	const used = new Set([...runnerSrc.matchAll(/this\.engine\.([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]));
	assert.ok(used.size >= 5, `只抓到 ${used.size} 个引擎调用，正则可能失效`);

	const missing = [];
	for (const name of used) {
		if (typeof EngineClient.prototype[name] !== 'function') missing.push(name);
	}
	assert.deepEqual(
		missing,
		[],
		`Runner 调用了 EngineClient 上不存在的方法（运行期必抛 "is not a function"）：${missing.join(', ')}`
	);

	// 顺带确认几个关键方法确实在（防止 rename 后悄悄漏掉）
	for (const must of ['health', 'screenshot', 'ocr', 'act', 'panic', 'resume', 'readProgress']) {
		assert.equal(typeof EngineClient.prototype[must], 'function', `EngineClient 缺 ${must}()`);
	}
});

test('所有不依赖引擎的 handler 都不能抛代码级错误（覆盖盲区）', async () => {
	const src = readPluginSrc();
	const handlers = scanHandlers(src);
	const { rpc, cleanup } = await bootHost();
	try {
		const failures = [];
		let called = 0;
		let skipped = 0;
		for (const h of handlers) {
			// 会起 Python 引擎 / 浏览器 / 全屏窗的，单测里不能碰
			// ensureEngine 会拉起引擎；envPython/runPython 会起 Python 子进程
			if (/engineClient\(|browserLauncher|ensureEngine\(|envPython\(|runPython\(/.test(h.body)) {
				skipped += 1;
				continue;
			}
			called += 1;
			// 传「最小合法 body」而不是空 body。
			//
			// 为什么必须这样（这是本条测试自己的真实缺陷，踩过一次）：
			//   空 body 会命中入口的前置校验并提前 return，例如 banks.match：
			//       if (!id) return fail('NO_BANK', ...);
			//   于是 normalizeStem 那行根本没执行 —— 测试「绿」，bug 还在。
			//   实测把修复回退后，空 body 版本依然全绿，说明它只证明了
			//   「handler 不崩」，没证明「handler 真的跑到了实现」。
			//   所以按 handler 名给最小合法入参，把流程推进到实现体。
			const res = await rpc(h.name, minimalBody(h.name));
			if (res.__thrown) {
				failures.push({ name: h.name, thrown: res.__thrown });
				continue;
			}
			if (res.__bad) {
				failures.push({ name: h.name, badResponse: res.__bad });
				continue;
			}
			const msg = String(res?.error?.message ?? '');
			if (/is not defined/.test(msg) || /is not a function/.test(msg)) {
				failures.push({ name: h.name, code: res.error.code, message: msg });
			}
		}
		assert.ok(called >= 15, `实际只调用了 ${called} 个 handler，覆盖率太低`);
		assert.deepEqual(failures, [], `handler 里有代码级错误：\n${JSON.stringify(failures, null, 1)}`);
		console.log(`    [handler 冒烟] 调用 ${called} 个，跳过 ${skipped} 个（需引擎/浏览器）`);
	} finally {
		cleanup();
	}
});

test('banks.match：修复后必须能命中（normalizeStem 未定义回归）', { skip: !HAS_SAMPLE }, async () => {
	const { rpc, cleanup } = await bootHost();
	try {
		const created = await rpc('banks.create', { name: 'match-regression' });
		assert.equal(created.ok, true, JSON.stringify(created.error));
		const bankId = created.value.id;

		const imp = await rpc('banks.import', {
			filePath: path.join(ROOT, 'mock', 'mock-12.json'),
			bankId,
			dryRun: false,
		});
		assert.equal(imp.ok, true, JSON.stringify(imp.error));
		assert.equal(imp.value.summary.normalizedCount, 12);
		assert.equal(imp.value.summary.withAnswer, 12, '12 题都必须切出答案');

		// ★ 修复前这里返回 { ok:false, error:{ code:'INTERNAL',
		//    message:'normalizeStem is not defined' } }
		const matched = await rpc('banks.match', {
			id: bankId,
			question: {
				stem: '根据《印刷业管理条例》，从事出版物印刷经营活动的企业，应当取得下列哪项许可？',
				qtype: '单选题',
				opts: [
					{ letter: 'A', text: '印刷经营许可证' },
					{ letter: 'B', text: '出版物经营许可证' },
					{ letter: 'C', text: '特种行业许可证' },
					{ letter: 'D', text: '营业执照即可' },
				],
			},
		});
		assert.equal(matched.ok, true, `banks.match 崩了：${JSON.stringify(matched.error)}`);
		assert.equal(matched.value.answer, 'A');
		assert.equal(matched.value.confidence, 'high');
		assert.equal(matched.value.autoAccept, true, 'high 必须落在 AUTO_ACCEPT 里');
	} finally {
		cleanup();
	}
});

test('banks.match：示例题库逐条全中（题库通道确实能用）', { skip: !HAS_SAMPLE }, async () => {
	const { rpc, cleanup } = await bootHost();
	try {
		const created = await rpc('banks.create', { name: 'match-all' });
		const bankId = created.value.id;
		await rpc('banks.import', {
			filePath: path.join(ROOT, 'mock', 'mock-12.json'),
			bankId,
			dryRun: false,
		});

		const items = JSON.parse(fs.readFileSync(path.join(ROOT, 'mock', 'mock-12.json'), 'utf8')).items;
		assert.equal(items.length, 12, '示例题库应该是 12 题');

		const fails = [];
		for (const it of items) {
			const r = await rpc('banks.match', {
				id: bankId,
				question: { stem: it.stem, qtype: it.qtype, opts: it.options },
			});
			const v = r.value ?? {};
			const ok = r.ok && v.answer === it.answer && (v.confidence === 'high' || v.confidence === 'medium-high');
			if (!ok) fails.push({ no: it.no, want: it.answer, got: v.answer, conf: v.confidence, err: r.error });
		}
		assert.deepEqual(fails, [], `题库匹配失败：\n${JSON.stringify(fails, null, 1)}`);
	} finally {
		cleanup();
	}
});

test('banks.sources：文本/JSON 导入的题也能列出来源（不能整块消失）', { skip: !HAS_SAMPLE }, async () => {
	const { rpc, cleanup } = await bootHost();
	try {
		const created = await rpc('banks.create', { name: 'sources-regression' });
		const bankId = created.value.id;
		await rpc('banks.import', {
			filePath: path.join(ROOT, 'mock', 'mock-12.json'),
			bankId,
			dryRun: false,
		});

		const src = await rpc('banks.sources', { id: bankId });
		assert.equal(src.ok, true, JSON.stringify(src.error));
		// 关键：哪怕没有 srcHash，也必须能从题的 source 字段聚合出来。
		// 旧实现返回空数组 → 面板整块消失，用户以为功能没做。
		assert.ok(Array.isArray(src.value.sources), 'sources 必须是数组，不能是 undefined');
		assert.equal(src.value.sources.length, 1);
		assert.match(src.value.sources[0].name, /mock-12\.json$/);
		assert.equal(src.value.total, 12);
	} finally {
		cleanup();
	}
});

/* ── banks.search：面板搜索的真实链路 ───────────────── */

/**
 * 这一组必须真跑 handler，不能只 grep 源码。
 *
 * 触发形态：handler 里写了
 *   `const { normalizeStem: normStem } = await import('./core/bank.js');`
 * 而 banks.js 在 lib/handlers/ 下 —— 该相对路径解析成
 * lib/handlers/core/bank.js，文件不存在，动态 import 在运行期抛
 * ERR_MODULE_NOT_FOUND。模块加载阶段完全正常，单测全绿，
 * 只有用户点「搜索」才炸。
 */
async function makeBankWithItems(h, stems) {
	const created = await h.rpc('banks.create', { name: 'search-regression' });
	assert.equal(created.ok, true, JSON.stringify(created.error));
	const bankId = created.value.id;
	await h.rpc('banks.import', {
		bankId,
		text: stems.join('\n'),
		dryRun: false,
	});
	return bankId;
}

/** 从宿主 dataDir 起一个 BankStore，用于构造 miss 记录固件。
 *
 * BankStore 的构造参数是 banks 目录本身（不是 Store 实例）——
 * miss 落在它 root 下的 misses.jsonl，与插件运行期用的是同一份文件。
 */
async function openBankStore(h) {
	const { BankStore } = await import('../lib/core/bank-store.js');
	const banksDir = path.join(h.dataDir, 'banks');
	return { bankStore: new BankStore(banksDir) };
}

test('banks.search：真跑 handler 能返回命中（动态 import 路径错误回归）', async () => {
	const h = await bootHost();
	const { cleanup } = h;
	try {
		const bankId = await makeBankWithItems(h, [
			'1. 根据《印刷业管理条例》，从事出版物印刷经营活动应当取得什么许可？\nA. 印刷经营许可证\nB. 出版物经营许可证\n答案：A',
			'2. 完全无关的一道会计题目，关于资产负债表的内容。\nA. 甲\nB. 乙\n答案：B',
		]);
		const res = await h.rpc('banks.search', { id: bankId, q: '印刷经营' });
		assert.equal(res.ok, true, '搜索不能报错：' + JSON.stringify(res.error));
		assert.ok(Array.isArray(res.value.hits), 'hits 必须是数组');
		assert.ok(res.value.hits.length > 0, '必须命中至少一条');
		assert.match(String(res.value.hits[0].stem), /印刷业管理条例/, '命中的应是被搜的那条');
		assert.ok(
			!res.value.hits.some((it) => /资产负债表/.test(String(it.stem))),
			'无关题不应出现在结果里'
		);
	} finally {
		cleanup();
	}
});

test('banks.search：q 为空返回 EMPTY_QUERY', async () => {
	const h = await bootHost();
	try {
		const bankId = await makeBankWithItems(h, ['1. 任意题干内容\n答案：A']);
		const res = await h.rpc('banks.search', { id: bankId, q: '   ' });
		assert.equal(res.ok, false);
		assert.equal(res.error.code, 'EMPTY_QUERY');
	} finally {
		h.cleanup();
	}
});

test('banks.search：id 为空返回 NO_BANK', async () => {
	const h = await bootHost();
	try {
		const res = await h.rpc('banks.search', { q: '印刷经营' });
		assert.equal(res.ok, false);
		assert.equal(res.error.code, 'NO_BANK');
	} finally {
		h.cleanup();
	}
});

test('banks.search：单字查询被拒绝并提示至少 2 个字', async () => {
	const h = await bootHost();
	try {
		const bankId = await makeBankWithItems(h, [
			'1. 根据《印刷业管理条例》的规定\n答案：A',
			'2. 另一道题的内容\n答案：B',
		]);
		// 单字「的」在旧实现里会命中全库
		const res = await h.rpc('banks.search', { id: bankId, q: '的' });
		assert.equal(res.ok, false, '单字查询应被拒绝');
		assert.equal(res.error.code, 'QUERY_TOO_SHORT');
		assert.match(String(res.error.message || ''), /2 个字/);
	} finally {
		h.cleanup();
	}
});

test('banks.search：OCR 噪声下仍能命中（不再卡 jaccard 0.6）', async () => {
	const h = await bootHost();
	try {
		const bankId = await makeBankWithItems(h, [
			'1. 根据印刷业管理条例从事出版物印刷经营活动应当取得什么许可\n答案：A',
		]);
		// 查询措辞与题干不完全一致
		const res = await h.rpc('banks.search', { id: bankId, q: '印刷业管理条例 出版物印刷经营' });
		assert.equal(res.ok, true, JSON.stringify(res.error));
		assert.ok(res.value.hits.length > 0, '带噪声的查询也应命中');
	} finally {
		h.cleanup();
	}
});

/* ── banks.misses：归属过滤 + 信息完整性 ─────────────── */

const MISS_FIXTURE = (bankId, stem, opts, qtype) => ({
	at: new Date().toISOString(),
	stem,
	qtype,
	opts,
	perBank: [{ bankId, confidence: 0.2, stem: 0.2, options: 0.1 }],
	reason: 'below_threshold',
});

test('banks.misses：按 bankId 过滤，不把无关题库的缺口串过来', async () => {
	const h = await bootHost();
	try {
		const a = (await h.rpc('banks.create', { name: 'miss-A' })).value.id;
		const b = (await h.rpc('banks.create', { name: 'miss-B' })).value.id;
		const { bankStore } = await openBankStore(h);
		bankStore.recordMiss(MISS_FIXTURE(a, '只属于 A 的缺口题', [{ letter: 'A', text: '甲' }], '单选题'));
		bankStore.recordMiss(MISS_FIXTURE(b, '只属于 B 的缺口题', [], '判断题'));

		const onlyA = await h.rpc('banks.misses', { bankId: a });
		assert.equal(onlyA.ok, true, JSON.stringify(onlyA.error));
		const stemsA = (onlyA.value.groups || []).map((g) => g.stem);
		assert.ok(stemsA.includes('只属于 A 的缺口题'), 'A 的缺口要能看到');
		assert.ok(!stemsA.includes('只属于 B 的缺口题'), 'B 的缺口不应出现在 A 的列表里');

		const onlyB = await h.rpc('banks.misses', { bankId: b });
		const stemsB = (onlyB.value.groups || []).map((g) => g.stem);
		assert.ok(stemsB.includes('只属于 B 的缺口题'));
		assert.ok(!stemsB.includes('只属于 A 的缺口题'));

		// 不传 bankId 时保持全局视图
		const all = await h.rpc('banks.misses', {});
		const stemsAll = (all.value.groups || []).map((g) => g.stem);
		assert.ok(
			stemsAll.includes('只属于 A 的缺口题') && stemsAll.includes('只属于 B 的缺口题'),
			'不传 bankId 时应返回全部'
		);
	} finally {
		h.cleanup();
	}
});

test('banks.misses：选项/题型/归属库要随聚合结果一起返回（补题的判断依据）', async () => {
	const h = await bootHost();
	try {
		const bankId = (await h.rpc('banks.create', { name: 'miss-opts' })).value.id;
		const { bankStore } = await openBankStore(h);
		bankStore.recordMiss(
			MISS_FIXTURE(
				bankId,
				'带选项的缺口题',
				[{ letter: 'A', text: '印刷经营许可证' }, { letter: 'B', text: '出版物经营许可证' }],
				'单选题'
			)
		);
		const res = await h.rpc('banks.misses', { bankId });
		assert.equal(res.ok, true, JSON.stringify(res.error));
		const g = (res.value.groups || []).find((x) => x.stem === '带选项的缺口题');
		assert.ok(g, '应聚合出该题');
		assert.ok(Array.isArray(g.opts) && g.opts.length === 2, '选项必须回给前端，否则用户看不到选哪个');
		assert.equal(g.opts[0].letter, 'A');
		assert.equal(g.qtype, '单选题');
		assert.ok(Array.isArray(g.bankIds) && g.bankIds.includes(bankId), '归属库要一并返回');
	} finally {
		h.cleanup();
	}
});


/* ── 补题：服务端归属 / 缺口归属 / 幂等 / 检索排序 ─────── */

function MISS_REC(bankId, stem, { ok = false, confidence = 'low', qtype = '单选题', opts = [] } = {}) {
	return {
		at: new Date().toISOString(),
		stem,
		qtype,
		opts,
		perBank: [{ bankId, ok, confidence, stem: ok ? 0.9 : 0.2, options: ok ? 0.9 : 0.1, reason: '' }],
		reason: ok ? 'low_confidence' : 'below_threshold',
	};
}

test('F1：直调 fillMiss，归属不符 → NOT_OWNER 且目标库题数不变', async () => {
	const h = await bootHost();
	try {
		const a = (await h.rpc('banks.create', { name: 'owner-A' })).value.id;
		const b = (await h.rpc('banks.create', { name: 'owner-B' })).value.id;
		const { bankStore } = await openBankStore(h);
		// 库 A 的缺口（真缺：ok=false）
		bankStore.recordMiss(MISS_REC(a, '只属于库 A 的缺口题'));

		const before = (await h.rpc('banks.get', { id: b })).value?.meta?.count ?? 0;
		// 绕过前端，直接把 A 的缺口补进 B
		const res = await h.rpc('banks.fillMiss', {
			bankId: b,
			stem: '只属于库 A 的缺口题',
			answer: 'A',
			qtype: '单选题',
			options: [{ letter: 'A', text: '甲' }],
		});
		assert.equal(res.ok, false, '归属不符必须拒绝，不能靠前端拦');
		assert.equal(res.error.code, 'NOT_OWNER');
		// 另一种情况：确实有缺口，但缺口是别的库（此处 A 真缺，目标却是 B）。
		// 文案不该带「所有参与库均已存在」那句 —— 那是缺口集为空专用的。
		const msg = String(res.error.message || '');
		assert.match(msg, /不属于该题库/, '应说明不属于当前题库');
		assert.doesNotMatch(msg, /所有参与库中均已存在/, '有缺口时不该误称「都已存在」');
		const after = (await h.rpc('banks.get', { id: b })).value?.meta?.count ?? 0;
		assert.equal(after, before, '被拒绝时目标库题数不能变');
	} finally {
		h.cleanup();
	}
});

test('F1：补进自己库仍要允许（不能把正常路径堵死）', async () => {
	const h = await bootHost();
	try {
		const a = (await h.rpc('banks.create', { name: 'owner-A2' })).value.id;
		const { bankStore } = await openBankStore(h);
		bankStore.recordMiss(MISS_REC(a, '库 A 自己的缺口题'));
		const res = await h.rpc('banks.fillMiss', {
			bankId: a, stem: '库 A 自己的缺口题', answer: 'A', qtype: '单选题',
			options: [{ letter: 'A', text: '甲' }],
		});
		assert.equal(res.ok, true, '归属正确时应允许：' + JSON.stringify(res.error));
		assert.equal(res.value.added, 1);
	} finally {
		h.cleanup();
	}
});

test('F1：stem 不来自任何 miss 记录时允许通过（手填新题）', async () => {
	const h = await bootHost();
	try {
		const a = (await h.rpc('banks.create', { name: 'no-miss' })).value.id;
		const res = await h.rpc('banks.fillMiss', {
			bankId: a, stem: '这条题干压根没出现在 miss 里', answer: 'A', qtype: '单选题',
			options: [{ letter: 'A', text: '甲' }],
		});
		assert.equal(res.ok, true, '不是补题路径时不该拦');
	} finally {
		h.cleanup();
	}
});

test('F2：已含该题的库不能出现在缺口归属里', async () => {
	const h = await bootHost();
	try {
		const a = (await h.rpc('banks.create', { name: 'has-it' })).value.id;
		const b = (await h.rpc('banks.create', { name: 'missing-it' })).value.id;
		const { bankStore } = await openBankStore(h);
		// 一条 miss：A 有这道题（ok=true 但置信低），B 真缺（ok=false）
		bankStore.recordMiss({
			at: new Date().toISOString(),
			stem: 'A 已有但选项不吻合的题',
			qtype: '单选题',
			opts: [{ letter: 'A', text: '甲' }],
			perBank: [
				{ bankId: a, ok: true, confidence: 'medium', stem: 0.95, options: 0.5, reason: 'options_mismatch' },
				{ bankId: b, ok: false, confidence: 'low', stem: 0.2, options: 0.1, reason: '' },
			],
			reason: 'low_confidence',
		});
		const res = await h.rpc('banks.misses', {});
		const g = (res.value.groups || []).find((x) => x.stem.includes('A 已有但选项不吻合'));
		assert.ok(g, '应聚合出该题');
		assert.deepEqual(g.gapBankIds, [b], '缺口归属只能是真缺这道题的库');
		assert.deepEqual(g.seenBankIds, [a], '已含该题的库归到 seen');
		assert.ok(!(g.bankIds || []).includes(a), 'bankIds（可补目标）不能含已有该题的库');
	} finally {
		h.cleanup();
	}
});

test('F3：同一条连补两次 → 库里只有一条（幂等）', async () => {
	const h = await bootHost();
	try {
		const a = (await h.rpc('banks.create', { name: 'idem' })).value.id;
		const { bankStore } = await openBankStore(h);
		bankStore.recordMiss(MISS_REC(a, '会被连补两次的题'));
		const payload = { bankId: a, stem: '会被连补两次的题', answer: 'A', qtype: '单选题', options: [{ letter: 'A', text: '甲' }] };
		const r1 = await h.rpc('banks.fillMiss', payload);
		assert.equal(r1.ok, true);
		const r2 = await h.rpc('banks.fillMiss', payload);
		assert.equal(r2.ok, true, '第二次不该报错');
		const items = (await h.rpc('banks.get', { id: a })).value?.preview ?? [];
		const same = items.filter((it) => String(it.stem || '').includes('会被连补两次'));
		assert.equal(same.length, 1, '库里必须只有一条，不能重复追加');
	} finally {
		h.cleanup();
	}
});

test('F3：补题成功后该 miss 记录被剔除', async () => {
	const h = await bootHost();
	try {
		const a = (await h.rpc('banks.create', { name: 'miss-clean' })).value.id;
		const { bankStore } = await openBankStore(h);
		bankStore.recordMiss(MISS_REC(a, '补完就该消失的题'));
		const before = (await h.rpc('banks.misses', { bankId: a })).value.groups.map((g) => g.stem);
		assert.ok(before.includes('补完就该消失的题'), '补前应能看到');
		await h.rpc('banks.fillMiss', {
			bankId: a, stem: '补完就该消失的题', answer: 'A', qtype: '单选题',
			options: [{ letter: 'A', text: '甲' }],
		});
		const after = (await h.rpc('banks.misses', { bankId: a })).value.groups.map((g) => g.stem);
		assert.ok(!after.includes('补完就该消失的题'), '补完后该条应从 miss 列表消失');
	} finally {
		h.cleanup();
	}
});

test('F4：40 题都含关键词、目标题在第 35 位 → 仍应命中', async () => {
	const h = await bootHost();
	try {
		// 34 条「只带印刷二字的长题干」垫在前面，第 35 位才是目标题
		const stems = [];
		for (let i = 0; i < 34; i++) {
			stems.push(`${i + 1}. 关于印刷的一些不相关说明文字，内容很长用于稀释得分。\nA. 甲\nB. 乙\n答案：A`);
		}
		stems.push('35. 印刷\nA. 甲\nB. 乙\n答案：B'); // 目标：题干几乎就是查询词
		const bankId = await makeBankWithItems(h, stems);

		const res = await h.rpc('banks.search', { id: bankId, q: '印刷', limit: 30 });
		assert.equal(res.ok, true, JSON.stringify(res.error));
		const hitStems = res.value.hits.map((it) => String(it.stem).trim());
		// 目标题的题干就是「35. 印刷」，归一化去题号后几乎等于查询词本身。
		// 用「包含 35. 且长度很短」锁定它，避免被前面 34 条长题干挤掉。
		// 归一化会剥掉题号前缀，「35. 印刷」入库后 stem 可能只剩「印刷」。
		// 用「很短且含查询词」锁定目标题，这样对两种存法都成立。
		const target = hitStems.find((t) => /印刷/.test(t) && t.replace(/[^一-龥]/g, '').length <= 4);
		assert.ok(
			target,
			'目标题（题干几乎就是查询词）必须排在 30 条内，实际前 3 名：' + hitStems.slice(0, 3).map((t) => t.slice(0, 14)).join(' | ')
		);
		assert.equal(hitStems[0], target, '目标题应排第一（子串覆盖率最高）');
	} finally {
		h.cleanup();
	}
});


/* ── R1/R2/R3/R4：t19 复核残留 ───────────────────────── */

test('R1：所有参与库都已有该题（缺口集为空）→ 任何库都不许补', async () => {
	// 缺口集为空意味着「这道题每个参与库都有了」，补进任何库都是重复。
	// 旧实现用 `gapBanks.size > 0 &&` 做前置条件，空集时整体短路 → 谁都能写。
	const h = await bootHost();
	try {
		const a = (await h.rpc('banks.create', { name: 'r1-A' })).value.id;
		const b = (await h.rpc('banks.create', { name: 'r1-B' })).value.id;
		const { bankStore } = await openBankStore(h);
		// A 已有该题（ok=true），B 从未参与匹配
		bankStore.recordMiss({
			at: new Date().toISOString(),
			stem: '所有库都已存在的题',
			qtype: '单选题',
			opts: [{ letter: 'A', text: '甲' }],
			perBank: [{ bankId: a, ok: true, confidence: 'medium', stem: 0.95, options: 0.5, reason: '' }],
			reason: 'low_confidence',
		});
		const before = (await h.rpc('banks.get', { id: b })).value?.meta?.count ?? 0;
		const res = await h.rpc('banks.fillMiss', {
			bankId: b, stem: '所有库都已存在的题', answer: 'A', qtype: '单选题',
			options: [{ letter: 'A', text: '甲' }],
		});
		assert.equal(res.ok, false, '缺口集为空时必须拒绝，不能退化成谁都能写');
		assert.equal(res.error.code, 'NOT_OWNER');
		// 两种拒绝原因要给不同文案：缺口集为空 = 该题每个参与库都有了；
		// 有缺口但目标库不在 = 这条属于别的库。合并成一句会让人无从判断下一步。
		assert.match(
			String(res.error.message || ''),
			/该题在所有参与库中均已存在/,
			'缺口集为空时要说明「所有参与库都已有该题」'
		);
		const after = (await h.rpc('banks.get', { id: b })).value?.meta?.count ?? 0;
		assert.equal(after, before, '被拒绝时库 B 题数不能变');
	} finally {
		h.cleanup();
	}
});

test('R2：40 题都含关键词、目标题题干明显更长且在第 35 位 → 仍要命中且靠前', async () => {
	const h = await bootHost();
	try {
		// 34 条长题干垫底（都含「印刷」），第 35 位是**明显长于查询词**的目标题。
		// 这是 t19 复核用的原始场景：题干不是「印刷」两字，而是
		// 「印刷质量不符合要求该如何处理」——若打分对短查询没有区分度，
		// 40 条会全部同分，limit 截断后目标题直接消失。
		const filler = '关于印刷的一些不相关说明文字内容很长用于稀释得分并制造噪声';
		const stems = [];
		for (let i = 0; i < 34; i++) {
			stems.push(`${i + 1}. ${filler}\nA. 甲\nB. 乙\n答案：A`);
		}
		stems.push('35. 印刷质量不符合要求该如何处理\nA. 甲\nB. 乙\n答案：B');
		const bankId = await makeBankWithItems(h, stems);

		const res = await h.rpc('banks.search', { id: bankId, q: '印刷', limit: 30 });
		assert.equal(res.ok, true, JSON.stringify(res.error));
		const scores = res.value.scores || [];
		const idx = res.value.hits.findIndex((it) => String(it.stem).includes('印刷质量不符合要求'));
		assert.ok(idx >= 0, '目标题必须出现在结果里（旧实现它会被 30 条截掉）');
		assert.ok(idx < 10, `目标题应靠前，实际 index=${idx}`);
		// 分数必须有梯度：短查询下若全是 0.85，排序就退化成库内顺序
		const uniq = new Set(scores.map((x) => x.toFixed(3)));
		assert.ok(uniq.size > 1, '分数必须有梯度，不能全部同分：' + JSON.stringify(scores.slice(0, 10)));
		assert.ok(scores[0] > scores[scores.length - 1], '最高分必须高于最低分');
	} finally {
		h.cleanup();
	}
});

test('R2：题干等于查询词时仍排第一', async () => {
	const h = await bootHost();
	try {
		const bankId = await makeBankWithItems(h, [
			'1. 印刷质量不符合要求该如何处理\nA. 甲\nB. 乙\n答案：A',
			'2. 印刷\nA. 甲\nB. 乙\n答案：B',
			'3. 关于印刷的一些不相关说明文字很长很长\nA. 甲\nB. 乙\n答案：A',
		]);
		const res = await h.rpc('banks.search', { id: bankId, q: '印刷' });
		assert.equal(res.ok, true, JSON.stringify(res.error));
		assert.match(String(res.value.hits[0].stem), /^2\. 印刷|^印刷$/, '完全匹配必须排第一');
	} finally {
		h.cleanup();
	}
});

test('R3：已有该题的库，自己的待补列表里不该出现该条', async () => {
	const h = await bootHost();
	try {
		const a = (await h.rpc('banks.create', { name: 'r3-A' })).value.id;
		const b = (await h.rpc('banks.create', { name: 'r3-B' })).value.id;
		const { bankStore } = await openBankStore(h);
		// A 已有该题（ok=true），B 真缺
		bankStore.recordMiss({
			at: new Date().toISOString(),
			stem: 'A 有 B 缺的题',
			qtype: '单选题',
			opts: [{ letter: 'A', text: '甲' }],
			perBank: [
				{ bankId: a, ok: true, confidence: 'medium', stem: 0.95, options: 0.5, reason: '' },
				{ bankId: b, ok: false, confidence: 'low', stem: 0.2, options: 0.1, reason: '' },
			],
			reason: 'low_confidence',
		});

		const inA = await h.rpc('banks.misses', { bankId: a });
		const stemsA = (inA.value.groups || []).map((g) => g.stem);
		assert.ok(!stemsA.includes('A 有 B 缺的题'), 'A 已有该题，不该出现在 A 的待补列表');

		const inB = await h.rpc('banks.misses', { bankId: b });
		const stemsB = (inB.value.groups || []).map((g) => g.stem);
		assert.ok(stemsB.includes('A 有 B 缺的题'), 'B 真缺，应出现在 B 的待补列表');
	} finally {
		h.cleanup();
	}
});

test('R4：老记录缺 ok 字段 → 按「未知=缺口」处理（跨库拦、本库放）', async () => {
	const h = await bootHost();
	try {
		const a = (await h.rpc('banks.create', { name: 'r4-A' })).value.id;
		const b = (await h.rpc('banks.create', { name: 'r4-B' })).value.id;
		const { bankStore } = await openBankStore(h);
		// 刻意不给 ok 字段：模拟早期版本的 miss 记录
		bankStore.recordMiss({
			at: new Date().toISOString(),
			stem: '老记录格式的缺口题',
			qtype: '单选题',
			opts: [{ letter: 'A', text: '甲' }],
			perBank: [{ bankId: a, confidence: 'low', stem: 0.2, options: 0.1 }],
			reason: 'below_threshold',
		});

		// 跨库补 → 必须拦住（说明 undefined 没被当成「已有该题」而抹掉缺口）
		const cross = await h.rpc('banks.fillMiss', {
			bankId: b, stem: '老记录格式的缺口题', answer: 'A', qtype: '单选题',
			options: [{ letter: 'A', text: '甲' }],
		});
		assert.equal(cross.ok, false, '老记录也不能跨库补');
		assert.equal(cross.error.code, 'NOT_OWNER');

		// 本库补 → 放行
		const own = await h.rpc('banks.fillMiss', {
			bankId: a, stem: '老记录格式的缺口题', answer: 'A', qtype: '单选题',
			options: [{ letter: 'A', text: '甲' }],
		});
		assert.equal(own.ok, true, '本库补老记录的缺口应放行：' + JSON.stringify(own.error));
	} finally {
		h.cleanup();
	}
});


/* ── R6：题库 id 唯一性 / 老格式兼容 ─────────────────── */

test('R6：同一毫秒内连建 12 个库，全部成功且 id 两两不同', async () => {
	// 旧实现用 `bank-${Date.now().toString(36)}`，只有毫秒精度。
	// 同步循环里同一毫秒建多个 → id 相同 → 第二个被判重名抛错。
	// 连建 500 个会有 53 个撞名（10.6%），这正是全量测试偶发飘红的根因。
	const fsMod = await import('node:fs');
	const osMod = await import('node:os');
	const pathMod = await import('node:path');
	const { BankStore } = await import('../lib/core/bank-store.js');

	const tmp = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'r6-id-'));
	try {
		const st = new BankStore(pathMod.join(tmp, 'banks'));
		const ids = [];
		const N = 12; // 同步循环，几乎必然落在同一毫秒
		for (let i = 0; i < N; i++) {
			const meta = st.create({ name: 'id-unique-' + i });
			assert.ok(meta && meta.id, '第 ' + (i + 1) + ' 个库必须创建成功');
			ids.push(meta.id);
		}
		assert.equal(new Set(ids).size, N, 'id 必须两两不同：' + JSON.stringify(ids));
		// 前缀必须保持 bank-（存储目录与既有引用都依赖它）
		for (const id of ids) assert.match(id, /^bank-/, 'id 必须保留 bank- 前缀');
		// 每个 id 都要能真的读到
		for (const id of ids) {
			assert.ok(st.getMeta(id), '创建后应能按 id 读回：' + id);
			assert.ok(fsMod.existsSync(st.itemsFile(id)), '题目文件应已落地：' + id);
		}
	} finally {
		fsMod.rmSync(tmp, { recursive: true, force: true });
	}
});

test('R6：老格式 id（bank-<时间戳>）仍能正常读取', async () => {
	// 历史上生成的 id 只有 `bank-<毫秒36进制>`，没有随机后缀。
	// id 生成格式变了，但读取路径只按 id 拼目录，所以老库必须照常可用。
	const fsMod = await import('node:fs');
	const osMod = await import('node:os');
	const pathMod = await import('node:path');
	const { BankStore } = await import('../lib/core/bank-store.js');

	const tmp = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'r6-legacy-'));
	try {
		const banksDir = pathMod.join(tmp, 'banks');
		const st = new BankStore(banksDir);
		// 手工造一个老格式库：只按 id 命名目录，不经过 create()
		const legacyId = 'bank-k3j2h1';
		const dir = pathMod.join(banksDir, legacyId);
		fsMod.mkdirSync(dir, { recursive: true });
		fsMod.writeFileSync(
			pathMod.join(dir, 'meta.json'),
			JSON.stringify({ id: legacyId, name: '老库', count: 1, version: 1, category: '未分类', tags: [], stats: {} }),
			'utf8'
		);
		fsMod.writeFileSync(
			pathMod.join(dir, 'questions.jsonl'),
			JSON.stringify({ stem: '老库里的题', answer: 'A' }) + '\n',
			'utf8'
		);

		const meta = st.getMeta(legacyId);
		assert.ok(meta, '老格式 id 必须能读到 meta');
		assert.equal(meta.name, '老库');
		const items = st.loadItems(legacyId);
		assert.equal(items.length, 1, '老格式库的题目必须能读出来');
		assert.match(String(items[0].stem), /老库里的题/);

		// 也应当出现在列表里，且能被继续追加
		const all = st.list();
		assert.ok(all.some((b) => b.id === legacyId), '老库应出现在题库列表中');
		st.appendItems(legacyId, [{ stem: '追加的新题', answer: 'B' }]);
		assert.equal(st.loadItems(legacyId).length, 2, '老库仍可追加');
	} finally {
		fsMod.rmSync(tmp, { recursive: true, force: true });
	}
});


test('R7②：短查询在长度递增的题干上必须保持可分辨的分数梯度', async () => {
	// sqrt(coverage) 而不是线性 coverage 的实证。
	//
	// 背景：线性 coverage 在长题干上衰减很快（20 字题干只剩 0.1），
	// 容易与其它分量的下限重合、把所有长题干压到同一分。
	// 换成 sqrt 后梯度明显变宽。
	//
	// 说明能做与不能做的：
	//   - 做不到「构造一个线性会丢题、sqrt 不丢」的场景：含查询词的候选
	//     一律 substringHit=true 不受阈值截断，两种算法入选集合恒等。
	//   - 能做的是锁住**梯度宽度**：本题要求长度翻倍时分差不能塌陷。
	//     sqrt 在 2→4→9→14 字上给出 1.000/0.737/0.501/0.408，
	//     线性只有 1.000/0.530/0.252/0.173，相邻两档的落差小一半以上。
	const h = await bootHost();
	try {
		const stems = [
			'1. 印刷\nA. 甲\nB. 乙\n答案：A',
			'2. 印刷质量\nA. 甲\nB. 乙\n答案：A',
			'3. 印刷质量不符合要求\nA. 甲\nB. 乙\n答案：A',
			'4. 印刷质量不符合要求该如何处理\nA. 甲\nB. 乙\n答案：A',
		];
		const bankId = await makeBankWithItems(h, stems);
		const res = await h.rpc('banks.search', { id: bankId, q: '印刷' });
		assert.equal(res.ok, true, JSON.stringify(res.error));
		const scores = res.value.scores || [];
		assert.equal(scores.length, 4, '四条都应命中');
		// 严格递减：长度递增 → 分数递减，不能出现并列
		for (let i = 1; i < scores.length; i++) {
			assert.ok(scores[i] < scores[i - 1], `分数必须严格递减，实际 ${JSON.stringify(scores)}`);
		}
		// 梯度宽度：最长那条（14 字）相对最短（2 字）不能塌到 3 折以下。
		// 线性版下 14 字只有 0.173，不足 2 折 —— 这条断言正好把两种算法分开。
		const ratio = scores[scores.length - 1] / scores[0];
		assert.ok(
			ratio > 0.25,
			`长题干的分数不能塌陷（实际比值 ${ratio.toFixed(3)}，线性 coverage 约 0.17）`
		);
		// 唯一值个数：4 条应有 4 个不同分值
		assert.equal(new Set(scores.map((x) => x.toFixed(3))).size, 4, '四条分数应互不相同');
	} finally {
		h.cleanup();
	}
});
