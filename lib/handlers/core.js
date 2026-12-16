// 面板 RPC 处理函数：状态、引擎、设置、日志、浏览器。依赖由 apply 统一注入。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../core/store.js';
import { EngineClient, waitForHealthy } from '../core/engine-client.js';
import { validateZones, emptyProfile, zonesByRole, ROLE_KEYS, ZONE_ROLES, CONTENT_ROLES, toRelative, migrateZones, mergeDetectedZones, resolveZones } from '../core/zones.js';
import { ACTIONS, ACTION_NAMES, validateAction } from '../core/actions.js';
import { RUN_STATE, PAUSE_REASON } from '../core/guardrails.js';
import { SolverPool } from '../core/llm.js';
import { WebSearcher } from '../core/web-search.js';
import { Runner } from '../core/runner.js';
import { AUTO_ACCEPT, BankIndex, CONFIDENCE, matchQuestion, normalizeStem } from '../core/bank.js';
import { matchAcrossBanks, makeMissRecord, summarizeMisses } from '../core/multi-bank.js';
import { ANSWER_KIND, parseAnswer } from '../core/answer.js';
import { BankStore, dedupe, normalizeItem } from '../core/bank-store.js';
import { dispatch as importDispatch, isSupported, extOf } from '../core/importer.js';
import { bytesToText, hintFor } from '../core/doc-read.js';
import { validateAnswer } from '../core/answer.js';
import { createDomReader, createStructReader, probeCdp } from '../core/dom-reader.js';
import { BrowserLauncher, listBrowsers } from '../core/browser-launch.js';
import { buildOverlayState, toStepLine } from '../core/overlay-view.js';

async function hStatus(d) {
	const { ctx, dataDir, store, state, PLUGIN_VERSION, ok, pickPython, describeLlm, tryGetService } = d;
		const settings = store.getSettings();
		let engineInfo = null;
		if (state.engine?.client) {
			try {
				engineInfo = await state.engine.client.health();
			} catch (err) {
				engineInfo = { ok: false, error: err?.message ?? String(err) };
			}
		}
		// 面板要能回答「为什么启动不了」：探测结果放进 pythonProbe
		const pythonProbe = state.pythonPath
			? { python: state.pythonPath, ok: true }
			: await pickPython(settings.engine?.pythonPath);
		return ok({
			pluginVersion: PLUGIN_VERSION,
			dataDir,
			pythonPath: state.pythonPath ?? pythonProbe.python,
			pythonProbe,
			engineRunning: Boolean(state.engine?.client),
			engine: engineInfo,
			lastError: state.lastError,
			uptimeMs: Date.now() - state.startedAt,
			// 诊断用：模型与附件是否可用。
			//
			// 为什么要把这两个暴露出来：视觉通道和"模型兜底"都依赖它们，
			// 但拿不到时**表现完全一样**（都只是"没答案→转人工"），
			// 从外面看不出根因。曾因分不清
			// "模型没答对"和"根本没有模型"白跑了好几轮。
			ai: {
				llm: describeLlm(state.llm),
				attachments: Boolean(tryGetService(ctx, 'attachments')?.saveImages),
			},
		});
}


async function hEngineStart(d) {
	const { ensureEngine, ok, fail } = d;
		try {
			const engine = await ensureEngine();
			return ok(await engine.client.health());
		} catch (err) {
			return fail('ENGINE_START_FAILED', err?.message ?? String(err));
		}
}


async function hEngineStop(d) {
	const { stopEngine, ok } = d;
		await stopEngine();
		return ok({ stopped: true });
}


async function hSettingsGet(d) {
	const { store, ok } = d;
		return ok(store.getSettings());
}


