/**
 * 引擎起不来时，把原始错误翻译成用户能照着做的提示（纯函数）。
 * 练习辅助里读网页 / 文件 / 图片根本用不到引擎，只有读桌面窗口、框选、OCR 才用；
 * 所以引擎没启动不一定是故障，但「该用引擎时起不来」必须说清原因，不能只说「没读到题」。
 */

const RULES = [
	{ re: /找不到可用的 Python|python/i, hint: '引擎需要 Python 和 Pillow。请到「总览」页的引擎设置里指定 Python 路径，或安装 Python 后执行 pip install pillow，再重试。' },
	{ re: /Pillow|PIL/i, hint: '当前 Python 缺少 Pillow。请执行 pip install pillow 后重试。' },
	{ re: /引擎脚本缺失|server\.py/, hint: '插件文件不完整（引擎脚本缺失），请重新安装或更新插件。' },
	{ re: /EADDRINUSE|端口|port/i, hint: '引擎端口被占用。关闭多余的引擎进程（或重启 DSH）后重试。' },
	{ re: /超时|timeout|timed out|ETIMEDOUT/i, hint: '引擎启动超时。可能是杀毒软件拦截或机器较慢，稍等片刻后重试。' },
];

/**
 * @param {unknown} err 原始错误（Error / 字符串）
 * @returns {{ message: string, hint: string }} message 是原因，hint 是下一步；认不出时 hint 指向「总览」页看详情
 */
export function engineHint(err) {
	const message = String(err?.message ?? err ?? '').trim() || '原因未知';
	for (const r of RULES) if (r.re.test(message)) return { message, hint: r.hint };
	return { message, hint: '可到「总览」页查看引擎状态和上次错误，必要时重启引擎。' };
}

/** 拼成一句给用户看的话。 */
export function engineFailText(err, what = '这一步') {
	const { message, hint } = engineHint(err);
	return `识别引擎没有启动，「${what}」需要它：${message}。${hint}`;
}
