// 引擎起不来时的提示翻译。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engineHint, engineFailText } from '../lib/core/engine-hint.js';

test('缺 Python：提示去设置路径或安装', () => {
	const h = engineHint(new Error('找不到可用的 Python（需要 Pillow）：未找到'));
	assert.match(h.hint, /Python/);
	assert.match(h.hint, /pip install pillow|指定 Python 路径/);
});

test('缺 Pillow、脚本缺失、端口占用、超时各有对应提示', () => {
	assert.match(engineHint('No module named PIL').hint, /Pillow/);
	assert.match(engineHint(new Error('引擎脚本缺失: D:/x/server.py')).hint, /重新安装|更新插件/);
	assert.match(engineHint(new Error('listen EADDRINUSE 127.0.0.1:5000')).hint, /端口被占用/);
	assert.match(engineHint(new Error('connect ETIMEDOUT')).hint, /启动超时/);
});

test('认不出的错误：保留原因，并指向「总览」页看详情，不丢信息', () => {
	const h = engineHint(new Error('奇怪的错误 xyz'));
	assert.match(h.message, /奇怪的错误 xyz/);
	assert.match(h.hint, /总览/);
});

test('空 / null / 字符串错误不抛', () => {
	assert.equal(engineHint(null).message, '原因未知');
	assert.equal(engineHint('').message, '原因未知');
	assert.match(engineHint('boom').message, /boom/);
});

test('engineFailText：一句话包含用途、原因和下一步', () => {
	const t = engineFailText(new Error('引擎脚本缺失: x'), '框选桌面窗口');
	assert.match(t, /识别引擎没有启动/);
	assert.match(t, /「框选桌面窗口」需要它/);
	assert.match(t, /引擎脚本缺失/);
	assert.match(t, /重新安装|更新插件/);
});