async function hSettingsSave(d, body) {
	const { store, ok } = d;
		return ok(store.saveSettings(body?.patch ?? {}));
}


	/** 列出本机已安装的浏览器，供面板选择考试用的浏览器。
	 *
	 * 为什么不替用户选：
	 *    用户可能在多个浏览器里考试（公司要求 Edge / 个人用 Chrome），
	 *    让用户选比替他决定更靠谱。
	 */
	/** 最近日志（最多 200 行）。since=时间戳 时只返回之后的，便于面板增量轮询。 */
async function hLogsRecent(d, body) {
	const { recentLogs, LOG_CAP, ok } = d;
		const since = Number(body?.since ?? 0);
		const lines = since ? recentLogs.filter((l) => l.t > since) : recentLogs.slice();
		return ok({ lines, count: lines.length, cap: LOG_CAP });
}


async function hBrowsersList(d) {
	const { ok } = d;
		try {
			const list = listBrowsers();
			return ok({ browsers: list, count: list.length });
		} catch (err) {
			return ok({ browsers: [], count: 0, reason: String(err?.message ?? err) });
		}
}


	/** 浏览器 DOM 通道。
	 *  action：
	 *    ensure（默认）—— 没起就启动一个，然后探测；已起就直接探测
	 *    probe         —— 只探测，不启动
	 *    close         —— 关掉本插件启动的浏览器（外部复用的一律不动）
	 *
	 * 为什么默认是 ensure："不应当由用户自行调试，应当由插件完成"。
	 *  只留 probe 会把启动责任推回给用户。
	 */
/** 读题候选端口：启动器实际用的端口优先（它可能落在 9225-9227，不在固定候选里）。 */
export async function cdpCandidates(launcher) {
	const { CDP_CANDIDATES } = await import('../core/dom-assist.js');
	const extra = launcher?.port ? [`http://127.0.0.1:${launcher.port}`] : [];
	return [...new Set([...extra, ...CDP_CANDIDATES])];
}

async function hBrowserProbe(d, body) {
	const { browserLauncher, ok } = d;
		const action = String(body?.action ?? 'ensure');
		try {
			if (action === 'close') {
				const r = browserLauncher.close();
				return ok({ ok: true, closed: r.closed, action });
			}

			let launched = null;
			if (action !== 'probe') {
				launched = await browserLauncher.ensure({ browserId: body?.browserId });
				if (!launched.ok) {
					return ok({ ok: false, browserReady: false, reason: launched.reason, action });
				}
				// 启动成功后继续走探测，拿到具体页面信息
			}

			const r = await probeCdp(await cdpCandidates(browserLauncher));
			// 新开的浏览器只有 about:blank，probeCdp 会判 ok=false；但端口已就绪，向导应视为「已打开」
			const browserReady = launched ? true : r.ok === true;
			return ok({
				...r,
				action,
				launched: action !== 'probe',
				browserReady,
				port: launched?.port ?? browserLauncher.port ?? null,
				browser: launched?.browser ?? null,
				external: Boolean(launched?.external),
			});
		} catch (err) {
			return ok({ ok: false, reason: `探测失败：${err?.message ?? err}`, action });
		}
}


	/** 关闭答题用浏览器（面板上的「关闭浏览器」按钮）。 */
async function hBrowserClose(d) {
	const { browserLauncher, ok } = d;
		try {
			const r = browserLauncher.close();
			return ok(r);
		} catch (err) {
			return ok({ closed: false, reason: String(err?.message ?? err) });
		}
}

/** 一键安装只允许这几个包：前端只传包键，不传包名或命令，避免成为任意命令执行入口。 */
export const ENV_PACKAGES = {
	pillow: { pip: 'pillow', module: 'PIL', required: true, desc: '截图与图像处理（必需）' },
	// 与 engine/vendor/ocr_hybrid.py 的 `from rapidocr import RapidOCR` 保持一致；
	// 旧包 rapidocr-onnxruntime / rapidocr_onnxruntime 已被上游统一为 rapidocr，检查旧名会误报未安装。
	rapidocr: { pip: 'rapidocr', module: 'rapidocr', required: false, desc: '多语种 OCR（非中英文页面需要）' },
	psutil: { pip: 'psutil', module: 'psutil', required: false, desc: '进程识别（可选）' },
};

