// 联网搜索的超时与降级：搜索只是加速器，超时不能拖慢整轮作答。
//
// 判据两条：
//   1) 单次超时要能快速放弃（不能把每道题都拖满超时）
//   2) 一旦判定网络不可用，本轮运行内不再反复尝试（每题都等一遍是纯浪费）

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { WebSearcher } from '../lib/core/web-search.js';

/** 造一个只会超时的搜索提供者：永远不 resolve，直到被 abort */
function hangingProvider() {
	const calls = { n: 0 };
	return {
		calls,
		provider: {
			id: 'ddg',
			available: true,
			ready: true,
			search({ signal } = {}) {
				calls.n += 1;
				return new Promise((_, rej) => {
					if (signal) signal.addEventListener('abort', () => rej(new Error('aborted')));
				});
			},
		},
	};
}

function makeWeb(provider) {
	return { searchProviders: new Map([[provider.id, provider]]) };
}

test('搜索超时：单次超时后返回空串，不抛异常', async () => {
	const { provider } = hangingProvider();
	const s = new WebSearcher(makeWeb(provider), { timeoutMs: 30, log: () => {} });
	const out = await s.search('某个题干内容');
	assert.equal(out, '', '超时应降级为空串');
});

test('搜索超时：本轮运行内不再反复尝试（连续超时只发生一次）', async () => {
	const { calls, provider } = hangingProvider();
	const s = new WebSearcher(makeWeb(provider), { timeoutMs: 30, log: () => {} });

	await s.search('第一题的题干');
	const afterFirst = calls.n;
	assert.equal(afterFirst, 1, '第一次应真的尝试');

	// 后续题目不应再发起搜索：网络已判定不可用
	await s.search('第二题的题干');
	await s.search('第三题的题干');
	assert.equal(calls.n, afterFirst, `超时后不应再次尝试，实际又调了 ${calls.n - afterFirst} 次`);
});

test('搜索超时：后续调用立即返回，不再等待超时', async () => {
	const { provider } = hangingProvider();
	const s = new WebSearcher(makeWeb(provider), { timeoutMs: 200, log: () => {} });

	await s.search('第一题'); // 等满 200ms
	const t0 = Date.now();
	await s.search('第二题');
	const cost = Date.now() - t0;
	assert.ok(cost < 100, `降级后应立即返回，实际耗时 ${cost}ms（仍在等超时）`);
});

test('搜索成功时不触发降级：后续题目仍会搜索', async () => {
	const calls = { n: 0 };
	const provider = {
		id: 'ddg',
		available: true,
		ready: true,
		async search() {
			calls.n += 1;
			return { sources: [{ url: 'https://example.com/a', title: '示例', snippet: '片段' }] };
		},
	};
	const s = new WebSearcher(makeWeb(provider), { timeoutMs: 200, log: () => {} });

	await s.search('第一题');
	await s.search('第二题');
	assert.equal(calls.n, 2, '搜索正常时不应降级');
});

test('默认超时为 4000ms', () => {
	// 不传 timeoutMs，验证构造函数的默认值本身。
	// 单次超时直接决定"网络不可用时每题白等多久"，改动它会直接影响整轮作答耗时。
	const { provider } = hangingProvider();
	const s = new WebSearcher(makeWeb(provider), { log: () => {} });
	assert.equal(s.timeoutMs, 4000, `默认超时应为 4000ms，实际 ${s.timeoutMs}ms`);
});
