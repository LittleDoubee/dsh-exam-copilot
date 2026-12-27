// 引擎生命周期：stopEngine 必须能真正杀死「复用来的」陈旧进程（真机实测过的 bug）。
//
// 场景：ensureEngine 走「复用已运行引擎」分支时，state.engine.proc 被设为 null
// （那个 Python 进程不是本次 Node spawn 出来的，Node 手里没有子进程句柄）。
// 旧实现的 stopEngine 只 `engine.proc.kill()`，proc 为 null 时整个函数提前 return，
// 等于什么都没做——进程继续活着、端口继续被占用，下一次 ensureEngine 还是连回
// 这个跑着旧代码的进程，用户点"重启引擎"全程看起来正常，但引擎从未真正重启过。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createEngine } from '../lib/plugin/engine.js';

function setup({ engine, enginJsonPid } = {}) {
	const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-test-'));
	if (enginJsonPid != null) {
		fs.writeFileSync(path.join(dataDir, 'engine.json'), JSON.stringify({ pid: enginJsonPid, port: 1, token: 't' }));
	}
	const killedPids = [];
	const state = { engine: engine ?? null };
	const d = {
		state,
		dataDir,
		ENGINE_DIR: dataDir,
		pickPython: async () => ({ python: 'python' }),
		recentLogs: [],
		resetLogFile: () => {},
		log: () => {},
		logErr: () => {},
		store: { getSettings: () => ({}) },
		waitForEngineInfo: async () => null,
	};
	const originalKill = process.kill;
	process.kill = (pid, sig) => {
		if (sig === 0) {
			// 探活：只有「仍视为存活」的 pid 才算活着
			if (d.__alivePids?.has(pid)) return true;
			const err = new Error('ESRCH'); err.code = 'ESRCH'; throw err;
		}
		killedPids.push(pid);
		d.__alivePids?.delete(pid);
		return true;
	};
	const api = createEngine(d);
	Object.assign(d, api);
	return { d, api, dataDir, killedPids, restoreKill: () => { process.kill = originalKill; } };
}

test('stopEngine：没有 proc 但 engine.json 里有存活 pid（复用来的陈旧引擎）——必须按 PID 杀掉，不能什么都不做', async () => {
	const { api, dataDir, killedPids, restoreKill, d } = setup({
		engine: { proc: null, client: {}, info: { pid: 9999 } },
	});
	d.__alivePids = new Set([9999]);
	try {
		await api.stopEngine();
		assert.ok(killedPids.includes(9999), 'engine.info.pid 必须被真正 kill，这是 bug 的核心修复点');
		assert.equal(fs.existsSync(path.join(dataDir, 'engine.json')), false, '陈旧的 engine.json 必须被清掉，否则下次又连回同一个已杀死的 pid 记录');
	} finally {
		restoreKill();
		fs.rmSync(dataDir, { recursive: true, force: true });
	}
});

test('stopEngine：state.engine 为 null（Node 自己也刚重启过）但 engine.json 仍指向一个存活进程——必须退回读文件里的 pid', async () => {
	const { api, dataDir, killedPids, restoreKill, d } = setup({ engine: null, enginJsonPid: 8888 });
	d.__alivePids = new Set([8888]);
	try {
		await api.stopEngine();
		assert.ok(killedPids.includes(8888), '必须退回 engine.json 里记的 pid，而不是因为 state.engine 是 null 就放弃');
	} finally {
		restoreKill();
		fs.rmSync(dataDir, { recursive: true, force: true });
	}
});

test('stopEngine：正常场景——engine.proc 存在时走 proc.kill()，不触碰 PID 兜底路径', async () => {
	let killed = false;
	const fakeProc = { kill: () => { killed = true; } };
	const { api, dataDir, killedPids, restoreKill } = setup({ engine: { proc: fakeProc, client: {} } });
	try {
		await api.stopEngine();
		assert.equal(killed, true, '有 proc 时应该走 proc.kill()');
		assert.deepEqual(killedPids, [], '有 proc 时不应该走 PID 兜底那条路');
	} finally {
		restoreKill();
		fs.rmSync(dataDir, { recursive: true, force: true });
	}
});

test('stopEngine：pid 已经不在了（进程自己退出了）——kill 不抛错，整体仍然幂等', async () => {
	const { api, dataDir, restoreKill, d } = setup({ engine: { proc: null, client: {}, info: { pid: 7777 } } });
	d.__alivePids = new Set(); // 7777 不在存活集合里，isPidAlive 判 false
	try {
		await assert.doesNotReject(api.stopEngine());
	} finally {
		restoreKill();
		fs.rmSync(dataDir, { recursive: true, force: true });
	}
});

test('stopEngine：完全没有任何引擎信息时（从未启动过）——不报错，是安全的空操作', async () => {
	const { api, dataDir, restoreKill } = setup({ engine: null });
	try {
		await assert.doesNotReject(api.stopEngine());
	} finally {
		restoreKill();
		fs.rmSync(dataDir, { recursive: true, force: true });
	}
});