/** 解释器参数：Windows 的 py 启动器要带 -3。 */
function pyArgs(python, rest) {
	return python === 'py' ? ['-3', ...rest] : rest;
}

/** 跑一次 Python 子进程，收集输出；超时即杀。 */
function runPython(python, args, timeoutMs) {
	return new Promise((resolve) => {
		let out = '';
		let done = false;
		const finish = (code) => {
			if (done) return;
			done = true;
			resolve({ code, out: out.slice(-4000) });
		};
		try {
			const p = spawn(python, pyArgs(python, args), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
			p.stdout?.on?.('data', (b) => (out += String(b)));
			p.stderr?.on?.('data', (b) => (out += String(b)));
			p.on('error', (e) => {
				out += String(e?.message ?? e);
				finish(-1);
			});
			p.on('exit', (code) => finish(code ?? -1));
			setTimeout(() => {
				try {
					p.kill();
				} catch {
					/* 进程已退出 */
				}
				out += '\n[超时已终止]';
				finish(-2);
			}, timeoutMs);
		} catch (e) {
			out += String(e?.message ?? e);
			finish(-1);
		}
	});
}

/** 选一个解释器做环境检查：优先能 import PIL 的，没有就退回配置或 PATH 里的那个。 */
async function envPython(d) {
	const { store, pickPython, resolvePython } = d;
	const configured = store.getSettings().engine?.pythonPath;
	const picked = await pickPython(configured);
	return picked.python || resolvePython(configured) || null;
}

/** 环境体检：Python、各依赖包、宿主模型服务。只读。 */
async function hEnvCheck(d) {
	const { ctx, state, ok, describeLlm, tryGetService } = d;
	const python = await envPython(d);
	const packages = [];
	for (const [key, p] of Object.entries(ENV_PACKAGES)) {
		let installed = false;
		if (python) {
			const r = await runPython(python, ['-c', `import ${p.module}`], 15_000);
			installed = r.code === 0;
		}
		packages.push({ key, pip: p.pip, required: p.required, desc: p.desc, installed });
	}
	const llm = describeLlm(state.llm ?? tryGetService(ctx, 'llm') ?? null);
	const missing = packages.filter((p) => !p.installed).map((p) => p.key);
	return ok({
		python,
		pythonOk: Boolean(python),
		packages,
		missing,
		installCommand: python && missing.length ? `${python} -m pip install ${missing.map((k) => ENV_PACKAGES[k].pip).join(' ')}` : '',
		llm,
		ready: Boolean(python) && packages.every((p) => !p.required || p.installed),
	});
}

/** 一键安装：只装白名单里的包，且必须带 confirm:true（前端在用户确认弹窗后才发）。 */
async function hEnvInstall(d, body) {
	const { ok, fail, log } = d;
	if (body?.confirm !== true) return fail('NEED_CONFIRM', '安装会修改全局 Python 依赖，需先确认');
	const keys = (Array.isArray(body?.packages) ? body.packages : []).map(String);
	const bad = keys.filter((k) => !ENV_PACKAGES[k]);
	if (bad.length) return fail('BAD_PACKAGE', `不在允许列表内：${bad.join(', ')}`);
	if (!keys.length) return fail('NO_PACKAGE', '没有要安装的包');
	const python = await envPython(d);
	if (!python) return fail('NO_PYTHON', '没有找到 Python，请先安装 Python 3.10+');
	const pips = [...new Set(keys)].map((k) => ENV_PACKAGES[k].pip);
	const args = ['-m', 'pip', 'install', ...pips];
	log?.(`[env] 安装依赖：${python} ${args.join(' ')}`);
	const r = await runPython(python, args, 600_000);
	return ok({ ok: r.code === 0, code: r.code, command: `${python} ${args.join(' ')}`, output: r.out });
}

/** 列出当前可见窗口，供桌面场景点选目标窗口。 */
async function hWindowsList(d) {
	const { ensureEngine, ok } = d;
	try {
		const engine = await ensureEngine();
		const r = await engine.client.listWindows();
		return ok({ ok: r?.ok !== false, windows: Array.isArray(r?.windows) ? r.windows : [], reason: r?.error ?? '' });
	} catch (err) {
		return ok({ ok: false, windows: [], reason: err?.message ?? String(err) });
	}
}

/** 把读题结果压成向导要展示的摘要。 */
export function summarizeTryRead(q) {
	if (!q || typeof q !== 'object') return null;
	const Q = q.question || q;
	return {
		qtype: String(Q.qtype ?? ''),
		stem: String(Q.stem ?? '').slice(0, 300),
		opts: (Array.isArray(Q.opts) ? Q.opts : []).slice(0, 8).map((o) => ({ letter: String(o.letter ?? ''), text: String(o.text ?? '').slice(0, 120) })),
	};
}

/**
 * 试读一题：只读不点。
 * 网页走结构化读题（与运行期同一个读题器）；桌面走版面识别，只返回识别出的区域与分数。
 */
async function hWizardTryRead(d, body) {
	const { ensureEngine, ok, browserLauncher } = d;
	const channel = body?.channel === 'desktop' ? 'desktop' : 'web';
	try {
		if (channel === 'web') {
			const read = createStructReader({ candidates: await cdpCandidates(browserLauncher), nonQuestionKeywords: Array.isArray(body?.nonQuestionKeywords) ? body.nonQuestionKeywords : [] });
			const q = await read();
			if (!q) return ok({ ok: false, channel, reason: '没有连上答题浏览器。请回到第 2 步点「打开答题浏览器」，在弹出的新窗口里进入第一题（直接双击打开的网页连不上）' });
			const frames = q.raw?.frames ?? null;
			let hint = '';
			if (!q.ok && frames?.skippedFrames) hint = '题目可能在跨域 iframe 里，网页读不到，运行时会自动改用屏幕识别（OCR）';
			return ok({ ok: q.ok === true, channel, reasons: q.reasons ?? [], question: summarizeTryRead(q), frames, hint });
		}
		const title = String(body?.title ?? '').trim();
		if (!title) return ok({ ok: false, channel, reason: '请先选择目标窗口' });
		const engine = await ensureEngine();
		const r = await engine.client.detectLayout({ title, hideWindows: true });
		const zones = Array.isArray(r?.zones) ? r.zones : [];
		return ok({
			ok: r?.ok !== false && zones.some((z) => z.role === 'options'),
			channel,
			score: Number(r?.score ?? 0),
			roles: [...new Set(zones.map((z) => z.role))],
			notes: Array.isArray(r?.notes) ? r.notes.slice(0, 6) : [],
			reason: r?.error ?? '',
		});
	} catch (err) {
		return ok({ ok: false, channel, reason: err?.message ?? String(err) });
	}
}

export function createCoreHandlers(d) {
	return {
		status: (...a) => hStatus(d, ...a),
		'engine.start': (...a) => hEngineStart(d, ...a),
		'engine.stop': (...a) => hEngineStop(d, ...a),
		'settings.get': (...a) => hSettingsGet(d, ...a),
		'settings.save': (...a) => hSettingsSave(d, ...a),
		'logs.recent': (...a) => hLogsRecent(d, ...a),
		'browsers.list': (...a) => hBrowsersList(d, ...a),
		'browser.probe': (...a) => hBrowserProbe(d, ...a),
		'browser.close': (...a) => hBrowserClose(d, ...a),
		'env.check': (...a) => hEnvCheck(d, ...a),
		'env.install': (...a) => hEnvInstall(d, ...a),
		'windows.list': (...a) => hWindowsList(d, ...a),
		'wizard.tryRead': (...a) => hWizardTryRead(d, ...a),
	};
}
