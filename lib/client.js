window.__ModuleLoader__.load({
	id: 'dsh-exam-copilot',
	factory: (require) => { // dsh-skip-func-length: 宿主模块加载器要求客户端为单文件单工厂，全部代码只能在此函数内
		var module = { exports: {} };
		var exports = module.exports;

		var react = require('react');

		/* ─── 形态铁律 ─────────────────────────────────────────────
		 * 1. 顶层零声明：全部代码在 factory 内（防 client-modules 聚合拼接撞名）。
		 * 2. 内部命名统一 dshec_ 前缀（同上）。
		 * 3. 不写 JSX：手写 react.createElement，免构建步骤。
		 * 4. 只 require shell 提供的裸说明符（react）。
		 * ──────────────────────────────────────────────────────── */

		var dshec_RPC = '/plugins/dsh-exam-copilot/exam-copilot';

		/**
		 * 面板数字框的「运行期默认值」。
		 *
		 * 为什么必须有这张表：新建的配置里 `profile.answer` 只有
		 * zones.js emptyProfile 写入的那几个键，timeoutSec / perQuestionSeconds /
		 * totalMinutes / maxQuestions 都不存在。数字框若把 null 渲染成空串，
		 * 用户看到的是"没设置"，而运行期其实有兜底值 ——
		 * 于是点一下上下箭头就会把空值当成 0/min 写进配置，
		 * 把实际生效值从 3 改成 1、从 60 改成 10，静默改变行为。
		 *
		 * 数值必须与运行期兜底逐一对齐（list 见每项注释）；
		 * test/handlers.test.mjs 里有一条交叉校验用例，
		 * 直接拿 runner.js 的 DEFAULTS 比对，防止两边漂移。
		 */
		var dshec_ANSWER_DEFAULTS = {
			// runner.js DEFAULTS.concurrency / run.js SolverPool `|| 3`
			concurrency: 3,
			// runner.js DEFAULTS.confidenceThreshold（`?? 0.8`）
			confidenceThreshold: 0.8,
			// runner.js DEFAULTS.maxQuestions
			maxQuestions: 500,
			// run.js `|| 60`，并被夹取到 10~300
			timeoutSec: 60,
			// runner.js DEFAULTS.perQuestionSeconds（0 = 不限）
			perQuestionSeconds: 0,
			// runner.js DEFAULTS.totalMinutes（0 = 不限）
			totalMinutes: 0,
		};

		/** 取某个 key 的运行期默认值；没有登记则返回 undefined。 */
		function dshec_answerDefault(key) {
			return Object.prototype.hasOwnProperty.call(dshec_ANSWER_DEFAULTS, key)
				? dshec_ANSWER_DEFAULTS[key]
				: undefined;
		}
/* 前端构建标识。改 client.js 时**必须一起改这里** ——
 * 它是判断「浏览器加载到的是不是最新前端」的唯一可靠依据：
 * 后端版本号来自 status 接口，与前端缓存无关，看不出前端新旧。 */
var dshec_CLIENT_BUILD = '0.7.7-source-1';

/* 面板标识。侧栏入口的 id 与主面板的 key 必须是同一个字面值：
 *   宿主 LayoutController.selectPanel 用 entries('main').some(e => e.options.key === id)
 *   校验点击目标，key 与 id 不一致时点击直接抛 main panel "…" is not registered。
 * 收敛成一处常量，避免两处字面值各自漂移。 */
var dshec_PANEL_ID = 'dsh-exam-copilot';
		/* 导入文件时 <input type=file> 的 accept。
		 * 列全是因为一旦漏了，用户在选择框里看不到自己的文件，
		 * 会以为"这个格式不支持"——而实际上只是被过滤器挡掉了。 */
		var DOC_ACCEPT = '.docx,.xlsx,.txt,.md,.csv,.tsv,.json,.jsonl,.pdf,.doc,.xls';
		var dshec_COLOR = {
			bg: 'var(--dsw-alias-bg-base, #fff)',
			fg: 'var(--dsw-alias-label-primary, #111)',
			dim: 'var(--dsw-alias-label-secondary, #666)',
			line: 'var(--dsw-alias-border-l1, #e5e7eb)',
			accent: 'var(--ds-blue, #4f8cff)',
			ok: 'var(--ds-green, #22c55e)',
			warn: 'var(--ds-amber, #f59e0b)',
			bad: 'var(--ds-red, #ef4444)',
			card: 'var(--dsw-alias-bg-l2, #fafafa)',
		};

		/** 所有面板动作的唯一出口。返回 {ok, value|error}，永不抛。 */
		async function dshec_call(endpoint, payload) {
			try {
				const res = await fetch(dshec_RPC, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ endpoint: endpoint, payload: payload || {} }),
				});
				if (!res.ok) return { ok: false, error: { code: 'HTTP_' + res.status, message: '请求失败 ' + res.status } };
				return await res.json();
			} catch (err) {
				return { ok: false, error: { code: 'NETWORK', message: String((err && err.message) || err) } };
			}
		}

		/* ─── 运行期悬浮窗（内联） ─────────────────────────────
		 * 为什么要内联而不是单独文件：
		 *   client-half 只能通过 __ModuleLoader__ 注册一个模块，
		 *   再拆一个模块要多一处声明和一次加载，而这段代码只有几十行。
		 * 行为：运行中在右下角显示题号/状态/答案 + 停止按钮；
		 *       不拦截整层鼠标（只让按钮可点），否则会挡住考试界面。
		 * ──────────────────────────────────────────────────────── */
		var dshec_OVERLAY_ID = 'dshec-overlay';

		/* 悬浮窗是模块级单例，而面板可能被多处挂载持有，每个持有者各自持有一份 release。
		 * 用持有者计数决定何时真正拆 DOM，否则任一持有者卸载都会把其它持有者
		 * 仍在使用的悬浮窗拆掉。
		 * 计数归零时一并清空 teardown，下次挂载重新创建，不复用失效句柄。 */
		var dshec_overlayHolders = 0;
		var dshec_overlayTeardown = null;
		// 代际号：每次拆解递增，使此前分发出去的 release 全部失效。
		// 否则「旧代 release 晚到」会扣到新代头上，把新代正在用的悬浮窗拆掉。
		var dshec_overlayGen = 0;

		function dshec_removeOverlay() {
			var el = document.getElementById(dshec_OVERLAY_ID);
			if (el && el.parentNode) el.parentNode.removeChild(el);
			dshec_overlayGen += 1;
			dshec_overlayHolders = 0;
			// 先取出并置空，再执行：teardown 内部还会调回本函数，
			// 此时它已是 null，不会再执行一次，也不会递归。执行后轮询定时器才真正停掉。
			var teardown = dshec_overlayTeardown;
			dshec_overlayTeardown = null;
			if (teardown) teardown();
		}

		/** 建 DOM 与轮询，返回拆除函数。仅由首个持有者调用一次。 */
		function dshec_createOverlay(opts) {
			var endpoint = (opts && opts.endpoint) || '/plugins/dsh-exam-copilot/overlay-state';
			var intervalMs = (opts && opts.intervalMs) || 1200;

			var root = document.createElement('div');
			root.id = dshec_OVERLAY_ID;
			root.style.cssText = [
				'position:fixed',
				'right:16px',
				'bottom:16px',
				'z-index:2147483000',
				'font:13px/1.6 "PingFang SC","Microsoft YaHei",system-ui,sans-serif',
				'background:rgba(20,22,26,.92)',
				'color:#f5f7fa',
				'border-radius:10px',
				'padding:10px 12px',
				'min-width:180px',
				'box-shadow:0 6px 24px rgba(0,0,0,.35)',
				'pointer-events:none',
				'display:none',
			].join(';');

			var title = document.createElement('div');
			title.style.cssText = 'display:flex;align-items:center;gap:8px;margin-bottom:4px';
			var dot = document.createElement('span');
			dot.style.cssText = 'width:8px;height:8px;border-radius:50%;background:#22c55e;display:inline-block';
			var label = document.createElement('span');
			label.textContent = '考试助手';
			label.style.cssText = 'font-weight:600';
			title.appendChild(dot);
			title.appendChild(label);

			var line1 = document.createElement('div');
			line1.style.cssText = 'color:#9aa4b2;font-size:12px';
			var line2 = document.createElement('div');
			line2.style.cssText = 'font-size:16px;font-weight:600;margin-top:2px';
			var line3 = document.createElement('div');
			line3.style.cssText = 'color:#9aa4b2;font-size:11px;margin-top:2px';

			var btn = document.createElement('button');
			btn.type = 'button';
			btn.textContent = '停止';
			btn.style.cssText = [
				'margin-top:8px',
				'pointer-events:auto',
				'padding:4px 12px',
				'border-radius:6px',
				'border:1px solid #ef4444',
				'background:transparent',
				'color:#ef4444',
				'cursor:pointer',
				'font-size:12px',
			].join(';');
			btn.addEventListener('click', function () {
				fetch('/plugins/dsh-exam-copilot/exam-copilot', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					// 与原生悬浮窗的「停止」同义：真终止，不是暂停。
				// 降级场景下只做暂停时，停止按钮会停在可恢复状态，与「停止」语义不符。
				body: JSON.stringify({ endpoint: 'run.stop', payload: {} }),
				}).catch(function () {});
				btn.textContent = '已停止';
				btn.disabled = true;
			});

			root.appendChild(title);
			root.appendChild(line1);
			root.appendChild(line2);
			root.appendChild(line3);
			root.appendChild(btn);
			document.body.appendChild(root);

			var timer = null;
			var stopped = false;

			function poll() {
				if (stopped) return Promise.resolve();
				// 返回 Promise：调用方（含测试）能等这一次刷新落地，
				// 否则"刚 mount 就断言"会读到一个还没填内容的空壳。
				return fetch(endpoint, { headers: { accept: 'application/json' } })
					.then(function (res) {
						return res.ok ? res.json() : null;
					})
					.then(function (st) {
						if (!st) return;
						if (!st.active) {
							root.style.display = 'none';
							return;
						}
						root.style.display = 'block';
						dot.style.background = st.run === 'running' ? '#22c55e' : '#f59e0b';
						line1.textContent =
							st.prog && st.prog.length ? '第 ' + st.prog[0] + '/' + st.prog[1] + ' 题' : st.phase || '';
						line2.textContent = st.answer ? '答案 ' + st.answer : '—';
						line3.textContent = [
							st.run === 'running' ? '运行中' : '已暂停' + (st.pauseReason ? '（' + st.pauseReason + '）' : ''),
							'已完成 ' + (st.handled || 0),
							st.failed ? '失败 ' + st.failed : '',
						]
							.filter(Boolean)
							.join(' · ');
					})
					.catch(function () {});
			}

			timer = window.setInterval(poll, intervalMs);
			poll();

			return function () {
				stopped = true;
				if (timer) window.clearInterval(timer);
				// 本函数由 dshec_removeOverlay 调用时，它已在调用前把自己取走并置空，
				// 所以这里再调一次只会摘 DOM，不会重复执行、也不会递归。
				dshec_removeOverlay();
			};
		}

		function dshec_mountOverlay(opts) {
			if (dshec_overlayHolders === 0) {
				// 上一个持有者异常退出可能留下孤儿节点，先清掉再建，否则会叠出两层。
				// removeOverlay 会递增代际号，故本次的代际号必须在它之后读取。
				dshec_removeOverlay();
				dshec_overlayTeardown = dshec_createOverlay(opts);
			}
			dshec_overlayHolders += 1;

			var released = false;
			// 记住自己属于哪一代：DOM 被外部拆掉后旧代 release 仍可能迟到，
			// 那时计数已被新代重新用起来，再扣就会把新代的悬浮窗拆掉。
			var generation = dshec_overlayGen;
			return function dshec_releaseOverlay() {
				// 幂等：同一份 release 重复调用只扣一次计数
				if (released) return;
				released = true;
				if (generation !== dshec_overlayGen) return;
				dshec_overlayHolders -= 1;
				if (dshec_overlayHolders > 0) return;
				dshec_overlayHolders = 0;
				var teardown = dshec_overlayTeardown;
				dshec_overlayTeardown = null;
				dshec_overlayGen += 1;
				if (teardown) teardown();
			};
		}

		/** createElement 的薄封装。
		 *
		 *  额外能力：把第 3 个及以后的参数当作 children 收进 props.children。
		 *  这样 dshec_Box / dshec_Row 这类容器组件可以直接读 props.children，
		 *  调用处也能写成 dshec_el(dshec_Box, null, x, y) 而不必手动包 children。
		 *  （早期版本忘了这一步，容器拿到 undefined → 整页渲染成空白。）
		 *
		 *  null/false 子节点必须**占位**而不是丢弃：
		 *  React 按下标对齐 children，空位被丢掉会让后面所有兄弟整体前移一位，
		 *  类型对不上 → 整段子树被卸载重建 → 输入框失焦（正在打字时最致命）。
		 *  保留占位后下标恒定，React 只替换空位自身，后面的 DOM 节点原地保留。
		 */
		function dshec_el(tag, props) {
			const children = [];
			const push = function (c) {
				children.push(c === null || c === undefined || c === false ? null : c);
			};
			for (let i = 2; i < arguments.length; i++) {
				const c = arguments[i];
				if (Array.isArray(c)) {
					for (let j = 0; j < c.length; j++) push(c[j]);
				} else {
					push(c);
				}
			}
			const useProps = props == null ? {} : props;
			if (children.length === 0) return react.createElement(tag, useProps);
			return react.createElement(tag, useProps, children);
		}

		function dshec_Box(props) {
			return dshec_el(
				'div',
				{
					style: {
						border: '1px solid ' + dshec_COLOR.line,
						borderRadius: '12px',
						padding: '16px 18px',
						marginBottom: '14px',
						background: dshec_COLOR.card,
						boxShadow: '0 1px 2px rgba(0,0,0,0.04), 0 2px 8px rgba(0,0,0,0.03)',
					},
				},
				props.children
			);
		}

		function dshec_Row(props) {
			return dshec_el(
				'div',
				{
					style: {
						display: 'flex',
						alignItems: 'center',
						gap: '10px',
						flexWrap: 'wrap',
						marginBottom: props.gap === false ? 0 : '10px',
					},
				},
				props.children
			);
		}

		function dshec_Btn(props) {
			const busy = props.busy === true;
			const kind = props.kind || 'normal';
			const bg = kind === 'primary' ? dshec_COLOR.accent : kind === 'danger' ? dshec_COLOR.bad : 'transparent';
			const fg = kind === 'normal' ? dshec_COLOR.fg : '#fff';
			return dshec_el(
				'button',
				{
					type: 'button',
					disabled: busy || props.disabled === true,
					onClick: props.onClick,
					style: {
						minHeight: '32px',
						padding: '6px 16px',
						borderRadius: '8px',
						border: '1px solid ' + (kind === 'normal' ? dshec_COLOR.line : bg),
						background: kind === 'normal' ? 'color-mix(in srgb, ' + dshec_COLOR.fg + ' 4%, transparent)' : bg,
						boxShadow: kind === 'normal' ? 'none' : '0 1px 3px rgba(0,0,0,0.12)',
						transition: 'opacity .15s, filter .15s',
						color: fg,
						cursor: busy || props.disabled ? 'not-allowed' : 'pointer',
						opacity: busy || props.disabled ? 0.55 : 1,
						fontSize: '13px',
						fontWeight: kind === 'normal' ? 400 : 500,
					},
				},
				busy ? '⏳ 处理中…' : props.label
			);
		}

		function dshec_Title(props) {
			return dshec_el(
				'div',
				{ style: { fontSize: '14px', fontWeight: 600, marginBottom: '6px', color: dshec_COLOR.fg } },
				props.children
			);
		}

		function dshec_Dim(props) {
			return dshec_el(
				'div',
				{ style: { fontSize: '12px', color: dshec_COLOR.dim, lineHeight: 1.6 } },
				props.children
			);
		}

		function dshec_Tag(props) {
			const color = props.color || dshec_COLOR.dim;
			return dshec_el(
				'span',
				{
					style: {
						display: 'inline-block',
						padding: '1px 9px',
						borderRadius: '999px',
						fontSize: '11px',
						fontWeight: 500,
						border: '1px solid color-mix(in srgb, ' + color + ' 35%, transparent)',
						background: 'color-mix(in srgb, ' + color + ' 12%, transparent)',
						color: color,
						lineHeight: '18px',
					},
				},
				props.children
			);
		}

		function dshec_Field(props) {
			return dshec_el(
				'label',
				{ style: { display: 'block', marginBottom: '10px' } },
				dshec_el('div', { style: { fontSize: '12px', color: dshec_COLOR.dim, marginBottom: '4px' } }, props.label),
				props.children
			);
		}

		function dshec_Input(props) {
			return dshec_el('input', {
				value: props.value == null ? '' : props.value,
				readOnly: props.readOnly === true,
					'data-dshec-inline': props.inlineTag,
				ref: props.inputRef,
				onFocus: props.onFocus,
				onBlur: props.onBlur,
				onChange: function (e) {
					if (props.readOnly === true) return;
					props.onChange(e.target.value);
				},
				placeholder: props.placeholder || '',
				style: {
					width: '100%',
					boxSizing: 'border-box',
					padding: '7px 10px',
					borderRadius: '7px',
					border: '1px solid ' + dshec_COLOR.line,
					background: dshec_COLOR.bg,
					color: dshec_COLOR.fg,
					fontSize: '13px',
				},
			});
		}

		function dshec_TextArea(props) {
			return dshec_el('textarea', {
				value: props.value == null ? '' : props.value,
				readOnly: props.readOnly === true,
				onChange: function (e) {
					if (props.readOnly === true) return;
					props.onChange(e.target.value);
				},
				rows: props.rows || 5,
				placeholder: props.placeholder || '',
				style: {
					width: '100%',
					boxSizing: 'border-box',
					padding: '8px 10px',
					borderRadius: '7px',
					border: '1px solid ' + dshec_COLOR.line,
					background: dshec_COLOR.bg,
					color: dshec_COLOR.fg,
					fontSize: '13px',
					resize: 'vertical',
					fontFamily: 'inherit',
				},
			});
		}

		/* ─── 一级侧栏入口的图标 ────────────────────────────────────
		 * 侧栏收起态整列只有 56px，条目组件要独立成一个方形图标：
		 * 宿主在宽态才在旁边补 label 文本，收起态只剩这个图标。
		 * 用内联 SVG 而不是字符块：字符的宽度与基线随字体变化，
		 * 收起态容易左右不对齐；viewBox 保证任何尺寸都居中。
		 * 描边取 currentColor，浅色与深色主题都跟随宿主前景色，无需另配配色。
		 * ──────────────────────────────────────────────────────── */
		function dshec_PanelIcon(props) {
			const size = (props && props.size) || 18;
			return dshec_el(
				'svg',
				{
					viewBox: '0 0 24 24',
					width: size,
					height: size,
					fill: 'none',
					stroke: 'currentColor',
					strokeWidth: 2,
					strokeLinecap: 'round',
					strokeLinejoin: 'round',
					'aria-hidden': true,
					style: { display: 'block', flex: 'none' },
				},
				// 试卷轮廓 + 对勾：收起态一眼能认出「考卷 / 答题」，
				// 且只有三条线，缩到 16px 也不会糊成一团。
				dshec_el('path', { key: 'sheet', d: 'M6 3h9l4 4v14H6z' }),
				dshec_el('path', { key: 'fold', d: 'M14 3v5h5' }),
				dshec_el('path', { key: 'tick', d: 'M9 14l2 2 4-4' })
			);
		}

		/* ─── 会话输入区的运行常驻条（conversation.composer.dock） ──────
		 * 为什么需要它：面板是一级侧栏，切到别的面板就离开视野；
		 * 运行中要盯「第几题 / 当前答案 / 暂停」必须留在对话页可见。
		 * 数据复用 run.state（与运行页同一个 RPC），不新开通道、不加长连接。
		 *
		 * 无运行时整块返回 null：dock 是常驻插槽，渲染占位会把输入框
		 * 上方永久顶出一条空白。判定同时看 active 与 run 两个字段——
		 * runner 结束后对象还在（active 仍为 true），只有 run 会变成
		 * stopped / done，只看 active 会让条子停在「运行中」永不消失。
		 *
		 * 不用 position:fixed：dock 由 docked composer 自己排版，
		 * 脱离文档流会飘到别处或压住消息列表。
		 * ──────────────────────────────────────────────────────── */
		/** 运行常驻条是否应该显示：只有真正在跑或暂停中才占位。 */
		function dshec_runDockVisible(st) {
			if (!st || st.active !== true) return false;
			return st.run === 'running' || st.run === 'paused';
		}

		/* 常驻条的轮询与本地状态收进自定义 hook。
		 * 为什么不写在组件里：dock 组件与面板里那些 dshec_xxx(P) 渲染辅助函数
		 * 在同一个文件里，把它们混为一谈的静态检查会把组件内的 hook 判成违规；
		 * 统一收敛到 dshec_useXxx 后，规则只有一条：hook 只出现在 hook 函数与
		 * dshec_Page 顶层。 */
		function dshec_useRunDockState() {
			const [dshec_run, dshec_setRun] = react.useState(null);
			const [dshec_busy, dshec_setBusy] = react.useState('');
			react.useEffect(function () {
				let alive = true;
				function pull() {
					dshec_call('run.state').then(function (res) {
						if (alive && res && res.ok) dshec_setRun(res.value || null);
					});
				}
				pull();
				// 1.5s 与运行页同量级：再快只是白占带宽，dock 不承担毫秒级刷新。
				const timer = window.setInterval(pull, 1500);
				return function () {
					alive = false;
					window.clearInterval(timer);
				};
			}, []);

			/** 暂停 / 恢复 / 停止：请求发出后立刻再拉一次状态，按钮不必等下一轮轮询。 */
			function act(endpoint) {
				dshec_setBusy(endpoint);
				dshec_call(endpoint, {}).then(function () {
					dshec_setBusy('');
					return dshec_call('run.state').then(function (res) {
						if (res && res.ok) dshec_setRun(res.value || null);
					});
				});
			}

			return { dshec_run, dshec_busy, act };
		}

		function dshec_RunDock() {
			// hook 数量必须恒定：显示与否放在渲染层判断，不能提前 return 跳过 hook。
			const { dshec_run, dshec_busy, act } = dshec_useRunDockState();

			if (!dshec_runDockVisible(dshec_run)) return null;

			const st = dshec_run;
			const paused = st.run === 'paused';
			const prog = st.current && st.current.prog;
			const handled = (st.stats && st.stats.handled) || 0;
			const failed = (st.stats && st.stats.failed) || 0;

			return dshec_el(
				'div',
				{
					// 贴在输入框上沿的一条窄带，配色沿用面板卡片色，不另立风格。
					style: {
						display: 'flex',
						alignItems: 'center',
						gap: '10px',
						flexWrap: 'wrap',
						boxSizing: 'border-box',
						padding: '6px 10px',
						marginBottom: '6px',
						border: '1px solid ' + dshec_COLOR.line,
						borderRadius: '8px',
						background: dshec_COLOR.card,
						color: dshec_COLOR.fg,
						fontSize: '12px',
					},
				},
				dshec_el(
					dshec_Tag,
					{ color: paused ? dshec_COLOR.warn : dshec_COLOR.ok },
					paused ? '已暂停' : '运行中'
				),
				// 题号进度：prog 是 [当前, 总数]，读不到就退回已处理数
				dshec_el(
					'span',
					{ style: { fontWeight: 600, whiteSpace: 'nowrap' } },
					prog && prog[0] > 0 ? '第 ' + prog[0] + (prog[1] ? '/' + prog[1] : '') + ' 题' : '已处理 ' + handled + ' 题'
				),
				dshec_el(
					'span',
					{ style: { color: dshec_COLOR.accent, fontWeight: 600, whiteSpace: 'nowrap' } },
					'答案 ' + (st.answer || '—')
				),
				dshec_el(
					'span',
					{ style: { color: dshec_COLOR.dim, whiteSpace: 'nowrap' } },
					'已处理 ' + handled + ' · 失败 ' + failed
				),
				st.pauseReason
				? dshec_el(
					'span',
					{ style: { color: dshec_COLOR.warn, whiteSpace: 'nowrap' } },
					'暂停原因: ' + st.pauseReason
				)
				: null,
				// 撑开剩余空间把按钮推到右侧；窄宽度下按钮整行换行而不是被压掉
				dshec_el('span', { style: { flex: '1 1 auto' } }),
				dshec_el(
					dshec_Btn,
					{
						label: paused ? '恢复' : '暂停',
						busy: dshec_busy === (paused ? 'run.resume' : 'run.pause'),
						onClick: function () {
							act(paused ? 'run.resume' : 'run.pause');
						},
					}
				),
				dshec_el(dshec_Btn, {
					label: '停止',
					kind: 'danger',
					busy: dshec_busy === 'run.stop',
					onClick: function () {
						act('run.stop');
					},
				}),
			);
		}

		/* ─── 主页面 ─────────────────────────────────────────────── */
		/** 「overview」页内容。依赖由 dshec_Page 打包传入。 */
		/** 新手向导：环境检查 → 场景与档位 → 试读一题 → 完成。只读不点，最后一步才落盘。 */
		var dshec_WIZARD_PRESETS = {
			safe: { label: '稳妥', runMode: 'copilot', lowConfidenceMode: 'pause', desc: '只识别不点击；拿不准的题暂停等你确认。第一次用推荐。' },
			fast: { label: '快速', runMode: 'auto', lowConfidenceMode: 'review', desc: '全自动点击作答；拿不准的题先答、事后列出来复核。' },
		};
		function dshec_wizardSteps(step) {
			const names = ['检查环境', '选择场景', '试读一题', '完成'];
			return dshec_el(
				dshec_Row,
				null,
				names.map(function (n, i) {
					const idx = i + 1;
					const color = idx < step ? dshec_COLOR.ok : idx === step ? dshec_COLOR.accent : dshec_COLOR.dim;
					return dshec_el(dshec_Tag, { key: n, color: color }, (idx < step ? '✓ ' : idx + '. ') + n);
				})
			);
		}
		function dshec_tabWizard(P) {
			const {
				busy, setBusy, say, setTab, setRunMode, profile, setProfile, browsers, browserId, setBrowserId,
				wizardStep, setWizardStep, wizardPreset, setWizardPreset, wizardEnv, setWizardEnv, wizardTry, setWizardTry,
			} = P;
			const patchPreset = function (p) {
				setWizardPreset(Object.assign({}, wizardPreset, p));
			};
			async function checkEnv() {
				setBusy('wizard');
				const res = await dshec_call('env.check');
				setBusy('');
				setWizardEnv(res.ok ? res.value : { error: res.error && res.error.message });
			}
			async function installMissing() {
				if (!wizardEnv || !wizardEnv.missing || !wizardEnv.missing.length) return;
				// 内联二次确认（DSH 禁用 window.confirm）：第一次点只进入确认态
				if (!wizardEnv.confirmInstall) {
					setWizardEnv(Object.assign({}, wizardEnv, { confirmInstall: true }));
					return;
				}
				setBusy('wizard');
				const res = await dshec_call('env.install', { confirm: true, packages: wizardEnv.missing });
				setBusy('');
				if (!res.ok || !res.value.ok) say((res.error && res.error.message) || '安装失败，退出码 ' + (res.value && res.value.code), 'bad');
				else say('依赖安装完成', 'ok');
				void checkEnv();
			}
			async function tryRead() {
				setBusy('wizard');
				const res = await dshec_call('wizard.tryRead', { channel: wizardPreset.channel, title: wizardPreset.windowTitle });
				setBusy('');
				setWizardTry(res.ok ? res.value : { ok: false, reason: res.error && res.error.message });
			}
			async function finish() {
				const pr = dshec_WIZARD_PRESETS[wizardPreset.preset] || dshec_WIZARD_PRESETS.safe;
				setBusy('wizard');
				setRunMode(pr.runMode);
				if (profile) {
					const next = Object.assign({}, profile, { answer: Object.assign({}, profile.answer, { lowConfidenceMode: pr.lowConfidenceMode }) });
					const saved = await dshec_call('profiles.save', { profile: next, allowInvalid: true });
					if (saved.ok) setProfile(next);
				}
				const res = await dshec_call('settings.save', {
					patch: { onboarding: { wizardDone: true, preset: wizardPreset.preset, channel: wizardPreset.channel } },
				});
				setBusy('');
				if (!res.ok) return say('保存向导结果失败：' + res.error.message, 'bad');
				say('已按「' + pr.label + '」档设置好，可以开始答题了', 'ok');
				setTab(profile ? 'run' : 'zones');
			}
			const wb = busy === 'wizard';
			const nav = function (canNext) {
				return dshec_el(
					dshec_Row,
					{ gap: false },
					wizardStep > 1 ? dshec_Btn({ label: '上一步', onClick: function () { setWizardStep(wizardStep - 1); } }) : null,
					wizardStep < 4
						? dshec_Btn({ label: '下一步', kind: 'primary', disabled: !canNext, onClick: function () { setWizardStep(wizardStep + 1); } })
						: null
				);
			};
			let body = null;
			if (wizardStep === 1) {
				const env = wizardEnv;
				body = dshec_el(
					'div',
					null,
					dshec_el(dshec_Title, null, '第 1 步：检查运行环境'),
					dshec_el(dshec_Dim, null, '检查运行所需的组件'),
					dshec_el('div', { style: { height: '8px' } }),
					dshec_el(dshec_Row, null, dshec_Btn({ label: env ? '重新检查' : '开始检查', kind: 'primary', busy: wb, onClick: checkEnv })),
					env && env.error ? dshec_el('div', { style: { color: dshec_COLOR.bad, fontSize: '12px' } }, env.error) : null,
					env && !env.error
						? dshec_el(
								'div',
								{ style: { marginBottom: '10px' } },
								dshec_el(dshec_Row, null,
									dshec_el(dshec_Tag, { color: env.pythonOk ? dshec_COLOR.ok : dshec_COLOR.bad }, 'Python ' + (env.pythonOk ? '✓' : '未找到')),
									(env.packages || []).map(function (p) {
										const c = p.installed ? dshec_COLOR.ok : p.required ? dshec_COLOR.bad : dshec_COLOR.warn;
										return dshec_el(dshec_Tag, { key: p.key, color: c }, p.key + (p.installed ? ' ✓' : p.required ? ' 缺失' : ' 可选'));
									})
								),
								!env.pythonOk ? dshec_el('div', null,
									dshec_el(dshec_Dim, null, '请先安装 Python 3.10 以上版本，然后点「重新检查」。'),
									dshec_el(dshec_Row, null,
										dshec_el('a', { href: 'https://www.python.org/downloads/', target: '_blank', rel: 'noopener', style: { color: dshec_COLOR.accent, fontSize: '12.5px' } }, '打开 Python 官网下载'),
										dshec_Btn({ label: '复制安装命令', onClick: function () { const cmd = 'winget install -e --id Python.Python.3.11'; try { if (window.navigator && window.navigator.clipboard) void window.navigator.clipboard.writeText(cmd); } catch (e) { void e; } } }),
										dshec_el(dshec_Dim, null, 'winget install -e --id Python.Python.3.11（在终端里运行）')
									)
								) : null,
								env.missing && env.missing.length && env.pythonOk
									? dshec_el(dshec_Row, null,
											dshec_Btn({ label: env.confirmInstall ? '确认安装（会修改本机 Python 依赖）' : '一键安装缺失依赖', kind: env.confirmInstall ? 'danger' : 'normal', busy: wb, onClick: installMissing }),
											env.confirmInstall ? dshec_Btn({ label: '取消', onClick: function () { setWizardEnv(Object.assign({}, env, { confirmInstall: false })); } }) : null,
											dshec_el(dshec_Dim, null, env.installCommand))
									: null,
								env.ready ? dshec_el('div', { style: { color: dshec_COLOR.ok, fontSize: '12px' } }, '环境就绪') : null
						  )
						: null,
					nav(Boolean(env && env.ready))
				);
			} else if (wizardStep === 2) {
				const opt = function (active, label, desc, onClick) {
					return dshec_el(
						'div',
						{
							key: label,
							onClick: onClick,
							style: {
								flex: '1 1 200px', padding: '10px 12px', borderRadius: '8px', cursor: 'pointer',
								border: '1px solid ' + (active ? dshec_COLOR.accent : dshec_COLOR.line),
								background: active ? dshec_COLOR.card : 'transparent',
							},
						},
						dshec_el('div', { style: { fontWeight: 600, marginBottom: '4px', color: active ? dshec_COLOR.accent : dshec_COLOR.fg } }, label),
						dshec_el(dshec_Dim, null, desc)
					);
				};
				body = dshec_el(
					'div',
					null,
					dshec_el(dshec_Title, null, '第 2 步：考试在哪里？'),
					dshec_el(dshec_Row, null,
						opt(wizardPreset.channel === 'web', '网页考试', '在浏览器里打开的考试页面，读题最准。', function () { patchPreset({ channel: 'web' }); }),
						opt(wizardPreset.channel === 'desktop', '桌面客户端', '独立安装的考试软件，用屏幕识别读题。', function () { patchPreset({ channel: 'desktop' }); })
					),
					wizardPreset.channel === 'web' && browsers.length
						? dshec_el(dshec_Row, null,
								dshec_el(dshec_Dim, null, '用哪个浏览器：'),
								dshec_el('select', {
									value: browserId || '',
									onChange: function (e) { setBrowserId(e.target.value); },
									style: { padding: '5px 8px', borderRadius: '7px', border: '1px solid ' + dshec_COLOR.line, background: dshec_COLOR.bg, color: dshec_COLOR.fg },
								}, browsers.map(function (b) { return dshec_el('option', { key: b.id, value: b.id }, b.name || b.id); }))
						  )
						: null,
					wizardPreset.channel === 'web'
						? dshec_el('div', { style: { marginTop: '8px' } },
								dshec_el(dshec_Row, null, dshec_Btn({
									label: wizardPreset.browser && wizardPreset.browser.browserReady ? '重新检测浏览器' : '打开答题浏览器',
									kind: 'primary', busy: wb,
									onClick: async function () {
										setBusy('wizard');
										const r = await dshec_call('browser.probe', { browserId: browserId });
										setBusy('');
										patchPreset({ browser: r.ok ? r.value : { browserReady: false, reason: r.error && r.error.message } });
									},
								})),
								wizardPreset.browser
									? dshec_el('div', { style: { fontSize: '12px', marginTop: '6px', color: wizardPreset.browser.browserReady ? dshec_COLOR.ok : dshec_COLOR.bad } },
										wizardPreset.browser.browserReady
											? '✓ 答题浏览器已打开' + (wizardPreset.browser.port ? '（调试端口 ' + wizardPreset.browser.port + '）' : '') + '。请在这个新窗口里登录考试系统并进入第一题，不要用双击打开的普通窗口。'
											: '打开失败：' + (wizardPreset.browser.reason || '未知原因'))
									: dshec_el(dshec_Dim, null, '网页考试需要由插件打开一个专用浏览器窗口，读题才连得上。')
						  )
						: null,
					wizardPreset.channel === 'desktop'
						? dshec_el(dshec_Row, null,
								dshec_el(dshec_Dim, null, '考试窗口标题：'),
								dshec_el('input', {
									value: wizardPreset.windowTitle,
									placeholder: '例如：模拟考试系统',
									onChange: function (e) { patchPreset({ windowTitle: e.target.value }); },
									style: { flex: '1 1 200px', padding: '5px 8px', borderRadius: '7px', border: '1px solid ' + dshec_COLOR.line, background: dshec_COLOR.bg, color: dshec_COLOR.fg },
								}),
								dshec_Btn({
									label: '从当前窗口选', busy: wb,
									onClick: async function () {
										setBusy('wizard');
										const r = await dshec_call('windows.list');
										setBusy('');
										const ws = (r.ok && r.value.windows) || [];
										if (!ws.length) return say('没拿到窗口列表：' + ((r.value && r.value.reason) || (r.error && r.error.message) || '未知原因'), 'warn');
										const titles = ws.map(function (w) { return w.title || String(w); }).filter(Boolean);
										patchPreset({ windows: titles });
									},
								})
						  )
						: null,
					wizardPreset.channel === 'desktop' && wizardPreset.windows && wizardPreset.windows.length
						? dshec_el(dshec_Row, null,
								dshec_el(dshec_Dim, null, '点选窗口：'),
								wizardPreset.windows.slice(0, 12).map(function (t, i) {
									return dshec_el('span', { key: i }, dshec_Btn({
										label: t.length > 28 ? t.slice(0, 28) + '…' : t,
										kind: t === wizardPreset.windowTitle ? 'primary' : 'normal',
										onClick: function () { patchPreset({ windowTitle: t, windows: [] }); },
									}));
								})
						  )
						: null,
					dshec_el(dshec_Title, null, '答题方式'),
					dshec_el(dshec_Row, null,
						Object.keys(dshec_WIZARD_PRESETS).map(function (k) {
							const pr = dshec_WIZARD_PRESETS[k];
							return opt(wizardPreset.preset === k, pr.label, pr.desc, function () { patchPreset({ preset: k }); });
						})
					),
					nav(wizardPreset.channel === 'web'
						? Boolean(wizardPreset.browser && wizardPreset.browser.browserReady)
						: Boolean(wizardPreset.windowTitle.trim()))
				);
			} else if (wizardStep === 3) {
				const t = wizardTry;
				body = dshec_el(
					'div',
					null,
					dshec_el(dshec_Title, null, '第 3 步：试读一题'),
					dshec_el(dshec_Dim, null, wizardPreset.channel === 'web'
						? '先在答题浏览器里进入第一题，再点「试读」。只读取，不会点击任何东西。'
						: '把考试窗口停在第一题，再点「试读」。只识别，不会点击任何东西。'),
					dshec_el('div', { style: { height: '8px' } }),
					dshec_el(dshec_Row, null, dshec_Btn({ label: t ? '再试一次' : '试读', kind: 'primary', busy: wb, onClick: tryRead })),
					t
						? dshec_el(
								dshec_Box,
								null,
								dshec_el(dshec_Tag, { color: t.ok ? dshec_COLOR.ok : dshec_COLOR.warn }, t.ok ? '读到了' : '没读全'),
								t.question
									? dshec_el('div', { style: { marginTop: '8px', lineHeight: 1.7 } },
											dshec_el('div', null, (t.question.qtype ? '[' + t.question.qtype + '] ' : '') + t.question.stem),
											(t.question.opts || []).map(function (o, i) { return dshec_el(dshec_Dim, { key: i }, o.letter + '. ' + o.text); })
									  )
									: null,
								t.roles ? dshec_el(dshec_Dim, null, '识别出的区域：' + (t.roles.join('、') || '无') + '（得分 ' + (t.score || 0).toFixed(2) + '）') : null,
								t.reason ? dshec_el('div', { style: { color: dshec_COLOR.warn, fontSize: '12px', marginTop: '6px' } }, t.reason) : null,
								t.hint ? dshec_el(dshec_Dim, null, t.hint) : null,
								(t.reasons || []).map(function (r, i) { return dshec_el(dshec_Dim, { key: 'r' + i }, '• ' + r); }),
								(t.notes || []).map(function (n, i) { return dshec_el(dshec_Dim, { key: 'n' + i }, '· ' + (typeof n === 'string' ? n : JSON.stringify(n))); })
						  )
						: null,
					dshec_el(dshec_Dim, null, '没读全也可以继续，之后可在「区域」页手动框选。'),
					dshec_el('div', { style: { height: '8px' } }),
					nav(Boolean(t))
				);
			} else {
				const pr = dshec_WIZARD_PRESETS[wizardPreset.preset] || dshec_WIZARD_PRESETS.safe;
				body = dshec_el(
					'div',
					null,
					dshec_el(dshec_Title, null, '第 4 步：完成'),
					dshec_el(dshec_Dim, null, '场景：' + (wizardPreset.channel === 'web' ? '网页考试' : '桌面客户端 · ' + wizardPreset.windowTitle)),
					dshec_el(dshec_Dim, null, '答题方式：' + pr.label + ' — ' + pr.desc),
					!profile ? dshec_el('div', { style: { color: dshec_COLOR.warn, fontSize: '12px', marginTop: '6px' } }, '还没有选中配置，完成后会带你去「区域」页新建一个。') : null,
					dshec_el('div', { style: { height: '10px' } }),
					dshec_el(dshec_Row, { gap: false },
						dshec_Btn({ label: '上一步', onClick: function () { setWizardStep(3); } }),
						dshec_Btn({ label: '完成并开始', kind: 'primary', busy: wb, onClick: finish })
					)
				);
			}
			return dshec_el(
				dshec_Box,
				null,
				dshec_wizardSteps(wizardStep),
				body,
				dshec_el('div', { style: { marginTop: '12px', textAlign: 'right' } },
					dshec_el('a', {
						href: '#',
						onClick: function (e) {
							e.preventDefault();
							void dshec_call('settings.save', { patch: { onboarding: { wizardDone: true, skipped: true } } });
							setTab('overview');
						},
						style: { fontSize: '12px', color: dshec_COLOR.dim },
					}, '跳过向导（老用户）')
				)
			);
		}

		function dshec_tabOverview(P) {
			const { status, busy, refreshStatus, doStartEngine, doStopEngine, wizardSuggest, setWizardSuggest, setTab } = P;
			const banner = wizardSuggest
				? dshec_el(
						dshec_Box,
						null,
						dshec_el(dshec_Title, null, '第一次使用？'),
						dshec_el(dshec_Dim, null, '4 步完成设置，几分钟就能开始'),
						dshec_el('div', { style: { height: '8px' } }),
						dshec_el(
							dshec_Row,
							{ gap: false },
							dshec_Btn({ label: '开始向导', kind: 'primary', onClick: function () { setTab('wizard'); } }),
							dshec_Btn({
								label: '不再提示',
								onClick: function () {
									setWizardSuggest(false);
									void dshec_call('settings.save', { patch: { onboarding: { wizardDone: true, skipped: true } } });
								},
							})
						)
				  )
				: null;
			return dshec_el(
				'div',
				null,
				banner,
				(function () {
					const readiness = dshec_readiness(P.profile);
					return dshec_el(dshec_Box, null,
						dshec_el(dshec_Row, null, dshec_el(dshec_Title, null, '开考前检查'), readiness.ready ? dshec_el(dshec_Tag, { color: dshec_COLOR.ok }, '可以开始') : dshec_el(dshec_Tag, { color: dshec_COLOR.warn }, '还差 ' + readiness.missing.length + ' 项')),
						readiness.items.map(function (it) {
							return dshec_el('div', { key: it.key, style: { display: 'flex', alignItems: 'center', gap: '8px', padding: '4px 0', fontSize: '12.5px' } },
								dshec_el('span', { style: { color: it.ok ? dshec_COLOR.ok : it.required ? dshec_COLOR.bad : dshec_COLOR.dim, width: '14px' } }, it.ok ? '✓' : it.required ? '✕' : '○'),
								dshec_el('span', { style: { flex: '1 1 auto' } }, it.label),
								it.ok ? null : dshec_Btn({ label: '去设置', onClick: function () { setTab(it.tab); } })
							);
						}),
						readiness.ready ? dshec_el('div', { style: { marginTop: '8px' } }, dshec_Btn({ label: '去运行页开始', kind: 'primary', onClick: function () { setTab('run'); } })) : null
					);
				})(),
				dshec_el(
							dshec_Box,
							null,
							dshec_el(dshec_Title, null, '引擎'),
					(function () {
						const eOk = status.engineRunning && status.engine && status.engine.ok;
						return dshec_el('div', null,
							dshec_el(dshec_Row, null,
								eOk ? dshec_el(dshec_Tag, { color: dshec_COLOR.ok }, '已就绪') : dshec_el(dshec_Tag, { color: dshec_COLOR.bad }, '未就绪'),
								eOk ? null : dshec_Btn({ label: '启动引擎', kind: 'primary', busy: busy === 'engine', onClick: doStartEngine })
							),
							status.lastError ? dshec_el('div', { style: { fontSize: '12px', color: dshec_COLOR.bad, marginTop: '8px' } }, '上次错误：' + status.lastError) : null,
							dshec_el('details', { style: { marginTop: '8px' } },
								dshec_el('summary', { style: { cursor: 'pointer', fontSize: '12.5px', color: dshec_COLOR.dim } }, '详细信息'),
								dshec_el(dshec_Row, null,
									eOk ? dshec_Btn({ label: '启动引擎', busy: busy === 'engine', onClick: doStartEngine }) : null,
									dshec_Btn({ label: '停止引擎', busy: busy === 'engine', onClick: doStopEngine }),
									dshec_Btn({ label: '刷新状态', onClick: refreshStatus })
								),
								dshec_el(dshec_Dim, null, 'Python：' + (status.pythonPath || '未找到')),
								dshec_el(dshec_Dim, null, '数据目录：' + status.dataDir)
							)
						);
					})()
					  )
			);
		}

		/** 开考就绪清单：纯函数，不含 hook。总览页展示、运行页用来禁用「开始」。 */
		function dshec_readiness(profile) {
			const zones = (profile && profile.zones) || [];
			const has = function (r) { return zones.some(function (z) { return z.role === r; }); };
			const ans = (profile && profile.answer) || {};
			const bankOk = Array.isArray(ans.bankIds) && ans.bankIds.length > 0;
			const modelOk = ans.useModel !== false;
			const items = [
				{ key: 'profile', label: '已选考试配置', ok: !!profile, tab: 'zones', required: true },
				{ key: 'zones', label: '已识别题干和选项区域', ok: has('question') && has('options'), tab: 'zones', required: true },
				{ key: 'bank', label: '已挂载题库（可选，命中更快更准）', ok: bankOk, tab: 'bank', required: false },
				{ key: 'model', label: modelOk ? '模型作答已开启' + (ans.provider && ans.model ? '（' + ans.provider + ' / ' + ans.model + '）' : '（自动选择模型）') : '模型作答已关闭', ok: modelOk, tab: 'model', required: false },
			];
			const missing = items.filter(function (x) { return x.required && !x.ok; }).map(function (x) { return x.label; });
			if (!!profile && !bankOk && !modelOk) missing.push('至少挂一个题库或开启模型作答');
			return { items: items, missing: missing, ready: missing.length === 0 };
		}

		/** 区域页顶部的 4 步进度：选配置 → 识别区域 → 补齐角色 → 全屏预览确认。 */
		function dshec_zonesSteps(profile, warnings) {
			const zs = (profile && profile.zones) || [];
			const has = function (r) { return zs.some(function (z) { return z.role === r || z.role === 'all'; }); };
			const steps = [
				['选择配置', !!profile],
				['识别区域', has('options')],
				['补齐角色', !!profile && zs.length > 0 && (warnings || []).length === 0],
				['全屏预览确认', null],
			];
			let cur = steps.findIndex(function (s) { return s[1] === false; });
			if (cur < 0) cur = 3;
			return dshec_el(
				'div',
				{ style: { display: 'flex', flexWrap: 'wrap', gap: '6px', marginBottom: '12px' } },
				steps.map(function (s, i) {
					const done = s[1] === true;
					const color = done ? dshec_COLOR.ok : i === cur ? dshec_COLOR.accent : dshec_COLOR.dim;
					return dshec_el(dshec_Tag, { key: s[0], color: color }, (done ? '✓ ' : i + 1 + '. ') + s[0]);
				})
			);
		}

		/** 「zones」页内容。依赖由 dshec_Page 打包传入。 */
		function dshec_tabZones(P) {
			const {
				busy, profiles, activeId, setActiveId, profile, setProfile, zoneMeta, preview, previewInfo, previewRole,
				setPreviewRole, warnings, creatingProfile, setCreatingProfile, newProfileName, setNewProfileName,
				confirmDelete, setConfirmDelete, pendingZone, setPendingZone, pendingRole, setPendingRole, dshec_InlineInput,
				dshec_InlineSelect, dshec_navMode, dshec_channelMode, doDeleteProfile, confirmDeleteProfile,
				doCreateProfile, confirmCreateProfile, doDetectZones, doPickZone, confirmAssignRole, doRemoveZone,
				doSave, doFullPreview,
			} = P;
			return (				dshec_el(
							'div',
							null,
							dshec_tabZones_part1(P),
							warnings.length
								? dshec_el(
										dshec_Box,
										null,
										dshec_el(dshec_Title, null, '校验提示'),
										warnings.map(function (w, i) {
											return dshec_el(
												'div',
												{ key: i, style: { fontSize: '12px', color: dshec_COLOR.warn, lineHeight: 1.7 } },
												'• ' + w
											);
										})
								  )
								: null,
								dshec_tabZones_part2(P)
						)
			);
		}
		function dshec_tabZones_part1(P) {
			const {
				busy, profiles, activeId, setActiveId, profile, setProfile, zoneMeta, preview, previewInfo, previewRole,
				setPreviewRole, warnings, creatingProfile, setCreatingProfile, newProfileName, setNewProfileName,
				confirmDelete, setConfirmDelete, pendingZone, setPendingZone, pendingRole, setPendingRole, dshec_InlineInput,
				dshec_InlineSelect, dshec_navMode, dshec_channelMode, doDeleteProfile, confirmDeleteProfile,
				doCreateProfile, confirmCreateProfile, doDetectZones, doPickZone, confirmAssignRole, doRemoveZone,
				doSave, doFullPreview,
			} = P;
			return (
							dshec_el(
								dshec_Box,
								null,
								dshec_el(dshec_Title, null, '考试配置'),
								dshec_el(dshec_Dim, null, '一个考试平台对应一个配置'),
								dshec_el('div', { style: { height: '10px' } }),
								dshec_el(
									dshec_Row,
									null,
									dshec_el(
										'select',
										{
											value: activeId || '',
											onChange: function (e) {
												setActiveId(e.target.value || null);
											},
											style: {
												padding: '6px 10px',
												borderRadius: '7px',
												border: '1px solid ' + dshec_COLOR.line,
												background: dshec_COLOR.bg,
												color: dshec_COLOR.fg,
												fontSize: '13px',
												// 自适应：面板最窄一档约 560px，配置名较长时
												// 固定 200px 下限会把同行按钮挤到下一行。
												flex: '1 1 140px',
												minWidth: '140px',
												maxWidth: '100%',
											},
										},
										dshec_el('option', { value: '' }, '— 选择配置 —'),
										profiles.map(function (p) {
											return dshec_el('option', { key: p.id, value: p.id }, p.name + '（' + p.zoneCount + ' 区）');
										})
									),
									dshec_Btn({ label: '新建', kind: 'primary', onClick: doCreateProfile }),
									profile ? dshec_Btn({ label: '删除', kind: 'danger', onClick: doDeleteProfile }) : null
								),
								// 删除确认（内联，不用 window.confirm —— DSH 里同样是禁用的）
								dshec_el(dshec_InlineInput, {
									open: confirmDelete,
									label: '确认删除「' + ((profile && profile.name) || '') + '」？此操作不可撤销。',
									value: 'DELETE',
									onChange: function () {},
									placeholder: '',
									okLabel: '确认删除',
									readOnly: true,
									onOk: confirmDeleteProfile,
									onCancel: function () {
										setConfirmDelete(false);
									},
								}),
								// 新建配置：内联输入（window.prompt 在 DSH 里静默失效）
								dshec_el(dshec_InlineInput, {
									open: creatingProfile,
									label: '新配置名称',
									value: newProfileName,
									onChange: setNewProfileName,
									placeholder: '例如：某在线考试',
									okLabel: '保存',
									onOk: confirmCreateProfile,
									onCancel: function () {
										setCreatingProfile(false);
									},
								}),
							)
			);
		}
		function dshec_tabZones_part2(P) {
			const {
				busy, profiles, activeId, setActiveId, profile, setProfile, zoneMeta, preview, previewInfo, previewRole,
				setPreviewRole, warnings, creatingProfile, setCreatingProfile, newProfileName, setNewProfileName,
				confirmDelete, setConfirmDelete, pendingZone, setPendingZone, pendingRole, setPendingRole, dshec_InlineInput,
				dshec_InlineSelect, dshec_navMode, dshec_channelMode, dshec_filterKeywords, doDeleteProfile, confirmDeleteProfile,
				doCreateProfile, confirmCreateProfile, doDetectZones, doPickZone, confirmAssignRole, doRemoveZone,
				doSave, doFullPreview,
			} = P;
			return (							profile
								? dshec_el(
									'div',
									null,
									dshec_el(dshec_Box, null,
										dshec_el(dshec_Title, null, '① 考试场景'),
										dshec_channelMode(),
										dshec_el('details', { style: { marginTop: '6px' } },
											dshec_el('summary', { style: { cursor: 'pointer', fontSize: '13px', color: dshec_COLOR.dim } }, '更多设置（翻页方式、过滤关键词）'),
											dshec_el('div', { style: { height: '8px' } }),
											dshec_navMode(),
											dshec_filterKeywords()
										)
									),
									dshec_el(dshec_Box, null,
										dshec_el(dshec_Title, null, '② 识别区域'),
										dshec_tabZones_part2_part2(P),
										dshec_tabZones_part2_part3(P),
										dshec_el(dshec_Dim, null, '识别后用「全屏预览」检查框对不对'),
										dshec_tabZones_part2_part4(P)
									),
									dshec_el(dshec_Box, null,
										dshec_el(dshec_Title, null, '③ 区域列表'),
										dshec_tabZones_part2_part5(P),
										dshec_tabZones_part2_part6(P)
									)
								)
								: null
			);
		}
		function dshec_tabZones_part2_part1(P) {
			const {
				busy, profiles, activeId, setActiveId, profile, setProfile, zoneMeta, preview, previewInfo, previewRole,
				setPreviewRole, warnings, creatingProfile, setCreatingProfile, newProfileName, setNewProfileName,
				confirmDelete, setConfirmDelete, pendingZone, setPendingZone, pendingRole, setPendingRole, dshec_InlineInput,
				dshec_InlineSelect, dshec_navMode, dshec_channelMode, doDeleteProfile, confirmDeleteProfile,
				doCreateProfile, confirmCreateProfile, doDetectZones, doPickZone, confirmAssignRole, doRemoveZone,
				doSave, doFullPreview,
			} = P;
			return (
										(profile.zones || []).length === 0
											? dshec_el(dshec_Dim, null, '还没有区域。点「圈选一块区域」开始。')
											: dshec_el(
													'table',
													{ style: { width: '100%', borderCollapse: 'collapse', fontSize: '12px' } },
													dshec_el(
														'thead',
														null,
														dshec_el(
															'tr',
															null,
															['角色', '位置', '尺寸', ''].map(function (h, i) {
																return dshec_el(
																	'th',
																	{
																		key: i,
																		style: {
																			textAlign: 'left',
																			padding: '6px 8px',
																			borderBottom: '1px solid ' + dshec_COLOR.line,
																			color: dshec_COLOR.dim,
																			fontWeight: 500,
																		},
																	},
																	h
																);
															})
														)
													),
													dshec_el(
														'tbody',
														null,
														(profile.zones || []).map(function (z, i) {
									// 同一个角色可能有多个区域（自动识别的 + 手圈的）。
									// 运行时按来源可靠性取一个（手圈优先），这里标出「生效中」/
									// 「未生效」—— 否则用户改的是没被使用的那一个。
									const sameRole = (profile.zones || []).filter((o) => o.role === z.role);
									const rank = { manual: 3, template: 2, auto: 1, legacy: 0 };
									const rankOf = (o) => (rank[o.source] === undefined ? 3 : rank[o.source]);
									const bestRank = sameRole.reduce((m, o) => Math.max(m, rankOf(o)), -1);
									const isActive = rankOf(z) === bestRank;
															return dshec_el(
																'tr',
																{ key: i },
									dshec_el('td', { style: { padding: '6px 8px' } },
										((zoneMeta && zoneMeta.labels && zoneMeta.labels[z.role]) || z.role),
										dshec_el('span', { style: { color: dshec_COLOR.dim, fontSize: '11px', marginLeft: '6px' } }, z.source === 'manual' ? '手动' : z.source === 'auto' ? '自动' : '模板'),
										isActive
											? dshec_el('span', { style: { color: dshec_COLOR.ok, fontSize: '11px', marginLeft: '6px' } }, '生效中')
											: sameRole.length > 1
											? dshec_el('span', { style: { color: dshec_COLOR.dim, fontSize: '11px', marginLeft: '6px' } }, '未生效')
											: null
										),
																dshec_el('td', { style: { padding: '6px 8px', color: dshec_COLOR.dim } }, z.x + ',' + z.y),
																dshec_el('td', { style: { padding: '6px 8px', color: dshec_COLOR.dim } }, z.w + '×' + z.h),
																dshec_el(
																	'td',
																	{ style: { padding: '6px 8px' } },
																	dshec_el(
																		'button',
																		{
																			type: 'button',
																			onClick: function () {
																				void doRemoveZone(i);
																			},
																			style: {
																				border: 'none',
																				background: 'transparent',
																				color: dshec_COLOR.bad,
																				cursor: 'pointer',
																				fontSize: '12px',
																			},
																		},
																		'删除'
																	)
																)
															);
														})
													)
											  )
			);
		}
		function dshec_tabZones_part2_part2(P) {
			const {
				busy, profiles, activeId, setActiveId, profile, setProfile, zoneMeta, preview, previewInfo, previewRole,
				setPreviewRole, warnings, creatingProfile, setCreatingProfile, newProfileName, setNewProfileName,
				confirmDelete, setConfirmDelete, pendingZone, setPendingZone, pendingRole, setPendingRole, dshec_InlineInput,
				dshec_InlineSelect, dshec_navMode, dshec_channelMode, doDeleteProfile, confirmDeleteProfile,
				doCreateProfile, confirmCreateProfile, doDetectZones, doPickZone, confirmAssignRole, doRemoveZone,
				doSave, doFullPreview,
			} = P;
			return (
										dshec_el(
											dshec_Row,
											null,
											dshec_el(
												'div',
												// 自适应：窄容器下 220px 基准会把「自动识别区域」按钮挤到下一行，
												// 基准降到 150px 后两档宽度都能排在同一行。
												{ style: { flex: '1 1 150px', minWidth: '120px', maxWidth: '100%' } },
												dshec_el(dshec_Input, {
													placeholder: '目标窗口标题（片段即可，如「考试系统」）',
													value: (profile && profile.window && profile.window.title) || '',
													onChange: function (t) {
														setProfile(function (prev) {
															return Object.assign({}, prev || {}, { window: Object.assign({}, (prev && prev.window) || {}, { title: t }) });
														});
													},
												})
											),
											dshec_Btn({ label: '自动识别区域', kind: 'primary', busy: busy === 'detect', onClick: doDetectZones }),
											profile && (profile.zones || []).some(function (z) { return z.source === 'manual'; })
												? dshec_Btn({ label: '清除手动区域', busy: busy === 'detect', onClick: function () { void P.doClearManualZones(); } })
												: null
										)
			);
		}
		function dshec_tabZones_part2_part3(P) {
			const {
				busy, profiles, activeId, setActiveId, profile, setProfile, zoneMeta, preview, previewInfo, previewRole,
				setPreviewRole, warnings, creatingProfile, setCreatingProfile, newProfileName, setNewProfileName,
				confirmDelete, setConfirmDelete, pendingZone, setPendingZone, pendingRole, setPendingRole, dshec_InlineInput,
				dshec_InlineSelect, dshec_navMode, dshec_channelMode, doDeleteProfile, confirmDeleteProfile,
				doCreateProfile, confirmCreateProfile, doDetectZones, doPickZone, confirmAssignRole, doRemoveZone,
				doSave, doFullPreview,
			} = P;
			return (
										dshec_el(
											dshec_Row,
											null,
											dshec_Btn({ label: '圈选一块区域', busy: busy === 'pick', onClick: doPickZone }),
											// 全屏预览跟圈选是一件事的两步：先框，再看框得对不对。
											// 它要把 DSH 让开，所以单独占一个按钮（不影响识别设置）。
											dshec_Btn({ label: '全屏预览', busy: busy === 'full-preview', onClick: doFullPreview }),
											null
										)
			);
		}
		function dshec_tabZones_part2_part4(P) {
			const {
				busy, profiles, activeId, setActiveId, profile, setProfile, zoneMeta, preview, previewInfo, previewRole,
				setPreviewRole, warnings, creatingProfile, setCreatingProfile, newProfileName, setNewProfileName,
				confirmDelete, setConfirmDelete, pendingZone, setPendingZone, pendingRole, setPendingRole, dshec_InlineInput,
				dshec_InlineSelect, dshec_navMode, dshec_channelMode, doDeleteProfile, confirmDeleteProfile,
				doCreateProfile, confirmCreateProfile, doDetectZones, doPickZone, confirmAssignRole, doRemoveZone,
				doSave, doFullPreview,
			} = P;
			return (
										pendingZone
											? dshec_el(
													'div',
													null,
													dshec_el(
														dshec_Dim,
														null,
														'刚圈选：' +
															pendingZone.box.w +
															'×' +
															pendingZone.box.h +
															' @(' +
															pendingZone.box.x +
															',' +
															pendingZone.box.y +
															')，选择它的用途：'
													),
													dshec_el(dshec_InlineSelect, {
														open: true,
														label: '区域角色',
														options: (zoneMeta.roles || []).map(function (r) {
															return { value: r, label: r + '（' + ((zoneMeta.labels && zoneMeta.labels[r]) || r) + '）' };
														}),
														value: pendingRole,
														onChange: setPendingRole,
														okLabel: '保存',
														onOk: confirmAssignRole,
														onCancel: function () {
															setPendingZone(null);
														},
													})
											  )
											: null
			);
		}
		function dshec_tabZones_part2_part5(P) {
			const {
				busy, profiles, activeId, setActiveId, profile, setProfile, zoneMeta, preview, previewInfo, previewRole,
				setPreviewRole, warnings, creatingProfile, setCreatingProfile, newProfileName, setNewProfileName,
				confirmDelete, setConfirmDelete, pendingZone, setPendingZone, pendingRole, setPendingRole, dshec_InlineInput,
				dshec_InlineSelect, dshec_navMode, dshec_channelMode, doDeleteProfile, confirmDeleteProfile,
				doCreateProfile, confirmCreateProfile, doDetectZones, doPickZone, confirmAssignRole, doRemoveZone,
				doSave, doFullPreview,
			} = P;
			return (
										(profile.zones || []).length === 0
											? dshec_el(dshec_Dim, null, '还没有区域。点「圈选一块区域」开始。')
											: dshec_el(
													'table',
													{ style: { width: '100%', borderCollapse: 'collapse', fontSize: '12px' } },
													dshec_el(
														'thead',
														null,
														dshec_el(
															'tr',
															null,
															['角色', '位置', '尺寸', ''].map(function (h, i) {
																return dshec_el(
																	'th',
																	{
																		key: i,
																		style: {
																			textAlign: 'left',
																			padding: '6px 8px',
																			borderBottom: '1px solid ' + dshec_COLOR.line,
																			color: dshec_COLOR.dim,
																			fontWeight: 500,
																		},
																	},
																	h
																);
															})
														)
													),
													dshec_el(
														'tbody',
														null,
														(profile.zones || []).map(function (z, i) {
															return dshec_el(
																'tr',
																{ key: i },
																dshec_el('td', { style: { padding: '6px 8px' } }, ((zoneMeta && zoneMeta.labels && zoneMeta.labels[z.role]) || z.role), dshec_el('span', { style: { color: dshec_COLOR.dim, fontSize: '11px', marginLeft: '6px' } }, z.source === 'manual' ? '手动' : z.source === 'auto' ? '自动' : '模板')),
																dshec_el('td', { style: { padding: '6px 8px', color: dshec_COLOR.dim } }, z.x + ',' + z.y),
																dshec_el('td', { style: { padding: '6px 8px', color: dshec_COLOR.dim } }, z.w + '×' + z.h),
																dshec_el(
																	'td',
																	{ style: { padding: '6px 8px' } },
																	dshec_el(
																		'button',
																		{
																			type: 'button',
																			onClick: function () {
																				void doRemoveZone(i);
																			},
																			style: {
																				border: 'none',
																				background: 'transparent',
																				color: dshec_COLOR.bad,
																				cursor: 'pointer',
																				fontSize: '12px',
																			},
																		},
																		'删除'
																	)
																)
															);
														})
													)
											  )
			);
		}
		function dshec_tabZones_part2_part6(P) {
			const {
				busy, profiles, activeId, setActiveId, profile, setProfile, zoneMeta, preview, previewInfo, previewRole,
				setPreviewRole, warnings, creatingProfile, setCreatingProfile, newProfileName, setNewProfileName,
				confirmDelete, setConfirmDelete, pendingZone, setPendingZone, pendingRole, setPendingRole, dshec_InlineInput,
				dshec_InlineSelect, dshec_navMode, dshec_channelMode, doDeleteProfile, confirmDeleteProfile,
				doCreateProfile, confirmCreateProfile, doDetectZones, doPickZone, confirmAssignRole, doRemoveZone,
				doSave, doFullPreview,
			} = P;
			return (
										preview
											? dshec_el(
													'div',
													{ style: { marginTop: '12px' } },
													dshec_el(
														dshec_Dim,
														null,
														'预览：' +
															(previewInfo && previewInfo.role === '__all__'
																? '全部识别范围'
																: '仅 ' + ((previewInfo && previewInfo.role) || '') + ' 区') +
															(previewInfo && previewInfo.region
																? ' @(' +
																  previewInfo.region[0] +
																  ',' +
																  previewInfo.region[1] +
																  ') ' +
																  previewInfo.region[2] +
																  '×' +
																  previewInfo.region[3]
																: '')
													),
													dshec_el('img', {
														src: preview,
														style: {
															maxWidth: '100%',
															marginTop: '6px',
															borderRadius: '8px',
															border: '1px solid ' + dshec_COLOR.line,
														},
													})
											  )
											: null
								  
			);
		}


		/** 「bank」页内容。依赖由 dshec_Page 打包传入。 */
		function dshec_tabBank(P) {
			const {
				busy, profile, banks, bankId, setBankId, selectBank, creatingBank, setCreatingBank, newBankName, setNewBankName,
				confirmDeleteBank, setConfirmDeleteBank, bankQuery, setBankQuery, bankHits, bankSources, pendingDeleteSource,
				setPendingDeleteSource, misses, fillMiss, setFillMiss, fillAnswer, setFillAnswer,
				dragOver,
				importMoreOpen, setImportMoreOpen, dshec_InlineInput, confirmCreateBank,
				confirmDeleteBankNow, toggleBankInProfile, doBankSearch, refreshBankAll, doRemoveSource, clearSearch,
				loadMisses, doFillMiss, doClearMisses, dshec_bindDropZone, doImportFromFile, doBankImport, dshec_importPreview,
				selectedBank,
			} = P;
			return (				dshec_el(
							'div',
							null,
							// 题库列表 + 新建
							dshec_el(
								dshec_Box,
								null,
								dshec_el(dshec_Title, null, '题库'),
								dshec_el(
									dshec_Dim,
									null,
									'支持常见文档格式，入库前会先预览'
								),
								dshec_el('div', { style: { height: '10px' } }),								dshec_tabBank_part1(P),
								// 新建题库表单
								dshec_el(dshec_InlineInput, {
									open: creatingBank,
									label: '题库名称',
									value: newBankName,
									onChange: setNewBankName,
									placeholder: '例如：法规练习题库',
									okLabel: '保存',
									onOk: confirmCreateBank,
									onCancel: function () {
										setCreatingBank(false);
									},
								}),
								// 删除确认
								dshec_el(dshec_InlineInput, {
									open: confirmDeleteBank,
									label: '确认删除题库「' + (selectedBank ? selectedBank.name : '') + '」？题库里所有题目都会删除。',
									value: 'DELETE',
									onChange: function () {},
									readOnly: true,
									okLabel: '确认删除',
									onOk: confirmDeleteBankNow,
									onCancel: function () {
										setConfirmDeleteBank(false);
									},
								})
							),

							// 选中题库的详情
							dshec_tabBank_part2(P),



							// 导入
							// 三种入口：
							//   ① 拖入 —— 浏览器给的是**文件字节，没有磁盘路径**。
							//      这是关键：Electron 新版已删掉 File.path，只能读字节。
							//      所以拖入走 fileBytes（base64）→ 宿主 doc-read 解析，
							//      与「填路径」共用同一条解析链路，不是两套实现。
							//   ② 选文件 —— 同样拿字节。用 <input type=file> 而不是让用户手打路径：
							//      手打路径既容易错，也没法在浏览器里浏览目录。
							//   ③ 填路径 / 粘贴 —— 保留，方便脚本化与无法选文件的场景。
							dshec_tabBank_part7(P),
							// 未命中补题
							// 为什么需要：题库只记命中 = 永远不知道漏了什么。
							// 跑完一场考试，这里应该清楚列出「哪些题干所有库都没匹配上」，
							// 并且能就地补答案 —— 题干和选项已经在记录里，只缺答案。
							dshec_el(
								dshec_Box,
								null,
								dshec_el(
									dshec_Row,
									null,
									dshec_el(dshec_Title, null, '未命中补题'),
									misses && misses.totalRecords
										? dshec_el(dshec_Tag, { color: dshec_COLOR.warn }, misses.totalRecords + ' 条记录')
										: null
								),
								dshec_el(
									dshec_Dim,
									null,
									'没在题库里找到的题，可在这里补答案'
								),
								dshec_el('div', { style: { height: '10px' } }),
								dshec_el(
									dshec_Row,
									null,
									dshec_Btn({ label: misses ? '刷新记录' : '查看未命中', busy: busy === 'misses', onClick: loadMisses }),
									misses && misses.totalRecords
										? dshec_Btn({ label: '清空记录', kind: 'danger', busy: busy === 'clear-misses', onClick: doClearMisses })
										: null,
									!bankId ? dshec_el(dshec_Dim, null, '（补题前先在上方选题库）') : null
								),

								// 补答案的内联表单（不用 prompt —— DSH 里 window.prompt 是禁用的）
								dshec_tabBank_part3(P),

								// 聚合列表
								dshec_tabBank_part4(P)))
			);
		}
		function dshec_tabBank_part1(P) {
			const {
				busy, profile, banks, bankId, setBankId, selectBank, creatingBank, setCreatingBank, newBankName, setNewBankName,
				confirmDeleteBank, setConfirmDeleteBank, bankQuery, setBankQuery, bankHits, bankSources, pendingDeleteSource,
				setPendingDeleteSource, misses, fillMiss, setFillMiss, fillAnswer, setFillAnswer,
				dragOver,
				importMoreOpen, setImportMoreOpen, dshec_InlineInput, confirmCreateBank,
				confirmDeleteBankNow, toggleBankInProfile, doBankSearch, refreshBankAll, doRemoveSource, clearSearch,
				loadMisses, doFillMiss, doClearMisses, dshec_bindDropZone, doImportFromFile, doBankImport, dshec_importPreview,
				selectedBank,
			} = P;
			return (
								dshec_el(
									dshec_Row,
									null,
									dshec_el(
										'select',
										{
											value: bankId || '',
											onChange: function (e) {
												// 走 selectBank 而不是裸 setBankId：换库时旧会话（属于旧库的字节与预览）必须作废。
												selectBank(e.target.value || null);
											},
											style: {
												padding: '6px 10px',
												borderRadius: '7px',
												border: '1px solid ' + dshec_COLOR.line,
												background: dshec_COLOR.bg,
												color: dshec_COLOR.fg,
												fontSize: '13px',
												// 自适应：与配置选择框同理，题库名带题数与分类后很长，
												// 固定下限会撑破窄面板。
												flex: '1 1 160px',
												minWidth: '160px',
												maxWidth: '100%',
											},
										},
										dshec_el('option', { value: '' }, '— 选择题库 —'),
										(banks || []).map(function (b) {
											return dshec_el(
												'option',
												{ key: b.id, value: b.id },
												b.name + '（' + (b.count || 0) + ' 题 · ' + (b.category || '未分类') + '）'
											);
										})
									),
									dshec_el(dshec_Btn, { label: '刷新', onClick: refreshBankAll }),
									dshec_el(dshec_Btn, {
										label: '新建题库',
										kind: 'primary',
										onClick: function () {
											setNewBankName('');
											setCreatingBank(true);
										},
									}),
									bankId
										? dshec_el(dshec_Btn, {
												label: '删除',
												kind: 'danger',
												onClick: function () {
													setConfirmDeleteBank(true);
												},
										  })
										: null
								)
			);
		}
		function dshec_tabBank_part2(P) {
			const {
				busy, profile, banks, bankId, setBankId, selectBank, creatingBank, setCreatingBank, newBankName, setNewBankName,
				confirmDeleteBank, setConfirmDeleteBank, bankQuery, setBankQuery, bankHits, bankSources, pendingDeleteSource,
				setPendingDeleteSource, misses, fillMiss, setFillMiss, fillAnswer, setFillAnswer,
				dragOver,
				importMoreOpen, setImportMoreOpen, dshec_InlineInput, confirmCreateBank,
				confirmDeleteBankNow, toggleBankInProfile, doBankSearch, refreshBankAll, doRemoveSource, clearSearch,
				loadMisses, doFillMiss, doClearMisses, dshec_bindDropZone, doImportFromFile, doBankImport, dshec_importPreview,
				selectedBank,
			} = P;
			return (							selectedBank
								? dshec_el(
										dshec_Box,
										null,
										dshec_el(dshec_Title, null, '题库详情'),										dshec_tabBank_part2_part2(P),
										dshec_el('div', { style: { height: '8px' } }),
										// 加入当前配置（供运行页使用）
										dshec_tabBank_part2_part3(P),
										dshec_el('div', { style: { height: '8px' } }),
										// 来源文件
										// 选中题库后列出其来源文件，可逐个删除
										//
										// 为什么要按**文件**删而不是按题删：
										//   导错一个文件（版本不对、格式错乱）时，用户想的是
										//   「把那个文件删掉」，不是「一条条勾选 800 道题」。
										//   所以题在入库时就打了 srcHash，删除时按它精确匹配。
										dshec_tabBank_part2_part4(P),

										// 检索
										dshec_tabBank_part2_part5(P),										dshec_tabBank_part2_part6(P),
										dshec_el(dshec_BankItems, { key: 'items-' + (P.bankId || ''), bankId: P.bankId, say: P.say, onChange: function () { void P.refreshBankAll(); } }))
								: null
			);
		}
		function dshec_tabBank_part2_part1(P) {
			const {
				busy, profile, banks, bankId, setBankId, selectBank, creatingBank, setCreatingBank, newBankName, setNewBankName,
				confirmDeleteBank, setConfirmDeleteBank, bankQuery, setBankQuery, bankHits, bankSources, pendingDeleteSource,
				setPendingDeleteSource, misses, fillMiss, setFillMiss, fillAnswer, setFillAnswer,
				dragOver,
				importMoreOpen, setImportMoreOpen, dshec_InlineInput, confirmCreateBank,
				confirmDeleteBankNow, toggleBankInProfile, doBankSearch, refreshBankAll, doRemoveSource, clearSearch,
				loadMisses, doFillMiss, doClearMisses, dshec_bindDropZone, doImportFromFile, doBankImport, dshec_importPreview,
				selectedBank,
			} = P;
			return (										bankSources
											? dshec_el(
												'div',
												{
													style: {
														marginTop: '10px',
														padding: '10px',
														borderRadius: '8px',
														border: '1px solid ' + dshec_COLOR.line,
													},
												},
												dshec_el(
													'div',
													{ style: { fontSize: '12px', fontWeight: 600, marginBottom: '6px' } },
													'已导入的文件（' + bankSources.sources.length + ' 个，共 ' + (bankSources.total || 0) + ' 题）'
												),												dshec_tabBank_part2_part1_part2(P),												dshec_tabBank_part2_part1_part3(P))
											: dshec_el(
												'div',
												{
													style: {
														marginTop: '10px',
														padding: '10px',
														borderRadius: '8px',
														border: '1px dashed ' + dshec_COLOR.line,
													},
												},
												dshec_el(
													'div',
													{ style: { fontSize: '12px', fontWeight: 600, marginBottom: '4px' } },
													'已导入的文件'
												),
												dshec_el(
													'div',
													{ style: { fontSize: '11px', color: dshec_COLOR.dim, lineHeight: 1.7 } },
													'这个题库的题是在「按文件管理」上线之前导入的，没有记录来源文件。'
												),
												(bankSources && bankSources.untracked) || 0
													? dshec_el(
															'div',
															{ style: { fontSize: '11px', color: dshec_COLOR.warn, marginTop: '4px', lineHeight: 1.7 } },
															'共 ' + (bankSources && bankSources.untracked) || 0 + ' 题为旧数据，无法按文件删除。'
																+ '如需按文件管理，新建一个题库重新导入该文件即可。'
														)
													: null
											)
			);
		}
		function dshec_tabBank_part2_part1_part1(P) {
			const {
				busy, profile, banks, bankId, setBankId, selectBank, creatingBank, setCreatingBank, newBankName, setNewBankName,
				confirmDeleteBank, setConfirmDeleteBank, bankQuery, setBankQuery, bankHits, bankSources, pendingDeleteSource,
				setPendingDeleteSource, misses, fillMiss, setFillMiss, fillAnswer, setFillAnswer,
				dragOver,
				importMoreOpen, setImportMoreOpen, dshec_InlineInput, confirmCreateBank,
				confirmDeleteBankNow, toggleBankInProfile, doBankSearch, refreshBankAll, doRemoveSource, clearSearch,
				loadMisses, doFillMiss, doClearMisses, dshec_bindDropZone, doImportFromFile, doBankImport, dshec_importPreview,
				selectedBank,
			} = P;
			return (
													bankSources.sources.map(function (s, i) {
														return dshec_el(
															'div',
															{
																key: i,
																style: {
																	fontSize: '12px',
																	lineHeight: 1.6,
																	padding: '6px 0',
																	borderBottom: '1px solid ' + dshec_COLOR.line,
																	display: 'flex',
																	alignItems: 'center',
																	gap: '8px',
																},
															},
															dshec_el(
																'span',
																{ style: { flex: 1, minWidth: 0 } },
																String(s.name || '(未命名)')
															),
															dshec_el(
																'span',
																{ style: { color: dshec_COLOR.dim, fontSize: '11px' } },
																(s.itemCount || 0) + ' 题'
															),
															dshec_el(
																'span',
																{ style: { color: dshec_COLOR.dim, fontSize: '11px' } },
																// 旧数据没有导入时间（那时还没这个机制），
																// 显示「较早」而不是空白 —— 空白会让人以为渲染坏了
																s.at ? String(s.at).replace('T', ' ').slice(0, 10) : '较早导入'
															),
															pendingDeleteSource === s.hash
																? dshec_el(
																	'span',
																	{ style: { display: 'flex', gap: '6px' } },
																	dshec_Btn({
																		label: '确认删除',
																		kind: 'danger',
																		busy: busy === 'rm-source',
																		onClick: function () {
																			void doRemoveSource(s.hash);
																		},
																	}),
																	dshec_Btn({
																		label: '取消',
																		onClick: function () {
																			setPendingDeleteSource(null);
																		},
																	})
																)
																: dshec_Btn({
																	label: '删除',
																	onClick: function () {
																		setPendingDeleteSource(s.hash);
																	},
																})
															);
													})
												
			);
		}
		function dshec_tabBank_part2_part1_part2(P) {
			const {
				busy, profile, banks, bankId, setBankId, selectBank, creatingBank, setCreatingBank, newBankName, setNewBankName,
				confirmDeleteBank, setConfirmDeleteBank, bankQuery, setBankQuery, bankHits, bankSources, pendingDeleteSource,
				setPendingDeleteSource, misses, fillMiss, setFillMiss, fillAnswer, setFillAnswer,
				dragOver,
				importMoreOpen, setImportMoreOpen, dshec_InlineInput, confirmCreateBank,
				confirmDeleteBankNow, toggleBankInProfile, doBankSearch, refreshBankAll, doRemoveSource, clearSearch,
				loadMisses, doFillMiss, doClearMisses, dshec_bindDropZone, doImportFromFile, doBankImport, dshec_importPreview,
				selectedBank,
			} = P;
			return (
												dshec_el(
													'div',
													{ style: { maxHeight: '180px', overflowY: 'auto' } },
													bankSources.sources.map(function (s, i) {
														return dshec_el(
															'div',
															{
																key: i,
																style: {
																	fontSize: '12px',
																	lineHeight: 1.6,
																	padding: '6px 0',
																	borderBottom: '1px solid ' + dshec_COLOR.line,
																	display: 'flex',
																	alignItems: 'center',
																	gap: '8px',
																},
															},
															dshec_el(
																'span',
																{ style: { flex: 1, minWidth: 0 } },
																String(s.name || '(未命名)')
															),
															dshec_el(
																'span',
																{ style: { color: dshec_COLOR.dim, fontSize: '11px' } },
																(s.itemCount || 0) + ' 题'
															),
															dshec_el(
																'span',
																{ style: { color: dshec_COLOR.dim, fontSize: '11px' } },
																// 旧数据没有导入时间（那时还没这个机制），
																// 显示「较早」而不是空白 —— 空白会让人以为渲染坏了
																s.at ? String(s.at).replace('T', ' ').slice(0, 10) : '较早导入'
															),
															pendingDeleteSource === s.hash
																? dshec_el(
																	'span',
																	{ style: { display: 'flex', gap: '6px' } },
																	dshec_Btn({
																		label: '确认删除',
																		kind: 'danger',
																		busy: busy === 'rm-source',
																		onClick: function () {
																			void doRemoveSource(s.hash);
																		},
																	}),
																	dshec_Btn({
																		label: '取消',
																		onClick: function () {
																			setPendingDeleteSource(null);
																		},
																	})
																)
																: dshec_Btn({
																	label: '删除',
																	onClick: function () {
																		setPendingDeleteSource(s.hash);
																	},
																})
															);
													})
												)
			);
		}
		function dshec_tabBank_part2_part1_part3(P) {
			const {
				busy, profile, banks, bankId, setBankId, selectBank, creatingBank, setCreatingBank, newBankName, setNewBankName,
				confirmDeleteBank, setConfirmDeleteBank, bankQuery, setBankQuery, bankHits, bankSources, pendingDeleteSource,
				setPendingDeleteSource, misses, fillMiss, setFillMiss, fillAnswer, setFillAnswer,
				dragOver,
				importMoreOpen, setImportMoreOpen, dshec_InlineInput, confirmCreateBank,
				confirmDeleteBankNow, toggleBankInProfile, doBankSearch, refreshBankAll, doRemoveSource, clearSearch,
				loadMisses, doFillMiss, doClearMisses, dshec_bindDropZone, doImportFromFile, doBankImport, dshec_importPreview,
				selectedBank,
			} = P;
			return (
												(bankSources && bankSources.untracked) || 0
													? dshec_el(
															'div',
															{ style: { fontSize: '11px', color: dshec_COLOR.warn, marginTop: '6px' } },
															'另有 ' + ((bankSources && bankSources.untracked) || 0) + ' 题没有记录来源文件，无法归到某个文件下'
														)
													: null
											
			);
		}


		function dshec_tabBank_part2_part2(P) {
			const {
				busy, profile, banks, bankId, setBankId, selectBank, creatingBank, setCreatingBank, newBankName, setNewBankName,
				confirmDeleteBank, setConfirmDeleteBank, bankQuery, setBankQuery, bankHits, bankSources, pendingDeleteSource,
				setPendingDeleteSource, misses, fillMiss, setFillMiss, fillAnswer, setFillAnswer,
				dragOver,
				importMoreOpen, setImportMoreOpen, dshec_InlineInput, confirmCreateBank,
				confirmDeleteBankNow, toggleBankInProfile, doBankSearch, refreshBankAll, doRemoveSource, clearSearch,
				loadMisses, doFillMiss, doClearMisses, dshec_bindDropZone, doImportFromFile, doBankImport, dshec_importPreview,
				selectedBank,
			} = P;
			return (
										dshec_el(
											dshec_Row,
											null,
											dshec_el(dshec_Tag, { color: dshec_COLOR.accent }, (selectedBank.count || 0) + ' 题'),
											dshec_el(dshec_Tag, { color: dshec_COLOR.dim }, selectedBank.category || '未分类'),
											selectedBank.stats
												? dshec_el(
														dshec_Tag,
														{ color: dshec_COLOR.dim },
														'命中 ' +
															(selectedBank.stats.hits || 0) +
															'（高置信 ' +
															(selectedBank.stats.highConfidence || 0) +
															'）'
												  )
												: null
										)
			);
		}
		function dshec_tabBank_part2_part3(P) {
			const {
				busy, profile, banks, bankId, setBankId, selectBank, creatingBank, setCreatingBank, newBankName, setNewBankName,
				confirmDeleteBank, setConfirmDeleteBank, bankQuery, setBankQuery, bankHits, bankSources, pendingDeleteSource,
				setPendingDeleteSource, misses, fillMiss, setFillMiss, fillAnswer, setFillAnswer,
				dragOver,
				importMoreOpen, setImportMoreOpen, dshec_InlineInput, confirmCreateBank,
				confirmDeleteBankNow, toggleBankInProfile, doBankSearch, refreshBankAll, doRemoveSource, clearSearch,
				loadMisses, doFillMiss, doClearMisses, dshec_bindDropZone, doImportFromFile, doBankImport, dshec_importPreview,
				selectedBank,
			} = P;
			return (
										profile
											? dshec_el(
													dshec_Row,
													null,
													dshec_el(
														'button',
														{
															type: 'button',
															onClick: function () {
																toggleBankInProfile(selectedBank.id);
															},
															style: {
																padding: '6px 14px',
																borderRadius: '7px',
																border:
																	'1px solid ' +
																	((profile.answer && profile.answer.bankIds) || []).indexOf(selectedBank.id) >= 0
																		? dshec_COLOR.ok
																		: dshec_COLOR.line,
																background:
																	((profile.answer && profile.answer.bankIds) || []).indexOf(selectedBank.id) >= 0
																		? dshec_COLOR.ok
																		: 'transparent',
																color:
																	((profile.answer && profile.answer.bankIds) || []).indexOf(selectedBank.id) >= 0
																		? '#fff'
																		: dshec_COLOR.fg,
																cursor: 'pointer',
																fontSize: '12px',
															},
														},
														((profile.answer && profile.answer.bankIds) || []).indexOf(selectedBank.id) >= 0
															? '已启用（点击停用）'
															: '用这个题库答题'
													)
											  )
											: dshec_el(dshec_Dim, null, '先在「① 识别区域」页选一个配置，才能把题库挂上去')
			);
		}
		function dshec_tabBank_part2_part4(P) {
			const {
				busy, profile, banks, bankId, setBankId, selectBank, creatingBank, setCreatingBank, newBankName, setNewBankName,
				confirmDeleteBank, setConfirmDeleteBank, bankQuery, setBankQuery, bankHits, bankSources, pendingDeleteSource,
				setPendingDeleteSource, misses, fillMiss, setFillMiss, fillAnswer, setFillAnswer,
				dragOver,
				importMoreOpen, setImportMoreOpen, dshec_InlineInput, confirmCreateBank,
				confirmDeleteBankNow, toggleBankInProfile, doBankSearch, refreshBankAll, doRemoveSource, clearSearch,
				loadMisses, doFillMiss, doClearMisses, dshec_bindDropZone, doImportFromFile, doBankImport, dshec_importPreview,
				selectedBank,
			} = P;
			return (										bankSources
											? dshec_el(
												'div',
												{
													style: {
														marginTop: '10px',
														padding: '10px',
														borderRadius: '8px',
														border: '1px solid ' + dshec_COLOR.line,
													},
												},
												dshec_el(
													'div',
													{ style: { fontSize: '12px', fontWeight: 600, marginBottom: '6px' } },
													'已导入的文件（' + bankSources.sources.length + ' 个，共 ' + (bankSources.total || 0) + ' 题）'
												),												dshec_tabBank_part2_part4_part2(P),												dshec_tabBank_part2_part4_part3(P))
											: dshec_el(
												'div',
												{
													style: {
														marginTop: '10px',
														padding: '10px',
														borderRadius: '8px',
														border: '1px dashed ' + dshec_COLOR.line,
													},
												},
												dshec_el(
													'div',
													{ style: { fontSize: '12px', fontWeight: 600, marginBottom: '4px' } },
													'已导入的文件'
												),
												dshec_el(
													'div',
													{ style: { fontSize: '11px', color: dshec_COLOR.dim, lineHeight: 1.7 } },
													'这个题库的题是在「按文件管理」上线之前导入的，没有记录来源文件。'
												),
												(bankSources && bankSources.untracked) || 0
													? dshec_el(
															'div',
															{ style: { fontSize: '11px', color: dshec_COLOR.warn, marginTop: '4px', lineHeight: 1.7 } },
															'共 ' + (bankSources && bankSources.untracked) || 0 + ' 题为旧数据，无法按文件删除。'
																+ '如需按文件管理，新建一个题库重新导入该文件即可。'
														)
													: null
											)
			);
		}
		function dshec_tabBank_part2_part4_part1(P) {
			const {
				busy, profile, banks, bankId, setBankId, selectBank, creatingBank, setCreatingBank, newBankName, setNewBankName,
				confirmDeleteBank, setConfirmDeleteBank, bankQuery, setBankQuery, bankHits, bankSources, pendingDeleteSource,
				setPendingDeleteSource, misses, fillMiss, setFillMiss, fillAnswer, setFillAnswer,
				dragOver,
				importMoreOpen, setImportMoreOpen, dshec_InlineInput, confirmCreateBank,
				confirmDeleteBankNow, toggleBankInProfile, doBankSearch, refreshBankAll, doRemoveSource, clearSearch,
				loadMisses, doFillMiss, doClearMisses, dshec_bindDropZone, doImportFromFile, doBankImport, dshec_importPreview,
				selectedBank,
			} = P;
			return (
													bankSources.sources.map(function (s, i) {
														return dshec_el(
															'div',
															{
																key: i,
																style: {
																	fontSize: '12px',
																	lineHeight: 1.6,
																	padding: '6px 0',
																	borderBottom: '1px solid ' + dshec_COLOR.line,
																	display: 'flex',
																	alignItems: 'center',
																	gap: '8px',
																},
															},
															dshec_el(
																'span',
																{ style: { flex: 1, minWidth: 0 } },
																String(s.name || '(未命名)')
															),
															dshec_el(
																'span',
																{ style: { color: dshec_COLOR.dim, fontSize: '11px' } },
																(s.itemCount || 0) + ' 题'
															),
															dshec_el(
																'span',
																{ style: { color: dshec_COLOR.dim, fontSize: '11px' } },
																// 旧数据没有导入时间（那时还没这个机制），
																// 显示「较早」而不是空白 —— 空白会让人以为渲染坏了
																s.at ? String(s.at).replace('T', ' ').slice(0, 10) : '较早导入'
															),
															pendingDeleteSource === s.hash
																? dshec_el(
																	'span',
																	{ style: { display: 'flex', gap: '6px' } },
																	dshec_Btn({
																		label: '确认删除',
																		kind: 'danger',
																		busy: busy === 'rm-source',
																		onClick: function () {
																			void doRemoveSource(s.hash);
																		},
																	}),
																	dshec_Btn({
																		label: '取消',
																		onClick: function () {
																			setPendingDeleteSource(null);
																		},
																	})
																)
																: dshec_Btn({
																	label: '删除',
																	onClick: function () {
																		setPendingDeleteSource(s.hash);
																	},
																})
															);
													})
												
			);
		}
		function dshec_tabBank_part2_part4_part2(P) {
			const {
				busy, profile, banks, bankId, setBankId, selectBank, creatingBank, setCreatingBank, newBankName, setNewBankName,
				confirmDeleteBank, setConfirmDeleteBank, bankQuery, setBankQuery, bankHits, bankSources, pendingDeleteSource,
				setPendingDeleteSource, misses, fillMiss, setFillMiss, fillAnswer, setFillAnswer,
				dragOver,
				importMoreOpen, setImportMoreOpen, dshec_InlineInput, confirmCreateBank,
				confirmDeleteBankNow, toggleBankInProfile, doBankSearch, refreshBankAll, doRemoveSource, clearSearch,
				loadMisses, doFillMiss, doClearMisses, dshec_bindDropZone, doImportFromFile, doBankImport, dshec_importPreview,
				selectedBank,
			} = P;
			return (
												dshec_el(
													'div',
													{ style: { maxHeight: '180px', overflowY: 'auto' } },
													bankSources.sources.map(function (s, i) {
														return dshec_el(
															'div',
															{
																key: i,
																style: {
																	fontSize: '12px',
																	lineHeight: 1.6,
																	padding: '6px 0',
																	borderBottom: '1px solid ' + dshec_COLOR.line,
																	display: 'flex',
																	alignItems: 'center',
																	gap: '8px',
																},
															},
															dshec_el(
																'span',
																{ style: { flex: 1, minWidth: 0 } },
																String(s.name || '(未命名)')
															),
															dshec_el(
																'span',
																{ style: { color: dshec_COLOR.dim, fontSize: '11px' } },
																(s.itemCount || 0) + ' 题'
															),
															dshec_el(
																'span',
																{ style: { color: dshec_COLOR.dim, fontSize: '11px' } },
																// 旧数据没有导入时间（那时还没这个机制），
																// 显示「较早」而不是空白 —— 空白会让人以为渲染坏了
																s.at ? String(s.at).replace('T', ' ').slice(0, 10) : '较早导入'
															),
															pendingDeleteSource === s.hash
																? dshec_el(
																	'span',
																	{ style: { display: 'flex', gap: '6px' } },
																	dshec_Btn({
																		label: '确认删除',
																		kind: 'danger',
																		busy: busy === 'rm-source',
																		onClick: function () {
																			void doRemoveSource(s.hash);
																		},
																	}),
																	dshec_Btn({
																		label: '取消',
																		onClick: function () {
																			setPendingDeleteSource(null);
																		},
																	})
																)
																: dshec_Btn({
																	label: '删除',
																	onClick: function () {
																		setPendingDeleteSource(s.hash);
																	},
																})
															);
													})
												)
			);
		}
		function dshec_tabBank_part2_part4_part3(P) {
			const {
				busy, profile, banks, bankId, setBankId, selectBank, creatingBank, setCreatingBank, newBankName, setNewBankName,
				confirmDeleteBank, setConfirmDeleteBank, bankQuery, setBankQuery, bankHits, bankSources, pendingDeleteSource,
				setPendingDeleteSource, misses, fillMiss, setFillMiss, fillAnswer, setFillAnswer,
				dragOver,
				importMoreOpen, setImportMoreOpen, dshec_InlineInput, confirmCreateBank,
				confirmDeleteBankNow, toggleBankInProfile, doBankSearch, refreshBankAll, doRemoveSource, clearSearch,
				loadMisses, doFillMiss, doClearMisses, dshec_bindDropZone, doImportFromFile, doBankImport, dshec_importPreview,
				selectedBank,
			} = P;
			return (
												(bankSources && bankSources.untracked) || 0
													? dshec_el(
															'div',
															{ style: { fontSize: '11px', color: dshec_COLOR.warn, marginTop: '6px' } },
															'另有 ' + ((bankSources && bankSources.untracked) || 0) + ' 题没有记录来源文件，无法归到某个文件下'
														)
													: null
											
			);
		}


		function dshec_tabBank_part2_part5(P) {
			const {
				busy, profile, banks, bankId, setBankId, selectBank, creatingBank, setCreatingBank, newBankName, setNewBankName,
				confirmDeleteBank, setConfirmDeleteBank, bankQuery, setBankQuery, bankHits, bankSources, pendingDeleteSource,
				setPendingDeleteSource, misses, fillMiss, setFillMiss, fillAnswer, setFillAnswer,
				dragOver,
				importMoreOpen, setImportMoreOpen, dshec_InlineInput, confirmCreateBank,
				confirmDeleteBankNow, toggleBankInProfile, doBankSearch, refreshBankAll, doRemoveSource, clearSearch,
				loadMisses, doFillMiss, doClearMisses, dshec_bindDropZone, doImportFromFile, doBankImport, dshec_importPreview,
				selectedBank,
			} = P;
			return (
										dshec_el(
											dshec_Row,
											null,
											dshec_el(dshec_Input, {
												value: bankQuery,
												onChange: setBankQuery,
												placeholder: '搜题干关键词…',
											}),
											dshec_Btn({ label: '搜索', busy: busy === 'bank-search', onClick: doBankSearch }),
											// 清除：同时清空输入框与已列出的结果。
											// 为什么会需要：搜完想看别的题时，旧结果留在下面会误导 ——
											// 用户以为那是"没搜到"或"这就是全部"。
											// 只在里面有东西时才显示，避免占着一个无用的按钮位。
											(bankQuery || (bankHits || []).length)
												? dshec_Btn({ label: '清除', onClick: clearSearch })
												: null,
										)
			);
		}
		function dshec_tabBank_part2_part6(P) {
			const {
				busy, profile, banks, bankId, setBankId, selectBank, creatingBank, setCreatingBank, newBankName, setNewBankName,
				confirmDeleteBank, setConfirmDeleteBank, bankQuery, setBankQuery, bankHits, bankSources, pendingDeleteSource,
				setPendingDeleteSource, misses, fillMiss, setFillMiss, fillAnswer, setFillAnswer,
				dragOver,
				importMoreOpen, setImportMoreOpen, dshec_InlineInput, confirmCreateBank,
				confirmDeleteBankNow, toggleBankInProfile, doBankSearch, refreshBankAll, doRemoveSource, clearSearch,
				loadMisses, doFillMiss, doClearMisses, dshec_bindDropZone, doImportFromFile, doBankImport, dshec_importPreview,
				selectedBank,
			} = P;
			return (
										(bankHits || []).length
											? dshec_el(
													'div',
													{
														// 结果多时限定高度并滚动。
														// 不设上限的话，搜一次 30 条会把下面的「导入」「未命中补题」
														// 全推到屏幕外，用户得滚很久才找得到。
														style: { maxHeight: '320px', overflowY: 'auto', marginTop: '8px' },
													},
													bankHits.map(function (h, i) {
														return dshec_el(
															'div',
															{
																key: i,
																style: {
																	fontSize: '12px',
																	lineHeight: 1.6,
																	padding: '6px 0',
																	borderBottom: '1px solid ' + dshec_COLOR.line,
																},
															},
															dshec_el(
																'span',
																{ style: { color: dshec_COLOR.accent, marginRight: '6px' } },
																String(h.answer || '?')
															),
															String(h.stem || h.q || '').slice(0, 90)
														);
													})
											  )
											: null
								  
			);
		}



		/** 按题型给答案输入框的 placeholder。 */
		function dshec_answerHint(miss) {
			const qt = String((miss && miss.qtype) || '');
			const opts = (miss && Array.isArray(miss.opts)) ? miss.opts : [];
			const letters = opts.map(function (o) { return String(o.letter || '').trim(); }).filter(Boolean);
			if (/多选/.test(qt)) {
				return '多选：填 ' + (letters.length >= 2 ? letters.slice(0, 2).join('') + '（或 A,B）' : 'AB / A,B');
			}
			if (/判断/.test(qt)) return '判断：填 对 / 错（或 T / F）';
			if (/填空/.test(qt)) return '填空：直接填答案文本';
			if (/单选/.test(qt)) {
				return '单选：填一个字母' + (letters.length ? '（' + letters.join('/') + '）' : '，如 A');
			}
			return '答案：A / ABC / T / 3.14 / 北京';
		}

		/** 题型判不出来时的通用说明；判出来就说明分隔符可省略。 */
		function dshec_answerHintDetail(miss) {
			const qt = String((miss && miss.qtype) || '');
			if (/多选/.test(qt)) return '多个字母可连写（AB）或用逗号分隔（A,B）';
			if (/判断/.test(qt)) return '对/错、T/F 都认';
			if (/单选/.test(qt)) return '只填一个字母即可';
			return '答案类型会自动识别（字母/判断/数字/文本）';
		}

		function dshec_tabBank_part3(P) {
			const {
				busy, profile, banks, bankId, setBankId, selectBank, creatingBank, setCreatingBank, newBankName, setNewBankName,
				confirmDeleteBank, setConfirmDeleteBank, bankQuery, setBankQuery, bankHits, bankSources, pendingDeleteSource,
				setPendingDeleteSource, misses, fillMiss, setFillMiss, fillAnswer, setFillAnswer,
				dragOver,
				importMoreOpen, setImportMoreOpen, dshec_InlineInput, confirmCreateBank,
				confirmDeleteBankNow, toggleBankInProfile, doBankSearch, refreshBankAll, doRemoveSource, clearSearch,
				loadMisses, doFillMiss, doClearMisses, dshec_bindDropZone, doImportFromFile, doBankImport, dshec_importPreview,
				selectedBank,
			} = P;
			return (
								fillMiss
									? dshec_el(
											'div',
											{
												style: {
													marginTop: '8px',
													padding: '10px',
													borderRadius: '8px',
													border: '1px solid ' + dshec_COLOR.accent,
												},
											},
											dshec_el(
												dshec_Dim,
												null,
												'补：' + String(fillMiss.stem || '').slice(0, 60)
											),
											fillMiss.opts && fillMiss.opts.length
												? dshec_el(
														'div',
														{ style: { fontSize: '11px', color: dshec_COLOR.dim, marginTop: '4px' } },
														fillMiss.opts.map(function (o, i) {
															return dshec_el('div', { key: i }, o.letter + '. ' + o.text);
														})
													  )
												: null,
											// 按题型给填写提示：选项已经在上面显示了，这里只解决「该填成什么样」。
											// 多选/判断的写法差异很大，纯「A / ABC / T」一锅端会让人不敢填。
											dshec_el(dshec_Input, {
												value: fillAnswer,
												onChange: setFillAnswer,
												placeholder: dshec_answerHint(fillMiss),
											}),
											dshec_el(
												dshec_Dim,
												{ style: { fontSize: '11px', marginTop: '3px' } },
												dshec_answerHintDetail(fillMiss)
											),
											dshec_el(
												dshec_Row,
												{ style: { marginTop: '8px' } },
												dshec_Btn({ label: '补进当前题库', kind: 'primary', busy: busy === 'fill-miss', onClick: doFillMiss }),
												dshec_Btn({
													label: '取消',
													onClick: function () {
														setFillMiss(null);
														setFillAnswer('');
													},
												}),
												dshec_el(dshec_Dim, null, '答案类型会自动识别（字母/判断/数字/文本）')
											)
										  )
									: null
			);
		}
		function dshec_tabBank_part4(P) {
			const {
				busy, profile, banks, bankId, setBankId, selectBank, creatingBank, setCreatingBank, newBankName, setNewBankName,
				confirmDeleteBank, setConfirmDeleteBank, bankQuery, setBankQuery, bankHits, bankSources, pendingDeleteSource,
				setPendingDeleteSource, misses, fillMiss, setFillMiss, fillAnswer, setFillAnswer,
				dragOver,
				importMoreOpen, setImportMoreOpen, dshec_InlineInput, confirmCreateBank,
				confirmDeleteBankNow, toggleBankInProfile, doBankSearch, refreshBankAll, doRemoveSource, clearSearch,
				loadMisses, doFillMiss, doClearMisses, dshec_bindDropZone, doImportFromFile, doBankImport, dshec_importPreview,
				selectedBank,
			} = P;
			return (
								misses && (misses.groups || []).length
									? dshec_el(
											'div',
											{ style: { marginTop: '8px', maxHeight: '300px', overflowY: 'auto' } },
											(misses.groups || []).map(function (g, i) {
												// 每条 miss 要能看清「补什么」：题干 + 选项 + 题型 + 出现次数 + 未命中原因。
												// 只给题干时用户无从判断该选哪个答案，补题就失去意义。
												const opts = Array.isArray(g.opts) ? g.opts : [];
												// 两种「不该补」的原因要分开说：
												//   ownerMismatch —— 这条缺口属于别的库（bankIds 有值但不含当前库）
												//   seenOnly      —— 该题当前库已经有了（后端把它从待补列表滤掉了，
												//                    若仍返回则带 seenBankIds 标记）
												const ownerIds = Array.isArray(g.bankIds) ? g.bankIds : [];
												const seenIds = Array.isArray(g.seenBankIds) ? g.seenBankIds : [];
												const ownerMismatch = ownerIds.length > 0 && bankId
													? !ownerIds.includes(bankId)
													: false;
												const seenOnly = !ownerMismatch && bankId
													? seenIds.includes(bankId) && !ownerIds.includes(bankId)
													: false;
												return dshec_el(
													'div',
													{
														key: i,
														style: {
															fontSize: '12px',
															lineHeight: 1.6,
															padding: '7px 0',
															borderBottom: '1px solid ' + dshec_COLOR.line,
														},
													},
													dshec_el(
														'div',
														{ style: { display: 'flex', alignItems: 'center', gap: '8px' } },
														dshec_el(
															'span',
															{
																style: {
																	color: dshec_COLOR.warn,
																	fontWeight: 600,
																	minWidth: '42px',
																},
															},
															'×' + g.count
														),
														dshec_el(
															'span',
															{ style: { flex: 1, minWidth: 0 } },
															String(g.stem || '').slice(0, 90)
														),
														g.qtype ? dshec_el(dshec_Tag, { color: dshec_COLOR.dim }, g.qtype) : null,
														dshec_Btn({
															label: '补这条',
															disabled: !bankId || ownerMismatch || seenOnly,
															onClick: function () {
																setFillMiss(g);
																setFillAnswer('');
															},
														})
													),
													// 选项：补题时最需要看到的就是它们
													opts.length
														? dshec_el(
																'div',
																{ style: { marginTop: '3px', paddingLeft: '50px', color: dshec_COLOR.fg } },
																opts.map(function (o, oi) {
																	return dshec_el(
																		'div',
																		{ key: oi, style: { color: dshec_COLOR.dim } },
																		String(o.letter || '') + '. ' + String(o.text || '')
																	);
																})
														  )
														: null,
													// 为什么没匹配上：区分「题库没这题」与「有题但没匹配」
													g.reason
														? dshec_el(
																'div',
																{ style: { paddingLeft: '50px', fontSize: '11px', color: dshec_COLOR.dim } },
																'未命中原因：' + g.reason
														  )
														: null,
													ownerMismatch
														? dshec_el(
																'div',
																{ style: { paddingLeft: '50px', fontSize: '11px', color: dshec_COLOR.warn } },
																'这条不属于当前题库，切换到 ' + ownerIds.join(' / ') + ' 再补'
														  )
														: null,
													seenOnly
														? dshec_el(
																'div',
																{ style: { paddingLeft: '50px', fontSize: '11px', color: dshec_COLOR.ok } },
																'该题题库已有，无需补'
														  )
														: null
												);
											})
										  )
									: misses
									? dshec_el(
											'div',
											null,
											dshec_el(
												dshec_Dim,
												null,
												'还没有未命中记录。跑一场考试后，这里会列出所有题库都没匹配上的题。'
											)
										  )
									: null
							
			);
		}
				function dshec_tabBank_part5(P) {
			const {
				busy, profile, banks, bankId, setBankId, selectBank, creatingBank, setCreatingBank, newBankName, setNewBankName,
				confirmDeleteBank, setConfirmDeleteBank, bankQuery, setBankQuery, bankHits, bankSources, pendingDeleteSource,
				setPendingDeleteSource, misses, fillMiss, setFillMiss, fillAnswer, setFillAnswer,
				importSession, dragOver,
				importMoreOpen, setImportMoreOpen, importDroppedFile, dshec_InlineInput, confirmCreateBank,
				confirmDeleteBankNow, toggleBankInProfile, doBankSearch, refreshBankAll, doRemoveSource, clearSearch,
				loadMisses, doFillMiss, doClearMisses, dshec_bindDropZone, doImportFromFile, doBankImport, dshec_importPreview,
				selectedBank,
			} = P;
			// importSession.bytes 就是「已收到」的唯一依据（不再有第二个 importBytes 对其镜像）
			const pendingFile = importSession && importSession.kind === 'file' && importSession.bytes
				? importSession
				: null;
			return (
								dshec_el(
									'div',
									{
										// 关键：拖入不能只用 React 的 onDragOver/onDrop。
										//
										// 为什么：React 的 stopPropagation 只阻止 **React 树内** 的冒泡；
										// DSH 宿主把自己的 dragover/drop 监听器挂在 document / window 上，
										// React 拦不住 → 用户往面板拖文件时，DSH 自己的「拖入提示蒙版」
										// 会同时弹出盖住整个界面，而那个蒙版不归插件管、用户关不掉。
										//
										// 解法：用 ref 拿真实 DOM，在 **capture 阶段** 注册原生监听器。
										// capture 比宿主挂在冒泡阶段的监听更早执行，一旦命中本元素就
										// preventDefault + stopPropagation + stopImmediatePropagation，
										// 事件到此为止，宿主的蒙版逻辑收不到。
										ref: function (node) {
											dshec_bindDropZone(node);
										},
										style: {
											border: '2px dashed ' + (dragOver ? dshec_COLOR.accent : dshec_COLOR.line),
											borderRadius: '10px',
											padding: '18px',
											textAlign: 'center',
											background: dragOver ? 'rgba(79,140,255,0.06)' : 'transparent',
											transition: 'border-color .15s, background .15s',
										},
									},
									dshec_el(
										'div',
										{ style: { fontSize: '13px', color: dragOver ? dshec_COLOR.accent : dshec_COLOR.fg } },
										dragOver ? '松开即可导入' : '把题库文件拖到这里'
									),

									// 「已收到哪个文件」必须显式显示。
									// 为什么：
									//   上一版选完文件、下面预览也切出来了，但点「确认入库」却说没有文件，
									//   用户完全无从判断到底收没收到。把文件名和大小写在框里，状态就是可见的。
									pendingFile
										? dshec_el(
												'div',
												{
													style: {
														fontSize: '12px',
														color: dshec_COLOR.ok,
														marginTop: '8px',
													},
												},
												'已收到：' + pendingFile.name + '（' + Math.round((pendingFile.bytes.bytes.length * 3) / 4 / 1024) + 'KB，可点「确认入库」）'
											  )
										: null,
									// 暂存文件已被路径 / 粘贴输入作废：仍要留一行说明，
									// 否则「已收到：」凭空消失，看起来像文件还在只是没显示。
									!pendingFile && importDroppedFile
										? dshec_el(
												'div',
												{ style: { fontSize: '12px', color: dshec_COLOR.warn, marginTop: '8px' } },
												'已作废：《' + importDroppedFile + '》（改用了路径 / 粘贴输入）'
											  )
										: null,
									// 暂存字节的失效条件写在这里：用户改完路径/文本再点「确认入库」时，
									// 生效的是新输入而不是这份文件，必须在输入前就说清楚。
									pendingFile
										? dshec_el(
												'div',
												{ style: { fontSize: '11px', color: dshec_COLOR.dim, marginTop: '4px' } },
												'在下方「直接填路径 / 粘贴文本」里一输入，这个文件就会被丢弃。'
											  )
										: null,
									dshec_el(
										'div',
										{ style: { fontSize: '11px', color: dshec_COLOR.dim, marginTop: '6px' } },
										'或 '
									),
									dshec_el(
										'input',
										{
											type: 'file',
											accept: DOC_ACCEPT,
											onChange: function (e) {
												var f = e.target.files && e.target.files[0];
												if (f) void doImportFromFile(f);
												// 清空 value：否则选同一个文件第二次不触发 onChange
												e.target.value = '';
											},
											style: {
												marginTop: '6px',
												fontSize: '11px',
												color: dshec_COLOR.dim,
											},
										},
									)
								)
			);
		}
		function dshec_tabBank_part6(P) {
			const {
				busy, profile, banks, bankId, setBankId, selectBank, creatingBank, setCreatingBank, newBankName, setNewBankName,
				confirmDeleteBank, setConfirmDeleteBank, bankQuery, setBankQuery, bankHits, bankSources, pendingDeleteSource,
				setPendingDeleteSource, misses, fillMiss, setFillMiss, fillAnswer, setFillAnswer,
				importSession, dragOver,
				importMoreOpen, setImportMoreOpen, importDroppedFile, dshec_InlineInput, confirmCreateBank,
				confirmDeleteBankNow, toggleBankInProfile, doBankSearch, refreshBankAll, doRemoveSource, clearSearch,
				loadMisses, doFillMiss, doClearMisses, dshec_bindDropZone, doImportFromFile, doBankImport, dshec_importPreview,
				changeImportPath, changeImportText, setImportMode,
				selectedBank,
			} = P;
			// 会话的 kind 就是当前输入源（不再有第二种真相）
			const importKind = (importSession && importSession.kind) || 'paste';
			const importPanelMode = dshec_importPanelMode(importSession);
			return (
								importMoreOpen
									? dshec_el(
											'div',
											{ style: { marginTop: '10px' } },
											// 输入源已切走：暂存字节在 onChange 里就作废了，这里必须说出来，
											// 否则用户以为「确认入库」用的还是刚拖进来的那个文件。
											importDroppedFile
												? dshec_el(
														'div',
														{
															style: {
																fontSize: '11px',
																color: dshec_COLOR.warn,
																marginBottom: '6px',
															},
														},
														'已切换到' + (importKind === 'path' ? '路径' : '粘贴文本') + '输入：之前选择的《' + importDroppedFile + '》已作废，不再参与入库。改完内容重新「试切分」即可。'
													  )
												: null,
											dshec_el(dshec_TextArea, {
														value: (importSession && importSession.text) || '',
														onChange: changeImportText,
														rows: 8,
														placeholder: '1. 题干内容\nA. 选项甲\nB. 选项乙\n答案：A',
													})
											)
										: null
			);
		}
		/** 题库内容：分页浏览全部题，可单题删除（原地二次确认，删后可撤销）。独立组件，自带状态。 */
		function dshec_BankItems(props) {
			const PAGE = 20;
			const [open, setOpen] = react.useState(false);
			const [page, setPage] = react.useState(null);
			const [offset, setOffset] = react.useState(0);
			const [confirmIdx, setConfirmIdx] = react.useState(-1);
			async function load(off) {
				if (!props.bankId) return;
				const r = await dshec_call('banks.items', { id: props.bankId, offset: off, limit: PAGE });
				if (r.ok) { setPage(r.value); setOffset(off); setConfirmIdx(-1); } else if (props.say) props.say('bad', r.error.message);
			}
			async function del(it) {
				const bid = props.bankId;
				const r = await dshec_call('banks.removeItem', { id: bid, index: it.index, stem: it.stem });
				if (!r.ok) { if (props.say) props.say('bad', r.error.message); await load(offset); return; }
				const v = r.value || {};
				if (props.say) props.say('ok', '已删除 1 题', { label: '撤销', run: async function () { const u = await dshec_call('banks.restoreItem', { id: bid, index: v.index, item: v.item }); if (u.ok) props.say('ok', '已恢复刚删除的题'); else props.say('bad', u.error.message); await load(offset); if (props.onChange) props.onChange(); } });
				await load(offset);
				if (props.onChange) props.onChange();
			}
			const total = page ? page.total : 0;
			return dshec_el('details', { open: open, style: { marginTop: '12px' } },
				dshec_el('summary', { onClick: function (e) { if (e && e.preventDefault) e.preventDefault(); const n = !open; setOpen(n); if (n) void load(0); }, style: { cursor: 'pointer', fontSize: '13px', color: dshec_COLOR.dim } }, '题库内容' + (page ? '（共 ' + total + ' 题）' : '')),
				open && page ? dshec_el('div', { style: { marginTop: '8px' } },
					page.items.length === 0 ? dshec_el(dshec_Dim, null, '题库里还没有题') : null,
					page.items.map(function (it) {
						return dshec_el('div', { key: it.index, style: { display: 'flex', gap: '8px', alignItems: 'flex-start', padding: '6px 0', borderBottom: '1px solid ' + dshec_COLOR.line, fontSize: '12.5px' } },
							dshec_el('span', { style: { color: dshec_COLOR.dim, minWidth: '32px' } }, String(it.index + 1)),
							dshec_el('div', { style: { flex: '1 1 auto' } }, it.stem, dshec_el('span', { style: { color: dshec_COLOR.ok, marginLeft: '8px' } }, '答案：' + String(it.answer))),
							confirmIdx === it.index
								? dshec_el('span', null, dshec_Btn({ label: '确认删除', kind: 'danger', onClick: function () { void del(it); } }), dshec_Btn({ label: '取消', onClick: function () { setConfirmIdx(-1); } }))
								: dshec_Btn({ label: '删除', onClick: function () { setConfirmIdx(it.index); } })
						);
					}),
					total > PAGE ? dshec_el(dshec_Row, null,
						dshec_Btn({ label: '上一页', disabled: offset === 0, onClick: function () { void load(Math.max(0, offset - PAGE)); } }),
						dshec_el(dshec_Dim, null, (offset + 1) + '–' + Math.min(total, offset + PAGE) + ' / ' + total),
						dshec_Btn({ label: '下一页', disabled: offset + PAGE >= total, onClick: function () { void load(offset + PAGE); } })
					) : null
				) : null
			);
		}

		/** 陪练页：只读题、判分、逐级提示、记错题；从不点击或作答考试页面。题库独立（tutor.*）。独立组件，自带状态。 */
		// ---- 练习界面的展示逻辑（与 lib/core/tutor-view.js 等价；前端是单文件注入，不能 import）----
		// 改这里必须同步改 tutor-view.js，test/tutor-view.test.mjs 会拿同样的输入对两份实现做一致性检查。
		var dshec_TUTOR_ORIGINS = {
			web: { label: '网页', batch: false },
			desktop: { label: '桌面窗口', batch: false },
			file: { label: '文件', batch: true },
			image: { label: '图片', batch: true },
			paste: { label: '粘贴的文字', batch: true },
			bank: { label: '练习题库', batch: false },
			mistake: { label: '错题本', batch: true },
		};
		function dshec_tutorIsBatch(origin) {
			return !!(dshec_TUTOR_ORIGINS[origin] && dshec_TUTOR_ORIGINS[origin].batch === true);
		}
		function dshec_tutorDescribeSource(cur, queue) {
			if (!cur) return { label: '', detail: '', progress: '' };
			const o = dshec_TUTOR_ORIGINS[cur.origin] || dshec_TUTOR_ORIGINS.bank;
			const progress = queue && queue.list && queue.list.length > 1 ? '第 ' + (queue.cursor + 1) + ' / ' + queue.list.length + ' 题' : '';
			return { label: o.label, detail: cur.fileName ? String(cur.fileName) : '', progress: progress };
		}
		function dshec_tutorNextAction(cur, queue) {
			const out = { prev: !!(queue && queue.cursor > 0), next: null, tail: null };
			if (queue && queue.cursor < queue.list.length - 1) {
				out.next = { label: '下一题（' + (queue.cursor + 2) + ' / ' + queue.list.length + '）', to: queue.cursor + 1 };
				return out;
			}
			if (!cur) return out;
			if (cur.bankId && !cur.matchedRead) out.tail = { kind: 'draw', label: '下一题' };
			else if (dshec_tutorIsBatch(cur.origin)) out.tail = { kind: 'done', text: (queue ? '这批题已做完。' : '这道题做完了。') + '要继续请去「读题来源」换一份题。' };
			else out.tail = { kind: 'read', label: '读下一题' };
			return out;
		}
		function dshec_tutorEmptyHint(hasBank) {
			return hasBank
				? '还没有题。去「读题来源」读取页面 / 窗口 / 文件 / 图片里的题，或直接从练习题库抽一道。'
				: '还没有题。去「读题来源」读取页面 / 窗口 / 文件 / 图片里的题；想用标准答案判分，先在「练习题库」建库并导入。';
		}

		function dshec_Tutor(props) {
			const say = props.say || function () {};
			const [banks, setBanks] = react.useState([]);
			const [bankId, setBankId] = react.useState('');
			const [cur, setCur] = react.useState(null);
			const [ans, setAns] = react.useState('');
			const [result, setResult] = react.useState(null);
			const [level, setLevel] = react.useState(0);
			const [hints, setHints] = react.useState([]);
			const [paste, setPaste] = react.useState('');
			const [importText, setImportText] = react.useState('');
			const [importFile, setImportFile] = react.useState(null);
			const [importPreview, setImportPreview] = react.useState(null);
			const [newName, setNewName] = react.useState('');
			const [mistakes, setMistakes] = react.useState(null);
			const [busy, setBusy] = react.useState('');
			// 停止练习后显示的本轮小结（服务端 stop/status.last.summary）
			const [summary, setSummary] = react.useState(null);
			// 练习题库当前页的题目列表与两段式删除确认
			const [bankItems, setBankItems] = react.useState(null);
			const [bankConfirm, setBankConfirm] = react.useState(false);
			const [itemConfirm, setItemConfirm] = react.useState(-1);
			// 挂载自愈只查一次，避免每次重渲染都重复请求 status
			const [autoHealDone, setAutoHealDone] = react.useState(false);
			// 练习悬浮窗：会话状态机在服务端（lib/plugin/tutor-run.js），这里只是一个本地标志，
			// 决定按钮显示「开始练习」还是「停止」；真正的"是否在练习中"由服务端判定
			// （重复开始会收到 ALREADY_RUNNING，这个标志只是减少误触，不是权威状态）。
			const [overlayActive, setOverlayActive] = react.useState(false);
			// 练习中，作答/翻页/提示都发生在悬浮窗里（面板这时多半不可见，DSH 已最小化）；
			// 面板自己的 cur/ans/result/hints 完全不知道那边发生了什么，停在"刚点开始练习"
			// 那一刻不会再变——用户切回面板一看就像是"重置"了，还得重新走一遍读题流程。
			// overlaySync 是从服务端轮询回来的真实会话快照，练习中面板改成只读镜像这一份数据，
			// 不再用自己的 cur/ans/result/hints，这样面板永远显示服务端当下真正在问哪一题。
			const [overlaySync, setOverlaySync] = react.useState(null);
			// 框选答题区域后的草稿（确认前不保存）与一次读到的多题队列
			const [draft, setDraft] = react.useState(null);
			const [queue, setQueue] = react.useState(null);
			// 练习模型设置：图片读题模型 / 讲题判分模型（空 = 自动取第一个可用模型）
			const [tset, setTset] = react.useState(null);
			// 已保存的读题来源：只用来判断有没有桌面来源（决定要不要显示「读当前窗口」）。读的是来源库文件，不碰引擎
			const [savedSources, setSavedSources] = react.useState([]);
			async function loadSavedSources() {
				const r = await dshec_call('tutor.sources.list', {});
				if (r.ok) setSavedSources(function (old) { const next = (r.value && r.value.sources) || []; return JSON.stringify(old) === JSON.stringify(next) ? old : next; });
			}
			const hasDesktopSource = savedSources.some(function (s) { return s.kind === 'desktop'; });
			/**
			 * 开始练习要聚焦的目标窗口标题：只有桌面来源才需要（网页由用户自己切浏览器）。
			 * 优先取已保存的桌面来源记录的窗口标题，没有再用当前考试配置的窗口标题；取不到返回空串（不传）。
			 */
			function computeFocusTitle(origin) {
				if (origin !== 'desktop') return '';
				const desk = (savedSources || []).find(function (s) { return s && s.kind === 'desktop'; });
				if (desk) {
					const d = desk.desktop || {};
					const t = d.fullTitle || d.windowTitle || desk.windowTitle || desk.title || desk.name || '';
					if (t) return String(t);
				}
				return String(props.profileWindowTitle || '');
			}
			/** 只在取得到标题时才写 focusTitle 字段；取不到不传，避免服务端收到空串去调聚焦。 */
			function attachFocusTitle(payload, origin) {
				const t = computeFocusTitle(origin);
				if (t) payload.focusTitle = t;
				return payload;
			}
			// 桌面窗口列表：null = 还没刷新过；点「选择窗口」时才向引擎要，避免没用桌面功能也去拉起引擎
			const [winList, setWinList] = react.useState(null);
			async function refreshWindows() {
				setBusy('windows');
				const r = await dshec_call('tutor.sources.windows', {});
				setBusy('');
				if (!r.ok) { setWinList(null); return say('warn', r.error.message); }
				setWinList((r.value && r.value.windows) || []);
			}
			async function chooseWindow(title) {
				setBusy('addWindow');
				const r = await dshec_call('tutor.sources.addWindow', { title: title });
				setBusy('');
				if (!r.ok) return say('warn', r.error.message);
				setWinList(null);
				setDraft(r.value);
			}
			// 模型设置是一次性配置，默认收起，点右上角按钮才展开
			const [settingsOpen, setSettingsOpen] = react.useState(false);
			// 切页签：由顶层通过 onNavigate 传入（读到题后跳去「做题」、做题页的「换来源」都靠它）
			function go(tabId) { if (typeof props.onNavigate === 'function') props.onNavigate(tabId); }
			// 内容没变就不更新状态：避免每次重渲染都因为拿到新对象而再触发一轮渲染
			async function loadSettings() {
				const r = await dshec_call('tutor.settings.get', {});
				if (r.ok) setTset(function (old) { return JSON.stringify(old) === JSON.stringify(r.value) ? old : r.value; });
			}
			react.useEffect(function () { void loadSettings(); }, []);
			async function saveTarget(kind, target) {
				const patch = {}; patch[kind] = target;
				const r = await dshec_call('tutor.settings.set', patch);
				if (!r.ok) return say('bad', r.error.message);
				setTset(function (old) { return Object.assign({}, old, { settings: r.value.settings }); });
				say('ok', target.model ? '已选择模型：' + target.provider + ' / ' + target.model : '已改为自动选择模型');
			}
			function modelPicker(kind, label, hint) {
				const cur0 = (tset && tset.settings && tset.settings[kind]) || { provider: '', model: '' };
				const providers = (tset && tset.models && tset.models.providers) || [];
				const prov = providers.filter(function (p) { return p.id === cur0.provider; })[0];
				const selStyle = { fontSize: '12.5px', padding: '4px 6px', minWidth: '150px', borderRadius: '6px', border: '1px solid ' + dshec_COLOR.line, background: 'transparent', color: 'inherit' };
				return dshec_el('div', { key: kind, style: { margin: '8px 0' } },
					dshec_el('div', { style: { fontSize: '13px', marginBottom: '4px' } }, label),
					dshec_el(dshec_Row, null,
						dshec_el('select', { value: cur0.provider, style: selStyle, onChange: function (e) { void saveTarget(kind, { provider: e.target.value, model: '' }); } },
							dshec_el('option', { value: '' }, '自动'),
							providers.map(function (p) { return dshec_el('option', { key: p.id, value: p.id }, p.name || p.id); })
						),
						dshec_el('select', { value: cur0.model, disabled: !cur0.provider, style: selStyle, onChange: function (e) { void saveTarget(kind, { provider: cur0.provider, model: e.target.value }); } },
							dshec_el('option', { value: '' }, cur0.provider ? '请选择模型' : '先选 provider'),
							((prov && prov.models) || []).map(function (m) { return dshec_el('option', { key: m.id, value: m.id }, m.name || m.id); })
						)
					),
					dshec_el(dshec_Dim, null, hint + (cur0.provider && !cur0.model ? '（还没选模型，选好前仍按自动处理）' : ''))
				);
			}
			async function loadBanks() { const r = await dshec_call('tutor.banks.list', {}); if (r.ok) setBanks((r.value && r.value.banks) || []); }
			react.useEffect(function () { void loadBanks(); }, []);
			/** 拉当前练习题库的一页题目；bankId 为空时清空列表。 */
			async function loadBankItems(bid, offset) {
				if (!bid) { setBankItems(null); return; }
				const r = await dshec_call('tutor.banks.items', { bankId: bid, offset: offset || 0, limit: 20 });
				if (!r.ok) { setBankItems(null); return; }
				const v = r.value || {};
				setBankItems({ bankId: bid, total: Number(v.total) || 0, offset: Number(v.offset) || 0, limit: Number(v.limit) || 20, items: Array.isArray(v.items) ? v.items : [] });
			}
			// 选中题库变化时自动加载第一页题目（新建/删除题库也会改 bankId）
			react.useEffect(function () {
				// 状态值没变就不 set：避免每次渲染都触发布局重算
				if (!bankId) { if (bankItems) setBankItems(null); return undefined; }
				if (bankItems && bankItems.bankId === bankId) return undefined;
				void loadBankItems(bankId, 0);
				return undefined;
			}, [bankId]);
			/**
			 * 挂载自愈：面板重新挂载时询问服务端是否仍在练习中——
			 * 是则直接进入只读镜像；否则若留有上一场 last 快照且本地还没有题，回填该快照。
			 * 只跑一次（autoHealDone），避免 effect 每次渲染重复请求 status。
			 */
			react.useEffect(function () {
				if (autoHealDone) return;
				setAutoHealDone(true);
				void dshec_call('tutor.overlay.status', {}).then(function (r) {
					if (!r || !r.ok || !r.value) return;
					if (r.value.active) {
						setOverlayActive(true);
						setOverlaySync(r.value);
						return;
					}
					if (r.value.last && !cur) hydrateFromOverlay(r.value.last, true);
				}).catch(function () { /* 自愈失败不影响面板正常使用 */ });
			}, []);
			function start(next) { setSummary(null); setCur(next); setAns(''); setResult(null); setLevel(0); setHints([]); }
			// 先选题库才能抽题；没选时直接带用户去「练习题库」页，而不是只弹一句提示
			function needBank() { say('warn', '先在「③ 练习题库」页选一个题库'); go('tutor-bank'); }
			async function createBank() {
				const r = await dshec_call('tutor.banks.create', { name: newName });
				if (!r.ok) return say('bad', r.error.message);
				setNewName(''); setBankId(r.value.id); setBankConfirm(false); setItemConfirm(-1); setBankItems(null);
				say('ok', '已新建陪练题库'); await loadBanks();
			}
			function selectBankId(id) {
				setBankId(id); setBankConfirm(false); setItemConfirm(-1); setBankItems(null);
			}
			/** 删除当前练习题库：需先点一次展开确认，再点「再点一次确认删除」才真正调用。 */
			async function deleteBankNow() {
				const bid = bankId;
				if (!bid) return;
				setBusy('bankDelete');
				const r = await dshec_call('tutor.banks.delete', { id: bid });
				setBusy('');
				setBankConfirm(false);
				if (!r.ok) return say('bad', r.error.message);
				setBankId(''); setItemConfirm(-1); setBankItems(null);
				say('ok', '已删除题库');
				await loadBanks();
			}
			/** 删除练习题库中的一题；成功后给撤销入口（按 index+item 原样放回）。 */
			async function removeBankItem(it) {
				const bid = bankId;
				if (!bid || !it) return;
				const off = bankItems ? bankItems.offset : 0;
				setBusy('bankItemDel');
				const r = await dshec_call('tutor.banks.removeItem', { bankId: bid, index: it.index, stem: it.stem });
				setBusy('');
				setItemConfirm(-1);
				if (!r.ok) {
					if (r.error && r.error.code === 'STALE') {
						say('warn', r.error.message);
						await loadBankItems(bid, off);
						await loadBanks();
						return;
					}
					return say('bad', r.error.message);
				}
				const v = r.value || {};
				say('ok', '已删除 1 题', {
					label: '撤销',
					run: async function () {
						const u = await dshec_call('tutor.banks.restoreItem', { bankId: bid, index: v.index, item: v.item });
						if (u.ok) say('ok', '已恢复刚删除的题'); else say('bad', u.error.message);
						await loadBankItems(bid, off);
						await loadBanks();
					},
				});
				await loadBankItems(bid, off);
				await loadBanks();
			}
			async function doImport(commit) {
				if (!bankId) return needBank();
				if (!importText.trim() && !importFile) return say('warn', '请选择文件或粘贴题目文本');
				const payload = { bankId: bankId, dryRun: !commit };
				if (importFile) { payload.fileBytes = importFile.bytes; payload.fileName = importFile.name; } else payload.text = importText;
				setBusy('import');
				const r = await dshec_call('tutor.import', payload);
				setBusy('');
				if (!r.ok) return say('bad', r.error.message);
				if (!commit) { setImportPreview(r.value); return; }
				setImportText(''); setImportFile(null); setImportPreview(null);
				say('ok', '已导入 ' + (r.value.added || 0) + ' 题'); await loadBanks();
			}
			function pickImportFile(e) {
				const f = e && e.target && e.target.files && e.target.files[0];
				if (!f) return;
				const rdr = new window.FileReader();
				rdr.onload = function () { const url = String(rdr.result || ''); setImportFile({ name: f.name, bytes: url.slice(url.indexOf(',') + 1) }); setImportPreview(null); };
				rdr.readAsDataURL(f);
			}
			async function draw() {
				if (!bankId) return needBank();
				setBusy('draw');
				const r = await dshec_call('tutor.draw', { bankId: bankId });
				setBusy('');
				if (!r.ok) return say('bad', r.error.message);
				start({ bankId: bankId, index: r.value.question.index, question: r.value.question, origin: 'bank' });
				setQueue(null);
				go('tutor');
			}
			// 选文件、拖入、粘贴共用这一个入口：按类型分流，不认识的明确提示，不静默忽略
			function readDroppedFile(f) {
				if (!f) return;
				const name = String(f.name || '');
				const isImage = /^image\//.test(String(f.type || '')) || /\.(png|jpe?g|webp)$/i.test(name);
				const isDoc = /\.(docx|pdf|txt|md)$/i.test(name);
				if (!isImage && !isDoc) return say('warn', '不支持这个文件类型：' + (name || '未命名') + '。支持 docx / pdf / txt / md 和 png / jpg / webp 图片');
				const rdr = new window.FileReader();
				rdr.onload = function () {
					const url = String(rdr.result || '');
					const b64 = url.slice(url.indexOf(',') + 1);
					void readScreen(isImage ? { imageBytes: b64, fileName: name || 'image.png', mediaType: f.type || 'image/png' } : { fileBytes: b64, fileName: name });
				};
				rdr.readAsDataURL(f);
			}
			function pickReadFile(e) {
				const f = e && e.target && e.target.files && e.target.files[0];
				if (!f) return;
				readDroppedFile(f);
				e.target.value = '';
			}
			async function readScreen(extra) {
				setBusy('read');
				const r = await dshec_call('tutor.read', Object.assign({ profileId: props.profileId || '', channel: props.channel === 'web' ? 'web' : 'desktop' }, extra || {}));
				setBusy('');
				if (!r.ok) return say('warn', r.error.message);
				const list = Array.isArray(r.value.questions) && r.value.questions.length ? r.value.questions : null;
				setQueue(list && list.length > 1 ? { list: list, cursor: 0 } : null);
				const m = r.value.matched;
				// origin 记下这题从哪读来：file / image 是一次读完的整批，web / desktop 才能「读下一题」
				const origin = r.value.channel || 'desktop';
				const fileName = r.value.fileName || '';
				start(m ? { bankId: m.bankId, index: m.index, question: r.value.question, matchedRead: true, origin: origin, fileName: fileName } : { question: r.value.question, origin: origin, fileName: fileName });
				// 读到题就跳去「做题」页：读题来源页只负责拿题，不在那里作答
				go('tutor');
				if (list && list.length > 1) say('ok', '在答题区域里读到 ' + list.length + ' 题，从第 1 题开始');
				// 读题成功的 toast 带「开始练习」直达：用局部读到的结果构造 payload，不依赖后来重渲染的 state
				const src = dshec_tutorDescribeSource({ origin: origin, fileName: fileName }, list && list.length > 1 ? { list: list, cursor: 0 } : null);
				const directPayload = attachFocusTitle({
					question: r.value.question,
					bankId: m ? m.bankId : null,
					index: m && Number.isInteger(m.index) ? m.index : null,
					matched: m ? { bankId: m.bankId, index: m.index } : null,
					origin: origin,
					fileName: fileName,
					matchedRead: !!m,
					source: src.label + (src.detail ? ' · ' + src.detail : ''),
					queue: list && list.length > 1 ? list : null,
					cursor: 0,
				}, origin);
				say('ok', m ? '已读到题目，练习题库里有这道题，将按标准答案判分' : '已读到题目，练习题库里没有这道题，将由模型判断（仅供参考）', { label: '开始练习', run: function () { void startOverlayPayload(directPayload); } });
				if (r.value.stale === 'partial') say('warn', '部分题目的题型或选项数和保存的模板不一致，页面可能局部改版；如果读错了，请重新「框选答题区域」');
				else if (r.value.stale === 'old') say('warn', '这个答题区域模板已超过 90 天没有重新确认，如果读题不准，请重新「框选答题区域」');
			}
			function gotoQueued(i) {
				if (!queue || i < 0 || i >= queue.list.length) return;
				const it = queue.list[i];
				setQueue({ list: queue.list, cursor: i });
				const m = it.matched;
				const origin = cur && cur.origin;
				const fileName = cur && cur.fileName;
				start(m ? { bankId: m.bankId, index: m.index, question: it.question, matchedRead: true, origin: origin, fileName: fileName } : { question: it.question, origin: origin, fileName: fileName });
			}
			async function pickSource(api) {
				const desktop = api === 'tutor.sources.pickDesktop';
				setBusy(desktop ? 'pickDesktop' : 'pick');
				const r = await dshec_call(desktop ? 'tutor.sources.pickDesktop' : 'tutor.sources.pick', {});
				setBusy('');
				if (!r.ok) return say('warn', r.error.message);
				setDraft(r.value);
			}
			function pickReadImage(e) {
				const f = e && e.target && e.target.files && e.target.files[0];
				if (!f) return;
				readImageFile(f);
				e.target.value = '';
			}
			function readImageFile(f) { readDroppedFile(f); }
			// 拖入区：回调要拿最新的 readDroppedFile（监听器只绑一次，闭包会过期），所以经 ref 现取
			const dropRef = react.useRef(null);
			dropRef.current = readDroppedFile;
			const [dragOver, setDragOver] = react.useState(false);
			function bindDrop(node) {
				if (!node || node.__dshecReadDropBound) return;
				node.__dshecReadDropBound = true;
				// 三重拦截 + 捕获阶段：宿主把拖入蒙版挂在 document / window，React 的事件拦不住
				const swallow = function (e) { e.preventDefault(); e.stopPropagation(); if (e.stopImmediatePropagation) e.stopImmediatePropagation(); };
				const over = function (e) { swallow(e); try { if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; } catch (_e) { /* ignore */ } setDragOver(true); };
				node.addEventListener('dragover', over, true);
				node.addEventListener('dragenter', over, true);
				node.addEventListener('dragleave', function (e) { swallow(e); if (!node.contains(e.relatedTarget)) setDragOver(false); }, true);
				node.addEventListener('drop', function (e) {
					swallow(e);
					setDragOver(false);
					const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
					if (f && dropRef.current) dropRef.current(f);
				}, true);
			}
			function onPasteImage(e) {
				const items = (e.clipboardData && e.clipboardData.items) || [];
				for (let i = 0; i < items.length; i++) {
					if (items[i].kind === 'file' && /^image\//.test(items[i].type)) { const f = items[i].getAsFile(); if (f) { e.preventDefault(); readImageFile(f); return; } }
				}
			}
			async function autoSource() {
				setBusy('auto');
				const r = await dshec_call('tutor.sources.auto', {});
				setBusy('');
				if (!r.ok) return say('warn', r.error.message);
				setDraft(r.value);
			}
			async function openBrowser() {
				setBusy('browser');
				const r = await dshec_call('browser.probe', { action: 'ensure' });
				setBusy('');
				if (!r.ok) return say('bad', r.error.message);
				if (r.value && r.value.browserReady === false) return say('warn', r.value.reason || '答题浏览器没有就绪');
				say('ok', '答题浏览器已打开：在这个窗口里打开题目页，再点「框选答题区域」');
			}
			async function confirmSource() {
				if (!draft) return;
				const r = await dshec_call('tutor.sources.confirm', { draftId: draft.draftId });
				if (!r.ok) return say('bad', r.error.message);
				setDraft(null);
				void loadSavedSources();
				say('ok', '已记住这个答题区域，之后打开同一站点会自动按它读题');
				await readScreen();
			}
			function usePaste() {
				const lines = paste.split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);
				const options = [];
				const stemLines = [];
				lines.forEach(function (l) { const m = /^([A-H])[.、．:：\s]\s*(.+)$/.exec(l); if (m) options.push({ letter: m[1], text: m[2] }); else stemLines.push(l); });
				if (!stemLines.length) return say('warn', '请先粘贴题目');
				start({ question: { qtype: options.length ? '选择题' : '填空题', stem: stemLines.join(' '), options: options }, origin: 'paste' });
				setQueue(null);
				go('tutor');
				setPaste('');
			}
			function base() { return cur && cur.bankId ? { bankId: cur.bankId, index: cur.index } : { question: cur && cur.question }; }
			async function submit() {
				if (!ans.trim()) return say('warn', '先写下你的答案');
				setBusy('grade');
				const r = await dshec_call('tutor.grade', Object.assign(base(), { answer: ans.trim() }));
				setBusy('');
				if (!r.ok) return say('bad', r.error.message);
				setResult(r.value);
				if (r.value && r.value.matched && cur && !cur.bankId) setCur(Object.assign({}, cur, { bankId: r.value.matched.bankId, index: r.value.matched.index }));
			}
			async function hint(lv) {
				setBusy('hint');
				const r = await dshec_call('tutor.hint', Object.assign(base(), { level: lv, studentAnswer: ans.trim() }));
				setBusy('');
				if (!r.ok) return say('bad', r.error.message);
				setLevel(lv); setHints(hints.concat([{ level: lv, text: r.value.text }]));
			}
			async function loadMistakes() { const r = await dshec_call('tutor.mistakes.list', {}); if (r.ok) setMistakes(r.value.items || []); }
			/**
			 * 把停止时服务端留下的会话快照（{view, meta} 或旧形态直接是视图/状态）回填到面板本地状态：
			 * 恢复停止那一刻的题目、队列进度、作答、判分与提示，而不是停留在点「开始练习」时的旧快照。
			 * 快照里没有可用题干时直接返回，避免空快照覆盖面板已有的题。
			 */
			function hydrateFromOverlay(last, bringSummary) {
				if (!last || typeof last !== 'object') return;
				const view = last.view && typeof last.view === 'object' ? last.view : null;
				const raw = last.meta && typeof last.meta === 'object' ? last.meta : last;
				let question = raw.question || (view && view.question) || null;
				if ((!question || !question.stem) && raw.stem) {
					question = { qtype: raw.qtype || '', stem: String(raw.stem), options: Array.isArray(raw.options) ? raw.options : [] };
				}
				if ((!question || !question.stem) && view && view.stem) {
					question = { qtype: view.qtype || '', stem: String(view.stem), options: Array.isArray(view.options) ? view.options : [] };
				}
				if (!question || !question.stem) return;
				setCur({
					bankId: raw.bankId || null,
					index: Number.isInteger(raw.index) ? raw.index : null,
					question: question,
					matchedRead: !!raw.matchedRead,
					origin: raw.origin || '',
					fileName: raw.fileName || '',
				});
				setQueue(Array.isArray(raw.queue) && raw.queue.length ? { list: raw.queue, cursor: Number.isInteger(raw.cursor) ? raw.cursor : 0 } : null);
				setAns(String(raw.selected != null ? raw.selected : (view && view.selected) || ''));
				// 判分以视图归一后的 graded 为准（带 note/label/judgedBy）；meta.graded 是会话原始形态（只有 source），仅作补充
				const vg = view && view.graded && typeof view.graded === 'object' ? view.graded : null;
				const g = raw.graded && typeof raw.graded === 'object' ? raw.graded : null;
				setResult(vg || g ? {
					correct: !!(vg && vg.correct != null ? vg.correct : g && g.correct),
					correctAnswer: (vg && vg.correctAnswer) || (g && g.correctAnswer) || '',
					judgedBy: (vg && vg.judgedBy) || (g && (g.judgedBy || g.source)) || '',
					label: (vg && vg.label) || '',
					note: (vg && vg.note) || (g && g.note) || '',
				} : null);
				const rawLevel = Number.isInteger(raw.hintLevel) ? raw.hintLevel : (view && Number.isInteger(view.hintLevel) ? view.hintLevel : 0);
				setLevel(Math.min(4, Math.max(0, rawLevel)));
				const viewHints = view && Array.isArray(view.hints) ? view.hints : [];
				const viewLabel = {};
				viewHints.forEach(function (h) { const lv = Number(h && h.level); if (Number.isInteger(lv) && h && h.label) viewLabel[lv] = String(h.label); });
				const srcHints = Array.isArray(raw.hints) && raw.hints.length ? raw.hints : viewHints;
				const byLevel = new Map();
				srcHints.forEach(function (h) {
					if (!h || !h.text) return;
					const lv = Number(h.level);
					// 只接受 1~4 的整数级别；越界/非整数项丢弃，避免把第 4 级解析错贴到 1~3 级标签上
					if (!Number.isInteger(lv) || lv < 1 || lv > 4) return;
					byLevel.set(lv, { level: lv, text: String(h.text), label: String(h.label || viewLabel[lv] || '') });
				});
				const explanation = String((view && view.explanation) || raw.explanation || '');
				if (explanation && !byLevel.has(4)) byLevel.set(4, { level: 4, text: explanation, label: LV[4] });
				setHints([...byLevel.values()].sort(function (a, b) { return a.level - b.level; }));
				// 挂载自愈带出的上一场快照也把小节一并显示；显式停止路径由 stopPractice/轮询另行取出
				if (bringSummary && last.summary && typeof last.summary === 'object') setSummary(last.summary);
			}
			/**
			 * 开始练习：最小化 DSH，弹出悬浮窗，用户切去外部网页/软件自己作答（P7 第③步）。
			 * 悬浮窗的交互（选项、提示、下一题）由服务端 tutor-run.js 接住，不经过这个
			 * 组件——用户点「开始练习」后这里可能完全不再渲染（DSH 被最小化）。
			 */
			async function startPractice() {
				if (!q) return;
				const src = dshec_tutorDescribeSource(cur, queue);
				await startOverlayPayload(attachFocusTitle({
					question: cur.question,
					bankId: cur.bankId || null,
					index: Number.isInteger(cur.index) ? cur.index : null,
					matched: cur.matchedRead ? { bankId: cur.bankId, index: cur.index } : null,
					origin: cur.origin || '',
					fileName: cur.fileName || '',
					matchedRead: !!cur.matchedRead,
					source: src.label + (src.detail ? ' · ' + src.detail : ''),
					queue: queue && queue.list ? queue.list : null,
					cursor: queue ? queue.cursor : 0,
				}, cur.origin || ''));
			}
			/**
			 * 统一的「开始练习悬浮窗」调用：面板的「开始练习」按钮与读题成功 toast 的直达按钮共用。
			 * payload 形状与 startTutorOverlay 的 body 一致。
			 */
			async function startOverlayPayload(payload) {
				setBusy('overlayStart');
				const r = await dshec_call('tutor.overlay.start', payload);
				setBusy('');
				if (!r.ok) return say('bad', r.error.message);
				setSummary(null);
				setOverlayActive(true);
				// 立刻拉一次权威状态做首帧镜像，不必等下一轮轮询（最多 1.5 秒）才有画面。
				const st = await dshec_call('tutor.overlay.status', {});
				if (st.ok && st.value.active) setOverlaySync(st.value);
				say('ok', '已开始练习 —— DSH 已最小化，悬浮窗会陪你一起做题，切到你要答题的网页或软件继续');
			}
			async function stopPractice() {
				setBusy('overlayStop');
				const r = await dshec_call('tutor.overlay.stop', {});
				setBusy('');
				setOverlayActive(false);
				setOverlaySync(null);
				if (!r.ok) return say('bad', r.error.message);
				if (r.value && r.value.last) hydrateFromOverlay(r.value.last);
				if (r.value && r.value.last && r.value.last.summary && typeof r.value.last.summary === 'object') setSummary(r.value.last.summary);
				say('ok', '已停止练习');
			}
			/**
			 * 轮询练习状态：① 用户可能从悬浮窗本身点「停止并返回」而不是回到面板点「停止练习」，
			 * 面板收不到任何推送，只能靠轮询纠正按钮状态；② 把服务端的完整会话快照同步进
			 * overlaySync，面板才能镜像显示服务端当下真正在问哪一题、选没选、判没判对。
			 * 只在本地标记为"正在练习"时才轮询，不在练习就没有必要每隔一段时间打一次 RPC。
			 */
			react.useEffect(function () {
				if (!overlayActive) return undefined;
				const timer = window.setInterval(function () {
					void dshec_call('tutor.overlay.status', {}).then(function (r) {
						if (!r.ok) return;
						if (r.value.active) setOverlaySync(r.value);
						else {
							if (r.value && r.value.last) hydrateFromOverlay(r.value.last);
							if (r.value && r.value.last && r.value.last.summary && typeof r.value.last.summary === 'object') setSummary(r.value.last.summary);
							setOverlayActive(false); setOverlaySync(null);
						}
					});
				}, 1500);
				return function () { window.clearInterval(timer); };
			}, [overlayActive]);
			const LV = ['', '① 思路方向', '② 关键线索', '③ 分步讲解', '④ 完整解析'];
			const q = cur && cur.question;
			const sec = props.section || 'tutor';
			react.useEffect(function () { if (sec === 'tutor-mistakes') void loadMistakes(); }, [sec]);
			react.useEffect(function () { if (sec === 'tutor-source') void loadSavedSources(); }, [sec]);
			// ---- 按页签拆开的渲染：每个页签只管一件事，按名字取，不再用下标 ----
			// 新增内容前先想清楚放哪个页签、哪张卡片；不要往同一页里堆。
			const card = function (title, desc, body) {
				return dshec_el(dshec_Box, null, dshec_el(dshec_Title, null, title), desc ? dshec_el(dshec_Dim, null, desc) : null, body);
			};
			const linkBtn = function (label, onClick) {
				return dshec_el('button', { type: 'button', onClick: onClick, style: { background: 'transparent', border: 'none', color: dshec_COLOR.accent, cursor: 'pointer', fontSize: '12.5px', padding: 0 } }, label);
			};
			const summaryStyle = { cursor: 'pointer', fontSize: '13px', color: dshec_COLOR.dim };

			// 模型设置：一次性配置，收进右上角按钮，不占页面
			function renderSettings() {
				if (!settingsOpen) return null;
				return card('模型设置', '一次性配置，选好就不用再动。',
					tset && tset.models && tset.models.available === false
						? dshec_el(dshec_Dim, null, '宿主没有提供可用的模型服务：请先在 DSH 里配置模型。没有模型时，图片读题、模型讲题和模型判分都不可用。')
						: dshec_el('div', null,
							modelPicker('vision', '图片读题模型', '用于「从图片读题」和桌面 OCR 读不出时的截图读题；必须选支持图片输入的模型。'),
							modelPicker('tutor', '讲题 / 判分模型', '用于分级提示，以及题库里没有这道题时的判分；文字模型即可。')
						)
				);
			}
			function settingsBar() {
				return dshec_el('div', { style: { display: 'flex', justifyContent: 'flex-end', marginBottom: '6px' } },
					linkBtn(settingsOpen ? '收起模型设置' : '⚙ 模型设置', function () { setSettingsOpen(!settingsOpen); })
				);
			}

			// ① 做题：当前来源 → 题目 → 作答 / 提示 → 下一步
			/**
			 * 练习中的只读镜像：数据完全来自服务端轮询回来的 overlaySync，不读 cur/ans/result/hints
			 * ——那几个 state 是"开始练习"那一刻的快照，练习过程中只会在悬浮窗里变化，
			 * 面板如果还读它们就是在显示一张旧照片。镜像不提供输入框/提交按钮：
			 * 作答只在悬浮窗里进行，面板这边双份输入入口只会导致两边数据不一致。
			 */
			function renderPracticeMirror() {
				if (!overlaySync) {
					return dshec_el(dshec_Box, null,
						dshec_el(dshec_Row, null, dshec_el(dshec_Title, null, '练习中'), dshec_Btn({ label: '停止练习', kind: 'danger', busy: busy === 'overlayStop', onClick: function () { void stopPractice(); } })),
						dshec_el(dshec_Dim, null, '正在连接悬浮窗…')
					);
				}
				const sq = overlaySync.question || { qtype: overlaySync.qtype || '', stem: overlaySync.stem || '', options: Array.isArray(overlaySync.options) ? overlaySync.options : [] };
				const prog = overlaySync.prog;
				const progText = Array.isArray(prog) && prog[0] ? ('第 ' + prog[0] + (prog[1] ? '/' + prog[1] : '') + ' 题') : '';
				const graded = overlaySync.graded;
				const selected = overlaySync.selected || '';
				const selectedText = String(selected).toUpperCase();
				// graded.note 由视图按判分来源生成（model 判分带免责说明）；已自带宽括号时不再套一层
				const gradedNote = graded && graded.note ? (/^[（(].*[）)]$/.test(String(graded.note)) ? String(graded.note) : '（' + graded.note + '）') : '';
				// bank 判分在判分结果后加「题库标准答案」徽标；model 判分已由 note 说明来源，不再追加 label 免得语义重复
				const gradedBadge = graded && graded.label && graded.judgedBy !== 'model' && !/模型判断/.test(String(graded.label)) ? ' · ' + String(graded.label) : '';
				// 优先用视图归一化后的 choices（判断题给「对/错」两项，多选给字母项）；缺失时退回 question.options
				const choices = Array.isArray(overlaySync.choices) && overlaySync.choices.length
					? overlaySync.choices
					: ((sq && Array.isArray(sq.options) && sq.options.length ? sq.options : []).map(function (o, i) {
						const letter = (o && o.letter) || String.fromCharCode(65 + i);
						return { value: letter, label: letter, text: o && typeof o === 'object' ? String(o.text || '') : String(o || '') };
					}));
				const hasAnswer = graded && graded.correctAnswer;
				const answerText = hasAnswer ? String(graded.correctAnswer) : '';
				// 提示逐条渲染视图给出的累积数组（每项自带 label）；hints 不是数组或为空时回退旧的单条 hintText 形态
				const hintItems = Array.isArray(overlaySync.hints) ? overlaySync.hints.filter(function (h) { return h && h.text; }) : [];
				const hintBlocks = hintItems.length
					? hintItems.map(function (h, i) {
						return dshec_el('div', { key: 'hint-' + i, style: { fontSize: '12.5px', marginTop: '6px', padding: '6px 8px', borderRadius: '8px', border: '1px solid ' + dshec_COLOR.line, whiteSpace: 'pre-wrap' } },
							(h.label || LV[h.level] || '') + '：' + h.text);
					})
					: (overlaySync.hintText ? [dshec_el('div', { key: 'hint', style: { fontSize: '12.5px', marginTop: '6px', padding: '6px 8px', borderRadius: '8px', border: '1px solid ' + dshec_COLOR.line, whiteSpace: 'pre-wrap' } },
						(LV[overlaySync.hintLevel] || '') + '：' + overlaySync.hintText)] : []);
				return dshec_el('div', null,
					dshec_el('div', { style: { fontSize: '12.5px', color: dshec_COLOR.dim, margin: '0 0 8px' } },
						'题目来源：' + (overlaySync.source || '') + (progText ? ' · ' + progText : '')),
					dshec_el(dshec_Box, null,
						dshec_el(dshec_Row, null,
							dshec_el(dshec_Title, null, '练习中（悬浮窗同步）'),
							dshec_Btn({ label: '停止练习', kind: 'danger', busy: busy === 'overlayStop', onClick: function () { void stopPractice(); } })
						),
						dshec_el(dshec_Dim, null, '正在悬浮窗里作答：DSH 已最小化，这里只做实时镜像展示，选项/提示/下一题都在悬浮窗操作。'),
						dshec_el('div', { style: { fontSize: '13.5px', margin: '6px 0' } }, (sq.qtype ? '【' + sq.qtype + '】' : '') + (sq.stem || '')),
						choices.map(function (c, i) {
							const letter = String(c.label != null && c.label !== '' ? c.label : (c.value != null ? c.value : String.fromCharCode(65 + i)));
							const val = String(c.value != null ? c.value : letter);
							// 多选 correctAnswer/selected 是紧排字母串（如 'AC'），按子串判定每个选项是否命中
							const isCorrect = hasAnswer && answerText.indexOf(val) >= 0;
							const isWrongPick = graded && !isCorrect && selectedText.indexOf(val.toUpperCase()) >= 0;
							const isPicked = !graded && selectedText.indexOf(val.toUpperCase()) >= 0;
							const color = isCorrect ? dshec_COLOR.ok : isWrongPick ? dshec_COLOR.bad : dshec_COLOR.fg;
							return dshec_el('div', { key: i, style: { fontSize: '13px', padding: '2px 0', color: color, fontWeight: isPicked || isCorrect || isWrongPick ? 600 : 400 } },
								letter + (c.text ? '. ' + c.text : '') + (isPicked ? '（已选）' : ''));
						}),
						graded ? dshec_el('div', { style: { fontSize: '13px', marginTop: '6px', color: graded.correct ? dshec_COLOR.ok : dshec_COLOR.bad } },
							(graded.correct ? '✓ 回答正确' : '✕ 回答有误，正确答案 ' + (graded.correctAnswer || '—')) + gradedBadge + gradedNote) : null,
						overlaySync.busyText ? dshec_el('div', { style: { fontSize: '12px', marginTop: '6px', color: dshec_COLOR.warn } }, overlaySync.busyText) : null,
						hintBlocks,
						overlaySync.explanation ? dshec_el('div', { style: { fontSize: '12.5px', marginTop: '6px', padding: '6px 8px', borderRadius: '8px', border: '1px solid ' + dshec_COLOR.line, whiteSpace: 'pre-wrap' } },
							'④ 完整解析：' + overlaySync.explanation) : null
					)
				);
			}

			function renderDo() {
				// 停止练习后的小结卡片：在答题区上方显示，点「知道了」或开始新题即消失
				const summaryCard = summary
					? dshec_el(dshec_Box, { key: 'practice-summary' },
						dshec_el(dshec_Row, null,
							dshec_el(dshec_Title, null, '本轮练习小结'),
							dshec_Btn({ label: '知道了', onClick: function () { setSummary(null); } })
						),
						dshec_el('div', { style: { fontSize: '13px', margin: '6px 0' } },
							'作答 ' + (Number(summary.answered) || 0) + ' 次（✓ ' + (Number(summary.correct) || 0) + ' / ✕ ' + (Number(summary.wrong) || 0) + '） · 提示 ' + (Number(summary.hintsUsed) || 0) + ' 次 · 正确率 ' + (Number(summary.accuracy) || 0) + '% · 共练 ' + (Number(summary.questionsSeen) || 0) + ' 题')
					) : null;
				if (!q && !overlayActive) {
					return dshec_el('div', null, summaryCard, card('开始做题', dshec_tutorEmptyHint(banks.length > 0),
						dshec_el(dshec_Row, null,
							dshec_Btn({ label: '去读题来源', kind: 'primary', onClick: function () { go('tutor-source'); } }),
							bankId ? dshec_Btn({ label: '从练习题库抽一道', busy: busy === 'draw', onClick: function () { void draw(); } }) : null
						)));
				}
				if (overlayActive) return renderPracticeMirror();
				const src = dshec_tutorDescribeSource(cur, queue);
				const act = dshec_tutorNextAction(cur, queue);
				return dshec_el('div', null,
					summaryCard,
					dshec_el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: '12.5px', color: dshec_COLOR.dim, margin: '0 0 8px' } },
						dshec_el('span', null, '题目来源：' + src.label + (src.detail ? ' · ' + src.detail : '') + (src.progress ? ' · ' + src.progress : '')),
						linkBtn('换来源', function () { go('tutor-source'); })
					),
					dshec_el(dshec_Box, null,
						dshec_el(dshec_Row, null,
							dshec_el(dshec_Title, null, '当前题目'),
							dshec_Btn({ label: '开始练习', kind: 'primary', busy: busy === 'overlayStart', onClick: function () { void startPractice(); } })
						),
						dshec_el(dshec_Dim, null, '点「开始练习」会最小化 DSH 并弹出悬浮窗；开始后作答、提示与下一题都在悬浮窗进行，面板只同步显示，停止后自动带回当前进度。'),
						dshec_el('div', { style: { fontSize: '13.5px', margin: '6px 0' } }, q.stem),
						(q.options || []).map(function (o, i) { return dshec_el('div', { key: i, style: { fontSize: '13px', padding: '2px 0' } }, typeof o === 'string' ? o : o.letter + '. ' + o.text); }),
						q.knowledge ? dshec_el(dshec_Dim, null, '知识点：' + q.knowledge) : null,
						dshec_el(dshec_Row, null,
							dshec_el('div', { style: { flex: '1 1 140px' } }, dshec_el(dshec_Input, { value: ans, onChange: setAns, placeholder: '你的答案（如 B）' })),
							dshec_Btn({ label: '提交我的答案', kind: 'primary', busy: busy === 'grade', onClick: function () { void submit(); } })
						),
						result ? dshec_el('div', { style: { fontSize: '13px', marginTop: '6px', color: result.correct ? dshec_COLOR.ok : dshec_COLOR.bad } }, (result.correct ? '✓ 答对了' : '✕ 还不对，可以看看提示再试') + (result.note ? (/^[（(].*[）)]$/.test(String(result.note)) ? String(result.note) : '（' + result.note + '）') : '')) : null,
						hints.map(function (h, i) { return dshec_el('div', { key: i, style: { fontSize: '12.5px', marginTop: '6px', padding: '6px 8px', borderRadius: '8px', border: '1px solid ' + dshec_COLOR.line, whiteSpace: 'pre-wrap' } }, LV[h.level] + '：' + h.text); }),
						dshec_el(dshec_Row, null,
							level < 3 ? dshec_Btn({ label: '再给点提示', busy: busy === 'hint', onClick: function () { void hint(level + 1); } }) : null,
							level < 4 ? dshec_Btn({ label: '看完整解析', busy: busy === 'hint', onClick: function () { void hint(4); } }) : null
						),
						// 下一步只给一种：由来源决定，不再并排摆几个相近的按钮
						dshec_el(dshec_Row, null,
							act.prev ? dshec_Btn({ label: '上一题', onClick: function () { gotoQueued(queue.cursor - 1); } }) : null,
							act.next ? dshec_Btn({ label: act.next.label, kind: 'primary', onClick: function () { gotoQueued(act.next.to); } }) : null,
							act.tail && act.tail.kind === 'draw' ? dshec_Btn({ label: act.tail.label, kind: 'primary', onClick: function () { void draw(); } }) : null,
							act.tail && act.tail.kind === 'read' ? dshec_Btn({ label: act.tail.label, kind: 'primary', onClick: function () { void readScreen(); } }) : null,
							act.tail && act.tail.kind === 'done' ? dshec_el(dshec_Dim, null, act.tail.text) : null
						)
					)
				);
			}

			// ② 读题来源：怎么拿到题。每种来源一张卡片，主操作一个按钮，配置类操作收在卡片里
			function renderSource() {
				const draftCard = draft ? dshec_el('div', { style: { marginTop: '8px', padding: '8px 10px', borderRadius: '8px', border: '1px solid ' + dshec_COLOR.line } },
					dshec_el('div', { style: { fontSize: '13px', marginBottom: '4px' } }, '在框选区域里识别出 ' + draft.total + ' 题' + (draft.skipped ? '（跳过 ' + draft.skipped + ' 组）' : '') + '，第一题：'),
					draft.first ? dshec_el('div', { style: { fontSize: '12.5px', whiteSpace: 'pre-wrap' } }, draft.first.stem + '\n' + (draft.first.options || []).map(function (o) { return o.letter + '. ' + o.text; }).join('\n')) : dshec_el(dshec_Dim, null, '没有读出题目'),
					dshec_el(dshec_Row, null,
						draft.first ? dshec_Btn({ label: '就是这样读', kind: 'primary', onClick: function () { void confirmSource(); } }) : null,
						dshec_Btn({ label: '重新框', onClick: function () { void pickSource(draft.draft && draft.draft.kind === 'desktop' ? 'tutor.sources.pickDesktop' : undefined); } }),
						dshec_Btn({ label: '取消', onClick: function () { setDraft(null); } })
					)
				) : null;
				const draftIsDesktop = !!(draft && draft.draft && draft.draft.kind === 'desktop');
				return dshec_el('div', null,
					dshec_el(dshec_Dim, null, '选一种方式把题读进来；读到后会自动跳到「① 做题」。练习只读题，不会点击或作答页面。'),
					card('网页', '读插件打开的答题浏览器里当前页面的题。第一次要先让插件认出答题区域，之后同一站点自动读。',
						dshec_el('div', null,
							dshec_el(dshec_Row, null,
								dshec_Btn({ label: '读当前页面', kind: 'primary', busy: busy === 'read', onClick: function () { void readScreen({ channel: 'web' }); } }),
								dshec_Btn({ label: '打开答题浏览器', busy: busy === 'browser', onClick: function () { void openBrowser(); } })
							),
							dshec_el('details', { style: { marginTop: '8px' } },
								dshec_el('summary', { style: summaryStyle }, '第一次用 / 读错了：设置答题区域'),
								dshec_el(dshec_Row, null,
									dshec_Btn({ label: '自动找答题区域', busy: busy === 'auto', onClick: function () { void autoSource(); } }),
									dshec_Btn({ label: '框选答题区域', busy: busy === 'pick', onClick: function () { void pickSource(); } })
								),
								dshec_el(dshec_Dim, null, '自动找不准时再手动框：框住整张答题卡即可，不用分别框题干和选项。')
							),
							draftIsDesktop ? null : draftCard
						)),
					card('桌面窗口', '读软件、Word、PDF 阅读器等桌面窗口里的题。从打开的窗口里点一个，之后窗口移动或缩放也能自动对上。窗口需要在前台、没被遮住。',
						dshec_el('div', null,
							dshec_el(dshec_Row, null,
								dshec_Btn({ label: '选择窗口', kind: 'primary', busy: busy === 'windows' || busy === 'addWindow', onClick: function () { void refreshWindows(); } }),
								hasDesktopSource ? dshec_Btn({ label: '读当前窗口', busy: busy === 'read', onClick: function () { void readScreen({ channel: 'desktop' }); } }) : null
							),
							winList ? dshec_el('div', { style: { marginTop: '8px' } },
								dshec_el(dshec_Dim, null, winList.length ? '点一个窗口开始读：' : '没有找到可读的窗口：请先把要读的程序打开到前台。'),
								dshec_el(dshec_Row, { gap: false },
									winList.slice(0, 12).map(function (w, i) {
										return dshec_el('span', { key: i }, dshec_Btn({ label: w.title.length > 30 ? w.title.slice(0, 30) + '…' : w.title, onClick: function () { void chooseWindow(w.title); } }));
									})
								),
								// 「刷新 / 收起」是面板自身的操作，不是可点读的程序窗口——
								// 之前和窗口标题按钮挤在同一行，用户会把它们误认成也是桌面程序。
								// 拆成单独一行，并用更弱的视觉样式（dshec_Dim 文案按钮）区分开。
								dshec_el('div', { style: { marginTop: '6px', display: 'flex', gap: '10px' } },
									dshec_Btn({ label: '刷新', onClick: function () { void refreshWindows(); } }),
									dshec_Btn({ label: '收起', onClick: function () { setWinList(null); } })
								)
							) : null,
							dshec_el('details', { style: { marginTop: '8px' } },
								dshec_el('summary', { style: summaryStyle }, '读不准？只框住答题区'),
								dshec_el(dshec_Dim, null, '整个窗口里除了题还有菜单、侧栏、广告时，框一次答题区更准。'),
								dshec_Btn({ label: '框选桌面窗口', busy: busy === 'pickDesktop', onClick: function () { void pickSource('tutor.sources.pickDesktop'); } })
							),
							draftIsDesktop ? draftCard : null
						)),
					dshec_el('div', { ref: bindDrop, style: { outline: dragOver ? '2px dashed ' + dshec_COLOR.line : 'none', outlineOffset: '2px', borderRadius: '8px' } },
						card('文件或图片', '把 docx / pdf / txt / md 文件或 png / jpg / webp 图片拖到这里，或选择文件，一次读出全部题。文件里的答案只用于判分，不会直接显示。',
							dshec_el('div', { onPaste: onPasteImage },
								dshec_el('input', { type: 'file', accept: '.docx,.pdf,.txt,.md,image/png,image/jpeg,image/webp', onChange: pickReadFile, style: { margin: '6px 0', fontSize: '12.5px' } }),
								dshec_el(dshec_Dim, null, '也可以在这里按 Ctrl+V 粘贴截图。图片和扫描 PDF 由模型读取，需要在右上角「模型设置」里选一个支持图片输入的模型。')
							))),
					card('粘贴文字', '粘贴桌面考试或纸质题的文字：题干一行，选项每行一个（A. …）。',
						dshec_el('div', null,
							dshec_el(dshec_TextArea, { value: paste, onChange: setPaste, rows: 4, placeholder: '题干一行，选项每行一个（A. …）' }),
							dshec_Btn({ label: '用这道题', onClick: usePaste })
						)),
					card('练习题库抽题', '不读外部的题，直接从练习题库里抽一道来练。',
						bankId
							? dshec_Btn({ label: '抽一道题', busy: busy === 'draw', onClick: function () { void draw(); } })
							: dshec_el(dshec_Dim, null, '先去「③ 练习题库」选一个题库。'))
				);
			}

			// ③ 练习题库：选库、新建、导入
			function renderBank() {
				const bankItemsView = bankItems && bankItems.bankId === bankId
					? dshec_el('div', { style: { marginTop: '10px' } },
						dshec_el(dshec_Dim, null, '题目列表（' + bankItems.total + ' 题）'),
						bankItems.total === 0 ? dshec_el(dshec_Dim, null, '这个题库里还没有题') : null,
						(bankItems.items || []).map(function (it) {
							const key = it.index;
							const yes = itemConfirm === key;
							return dshec_el('div', { key: 'bi-' + key, style: { fontSize: '12.5px', padding: '5px 0', borderBottom: '1px solid ' + dshec_COLOR.line } },
								dshec_el('div', null, (it.index + 1) + '. ' + (it.stem || '') + '　答案：' + (it.answer != null && it.answer !== '' ? String(it.answer) : '—')),
								(it.explanation || it.knowledge)
									? dshec_el('details', { style: { marginTop: '2px' } },
										dshec_el('summary', { style: summaryStyle }, '查看解析'),
										it.explanation ? dshec_el('div', { style: { fontSize: '12px', whiteSpace: 'pre-wrap' } }, '解析：' + it.explanation) : null,
										it.knowledge ? dshec_el('div', { style: { fontSize: '12px', color: dshec_COLOR.dim } }, '知识点：' + it.knowledge) : null)
									: null,
								dshec_el(dshec_Row, null,
									yes
										? dshec_Btn({ label: '再点一次确认删除', kind: 'danger', busy: busy === 'bankItemDel', onClick: function () { void removeBankItem(it); } })
										: dshec_Btn({ label: '删除', onClick: function () { setItemConfirm(key); } }),
									yes ? dshec_Btn({ label: '取消', onClick: function () { setItemConfirm(-1); } }) : null
								)
							);
						}),
						bankItems.total > bankItems.limit ? dshec_el(dshec_Row, null,
							dshec_Btn({ label: '上一页', disabled: bankItems.offset <= 0, onClick: function () { void loadBankItems(bankId, Math.max(0, bankItems.offset - bankItems.limit)); } }),
							dshec_el(dshec_Dim, null, (bankItems.offset + 1) + '–' + Math.min(bankItems.total, bankItems.offset + bankItems.limit) + ' / ' + bankItems.total),
							dshec_Btn({ label: '下一页', disabled: bankItems.offset + bankItems.limit >= bankItems.total, onClick: function () { void loadBankItems(bankId, bankItems.offset + bankItems.limit); } })
						) : null
					) : null;
				const previewList = importPreview ? (importPreview.preview || []) : [];
				const previewLimit = 20;
				return card('练习题库', '练习时用来快速确认正确答案：读到的题先在这里查，查到就按标准答案判分和讲解，查不到才让模型判（仅供参考）。与考试题库分开管理。',
					dshec_el('div', null,
						dshec_el(dshec_Row, null,
							dshec_el('select', { 'aria-label': '练习题库', value: bankId, onChange: function (e) { selectBankId(e.target.value); }, style: { padding: '6px 10px', borderRadius: '7px', border: '1px solid ' + dshec_COLOR.line, background: dshec_COLOR.bg, color: dshec_COLOR.fg, fontSize: '13px' } },
								dshec_el('option', { value: '' }, '— 选择练习题库 —'),
								banks.map(function (b) { return dshec_el('option', { key: b.id, value: b.id }, b.name + '（' + (b.count || 0) + ' 题）'); })
							),
							dshec_el('div', { style: { flex: '1 1 140px' } }, dshec_el(dshec_Input, { value: newName, onChange: setNewName, placeholder: '新题库名称' })),
							dshec_Btn({ label: '新建', onClick: function () { void createBank(); } })
						),
						bankId ? dshec_el(dshec_Row, null,
							bankConfirm
								? dshec_Btn({ label: '再点一次确认删除', kind: 'danger', busy: busy === 'bankDelete', onClick: function () { void deleteBankNow(); } })
								: dshec_Btn({ label: '删除题库', onClick: function () { setBankConfirm(true); } }),
							bankConfirm ? dshec_Btn({ label: '取消', onClick: function () { setBankConfirm(false); } }) : null
						) : null,
						bankItemsView,
						bankId ? dshec_el('details', { style: { marginTop: '8px' } },
							dshec_el('summary', { style: summaryStyle }, '导入题目（docx / xlsx / txt / JSON，可带「解析：」「知识点：」）'),
							dshec_el('input', { type: 'file', accept: '.docx,.xlsx,.xls,.txt,.csv,.json,.md', onChange: pickImportFile, style: { margin: '6px 0', fontSize: '12.5px' } }),
							importFile ? dshec_el(dshec_Dim, null, '已选文件：' + importFile.name) : null,
							dshec_el(dshec_TextArea, { value: importText, onChange: function (t) { setImportText(t); setImportFile(null); setImportPreview(null); }, rows: 5, placeholder: '或粘贴题目文本：\n1. 题干\nA. 选项\nB. 选项\n答案：B\n解析：……\n知识点：……' }),
							dshec_el(dshec_Row, null,
								dshec_Btn({ label: '预览', busy: busy === 'import', onClick: function () { void doImport(false); } }),
								importPreview ? dshec_Btn({ label: '确认导入 ' + importPreview.total + ' 题', kind: 'primary', busy: busy === 'import', onClick: function () { void doImport(true); } }) : null
							),
							importPreview ? dshec_el(dshec_Dim, null, '识别出 ' + importPreview.total + ' 题，其中 ' + importPreview.withExplanation + ' 题带解析' + ((importPreview.warnings || []).length ? '；' + importPreview.warnings.join('；') : '')) : null,
							importPreview ? previewList.slice(0, previewLimit).map(function (it, i) { return dshec_el('div', { key: i, style: { fontSize: '12px', padding: '3px 0', borderBottom: '1px solid ' + dshec_COLOR.line } }, (i + 1) + '. ' + it.stem + ' —— 答案：' + it.answer + (it.explanation ? '（有解析）' : '')); }) : null,
							importPreview && importPreview.total > previewLimit
								? dshec_el(dshec_Dim, null, '……共 ' + importPreview.total + ' 题，仅预览前 ' + previewLimit + ' 条')
								: null
						) : null
					));
			}

			// ④ 错题本
			function renderMistakes() {
				const list = mistakes || [];
				function redo(m) {
					if (!m || !m.stem) return;
					start({
						bankId: m.bankId || null,
						index: Number.isInteger(m.index) ? m.index : null,
						question: { qtype: m.qtype || '单选题', stem: m.stem, options: Array.isArray(m.options) ? m.options : [] },
						origin: 'mistake',
					});
					setQueue(null);
					go('tutor');
				}
				function remove(m) {
					void dshec_call('tutor.mistakes.remove', { id: m.id }).then(function (r) {
						if (!r.ok) { say('bad', r.error.message); return; }
						void loadMistakes();
						const item = r.value && r.value.item;
						if (!item) { say('ok', '已移除这道错题'); return; }
						say('ok', '已移除这道错题', {
							label: '撤销',
							run: function () {
								void dshec_call('tutor.mistakes.restore', { item: item }).then(function (u) {
									if (u.ok) say('ok', '已恢复刚移除的错题'); else say('bad', u.error.message);
									void loadMistakes();
								});
							},
						});
					});
				}
				function fmtAt(t) {
					if (!t) return '';
					const d = new Date(t);
					return isNaN(d.getTime()) ? '' : d.toLocaleString();
				}
				return dshec_el(dshec_Box, null,
					dshec_el(dshec_Row, null,
						dshec_el(dshec_Title, null, mistakes ? '错题本（' + list.length + ' 条）' : '错题本'),
						dshec_Btn({ label: mistakes ? '刷新' : '查看错题', onClick: function () { void loadMistakes(); } })
					),
					mistakes && mistakes.length === 0 ? dshec_el(dshec_Dim, null, '还没有错题。做错的题会自动收进来；重做并答对后会自动移出。') : null,
					list.map(function (m) {
						const at = fmtAt(m.lastAt);
						const cnt = Number(m.count) || 0;
						return dshec_el('div', { key: m.id, style: { fontSize: '12.5px', padding: '6px 0', borderBottom: '1px solid ' + dshec_COLOR.line } },
							dshec_el('div', null, m.stem),
							dshec_el('div', { style: { color: dshec_COLOR.dim, marginTop: '2px' } },
								'你答：' + (m.given != null && m.given !== '' ? m.given : '—')
								+ ' · 正确答案：' + (m.expected != null && m.expected !== '' ? m.expected : '—')
								+ (m.source === 'model' ? '（模型判分，仅供参考）' : '')
								+ (at ? ' · ' + at : '')
							),
							cnt >= 1 ? dshec_el('div', { style: { color: cnt > 1 ? dshec_COLOR.bad : dshec_COLOR.dim, fontWeight: cnt > 1 ? 600 : 400 } }, '错 ' + cnt + ' 次') : null,
							m.knowledge ? dshec_el('div', { style: { color: dshec_COLOR.dim } }, '知识点：' + m.knowledge) : null,
							(m.explanation || m.knowledge) ? dshec_el('details', { style: { marginTop: '2px' } },
								dshec_el('summary', { style: summaryStyle }, '查看解析'),
								m.explanation ? dshec_el('div', { style: { fontSize: '12px', whiteSpace: 'pre-wrap' } }, '解析：' + m.explanation) : null,
								m.knowledge ? dshec_el('div', { style: { fontSize: '12px', color: dshec_COLOR.dim } }, '知识点：' + m.knowledge) : null
							) : null,
							dshec_Btn({ label: '重做', disabled: !m.stem, onClick: function () { redo(m); } }),
							dshec_Btn({ label: '移除', onClick: function () { remove(m); } })
						);
					})
				);
			}

			// 页签 → 渲染函数。按名字取，没有下标；新增页签就在这里加一行
			const views = { 'tutor': renderDo, 'tutor-source': renderSource, 'tutor-bank': renderBank, 'tutor-mistakes': renderMistakes };
			const view = views[sec] || renderDo;
			return dshec_el('div', null, settingsBar(), renderSettings(), view());
		}

		/** 手动添加一题：按所选题型分开填题干/选项/答案，不经过切分。独立组件，自带状态。 */
		function dshec_ManualAddItem(props) {
			const [open, setOpen] = react.useState(false);
			const [qtype, setQtype] = react.useState('single');
			const [stem, setStem] = react.useState('');
			const [opts, setOpts] = react.useState(['', '', '', '']);
			const [answer, setAnswer] = react.useState('');
			const [msg, setMsg] = react.useState(null);
			const [saving, setSaving] = react.useState(false);
			const choice = qtype === 'single' || qtype === 'multi';
			const types = [['single', '单选'], ['multi', '多选'], ['judge', '判断'], ['text', '填空/问答']];
			async function submit() {
				if (!props.bankId) { setMsg({ bad: true, text: '请先选择题库' }); return; }
				setSaving(true);
				const res = await dshec_call('banks.addItem', { bankId: props.bankId, qtype: qtype, stem: stem, options: choice ? opts : [], answer: answer });
				setSaving(false);
				if (!res.ok) { setMsg({ bad: true, text: res.error.message }); return; }
				const v = res.value || {};
				setMsg({ bad: false, text: v.added ? '已添加（顶部提示里可撤销）' : '题库里已有这道题，未重复添加' });
				if (v.added && v.addId && props.say) { const bid = props.bankId; props.say('ok', '已添加 1 题', { label: '撤销', run: async function () { const r = await dshec_call('banks.undoAdd', { bankId: bid, addId: v.addId }); if (r.ok) { props.say('ok', '已撤销刚添加的题'); setMsg(null); } else props.say('bad', r.error.message); if (props.onDone) props.onDone(); } }); }
				setStem(''); setAnswer(''); setOpts(['', '', '', '']);
				if (props.onDone) props.onDone();
			}
			return dshec_el('details', { open: open, style: { marginTop: '12px' } },
				dshec_el('summary', { onClick: function (e) { if (e && e.preventDefault) e.preventDefault(); setOpen(!open); }, style: { cursor: 'pointer', fontSize: '13px', color: dshec_COLOR.dim } }, '手动添加一题'),
				open ? dshec_el('div', { style: { marginTop: '10px' } },
					dshec_el(dshec_Row, null, types.map(function (t) {
						return dshec_el('span', { key: t[0] }, dshec_Btn({ label: t[1], kind: qtype === t[0] ? 'primary' : 'normal', onClick: function () { setQtype(t[0]); setAnswer(''); setMsg(null); } }));
					})),
					dshec_el(dshec_TextArea, { value: stem, onChange: setStem, rows: 3, placeholder: '题干' }),
					choice ? dshec_el('div', { style: { marginTop: '8px' } },
						opts.map(function (o, i) {
							return dshec_el('div', { key: i, style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px' } },
								dshec_el('span', { style: { width: '16px', fontWeight: 600 } }, String.fromCharCode(65 + i)),
								dshec_el('div', { style: { flex: '1 1 auto' } }, dshec_el(dshec_Input, { value: o, placeholder: '选项 ' + String.fromCharCode(65 + i), onChange: function (t) { const n = opts.slice(); n[i] = t; setOpts(n); } }))
							);
						}),
						opts.length < 6 ? dshec_Btn({ label: '+ 选项', onClick: function () { setOpts(opts.concat([''])); } }) : null
					) : null,
					dshec_el('div', { style: { marginTop: '8px' } },
						qtype === 'judge'
							? dshec_el(dshec_Row, null, dshec_el(dshec_Dim, null, '答案：'), ['对', '错'].map(function (a) { return dshec_el('span', { key: a }, dshec_Btn({ label: a, kind: answer === a ? 'primary' : 'normal', onClick: function () { setAnswer(a); } })); }))
							: dshec_el(dshec_Input, { value: answer, onChange: setAnswer, placeholder: qtype === 'single' ? '答案，如 B' : qtype === 'multi' ? '答案，如 AC' : '答案' })
					),
					dshec_el(dshec_Row, { gap: false }, dshec_el('div', { style: { marginTop: '10px' } }, dshec_Btn({ label: '添加到题库', kind: 'primary', busy: saving, disabled: !props.bankId, onClick: submit }))),
					msg ? dshec_el('div', { style: { fontSize: '12px', marginTop: '6px', color: msg.bad ? dshec_COLOR.bad : dshec_COLOR.ok } }, msg.text) : null
				) : null
			);
		}

		function dshec_tabBank_part7(P) {
			const {
				busy, profile, banks, bankId, setBankId, selectBank, creatingBank, setCreatingBank, newBankName, setNewBankName,
				confirmDeleteBank, setConfirmDeleteBank, bankQuery, setBankQuery, bankHits, bankSources, pendingDeleteSource,
				setPendingDeleteSource, misses, fillMiss, setFillMiss, fillAnswer, setFillAnswer,
				importSession, dragOver,
				importMoreOpen, setImportMoreOpen, dshec_InlineInput, confirmCreateBank,
				confirmDeleteBankNow, toggleBankInProfile, doBankSearch, refreshBankAll, doRemoveSource, clearSearch,
				loadMisses, doFillMiss, doClearMisses, dshec_bindDropZone, doImportFromFile, doBankImport, dshec_importPreview,
				selectedBank,
			} = P;
			return (
							dshec_el(
								dshec_Box,
								null,
								dshec_el(dshec_Title, null, '导入题目'),
								dshec_el(
									dshec_Dim,
									null,
									'支持常见文档格式，入库前会先预览'
								),
								dshec_el('div', { style: { height: '10px' } }),
							
								// ── 拖入区 ────────────────────────────────────────────
								// 用 div + onDragOver/onDrop 自己实现，不用原生 <input> ——
								// 原生 input 的样式改不动，且拖入时看不到"已接收"的反馈。
								dshec_tabBank_part5(P),
							
								// ── 路径 / 粘贴（保留，脚本化与特殊场景用）──────────────
								dshec_el('div', { style: { height: '10px' } }),
								// 默认收起：拖入/选文件已覆盖绝大多数场景，常驻一堆输入框只会让面板杂乱。
								dshec_el(
									'button',
									{
										type: 'button',
										onClick: function () {
											setImportMoreOpen(!importMoreOpen);
										},
										style: {
											border: 'none',
											background: 'transparent',
											color: dshec_COLOR.dim,
											cursor: 'pointer',
											fontSize: '12px',
											padding: '2px 0',
											textDecoration: 'underline',
										},
									},
									(importMoreOpen ? '收起' : '或粘贴文本') + ' ▾'
								),								dshec_tabBank_part6(P),
								
								// 「试切分 / 确认入库」两个动作按钮
								dshec_el(
									dshec_Row,
									{ style: { marginTop: '12px' } },
									dshec_Btn({
										label: '预览',
										kind: 'primary',
										busy: busy === 'bank-dry',
										disabled: !bankId || busy === 'bank-dry' || busy === 'bank-import',
										onClick: function () {
											void doBankImport(true);
										},
									}),
									dshec_Btn({
										label: '确认入库',
										busy: busy === 'bank-import',
										// 预览必须属于「当前题库 + 当前来源」才能点（F3/F4 的最终守门），
										// 同时按 busy 禁用：连点会多发一次全库 IO（S3）。
										disabled: !dshec_importSessionReady(importSession, bankId) || busy === 'bank-dry' || busy === 'bank-import',
										onClick: function () {
											void doBankImport(false);
										},
									}),
									!bankId ? dshec_el(dshec_Dim, null, '先选或新建一个题库') : null
								),
								// 预览属于别的题库：明确说清楚，而不是默默把按钮变灰
								importSession && importSession.preview && bankId && importSession.bankId !== bankId
									? dshec_el(
											dshec_Dim,
											null,
											'预览属于之前选的题库，已作废，请重新预览'
										  )
									: null,
								
								// 试切分结果（dshec_importPreview 自己判空，不再二次守卫）
								dshec_importPreview(),
								dshec_el(dshec_ManualAddItem, { bankId: bankId, say: P.say, onDone: function () { void refreshBankAll(); } }),
							)
					  
			);
		}


		/** 「model」页内容。依赖由 dshec_Page 打包传入。 */
		function dshec_tabModel(P) {
			const { busy, profile, dshec_modelPicker, dshec_num, dshec_prompt, doSave } = P;
			return (
				dshec_el(
							'div',
							null,
							!profile
								? dshec_el(dshec_Box, null, dshec_el(dshec_Dim, null, '先在「① 识别区域」页选一个配置。'))
								: dshec_el(
										dshec_Box,
										null,
										dshec_el(dshec_Title, null, '解题模型'),
										null,
										dshec_el('div', { style: { height: '12px' } }),

										// 是否用模型作答
										dshec_num(
											'useModel',
											'使用模型作答',
											'关闭后只靠题库与人工',
											'bool'
										),

										// 模型选择：列出 DSH 里所有可用 provider/model 供选择
										dshec_modelPicker(),

										// 置信度阈值
										dshec_num(
											'confidenceThreshold',
											'置信度阈值',
											'低于此值转人工，不让模型猜。建议 0.7–0.9',
											'number',
											{ step: 0.05, min: 0, max: 1 }
										),
										// 把「填进去的数字」翻译成「实际会发生什么」。
										// 判据在 runner.js：模型自报 confidence < 阈值 → 该题标记待复核。
										dshec_el(
											dshec_Dim,
											{ style: { marginTop: '-6px', marginBottom: '10px' } },
											'当前 ' + Number((profile.answer && profile.answer.confidenceThreshold != null ? profile.answer.confidenceThreshold : dshec_answerDefault('confidenceThreshold'))).toFixed(2) + '：低于此值的题会标记待复核'
										),

										// 高级设置：平时不用动，默认折叠
										dshec_el('details', { style: { margin: '4px 0 12px', padding: '8px 12px', borderRadius: '8px', border: '1px solid ' + dshec_COLOR.line } },
										dshec_el('summary', { style: { cursor: 'pointer', fontSize: '13px', color: dshec_COLOR.dim } }, '高级设置（并发、超时、校准）'),
										dshec_el('div', { style: { height: '8px' } }),
										// 并发
										dshec_num(
											'concurrency',
											'并发题解数',
											'瓶颈 95% 在网络等待，并发是最有效的提速手段',
											'number',
											{ min: 1, max: 10 }
										),

										// 多次作答与联网开关已并入上方「答题模型」区（每个模型一行）

										// 单次模型请求超时
										dshec_num(
											'timeoutSec',
											'模型超时（秒）',
											'单个模型一次作答最多等多久，超时自动重试一次。思考型或慢模型可调大，默认 60，范围 10–300',
											'number',
											{ step: 10, min: 10, max: 300 }
										),

										// 置信度校准：题库高置信命中的题也让模型答一次，按档位统计实际正确率
										dshec_num(
											'calibrate',
											'置信度校准模式',
											'题库命中的题额外让模型作答一次，对照题库答案统计各置信档位的实际正确率（看日志 [calib]）。会额外消耗 token，校准完请关闭',
											'bool'
										),

										),

										// 作答策略：唯一还在被消费的提示词（runner 读 prompts.answer）。
										// 其余 system/parse/act 三个键没有任何消费点，
										// 独立页面已移除，这里只暴露真正生效的这一段。
										dshec_prompt(
											'answer',
											'作答策略（可选）',
											'追加给模型的额外要求，例如「法规题优先引用条文号」「不确定时 confidence 给低」',
											5
										),
										null,

										dshec_el('div', { style: { height: '6px' } }),
								  )
					  )
			);
		}

		/** 「prompts」页内容。依赖由 dshec_Page 打包传入。 */
		/** 「run」页内容。依赖由 dshec_Page 打包传入。 */
		function dshec_tabRun(P) {
			const {
				busy, profiles, activeId, setActiveId, dshec_run, runMode, setRunMode, logLines, logOpen, setLogOpen,
				doRunStart, doRunPause, doRunResume, doRunStop, doConfirmSubmit, dshec_num, profile,
			} = P;
			return (				dshec_el(
							'div',
							null,
							dshec_tabRun_part2(P),
							// 运行状态（紧跟控制按钮，不用往下翻）
							dshec_el(dshec_Box, null, dshec_el(dshec_Title, null, '当前状态'), dshec_tabRun_part3(P)),

							// 本场预算：这三个是「这一场跑多久 / 跑多少题」的运行时限制，
							// 与模型能力无关，所以放在运行页而不是模型页。
							// 存储位置不变，仍是 profile.answer.*（挪 schema 属破坏性变更）。
							dshec_el(
								dshec_Box,
								null,
								dshec_el(dshec_Title, null, '本场预算'),
								dshec_el(
									dshec_Dim,
									null,
									'留空用默认值，填 0 表示不限'
								),
								dshec_el('div', { style: { height: '8px' } }),
								profile
									? dshec_el(
											'div',
											null,
											dshec_num(
												'perQuestionSeconds',
												'单题最长等待（秒）',
												'超过即放弃该题转人工',
												'number',
												{ min: 0, max: 600 }
											),
											dshec_num(
												'totalMinutes',
												'整场最长运行（分钟）',
												'到时自动暂停，防止失控',
												'number',
												{ min: 0, max: 600 }
											),
											dshec_num(
												'maxQuestions',
												'最多处理题数',
												'到数即停',
												'number',
												{ min: 0, max: 1000 }
											)
									  )
									: dshec_el(dshec_Dim, null, '先在「① 识别区域」页选一个配置。')
							),

							// 提交闸门：默认关闭。打开也只免掉「点确认」这一步，
							// 每次运行仍要在运行页手动确认一次，避免无人值守时被误提交。
							// 存储位置是 profile.answer.allowAutoSubmit（guardrails 与 runner 都读它）。
							dshec_el(
								dshec_Box,
								null,
								dshec_el(dshec_Title, null, '提交'),
								dshec_el(
									dshec_Dim,
									null,
									'高危：误交卷不可撤销'
								),
								dshec_el('div', { style: { height: '10px' } }),
								profile
									? dshec_num(
										'allowAutoSubmit',
										'允许自动提交交卷',
										'高危：误提交不可撤销。建议只在模拟考时打开',
										'bool'
									  )
									: dshec_el(dshec_Dim, null, '先在「① 识别区域」页选一个配置')
							),

							// 最近日志
							dshec_el(
								'div',
								{ style: { marginTop: '8px' } },
								// 页面形态识别结果：只读一行，让用户看到程序认出了什么。
								// 纯文本、不可交互；数据随 runState 下发，不额外开通道。
								dshec_run && dshec_run.shape && dshec_run.shape.text
									? dshec_el(
											'div',
											{
												style: {
													fontSize: '11px',
													color: dshec_COLOR.dim,
													marginBottom: '6px',
												},
											},
											dshec_run.shape.text
									  )
									: null,
								dshec_Btn({ label: logOpen ? '收起日志' : '查看运行日志', onClick: function () { setLogOpen(!logOpen); } }),
								logOpen
									? dshec_el(
										'pre',
										{ style: { fontSize: '11px', maxHeight: '240px', overflow: 'auto', whiteSpace: 'pre-wrap', marginTop: '6px', padding: '6px', border: '1px solid ' + dshec_COLOR.line, borderRadius: '8px', background: dshec_COLOR.card, color: dshec_COLOR.fg } },
										logLines.length
											? logLines.slice().reverse().map(function (l) {
													return new Date(l.t).toLocaleTimeString() + (l.level === 'warn' ? ' ⚠ ' : '  ') + l.msg;
											  }).join('\n')
											: '（暂无日志）'
									  )
									: null
							)
					  )
			);
		}
		function dshec_tabRun_part1(P) {
			const {
				busy, profiles, activeId, setActiveId, dshec_run, runMode, setRunMode, logLines, logOpen, setLogOpen,
				doRunStart, doRunPause, doRunResume, doRunStop, doConfirmSubmit,
			} = P;
			return (
								dshec_el(
									dshec_Row,
									null,
									dshec_el(
										'select',
										{
											value: activeId || '',
											onChange: function (e) {
												setActiveId(e.target.value || null);
											},
											style: {
												padding: '6px 10px',
												borderRadius: '7px',
												border: '1px solid ' + dshec_COLOR.line,
												background: dshec_COLOR.bg,
												color: dshec_COLOR.fg,
												fontSize: '13px',
												// 自适应：运行控制行里还有模式选择与四个按钮，
												// 固定下限会挤掉同行元素。
												flex: '1 1 140px',
												minWidth: '140px',
												maxWidth: '100%',
											},
										},
										dshec_el('option', { value: '' }, '— 选择配置 —'),
										profiles.map(function (p) {
											return dshec_el('option', { key: p.id, value: p.id }, p.name);
										})
									),
									dshec_el(
										'select',
										{
											value: runMode,
											onChange: function (e) {
												setRunMode(e.target.value);
											},
											style: {
												padding: '6px 10px',
												borderRadius: '7px',
												border: '1px solid ' + dshec_COLOR.line,
												background: dshec_COLOR.bg,
												color: dshec_COLOR.fg,
												fontSize: '13px',
											},
										},
										dshec_el('option', { value: 'copilot' }, '人机协同（只识别）'),
										dshec_el('option', { value: 'auto' }, '全自动（会点击）')
									)
								)
			);
		}
		function dshec_tabRun_part2(P) {
			const {
				busy, profiles, activeId, setActiveId, dshec_run, runMode, setRunMode, logLines, logOpen, setLogOpen,
				doRunStart, doRunPause, doRunResume, doRunStop, doConfirmSubmit,
			} = P;
			return (
							dshec_el(
								dshec_Box,
								null,
								dshec_el(dshec_Title, null, '运行控制'),
								dshec_el(dshec_Dim, null, '开始后本窗口会最小化，进度在右下角悬浮窗显示'),
								null,
								dshec_el('div', { style: { height: '10px' } }),								dshec_tabRun_part1(P),
								dshec_el(
									dshec_Row,
									null,
									dshec_el(dshec_Btn, { label: '开始', kind: 'primary', busy: busy === 'run', disabled: !dshec_readiness(P.profile).ready, onClick: doRunStart }),
									dshec_readiness(P.profile).ready ? null : dshec_el(dshec_Dim, null, '还不能开始：' + dshec_readiness(P.profile).missing.join('、')),
									dshec_el(dshec_Btn, { label: '暂停', busy: busy === 'run', onClick: doRunPause }),
									dshec_el(dshec_Btn, { label: '恢复', busy: busy === 'run', onClick: doRunResume }),
									dshec_el(dshec_Btn, { label: '停止', busy: busy === 'run', onClick: doRunStop })
								),
								// 自动提交的第二道人工闸
								dshec_run && dshec_run.submitGranted === false
									? dshec_el(
											dshec_Row,
											null,
											dshec_el(
												dshec_Dim,
												null,
												'本次运行尚未确认允许交卷。只有点了下面这个按钮，submit 动作才可能执行。'
											),
											dshec_el(dshec_Btn, {
												label: '确认允许本次交卷',
												kind: 'danger',
												busy: busy === 'submit',
												onClick: doConfirmSubmit,
											})
									  )
									: dshec_run && dshec_run.submitGranted
									? dshec_el(dshec_Row, null, dshec_el(dshec_Tag, { color: dshec_COLOR.warn }, '已允许本次交卷'))
									: null
							)
			);
		}
		function dshec_tabRun_part3(P) {
			const {
				busy, profiles, activeId, setActiveId, dshec_run, runMode, setRunMode, logLines, logOpen, setLogOpen,
				doRunStart, doRunPause, doRunResume, doRunStop, doConfirmSubmit,
			} = P;
			return (
								dshec_run
									? dshec_el(
											'div',
											null,
											dshec_el(
												dshec_Row,
												null,
												dshec_el(
													dshec_Tag,
													{
														color:
															dshec_run.run === 'running'
																? dshec_COLOR.ok
																: dshec_run.run === 'paused'
																? dshec_COLOR.warn
																: dshec_COLOR.dim,
													},
													String(dshec_run.run || 'idle')
												),
												dshec_run.phase ? dshec_el(dshec_Tag, { color: dshec_COLOR.dim }, dshec_run.phase) : null,
												dshec_run.pauseReason
													? dshec_el(dshec_Tag, { color: dshec_COLOR.warn }, '暂停原因: ' + dshec_run.pauseReason)
													: null,
												dshec_run.current && dshec_run.current.prog
													? dshec_el(dshec_Tag, { color: dshec_COLOR.dim }, dshec_run.current.prog.join('/'))
													: null,
												dshec_run.answer
													? dshec_el(dshec_Tag, { color: dshec_COLOR.accent }, '答案 ' + dshec_run.answer)
													: null
											),
											dshec_run.current
												? dshec_el(
														'div',
														{
															style: {
																fontSize: '13px',
																lineHeight: 1.7,
																background: dshec_COLOR.bg,
																border: '1px solid ' + dshec_COLOR.line,
																borderRadius: '8px',
																padding: '9px 11px',
																marginTop: '8px',
															},
														},
														dshec_run.current.stem
												  )
												: null,
											dshec_run.stats
												? dshec_el(
														dshec_Dim,
														null,
														'已处理 ' +
															dshec_run.stats.handled +
															' · 已验证 ' +
															dshec_run.stats.verified +
															' · 失败 ' +
															dshec_run.stats.failed +
															(dshec_run.budget
																? dshec_run.budget.remainingTokens === null
																	? ' · token 不限'
																	: ' · 剩余 token ' + dshec_run.budget.remainingTokens
																: '')
												  )
												: null,
											(dshec_run.history || []).filter(function (h) { return h && h.needsReview; }).length
												? dshec_el(
														'div',
														{ style: { marginTop: '8px' } },
														dshec_el(
															'div',
															{ style: { fontSize: '12px', fontWeight: 600, color: dshec_COLOR.warn, marginBottom: '4px' } },
															'待确认（' +
																(dshec_run.history || []).filter(function (h) { return h && h.needsReview; }).length +
																' 题，未自动作答）'
														),
														(dshec_run.history || [])
															.filter(function (h) { return h && h.needsReview; })
															.slice(-10)
															.map(function (h, i) {
																var no = h.prog && h.prog[0] > 0 ? '第 ' + h.prog[0] + ' 题' : '上一题';
																return dshec_el(
																	'div',
																	{
																		key: i,
																		style: { fontSize: '11px', color: dshec_COLOR.dim, lineHeight: 1.7 },
																	},
																	'⏸ ' + no + ' · ' + (h.reason || '题干序号不符')
																);
															})
												  )
												: null,
											(dshec_run.recentLog || []).length
												? dshec_el(
														'div',
														{ style: { marginTop: '8px' } },
														dshec_run.recentLog.map(function (l, i) {
															return dshec_el(
																'div',
																{
																	key: i,
																	style: { fontSize: '11px', color: dshec_COLOR.dim, lineHeight: 1.7 },
																},
																'· ' + l.msg
															);
														})
												  )
												: null
									  )
									: dshec_el(dshec_Dim, null, '尚未开始。选一个配置后点「开始」。')
							
			);
		}


		let dshec_toastSeq = 0;
		function dshec_act_say(P, kind, text, action) {
			const {
				setToast,
			} = P;
			const id = ++dshec_toastSeq;
			setToast({ kind: kind, text: text, action: action || null, id: id });
			// 带撤销的提示留 10 秒；定时器只清自己那条，不误清后来的提示
			window.setTimeout(function () { setToast(function (cur) { return cur && cur.id === id ? null : cur; }); }, action ? 10000 : 4000);
		}

		async function dshec_act_doStartEngine(P) {
			const {
				setBusy, say, refreshStatus,
			} = P;
			setBusy('engine');
			const res = await dshec_call('engine.start');
			setBusy('');
			if (res.ok) {
				say('ok', '引擎已就绪 v' + (res.value && res.value.version));
				void refreshStatus();
			} else say('bad', res.error.message);
		}

		async function dshec_act_doStopEngine(P) {
			const {
				setBusy, say, refreshStatus,
			} = P;
			setBusy('engine');
			const res = await dshec_call('engine.stop');
			setBusy('');
			if (res.ok) {
				say('ok', '引擎已停止');
				void refreshStatus();
			} else say('bad', res.error.message);
		}

		/** 通用内联输入条（受控）。
		 *
		 *  刻意做成受控：值由父组件持有，本组件只负责渲染与回调。
		 *  这样有两个好处：① 测试能直接驱动，不必模拟内部 hooks；
		 *  ② 打开/关闭表单时「该带什么初值」由父组件决定，不会残留上次输入。 */
		function dshec_act_dshec_InlineInput(P, props) {
			if (!props.open) return null;
			const val = props.value == null ? '' : props.value;
			// 焦点可能被整棵重挂载带走（面板改一次状态就重建子树），
			// 表现为「输入一个字符就失焦、没法连续输入」。
			// 渲染时旧的输入框还持有焦点 —— 记下来，DOM 更新后（setTimeout）
			// 再把焦点还回去。
			// 不能用 hook：这个函数是被条件调用的渲染辅助函数，
			// 项目规约禁止在里面用 hook（hook 数量会变，切 tab 就白屏）。
			const dshec_ae = (typeof document !== 'undefined') ? document.activeElement : null;
			const dshec_tag = String(props.label == null ? '' : props.label);
			if (dshec_ae && dshec_ae.tagName === 'INPUT' && dshec_ae.getAttribute('data-dshec-inline') === dshec_tag) {
				window.setTimeout(function () {
					try {
						const el = document.querySelector('[data-dshec-inline="' + dshec_tag.replace(/"/g, '') + '"]');
						if (el && document.activeElement !== el) el.focus();
					} catch {
						/* 找不到就算了，不能因为还原焦点把面板搞崩 */
					}
				}, 0);
			}
			return dshec_el(
				'div',
				{
					style: {
						border: '1px solid ' + dshec_COLOR.accent,
						borderRadius: '9px',
						padding: '10px 12px',
						marginTop: '10px',
						background: dshec_COLOR.bg,
					},
				},
				dshec_el(
					'div',
					{ style: { fontSize: '12px', color: dshec_COLOR.dim, marginBottom: '6px' } },
					props.label
				),
				props.multiline
					? dshec_el(dshec_TextArea, {
							value: val,
							onChange: props.onChange,
							rows: props.rows || 3,
							placeholder: props.placeholder || '',
							readOnly: props.readOnly === true,
					  })
					: dshec_el(dshec_Input, {
						value: val,
						inlineTag: props.label,
						onChange: props.onChange,
						placeholder: props.placeholder || '',
						readOnly: props.readOnly === true,
					  }),
				dshec_el(
					dshec_Row,
					null,
					dshec_el(dshec_Btn, {
						label: props.okLabel || '保存',
						kind: 'primary',
						disabled: !String(val || '').trim(),
						onClick: function () {
							props.onOk(String(val).trim());
						},
					}),
					dshec_el(dshec_Btn, { label: '取消', onClick: props.onCancel })
				)
			);
		}

		/** 通用内联下拉（受控）。 */
		function dshec_act_dshec_InlineSelect(P, props) {
			if (!props.open) return null;
			const val = props.value == null ? props.defaultValue || '' : props.value;
			return dshec_el(
				'div',
				{
					style: {
						border: '1px solid ' + dshec_COLOR.accent,
						borderRadius: '9px',
						padding: '10px 12px',
						marginTop: '10px',
						background: dshec_COLOR.bg,
					},
				},
				dshec_el(
					'div',
					{ style: { fontSize: '12px', color: dshec_COLOR.dim, marginBottom: '6px' } },
					props.label
				),
				dshec_el(
					'select',
					{
						value: val,
						onChange: function (e) {
							props.onChange(e.target.value);
						},
						style: {
							width: '100%',
							padding: '7px 10px',
							borderRadius: '7px',
							border: '1px solid ' + dshec_COLOR.line,
							background: dshec_COLOR.bg,
							color: dshec_COLOR.fg,
							fontSize: '13px',
						},
					},
					(props.options || []).map(function (o) {
						const v = typeof o === 'string' ? o : o.value;
						const t = typeof o === 'string' ? o : o.label;
						return dshec_el('option', { key: v, value: v }, t);
					})
				),
				dshec_el(
					dshec_Row,
					null,
					dshec_el(dshec_Btn, {
						label: props.okLabel || '保存',
						kind: 'primary',
						onClick: function () {
							props.onOk(val);
						},
					}),
					dshec_el(dshec_Btn, { label: '取消', onClick: props.onCancel })
				)
			);
		}

		/** 模型选择器：列出 DSH 里所有可用的 provider/model。
		 *
		 * 为什么必须让用户自己选：
		 *    "自动挑第一个可用模型"在有多 provider 时是黑盒 ——
		 *    用户不知道花的是谁的钱、跑的是哪个模型。
		 *    清单来自 ctx.llm.listProviders()/listModels()，是宿主真实可用的那些。
		 */
		/** 描述「未指定模型时会自动用哪个」——与 SolverPool.pickTarget 的挑选顺序一致。 */
		function dshec_autoModelLabel(providers) {
			for (const p of providers || []) {
				const first = (p && p.models && p.models[0]) || null;
				if (first) return (p.name || p.id) + ' / ' + (first.name || first.id);
			}
			return '（当前没有可用模型）';
		}

		function dshec_act_dshec_modelPicker(P) {
			const {
				profile, capabilities, dshec_selStyle, dshec_modelRow, currentModelLabel, updateAnswerPatch,
			} = P;
			const answer = (profile && profile.answer) || {};
			const caps = capabilities || {};
			const providers = (caps.models && caps.models.providers) || [];

			if (!caps.models || !caps.models.available) {
				return dshec_el(
					dshec_Dim,
					null,
					'当前宿主没有可用模型（ctx.llm 为空）。仍可用人工或题库通道。'
				);
			}

			// 多次作答：1–5 次。超过 5 次收益很小（一致性已足够判断），token 与限流风险却线性增长
			const voteN = Math.min(5, Math.max(1, Number(answer.multiVote) || 1));
			const voters = (answer.voters || []).slice(0, voteN - 1);
			while (voters.length < voteN - 1) voters.push({ provider: '', model: '', webSearch: false });
			const mainSel = { provider: answer.provider || '', model: answer.model || '', webSearch: answer.webSearch === true };

			return dshec_el(
				'div',
				{ style: { marginBottom: '12px' } },
				dshec_el(
					'div',
					{ style: { fontSize: '13px', marginBottom: '6px' } },
					'答题模型',
					dshec_el(
						'span',
						{ style: { fontSize: '11px', color: dshec_COLOR.dim, marginLeft: '8px' } },
						'来自 DSH 模型路由，不需要另配 key'
					)
				),
				// 主答模型 + 联网，一行
				dshec_modelRow('main', '主答模型', mainSel, providers, [], function (patch) {
					updateAnswerPatch(patch);
				}),
				currentModelLabel(answer, providers),
				// 没有显式选模型时，SolverPool.pickTarget 会自动取第一个可用 provider 的第一个模型。
				// 不显示这件事的话，用户开了「多次作答 3 次」会以为在用 3 个不同模型，
				// 实际可能三个都是同一个 —— 结果全是同一份答案，却以为是三次独立验证。
				!mainSel.provider || !mainSel.model
					? dshec_el(
							dshec_Dim,
							{ style: { marginTop: '-4px', marginBottom: '4px' } },
							'未指定主模型 → 自动使用：' + dshec_autoModelLabel(providers)
					  )
					: null,

				// 多次作答次数（选择框）
				dshec_el(
					'div',
					{ style: { display: 'flex', gap: '8px', alignItems: 'center', margin: '10px 0 6px' } },
					dshec_el('span', { style: { fontSize: '13px' } }, '多次作答'),
					dshec_el(
						'select',
						{
							value: String(voteN),
							onChange: function (e) {
								const k = Number(e.target.value);
								const vs = (answer.voters || []).slice(0, Math.max(0, k - 1));
								while (vs.length < k - 1) vs.push({ provider: '', model: '', webSearch: false });
								updateAnswerPatch({ multiVote: k, voters: vs });
							},
							style: dshec_selStyle('150px'),
						},
						[1, 2, 3, 4, 5].map(function (k) {
							return dshec_el(
								'option',
								{ key: k, value: String(k) },
								k === 1 ? '1 次（只用主模型）' : k === 3 ? '3 次（推荐）' : k + ' 次'
							);
						})
					),
					dshec_el(
						'span',
						{ style: { fontSize: '11px', color: dshec_COLOR.dim } },
						voteN > 1 ? '各模型并发作答，全部一致才算高置信，否则记入待复核；token 约 ' + voteN + ' 倍' : ''
					)
				),

				// 参与模型：不能与主模型或彼此重复；留空则由主模型补答
				voters.map(function (v, i) {
					const exclude = [mainSel].concat(
						voters.filter(function (_x, j) {
							return j !== i;
						})
					);
					return dshec_modelRow('v' + i, '参与模型 ' + (i + 2), v, providers, exclude, function (patch) {
						const vs = voters.slice();
						vs[i] = Object.assign({}, vs[i], patch);
						updateAnswerPatch({ voters: vs });
					});
				}),
				voteN > 1
					? dshec_el(dshec_Dim, null, '参与模型留空时由主模型补答（即同一模型多答一次）')
					: null
			);
		}

		function dshec_act_dshec_selStyle(P, minWidth, disabled) {
			return {
				padding: '6px 9px',
				borderRadius: '7px',
				border: '1px solid ' + dshec_COLOR.line,
				background: dshec_COLOR.bg,
				color: dshec_COLOR.fg,
				fontSize: '13px',
				// 自适应：下拉框不用固定宽度，改成「可收缩 + 封顶」。
				// 窄面板里字号与选项名会把固定宽度撑破，同行元素被挤出可见区。
				flex: '1 1 ' + minWidth,
				minWidth: minWidth,
				maxWidth: '100%',
				boxSizing: 'border-box',
				opacity: disabled ? 0.5 : 1,
			};
		}

		/** 一行：标签 + provider + model + 联网开关。exclude 里的模型不出现在下拉中。 */
		function dshec_act_dshec_modelRow(P, key, label, cur, providers, exclude, onPatch) {
			const {
				dshec_selStyle,
			} = P;
			const isMain = key === 'main';
			const curProvider = cur.provider || '';
			const curModel = cur.model || '';
			const providerEntry = providers.find(function (p) {
				return p.id === curProvider;
			});
			const taken = function (m) {
				return exclude.some(function (x) {
					return x && x.provider === curProvider && x.model === m.id && m.id !== curModel;
				});
			};
			const modelOptions = ((providerEntry && providerEntry.models) || []).filter(function (m) {
				return !taken(m);
			});
			return dshec_el(
				'div',
				// 不锁 nowrap：这一行是「标签 + provider + model + 联网开关」四段，
				// 面板收窄（一级侧栏收起成 56px rail）时排不下会直接横向溢出、把右侧开关切掉；
				// 允许换行后开关落到下一行，仍可点。
				{ key: key, style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '6px' } },
				dshec_el('span', { style: { fontSize: '12px', color: dshec_COLOR.dim, minWidth: '70px' } }, label),
				dshec_el(
					'select',
					{
						value: curProvider,
						onChange: function (e) {
							// provider 与 model 一次改：分两次调会被 stale closure 吞掉前一次
							onPatch({ provider: e.target.value, model: '' });
						},
						style: dshec_selStyle('140px'),
					},
					dshec_el('option', { value: '' }, isMain ? '自动（第一个可用）' : '（不选，主模型补答）'),
					providers.map(function (p) {
						return dshec_el('option', { key: p.id, value: p.id }, p.name + '（' + p.id + '）');
					})
				),
				dshec_el(
					'select',
					{
						value: curModel,
						disabled: !curProvider,
						onChange: function (e) {
							onPatch({ model: e.target.value });
						},
						style: dshec_selStyle('170px', !curProvider),
					},
					dshec_el('option', { value: '' }, curProvider ? (isMain ? '自动（该 provider 第一个）' : '请选择模型') : '先选 provider'),
					modelOptions.map(function (m) {
						return dshec_el('option', { key: m.id, value: m.id }, m.name || m.id);
					})
				),
				dshec_el(
					'label',
					{ style: { fontSize: '12px', display: 'flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap', cursor: 'pointer' } },
					dshec_el('input', {
						type: 'checkbox',
						checked: cur.webSearch === true,
						onChange: function (e) {
							onPatch({ webSearch: e.target.checked });
						},
					}),
					'允许联网'
				)
			);
		}

		/** 显示「实际会用哪个」—— 选了自动也要让用户知道落地目标。 */
		function dshec_act_currentModelLabel(P, answer, providers) {
			if (answer.provider && answer.model) {
				return dshec_el(dshec_Dim, null, '当前：' + answer.provider + ' / ' + answer.model);
			}
			if (answer.provider) {
				const p = providers.find(function (x) {
					return x.id === answer.provider;
				});
				const first = p && p.models && p.models[0];
				return dshec_el(
					dshec_Dim,
					null,
					'当前：' + answer.provider + ' / ' + (first ? first.id : '（该 provider 无可用模型）')
				);
			}
			const firstProvider = providers[0];
			const firstModel = firstProvider && firstProvider.models && firstProvider.models[0];
			return dshec_el(
				dshec_Dim,
				null,
				firstProvider
					? '当前：自动 → ' + firstProvider.id + ' / ' + (firstModel ? firstModel.id : '?')
					: '当前：没有可用模型'
			);
		}

		/** 答题页形态选择。
		 *
		 *  两种真实场景：
		 *    paged —— 单页单题：一题一页，有「下一题」按钮，能用题号验证翻页
		 *    multi —— 单页多题：整页多题，按题坐标滚动定位，没有翻页按钮
		 *  这不是"高级选项"，是选错就直接跑不通的核心设置，所以放在区域页显眼处。
		 */
		function dshec_act_dshec_navMode(P) {
			const {
				profile, updateNav,
			} = P;
			const nav = (profile && profile.navigation) || {};
			// scroll 是历史取值，与 multi 同义（整页多题），这里统一归一
			const mode = nav.mode === 'multi' || nav.mode === 'scroll' ? 'multi' : 'paged';
			return dshec_el(
				'div',
				{ style: { marginBottom: '12px' } },
				dshec_el(
					'div',
					{ style: { fontSize: '13px', fontWeight: 600, marginBottom: '4px' } },
					'答题页形态',
					dshec_el(
						'span',
						{ style: { fontSize: '11px', color: dshec_COLOR.dim, marginLeft: '8px' } },
						'选错会跑不通，务必按实际界面选'
					)
				),
				dshec_el(
					dshec_Row,
					null,
					dshec_el(
						'button',
						{
							type: 'button',
							onClick: function () {
								updateNav({ mode: 'paged' });
							},
							style: {
								padding: '6px 14px',
								borderRadius: '7px',
								border: '1px solid ' + (mode === 'paged' ? dshec_COLOR.accent : dshec_COLOR.line),
								background: mode === 'paged' ? dshec_COLOR.accent : 'transparent',
								color: mode === 'paged' ? '#fff' : dshec_COLOR.fg,
								cursor: 'pointer',
								fontSize: '12px',
							},
						},
						'单页单题'
					),
					dshec_el(
						'button',
						{
							type: 'button',
							onClick: function () {
								updateNav({ mode: 'multi' });
							},
							style: {
								padding: '6px 14px',
								borderRadius: '7px',
								border: '1px solid ' + (mode === 'multi' ? dshec_COLOR.accent : dshec_COLOR.line),
								background: mode === 'multi' ? dshec_COLOR.accent : 'transparent',
								color: mode === 'multi' ? '#fff' : dshec_COLOR.fg,
								cursor: 'pointer',
								fontSize: '12px',
							},
						},
						'单页多题'
					)
				),
				dshec_el(
					dshec_Dim,
					null,
					mode === 'multi'
						? '整页有多道题、没有翻页按钮时用这个。程序会按每道题的坐标滚动定位后作答，不需要圈选区域。'
						: '一题一页、有「下一题」按钮时用这个。可在下方把按钮圈成 next 角色以获得题号级验证。'
				)
			);
		}

		/**
		 * 考试界面类型（桌面 / 网页）+ DOM 补救开关。
		 *
		 * 为什么要区分：桌面和网页走的是**同一套**截屏+OCR+点击链路
		 * （网页窗口对引擎来说就是一块屏幕区域）。区别只在：
		 * 网页多一个"用 DOM 补精度"的选项。
		 *
		 * 为什么 DOM 是可选补救而不是默认：
		 * 连 CDP 要求用户自己用 --remote-debugging-port 启动浏览器；
		 * 不开启时插件只用 OCR，完全正常。
		 */
		function dshec_act_dshec_channelMode(P) { // dsh-skip-func-length: 通道选择块含局部切换函数且有源码契约测试，保持一体
			const {
				busy, profile, setProfile, browserProbe, browsers, browserId, setBrowserId, doProbeBrowser,
			} = P;
			const ch = profile && profile.channel === 'web' ? 'web' : 'screen';
			const domOn = !!(profile && profile.answer && profile.answer.domAssist);

			function setCh(v) {
				setProfile(function (prev) {
					if (!prev) return prev;
					return Object.assign({}, prev, { channel: v });
				});
			}

			function toggleDom() {
				setProfile(function (prev) {
					if (!prev) return prev;
					const answer = Object.assign({}, prev.answer || {});
					answer.domAssist = !answer.domAssist;
					return Object.assign({}, prev, { answer: answer });
				});
			}

			// 与 dshec_Btn 的默认样式完全一致（与「圈选一块区域」同款）
			function btnStyle(on) {
				return {
					padding: '6px 14px',
					borderRadius: '7px',
					border: '1px solid ' + (on ? dshec_COLOR.accent : dshec_COLOR.line),
					background: on ? dshec_COLOR.accent : 'transparent',
					color: on ? '#fff' : dshec_COLOR.fg,
					cursor: 'pointer',
					fontSize: '13px',
				};
			}

			return dshec_el(
				'div',
				{ style: { marginBottom: '14px' } },

				// 标题
				dshec_el(
					'div',
					{ style: { fontSize: '13px', fontWeight: 600, marginBottom: '6px' } },
					'考试界面'
				),

				// 两个切换按钮
				dshec_el(
					'div',
					{ style: { display: 'flex', gap: '8px', marginBottom: '6px' } },
					dshec_el(
						'button',
						{ type: 'button', onClick: function () { setCh('screen'); }, style: btnStyle(ch === 'screen') },
						'桌面程序'
					),
					dshec_el(
						'button',
						{ type: 'button', onClick: function () { setCh('web'); }, style: btnStyle(ch === 'web') },
						'网页（浏览器里）'
					)
				),

				// 说明
				dshec_el(
					dshec_Dim,
					null,
					ch === 'web'
						? '网页与桌面走同一套识别（截屏+OCR+点击）。网页可额外用 DOM 补精度。'
						: '桌面程序用截屏+OCR，不需要浏览器。'
				),

				// ── DOM 补救（仅网页模式）──────────────────────────
				ch === 'web'
					? dshec_el(
						'div',
						{
							style: {
								marginTop: '10px',
								paddingTop: '10px',
								borderTop: '1px solid ' + dshec_COLOR.line,
							},
						},

						// 开关
						dshec_el(
							'button',
							{ type: 'button', onClick: toggleDom, style: btnStyle(domOn) },
							domOn ? 'DOM 补救：已开启（点击关闭）' : 'DOM 补救：未开启（点击开启）'
						),

						// 说明
						dshec_el(
							'div',
							{ style: { fontSize: '11px', color: dshec_COLOR.dim, marginTop: '4px', lineHeight: 1.7 } },
							'开启后：先用 OCR 识别，只在结果可疑（题干缺失、选项异常、有噪声）时，' +
								'才连浏览器读 DOM 校正。连不上会自动回退到 OCR，不影响答题。'
						),

						// 选浏览器
						browsers.length > 0
							? dshec_el(
								'div',
								{ style: { marginTop: '10px', marginBottom: '6px' } },
								dshec_el('div', { style: { fontSize: '12px', color: dshec_COLOR.dim, marginBottom: '4px' } }, '用哪个浏览器考试'),
								dshec_el(
									'select',
									{
										value: browserId || '',
										onChange: function (e) {
											setBrowserId(e.target.value);
										},
										style: {
											padding: '5px 9px',
											borderRadius: '7px',
											border: '1px solid ' + dshec_COLOR.line,
											background: dshec_COLOR.bg,
											color: dshec_COLOR.fg,
											fontSize: '12px',
										},
									},
									browsers.map(function (b) {
										return dshec_el('option', { key: b.id, value: b.id }, b.name);
									})
								)
							  )
								: dshec_el(
									dshec_Dim,
									null,
									'没检测到 Chrome / Edge / Brave。装一个，或用「桌面程序」模式。'
								  ),

						// 明确告知：考试系统必须在这个新窗口里开
						dshec_el(
							'div',
							{ style: { fontSize: '11px', color: dshec_COLOR.warn, lineHeight: 1.7, marginTop: '8px' } },
							'点下面按钮会新开一个浏览器窗口（独立配置，不碰你日常的书签和登录）。' +
								'请在打开的浏览器窗口里打开考试系统并登录 —— 只有它带调试端口。' +
								'你平时用的浏览器窗口读不到 DOM。'
						),

						// 启动按钮
						dshec_el(
							'div',
							{ style: { marginTop: '8px' } },
							dshec_Btn({ label: '启动并检测浏览器', busy: busy === 'probe', onClick: doProbeBrowser })
						),

						// 探测结果
						browserProbe
							? dshec_el(
								'div',
								{
									style: {
										fontSize: '11px',
										marginTop: '6px',
										lineHeight: 1.7,
										color: browserProbe.ok ? dshec_COLOR.ok : dshec_COLOR.warn,
									},
								},
								browserProbe.ok
									? '已连上：' + (browserProbe.title || browserProbe.url || '')
									: browserProbe.reason || '未检测到'
							  )
								: null
					  )
						: null
		);
		}

		/** 改 navigation 段（函数式更新，避免 stale closure）。 */
		function dshec_act_updateNav(P, patch) {
			const {
				setProfile,
			} = P;
			setProfile(function (prev) {
				if (!prev) return prev;
				return Object.assign({}, prev, {
					navigation: Object.assign({ mode: 'paged', scrollStepPx: 520, maxScrollPerQuestion: 6 }, prev.navigation || {}, patch),
				});
			});
		}

		/** 改 filters 段（函数式更新，与 updateNav 同模式）。 */
		function dshec_act_updateFilters(P, patch) {
			const {
				setProfile,
			} = P;
			setProfile(function (prev) {
				if (!prev) return prev;
				return Object.assign({}, prev, {
					filters: Object.assign({ nonQuestionKeywords: [] }, prev.filters || {}, patch),
				});
			});
		}

		/**
		 * 非考题关键词表编辑器：姓名/部门/工号这类混入候选组的字段关键词。
		 * 留空 = 不过滤（见 zones.js emptyProfile 的默认值与注释）。
		 * 标签式编辑：已有词展示为可删除的小块，下面一个输入框 + 回车/按钮添加新词。
		 */
		function dshec_act_dshec_filterKeywords(P) {
			const {
				profile, updateFilters,
			} = P;
			const filters = (profile && profile.filters) || {};
			const words = Array.isArray(filters.nonQuestionKeywords) ? filters.nonQuestionKeywords : [];

			function addWord(raw) {
				const w = String(raw || '').trim();
				if (!w || words.includes(w)) return;
				updateFilters({ nonQuestionKeywords: words.concat([w]) });
			}
			function removeWord(w) {
				updateFilters({ nonQuestionKeywords: words.filter(function (x) { return x !== w; }) });
			}

			let draft = '';
			return dshec_el(
				'div',
				{ style: { marginBottom: '12px' } },
				dshec_el(
					'div',
					{ style: { fontSize: '13px', fontWeight: 600, marginBottom: '4px' } },
					'非考题字段关键词',
					dshec_el(
						'span',
						{ style: { fontSize: '11px', color: dshec_COLOR.dim, marginLeft: '8px' } },
						'姓名/部门/工号这类混入候选组的字段，命中关键词的候选组会被过滤掉；留空 = 不过滤'
					)
				),
				dshec_el(
					'div',
					{ style: { display: 'flex', flexWrap: 'wrap', gap: '6px', marginBottom: '8px' } },
					words.length
						? words.map(function (w) {
							return dshec_el(
								'span',
								{
									key: w,
									style: {
										display: 'inline-flex',
										alignItems: 'center',
										gap: '4px',
										padding: '3px 8px',
										borderRadius: '999px',
										border: '1px solid ' + dshec_COLOR.line,
										background: dshec_COLOR.bg,
										fontSize: '12px',
									},
								},
								w,
								dshec_el(
									'button',
									{
										type: 'button',
										onClick: function () {
											removeWord(w);
										},
										style: {
											border: 'none',
											background: 'transparent',
											color: dshec_COLOR.dim,
											cursor: 'pointer',
											fontSize: '12px',
											padding: '0',
											lineHeight: 1,
										},
										title: '删除',
									},
									'×'
								)
							);
						})
						: dshec_el(dshec_Dim, null, '（空，不过滤任何候选）')
				),
				dshec_el(
					dshec_Row,
					null,
					dshec_el('input', {
						type: 'text',
						placeholder: '输入关键词后按回车添加，如：部门',
						onChange: function (e) {
							draft = e.target.value;
						},
						onKeyDown: function (e) {
							if (e.key === 'Enter') {
								e.preventDefault();
								addWord(e.target.value);
								e.target.value = '';
								draft = '';
							}
						},
						style: {
							// 自适应：面板收窄（一级侧栏收起成 56px rail）时固定宽度会与同行文字/按钮抢空间，
							// 改成占满可用宽度再封顶，宽容器里也不会被拉成一条细长框。
							width: '100%',
							maxWidth: '220px',
							boxSizing: 'border-box',
							padding: '6px 9px',
							borderRadius: '7px',
							border: '1px solid ' + dshec_COLOR.line,
							background: dshec_COLOR.bg,
							color: dshec_COLOR.fg,
							fontSize: '13px',
						},
					}),
					dshec_el(
						'button',
						{
							type: 'button',
							onClick: function (e) {
								const input = e.target.previousSibling;
								const v = input && 'value' in input ? input.value : draft;
								addWord(v);
								if (input && 'value' in input) input.value = '';
							},
							style: {
								padding: '6px 14px',
								borderRadius: '7px',
								border: '1px solid ' + dshec_COLOR.line,
								background: 'transparent',
								color: dshec_COLOR.fg,
								cursor: 'pointer',
								fontSize: '12px',
							},
						},
						'添加'
					)
				)
			);
		}

		/** 数字/布尔设置项。直接改 profile.answer，点保存才落盘。 */
		function dshec_act_dshec_num(P, key, label, hint, kind, extra) {
			const {
				profile, updateAnswer,
			} = P;
			const answer = (profile && profile.answer) || {};
			const cur = answer[key];
			const ex = extra || {};

			if (kind === 'bool') {
				const on = cur === true;
				return dshec_el(
					dshec_Row,
					null,
					dshec_el(
						'button',
						{
							type: 'button',
							onClick: function () {
								updateAnswer(key, !on);
							},
							style: {
								padding: '6px 14px',
								borderRadius: '7px',
								border: '1px solid ' + (on ? dshec_COLOR.ok : dshec_COLOR.line),
								background: on ? dshec_COLOR.ok : 'transparent',
								color: on ? '#fff' : dshec_COLOR.fg,
								cursor: 'pointer',
								fontSize: '13px',
								minWidth: '64px',
							},
						},
						on ? '已开启' : '已关闭'
					),
					dshec_el('span', { style: { fontSize: '13px' } }, label),
					dshec_el('span', { style: { fontSize: '11px', color: dshec_COLOR.dim } }, hint || '')
				);
			}

			// 显示值 = 配置里有就用配置的，没有就用运行期默认值。
			// 绝不留空：空框 + number 输入在用户点箭头时会把 min 写进配置，
			// 而那个值与运行期兜底并不相同（如并发 3 → 1、超时 60 → 10）。
			const fallback = dshec_answerDefault(key);
			const shown = cur != null ? cur : fallback;
			const isDefault = cur == null && fallback !== undefined;

			// 0 在这个面板里有「不限」语义（perQuestionSeconds / totalMinutes），
			// 不在框旁写明的话，用户看到 0 会以为「立刻超时」。
			const zeroMeansUnlimited = key === 'perQuestionSeconds' || key === 'totalMinutes';
			const defaultNote = isDefault && fallback !== undefined
				? '默认 ' + fallback + (zeroMeansUnlimited && fallback === 0 ? '（0 = 不限）' : '')
				: zeroMeansUnlimited
					? '0 = 不限'
					: '';

			return dshec_el(
				'div',
				{ style: { marginBottom: '10px' } },
				dshec_el(
					'div',
					{ style: { fontSize: '13px', marginBottom: '3px' } },
					label,
					dshec_el('span', { style: { fontSize: '11px', color: dshec_COLOR.dim, marginLeft: '8px' } }, hint || ''),
					defaultNote
						? dshec_el(
								'span',
								{ style: { fontSize: '11px', color: dshec_COLOR.ok, marginLeft: '8px' } },
								defaultNote
						  )
						: null
				),
				dshec_el('input', {
					type: 'number',
					value: shown == null ? '' : String(shown),
					step: ex.step == null ? 1 : ex.step,
					min: ex.min,
					max: ex.max,
					onChange: function (e) {
						const n = Number(e.target.value);
						updateAnswer(key, Number.isFinite(n) ? n : '');
					},
					style: {
						// 自适应：面板收窄（一级侧栏收起成 56px rail）时固定宽度会与同行文字/按钮抢空间，
						// 改成占满可用宽度再封顶，宽容器里也不会被拉成一条细长框。
						width: '100%',
						maxWidth: '180px',
						boxSizing: 'border-box',
						padding: '6px 9px',
						borderRadius: '7px',
						border: '1px solid ' + dshec_COLOR.line,
						background: dshec_COLOR.bg,
						color: dshec_COLOR.fg,
						fontSize: '13px',
					},
				})
			);
		}

		/** 提示词编辑项。 */
		function dshec_act_dshec_prompt(P, key, label, hint, rows) {
			const {
				profile, setProfile,
			} = P;
			const prompts = (profile && profile.prompts) || {};
			return dshec_el(
				'div',
				{ style: { marginBottom: '14px' } },
				dshec_el('div', { style: { fontSize: '13px', fontWeight: 500, marginBottom: '2px' } }, label),
				dshec_el('div', { style: { fontSize: '11px', color: dshec_COLOR.dim, marginBottom: '5px' } }, hint),
				dshec_el(dshec_TextArea, {
					value: prompts[key] || '',
					rows: rows || 4,
					placeholder: '留空则使用内置默认提示词',
					onChange: function (v) {
						// 必须函数式更新：这里用闭包里的 profile 快照，
						// 与同一帧内其它字段的改动会互相覆盖（stale closure）。
						setProfile(function (prev) {
							if (!prev) return prev;
							return Object.assign({}, prev, {
								prompts: Object.assign({}, prev.prompts || {}, { [key]: v }),
							});
						});
					},
				})
			);
		}

		/** 改 answer 的某个字段（不落盘）。
		 *
		 *  必须用函数式更新：早期写成 setProfile({...profile, ...})，
		 *  连调两次时第二次基于同一份**旧的 profile 快照**覆盖，
		 *  会把第一次的改动写回旧值 —— 表现为"选了 provider 但存不上"。
		 *  这是 React 里典型的 stale closure。
		 */
		function dshec_act_updateAnswer(P, key, val) {
			const {
				setProfile,
			} = P;
			setProfile(function (prev) {
				if (!prev) return prev;
				return Object.assign({}, prev, {
					answer: Object.assign({}, prev.answer || {}, { [key]: val }),
				});
			});
		}

		/** 一次改多个 answer 字段（换 provider 时要同时清 model）。 */
		function dshec_act_updateAnswerPatch(P, patch) {
			const {
				setProfile,
			} = P;
			setProfile(function (prev) {
				if (!prev) return prev;
				return Object.assign({}, prev, {
					answer: Object.assign({}, prev.answer || {}, patch),
				});
			});
		}


		async function dshec_act_doDeleteProfile(P) {
			const {
				activeId, setConfirmDelete,
			} = P;
			if (!activeId) return;
			// 删除不可撤销，走两步确认（内联，不用 window.confirm —— DSH 里它也是禁用的）
			setConfirmDelete(true);
		}

		async function dshec_act_confirmDeleteProfile(P) {
			const {
				profiles, activeId, setActiveId, setProfile, setConfirmDelete, say, refreshProfiles,
			} = P;
			setConfirmDelete(false);
			const res = await dshec_call('profiles.delete', { id: activeId });
			if (res.ok && res.value && res.value.deleted) {
				say('ok', '已删除该配置');
				setActiveId(null);
				setProfile(null);
				await refreshProfiles();
			} else {
				say('bad', (res.error && res.error.message) || '删除失败');
			}
		}

		async function dshec_act_doCreateProfile(P) {
			const {
				setCreatingProfile, setNewProfileName,
			} = P;
			// 不再用 window.prompt：DSH 里它是静默失效的
			setNewProfileName('新建考试配置');
			setCreatingProfile(true);
		}

		async function dshec_act_confirmCreateProfile(P, name) {
			const {
				profiles, setActiveId, setCreatingProfile, say, refreshProfiles,
			} = P;
			setCreatingProfile(false);
			if (!name) return;
			// 一律创建空白配置：区域必须由用户自己圈，
			// 程序替他选全屏只会把桌面杂物一起截进 OCR
			const res = await dshec_call('profiles.create', { name: name });
			if (res.ok) {
				say('ok', '已创建：' + res.value.name + '，请接着圈选识别区域');
				await refreshProfiles();
				setActiveId(res.value.id);
			} else {
				say('bad', res.error.message);
			}
		}

		/** 圈选一块区域，然后让用户指派角色。 */
		/** 自动识别区域：按配置里的目标窗口标题截图 → OCR → 版面分析。
		 *  结果与现有区域合并（手动圈选的不会被覆盖）并直接保存；
		 *  用户随后可用「全屏预览」确认，不对的再手动圈选修正。 */
		async function dshec_act_doDetectZones(P) {
			const {
				setBusy, profile, setProfile, say,
			} = P;
			if (!profile) {
				say('warn', '先选一个配置');
				return;
			}
			const title = (profile.window && profile.window.title) || '';
			if (!title) say('warn', '未填写目标窗口标题，将按全屏识别（建议填写，窗口移动后区域仍有效）');
			setBusy('detect');
			say('warn', '正在识别版面，请保持考试界面在前台…');
			const res = await dshec_call('zones.detect', { profileId: profile.id, title: title, apply: true, engine: (profile.ocr && profile.ocr.engine) || 'auto' });
			setBusy('');
			if (!res.ok) {
				say('bad', '自动识别失败：' + res.error.message + '，请手动圈选');
				return;
			}
			const v = res.value || {};
			setProfile(function (prev) {
				return Object.assign({}, prev || {}, { zones: v.zones || [], window: title ? { title: title } : (prev && prev.window) });
			});
			const n = (v.zones || []).filter(function (z) { return z.source === 'auto'; }).length;
			const score = Math.round((Number(v.score) || 0) * 100);
			// 自动结果可能被手圈的老区域顶掉（手圈优先级更高）——
			// 不说清楚的话，用户看到的是旧区域在生效，却以为"识别不准"。
			const kept = v.keptManual || [];
			if (kept.length) {
				say('warn', '已识别 ' + n + ' 个区域，但 ' + kept.join('、') + ' 仍是你手圈的旧区域（手圈的优先）。要换成新结果，点「清除手动区域」即可自动重新识别。');
			} else if (score >= 80) say('ok', '已自动识别 ' + n + ' 个区域（完整度 ' + score + '%），请用全屏预览确认');
			else say('warn', '只识别出 ' + n + ' 个区域（完整度 ' + score + '%）' + ((v.notes || []).length ? '：' + v.notes.join('；') : '') + '，缺的请手动圈选');
		}

		async function dshec_act_doPickZone(P) {
			const {
				setBusy, profile, zoneMeta, setPendingZone, setPendingRole, say,
			} = P;
			if (!profile) {
				say('warn', '先选一个配置');
				return;
			}
			setBusy('pick');
			say('warn', '即将弹出全屏圈选窗口：拖拽画框，Enter 保存，Esc 取消');
			const res = await dshec_call('zones.pick');
			setBusy('');
			if (!res.ok) {
				say('bad', res.error.message);
				return;
			}
			if (!res.value || res.value.ok === false) {
				// 区分"用户主动取消"和"没圈到"：取消不该弹警告
				if (res.value && res.value.cancelled) {
					say('ok', '已取消圈选');
				} else {
					say('warn', '未圈选（或区域过小）');
				}
				return;
			}
			// 存下待指派区域，交给面板里的下拉表单
			setPendingZone(res.value);
			const roles = zoneMeta.roles || [];
			setPendingRole(profile.zones && profile.zones.length === 0 ? 'question' : roles[1] || 'options');
		}

		/** 待指派区域 → 确认后写入 profile。 */
		function dshec_act_confirmAssignRole(P, role) {
			const {
				profile, setProfile, setPreview, setPreviewInfo, setPreviewRole, pendingZone,
				setPendingZone, say,
			} = P;
			if (!pendingZone || !role) return;
			const box = pendingZone.box;
			const display = pendingZone.display;
			// 必须用函数式更新：setProfile(next) 里的 next 基于渲染时的旧 profile 快照，
			// 若其间有其他更新（比如刚改过设置），就会把那些改动覆盖掉。
			setProfile(function (prev) {
				const base = prev || { zones: [] };
				return Object.assign({}, base, {
					display: display || base.display,
					zones: (base.zones || []).concat([{ role: role, x: box.x, y: box.y, w: box.w, h: box.h, source: 'manual' }]),
				});
			});
			setPendingZone(null);
			// 圈完立刻截图。
			// 为什么要立刻截：区域刚圈好时，考试界面就在那个位置；
			// 等用户之后再去点预览，界面可能已经翻页/滚动，截出来的不是当初那块。
			// 这张图供面板/诊断复用，省掉一次重复截图。
			void (async function () {
				try {
					const shot = await dshec_call('screen.previewCached', {
						region: [box.x, box.y, box.w, box.h],
						maxWidth: 720,
						name: 'zone-' + role,
					});
					if (shot.ok && shot.value && shot.value.dataUrl) {
						setPreview(shot.value.dataUrl);
						setPreviewInfo({
							role: role,
							region: [box.x, box.y, box.w, box.h],
							w: shot.value.w,
							h: shot.value.h,
						});
						setPreviewRole(role);
					}
				} catch (err) {
					/* 截图失败不影响圈选本身 */
				}
			})();
		
			say('ok', '已添加区域 ' + role + '，记得点保存');
		}

		/** 清除手动圈选的区域后立刻重新自动识别（手圈的优先级更高，不清掉新结果用不上）。 */
		async function dshec_act_doClearManualZones(P) {
			const { setBusy, profile, setProfile, say } = P;
			if (!profile) return;
			setBusy('detect');
			const res = await dshec_call('zones.clearManual', { profileId: profile.id });
			setBusy('');
			if (!res.ok) {
				say('bad', '清除失败：' + res.error.message);
				return;
			}
			const next = res.value.profile;
			setProfile(next);
			say('ok', '已清除手动区域：' + ((res.value.removed || []).join('、') || '无') + '，正在重新识别…');
			await dshec_act_doDetectZones(Object.assign({}, P, { profile: next }));
		}

		async function dshec_act_doRemoveZone(P, idx) {
			const {
				profile, setProfile,
			} = P;
			if (!profile) return;
			const zones = (profile.zones || []).slice();
			zones.splice(idx, 1);
			setProfile(Object.assign({}, profile, { zones: zones }));
		}

		async function dshec_act_doSave(P) {
			const {
				setBusy, profiles, profile, setWarnings, say, refreshProfiles,
			} = P;
			if (!profile) return;
			setBusy('save');
			const res = await dshec_call('profiles.save', { profile: profile, allowInvalid: true });
			setBusy('');
			if (res.ok) {
				const val = res.value || {};
				const errors = val.errors || [];
				setWarnings(errors.concat(val.warnings || []));
				// 区域没配好也算存下去了，但要点明，否则用户以为区域已就绪
				if (errors.length) say('warn', '已保存，但区域组校验未通过：' + errors[0]);
				else say('ok', '已保存');
				void refreshProfiles();
			} else {
				const details = res.error.details || {};
				setWarnings((details.errors || []).concat(details.warnings || []));
				say('bad', res.error.message);
			}
		}

		/** 当前要读的区域（区域预览选中范围时用）。 */
		function dshec_act_currentReadRegion(P) {
			const {
				profile, previewRole, unionOfZones,
			} = P;
			const role = previewRole || '__all__';
			if (role === '__all__') {
				return unionOfZones(profile && profile.zones, ['all', 'question', 'options', 'figure']);
			}
			const z = (profile && profile.zones || []).find(function (x) {
				return x.role === role;
			});
			return z ? [z.x, z.y, z.w, z.h] : null;
		}

		/** 取多个角色的并集区域（屏幕坐标）。用于“整个识别范围”。 */
		function dshec_act_unionOfZones(P, zones, roles) {
			const picked = [];
			(roles || []).forEach(function (r) {
				const z = (zones || []).find(function (x) {
					return x.role === r;
				});
				if (z) picked.push(z);
			});
			if (picked.length === 0) return null;
			if (picked.length === 1) return [picked[0].x, picked[0].y, picked[0].w, picked[0].h];
			const x1 = Math.min.apply(
				null,
				picked.map(function (z) {
					return z.x;
				})
			);
			const y1 = Math.min.apply(
				null,
				picked.map(function (z) {
					return z.y;
				})
			);
			const x2 = Math.max.apply(
				null,
				picked.map(function (z) {
					return z.x + z.w;
				})
			);
			const y2 = Math.max.apply(
				null,
				picked.map(function (z) {
					return z.y + z.h;
				})
			);
			return [x1, y1, x2 - x1, y2 - y1];
		}

		function dshec_act_mountOverlayIfNeeded(P) {
			const {
				overlayRef,
			} = P;
			if (overlayRef.current) return;
			try {
				// 延迟 require：悬浮窗只在需要时加载，不拖慢首屏
				const mod = window.__DSHEC_OVERLAY__;
				if (mod && typeof mod.mountOverlay === 'function') {
					overlayRef.current = mod.mountOverlay({});
				}
			} catch {
				/* 悬浮窗失败不能影响主流程 */
			}
		}

		function dshec_act_unmountOverlay(P) {
			const {
				overlayRef,
			} = P;
			if (!overlayRef.current) return;
			try {
				overlayRef.current();
			} catch {
				/* ignore */
			}
			overlayRef.current = null;
		}

		async function dshec_act_doRunStart(P) {
			const {
				setBusy, activeId, runMode, say, refreshRun, mountOverlayIfNeeded,
			} = P;
			if (!activeId) {
				say('warn', '先选一个配置');
				return;
			}
			setBusy('run');
			const res = await dshec_call('run.start', { profileId: activeId, mode: runMode });
			setBusy('');
			if (res.ok) {
				// 顶层原生悬浮窗已接管状态显示（DSH 此时已最小化）。
				// 不要再挂页面内悬浮窗：DSH 恢复后会出现两个重叠的框，
				// 而且页内那个在 DSH 最小化时根本没人看得见。
				const native = res.value.overlay === 'native';
				say(
					'ok',
					'已开始（' +
						res.value.mode +
						'）' +
						(native ? ' — DSH 已最小化，状态见右下角悬浮窗' : ' — 注意：悬浮窗未能显示，请回面板查看状态')
				);
				if (!native) mountOverlayIfNeeded();
				void refreshRun();
			} else say('bad', res.error.message);
		}

		async function dshec_act_doRunPause(P) {
			const {
				setBusy, say, refreshRun,
			} = P;
			setBusy('run');
			const res = await dshec_call('run.pause', {});
			setBusy('');
			if (res.ok) say('ok', '已暂停');
			else say('bad', res.error.message);
			void refreshRun();
		}

		async function dshec_act_doRunResume(P) {
			const {
				setBusy, say, refreshRun,
			} = P;
			setBusy('run');
			const res = await dshec_call('run.resume', {});
			setBusy('');
			if (res.ok) say('ok', '已恢复');
			else say('bad', res.error.message);
			void refreshRun();
		}

		async function dshec_act_doRunStop(P) {
			const {
				setBusy, say, refreshRun, unmountOverlay,
			} = P;
			setBusy('run');
			const res = await dshec_call('run.stop', {});
			setBusy('');
			if (res.ok) say('ok', '已停止');
			else say('bad', res.error.message);
			unmountOverlay();
			void refreshRun();
		}

		/** 急停：不依赖任何状态，永远可用。 */
		async function dshec_act_doPanic(P) {
			const {
				setBusy, say, refreshRun, unmountOverlay,
			} = P;
			setBusy('panic');
			const res = await dshec_call('panic');
			setBusy('');
			if (res.ok) say('warn', '已急停');
			else say('bad', res.error.message);
			// panic 后运行已停，悬浮窗留着只会误导
			unmountOverlay();
			void refreshRun();
		}

		async function dshec_act_doConfirmSubmit(P) {
			const {
				setBusy, say, refreshRun,
			} = P;
			setBusy('submit');
			const res = await dshec_call('run.confirmSubmit', { reason: 'panel-confirmed' });
			setBusy('');
			if (res.ok) say('warn', '已允许本次交卷（仅本次运行有效）');
			else say('bad', res.error.message);
			void refreshRun();
		}

		async function dshec_act_confirmCreateBank(P, name) {
			const {
				banks, setBankId, setCreatingBank, say, loadBanks,
			} = P;
			setCreatingBank(false);
			if (!name) return;
			const res = await dshec_call('banks.create', { name: name });
			if (res.ok) {
				say('ok', '已创建题库：' + res.value.name);
				await loadBanks();
				setBankId(res.value.id);
			} else say('bad', res.error.message);
		}

		async function dshec_act_confirmDeleteBankNow(P) {
			const {
				banks, bankId, setBankId, setBankDetail, setConfirmDeleteBank, say, loadBanks,
			} = P;
			setConfirmDeleteBank(false);
			if (!bankId) return;
			const res = await dshec_call('banks.delete', { id: bankId });
			if (res.ok && res.value.deleted) {
				say('ok', '题库已删除');
				setBankId(null);
				setBankDetail(null);
				await loadBanks();
			} else say('bad', (res.error && res.error.message) || '删除失败');
		}

		/** 把题库挂到当前配置上（供运行页使用）。 */
		function dshec_act_toggleBankInProfile(P, id) {
			const {
				setProfile,
			} = P;
			setProfile(function (prev) {
				if (!prev) return prev;
				const answer = Object.assign({}, prev.answer || {});
				const ids = Array.isArray(answer.bankIds) ? answer.bankIds.slice() : [];
				const i = ids.indexOf(id);
				if (i >= 0) ids.splice(i, 1);
				else ids.push(id);
				answer.bankIds = ids;
				return Object.assign({}, prev, { answer });
				});
		}

		/**
		 * 全屏预览：DSH 让开，在真实屏幕上把区域框和 OCR 结果都展示出来。
		 *
		 * 为什么要有它：面板内的缩略图是被 DSH 自己挡住的，
		 * 看的是「被挡住的那一块」—— 等于没预览。
		 * 所以要 DSH 让开，在全屏画面上确认框选对不对。
		 */
		async function dshec_act_doFullPreview(P) {
			const {
				setBusy, profile, preview, say,
			} = P;
			if (!profile) {
				say('warn', '先选一个配置');
				return;
			}
			setBusy('full-preview');
			say('ok', '即将全屏预览：DSH 会先最小化，Esc 或右键退出');
			const res = await dshec_call('zones.preview', {
				zones: profile.zones || [],
				title: (profile.window && profile.window.title) || (profile.target && profile.target.title) || '',
				engine: (profile.ocr && profile.ocr.engine) || 'auto',
			});
			setBusy('');
			if (!res.ok) {
				say('bad', res.error.message);
				return;
			}
			if (res.value && res.value.dismissed) say('ok', '已退出预览');
		}

		/** 检测浏览器 DOM 通道是否可用。只读探测，不改任何状态。 */
		async function dshec_act_doProbeBrowser(P) {
			const {
				setBusy, setBrowserProbe, browserId,
			} = P;
			setBusy('probe');
			const res = await dshec_call('browser.probe', { browserId: browserId });
			setBusy('');
			if (res.ok) setBrowserProbe(res.value);
			else setBrowserProbe({ ok: false, reason: res.error.message });
		}

		async function dshec_act_doBankSearch(P) {
			const {
				setBusy, banks, bankId, bankQuery, setBankHits, say,
			} = P;
			if (!bankId) {
				say('warn', '先选题库');
				return;
			}
			setBusy('bank-search');
			const res = await dshec_call('banks.search', { id: bankId, q: bankQuery });
			setBusy('');
			if (res.ok) setBankHits(res.value.hits || []);
			else say('bad', res.error.message);
		}

		/** 拉取某题库的来源文件列表。 */
		async function dshec_act_loadBankSources(P, id) {
			const {
				banks, setBankSources,
			} = P;
			if (!id) {
				setBankSources(null);
				return;
			}
			const res = await dshec_call('banks.sources', { id: id });
			if (res.ok) setBankSources(res.value);
			else setBankSources(null);
		}

		/**
		 * 刷新题库相关的**全部**数据：列表 + 当前库详情 + 来源文件。
		 *
		 * 为什么不能只调 loadBanks：
		 *   loadBanks 只重拉左边那个题库下拉框的数据。
		 *   而"已导入的文件"来自 banks.sources、"N 题"来自 banks.get，
		 *   这两样不刷新，用户导入完点刷新就什么都看不到 ——
		 *   会以为上传失败或刷新按钮坏了。
		 */
		async function dshec_act_refreshBankAll(P) {
			const {
				setBusy, banks, bankId, setBankDetail, loadBanks, loadBankSources,
			} = P;
			setBusy('bank-refresh');
			await loadBanks();
			if (bankId) {
				const res = await dshec_call('banks.get', { id: bankId });
				if (res.ok) setBankDetail(res.value.meta);
				await loadBankSources(bankId);
			}
			setBusy('');
		}

		/** 删除某个文件导入的那批题。 */
		async function dshec_act_doRemoveSource(P, hash) {
			const {
				setBusy, banks, bankId, setPendingDeleteSource, say, loadBankSources, refreshBankAll,
			} = P;
			if (!bankId || !hash) return;
			setBusy('rm-source');
			const res = await dshec_call('banks.removeSource', { id: bankId, hash: hash });
			setBusy('');
			if (!res.ok) {
				say('bad', res.error.message);
				return;
			}
			setPendingDeleteSource(null);
			// 说清楚删了多少 —— 用户最怕的是"点了删除但不知道删了什么"
			say(
				'ok',
				'已删除该文件导入的 ' + (res.value.removed || 0) + ' 题，题库现在 ' + (res.value.remaining || 0) + ' 题'
			);
			await loadBankSources(bankId);
			await refreshBankAll();
		}

		/** 清空搜索：输入框与结果一起清。 */
		function dshec_act_clearSearch(P) {
			const {
				setBankQuery, setBankHits,
			} = P;
			setBankQuery('');
			setBankHits(null);
		}

		/** 拉取未命中记录。聚合后展示，避免上千条刷屏。 */
		async function dshec_act_loadMisses(P) {
			const {
				setBusy, banks, bankId, misses, setMisses, say,
			} = P;
			setBusy('misses');
			// 带上当前题库：未命中记录按「当时参与匹配的库」过滤，
			// 否则库 A 的缺口会显示在库 B 里，补题就成了跨库搬运。
			const res = await dshec_call('banks.misses', { minCount: 1, groupLimit: 30, bankId: bankId || null });
			setBusy('');
			if (res.ok) setMisses(res.value);
			else say('bad', res.error.message);
		}

		/** 把一条 miss 补进当前题库：只缺答案，题干/选项从记录里来。 */
		async function dshec_act_doFillMiss(P) {
			const {
				setBusy, banks, bankId, fillMiss, setFillMiss, fillAnswer, setFillAnswer, say, refreshBankAll,
				loadMisses,
			} = P;
			if (!bankId) {
				say('warn', '先选题库（补到哪个库）');
				return;
			}
			if (!fillMiss) return;
			// 归属校验：这条 miss 的可补目标里必须包含当前库。
			// 两种拒绝要分开提示 —— 「属于别的库」和「本库已有该题」
			// 对用户来说是完全不同的下一步动作。
			const owners = Array.isArray(fillMiss.bankIds) ? fillMiss.bankIds : [];
			const seenIds = Array.isArray(fillMiss.seenBankIds) ? fillMiss.seenBankIds : [];
			if (owners.length && !owners.includes(bankId)) {
				say('warn', '这条未命中记录不属于当前题库，请切换到参与匹配的题库再补');
				return;
			}
			if (!owners.length && seenIds.includes(bankId)) {
				say('warn', '该题当前题库已有，无需再补');
				return;
			}
			if (!fillAnswer.trim()) {
				say('warn', '请填答案');
				return;
			}
			setBusy('fill-miss');
			const res = await dshec_call('banks.fillMiss', {
				bankId: bankId,
				stem: fillMiss.stem,
				answer: fillAnswer.trim(),
				qtype: fillMiss.qtype,
				options: fillMiss.opts,
			});
			setBusy('');
			if (res.ok) {
				{ const v = res.value || {}; const bid = bankId; say('ok', '已补 ' + (v.added || 0) + ' 条，题库现在 ' + (v.total || 0) + ' 题', { label: '撤销', run: async function () { const Q = dshecPRef.current || P; const r = await dshec_call('banks.undoAdd', { bankId: bid, addId: v.addId || '', misses: v.removedRecords || [] }); if (r.ok) Q.say('ok', '已撤销补题' + (r.value.restoredMisses ? '，记录已放回未命中列表' : '')); else Q.say('bad', r.error.message); await Q.refreshBankAll(); await Q.loadMisses(); } }); }
				setFillMiss(null);
				setFillAnswer('');
				await refreshBankAll();
				// 补题成功后服务端已把该题从 miss 记录里剔除，
				// 这里必须重新拉一次，否则面板还挂着刚补完的那条，
				// 用户会以为没补上、再点一次。
				await loadMisses();
			} else {
				say('bad', res.error.message);
			}
		}

		/** 清空 miss 记录。补完题后重新统计一轮时用。 */
		async function dshec_act_doClearMisses(P) {
			const {
				setBusy, banks, misses, setMisses, say,
			} = P;
			setBusy('clear-misses');
			const res = await dshec_call('banks.clearMisses', {});
			setBusy('');
			if (res.ok) {
				say('ok', '已清空未命中记录', { label: '撤销', run: async function () { const Q = dshecPRef.current || P; const r = await dshec_call('banks.undoClearMisses', {}); if (r.ok) { Q.say('ok', '已恢复未命中记录'); await Q.loadMisses(); } else Q.say('bad', r.error.message); } });
				setMisses(null);
			} else {
				say('bad', res.error.message);
			}
		}

		/**
		 * 最新一次渲染的 P，供「只注册一次」的原生监听器读取。
		 *
		 * 为什么用模块级对象而不是 react.useRef：本模块只挂一个面板实例，
		 * 而且它要在工厂层的视图/动作函数里直接可写，不必再往下传一层。
		 */
		const dshecPRef = { current: null };

		/**
		 * 给拖入区绑定**捕获阶段**的原生拖放监听器。
		 *
		 * 为什么不能用 React 的 onDragOver/onDrop：
		 *   React 的 SyntheticEvent.stopPropagation 只在 React 自己的事件树上生效。
		 *   DSH 宿主的拖入蒙版把监听器挂在 document / window 上，
		 *   React 拦不到 → 用户往面板拖文件时宿主蒙版同时弹出、盖住整个界面，
		 *   而且那个蒙版不归插件管，用户点不掉。
		 *
		 * 解法：useCapture=true。捕获阶段自根向下传，比宿主挂在冒泡阶段（默认）
		 * 的监听更早拿到事件。命中本元素就三个都调：
		 *   preventDefault           —— 阻止浏览器默认行为（直接打开文件）
		 *   stopPropagation          —— 阻止继续传给祖先（宿主收不到）
		 *   stopImmediatePropagation —— 连本元素上后续的监听器也一并掐掉
		 *
		 * 幂等：同一个 node 重复调用只绑一次（React 18 的 ref 回调可能重复触发）。
		 *
		 * 重要：监听器只绑一次，所以**绝不能**把它绑到当次渲染的 P 上。
		 * P 是每次渲染新建的字面量，bankId 等只是瞬时值；
		 * 「挂载时未选题库 → 用户选题库 → 重渲染」之后旧 P 里 bankId 仍是 null，
		 * 拖入就会误报「先选题库」。所有回调统一从 dshecPRef 现取最新 P。
		 */
		function dshec_act_dshec_bindDropZone(P, node) {
			if (!node || node.__dshecDropBound) return;
			node.__dshecDropBound = true;
			// 首次绑定时 P 首次可用，作为启动值；之后每次渲染都会刷新 dshecPRef
			if (!dshecPRef.current) dshecPRef.current = P;
			// 所有事件回调都现取最新 P，而不是用上面这个闭包里的快照。
			const latest = function () {
				return dshecPRef.current || P;
			};

			const swallow = function (e) {
				e.preventDefault();
				e.stopPropagation();
				if (e.stopImmediatePropagation) e.stopImmediatePropagation();
			};

			// dragover 必须 preventDefault，否则 drop 永远不会触发
			node.addEventListener(
				'dragover',
				function (e) {
					swallow(e);
					// dropEffect 明确告诉 OS：这里是「复制进来」，
					// 不设的话有些环境会显示禁止图标，用户以为不能放。
					try {
						if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
					} catch {
						/* ignore */
					}
					latest().setDragOver(true);
				},
				true
			);

			// dragenter 也要拦：宿主的蒙版通常是靠 dragenter 计数的，
			// 只拦 dragover 不够 —— 蒙版会在 dragenter 那一刻就显示出来。
			node.addEventListener(
				'dragenter',
				function (e) {
					swallow(e);
					latest().setDragOver(true);
				},
				true
			);

			node.addEventListener(
				'dragleave',
				function (e) {
					swallow(e);
					// 只在真正离开本元素时取消高亮（子元素间的移动不算）
					if (!node.contains(e.relatedTarget)) latest().setDragOver(false);
				},
				true
			);

			node.addEventListener(
				'drop',
				function (e) {
					swallow(e);
					// 关键：从 latest() 取，而不是绑定时那个 P。
					// 否则挂载后才选的题库（bankId）读不到，拖入会误报「先选题库」。
					const cur = latest();
					cur.setDragOver(false);
					const dt = e.dataTransfer;
					const f = dt && dt.files && dt.files[0];
					if (f) void cur.doImportFromFile(f);
				},
				true
			);
		}

		/**
		 * 模式下拉框的 value 到会话 kind 的映射。
		 *
		 * 下拉框历史上用 'file' 表示「文件路径」（不是「文件字节」），
		 * 而 importSession 里 'file' 专指拖入的字节、路径用 'path'。
		 * 两者名字撞车但语义相反，必须在这里显式转换，否则选「文件路径」
		 * 会被当成「文件字节」通道，路径框永远不出现。
		 */
		function dshec_importKindFromMode(mode) {
			return mode === 'file' ? 'path' : 'paste';
		}

		/** 会话 kind 到下拉框 value 的反向映射。 */
		function dshec_importModeFromKind(kind) {
			return kind === 'path' ? 'file' : 'paste';
		}

		/** 下拉框 value（优先用 importSession 自己记的 panelMode）。 */
		function dshec_importPanelMode(s) {
			if (!s) return 'paste';
			return s.panelMode || dshec_importModeFromKind(s.kind);
		}

		/**
		 * 切换输入源（file / path / paste）。
		 *
		 * 为什么切源要丢掉旧内容：来源是「当前用哪份数据」的唯一真相，
		 * 旧来源的草稿与预览一律不能再参与入库。保留它们正是
		 * 「拖了 A.docx，切到粘贴框写 B，结果导进去的是 A」的成因。
		 */
		function dshec_act_setImportMode(P, mode) {
			const {
				importSession, setImportSession, setImportDroppedFile,
			} = P;
			const cur = importSession || dshec_emptyImportSession('paste', mode);
			// 只是切面板显示哪个输入框：两个通道的草稿都是空（我们不保留另一通道的内容），
			// 但 kind 要相应改成当前展示的那个通道，否则会出现
			// 「面板上是路径框、kind 却是 paste」的错位。
			setImportSession({
				kind: dshec_importKindFromMode(mode),
				panelMode: mode,
				text: '',
				path: '',
				bytes: null,
				name: '',
				bankId: cur.bankId,
				// 切通道 = 换来源，上一条预览不再成立（F1/F5）
				preview: null,
			});
		}

		/**
		 * 保留旧签名的兼容包装（旧调用点传 kind，新代码传 mode）。
		 * 实际语义统一到 dshec_act_setImportMode。
		 */
		function dshec_act_setImportModeLegacy(P, mode) {
			dshec_act_setImportMode(P, mode);
		}

		/**
		 * 路径框 / 粘贴框输入。
		 *
		 * 与旧版的区别：旧版只清「文件字节」，同一来源里改内容时预览会留着，
		 * 于是「粘贴 X → 试切分 → 改成 Y → 确认入库」提交的是 Y、看到的却是 X 的预览。
		 * 现在任何正文变化都同时作废 preview：预览只对生成它的那份正文成立。
		 */
		function dshec_act_editImportSource(P, field, value) {
			const {
				importSession, setImportSession, setImportDroppedFile, say,
			} = P;
			const cur = importSession || dshec_emptyImportSession(field === 'path' ? 'path' : 'paste');
			// 用户开始写路径 / 粘贴文本，就意味着「改成用这个来源」；
			// 此时旧文件会话整体作废（字节 + 名字 + 预览）。
			const droppedFile = cur.kind === 'file' && cur.bytes ? cur.name || '已选文件' : '';
			if (droppedFile) setImportDroppedFile(droppedFile);
			setImportSession({
				// field 决定 kind：开始在路径框里输入 = 切到 path，粘贴框同理。
				// 不这么做的话，用户没碰模式下拉框也能输入（下拉默认 paste），
				// 就会出现「路径框里有字、kind 却是 paste」的错位。
				kind: field === 'path' ? 'path' : 'paste',
				text: field === 'text' ? value : '',
				path: field === 'path' ? value : '',
				bytes: null,
				name: '',
				bankId: cur.bankId,
				// 预览对应的是「上一份正文」，正文一变就不再成立
				preview: null,
			});
			if (droppedFile) {
				say('warn', '已改用' + (field === 'path' ? '路径' : '粘贴文本') + '，之前选择的文件已作废；要导那个文件请重新拖入或选择');
			}
		}

		/** 路径框输入。 */
		function dshec_act_changeImportPath(P, value) {
			dshec_act_editImportSource(P, 'path', value);
		}

		/** 粘贴框输入。 */
		function dshec_act_changeImportText(P, value) {
			dshec_act_editImportSource(P, 'text', value);
		}

		/**
		 * 题库切换：旧会话属于旧题库，必须整体作废。
		 *
		 * 为什么不能只改 bankId：预览是旧题库那份文件切出来的，
		 * 留着它会让「确认入库」在新题库上仍然可点，点下去就是把旧文件导进新库。
		 */
		function dshec_act_selectBank(P, nextBankId) {
			const {
				setBankId, importSession, setImportSession, setImportDroppedFile,
			} = P;
			const prev = importSession;
			setBankId(nextBankId || null);
			if (!prev) return;
			const switched = prev.bankId && prev.bankId !== (nextBankId || null);
			if (!switched && !prev.bytes) return;
			// 只保留 kind 与正文草稿（用户切的库，不该连正在输入的文本一起没收），
			// 但字节与预览必须丢：它们绑定在旧题库上。
			setImportSession({
				kind: prev.kind,
				panelMode: prev.panelMode,
				text: prev.text,
				path: prev.path,
				bytes: null,
				name: '',
				bankId: nextBankId || null,
				preview: null,
			});
			if (prev.name) setImportDroppedFile(prev.name);
		}

		/**
		 * 拖入 / 选文件：把字节转 base64 交给宿主解析。
		 *
		 * 为什么必须传字节而不是路径：
		 *   Electron 新版已移除 File.path，浏览器安全模型也不允许网页
		 *   拿到本地绝对路径。所以「拖入」能提供的只有**文件内容**。
		 *   宿主侧用 doc-read 按魔数判类型再解析，与「填路径」共用同一链路。
		 *
		 * 体积：docx 题库常见 2-10MB，base64 膨胀 4/3，宿主 body 上限 32MB。
		 * 这里先做本地预检，超限直接提示，而不是让请求 400 掉。
		 */
		async function dshec_act_doImportFromFile(P, file) {
			const {
				setBusy, bankId, importSession, setImportSession, importSeqRef, setImportDroppedFile, say,
			} = P;
			if (!bankId) {
				say('warn', '先选题库');
				return;
			}

			// 请求序号：每次新拖入 / 新选择都占一个序号，只有最后一次能落地。
			// 没有它时，慢回的老请求会盖掉刚拖进来的新文件（F6）。
			const seq = (importSeqRef.current || 0) + 1;
			importSeqRef.current = seq;
			const isStale = function () {
				return importSeqRef.current !== seq;
			};

			// 新文件 = 新会话。先把旧会话作废（字节 / 预览 / 旧名字），
			// 否则「B 解析失败」时面板仍显示 A 的「已收到」与 A 的预览，
			// 「确认入库」可点且导进去的是 A —— 比报错本身危险。
			setImportDroppedFile('');
			setImportSession({
				kind: 'file',
				panelMode: (importSession && importSession.panelMode) || 'paste',
				text: '',
				path: '',
				bytes: null,
				name: '',
				bankId: bankId,
				preview: null,
			});

			const MAX = 20 * 1024 * 1024;
			if (file.size > MAX) {
				say('bad', '文件太大（' + Math.round(file.size / 1024 / 1024) + 'MB），上限 20MB');
				return;
			}
			setBusy('bank-dry');
			let bytes;
			try {
				// 用 FileReader 而不是 file.arrayBuffer()：后者在旧 Chromium 里没有，
				// 而 DSH 的 WebView 版本不可控。
				const dataUrl = await new Promise(function (resolve, reject) {
					const fr = new FileReader();
					fr.onload = function () {
						resolve(String(fr.result || ''));
					};
					fr.onerror = function () {
						reject(new Error('读取文件失败'));
					};
					fr.readAsDataURL(file);
				});
				bytes = dataUrl.indexOf(',') >= 0 ? dataUrl.slice(dataUrl.indexOf(',') + 1) : '';
			} catch (err) {
				if (isStale()) return;
				setBusy('');
				say('bad', String((err && err.message) || err));
				return;
			}
			if (isStale()) return;

			const res = await dshec_call('banks.import', {
				bankId: bankId,
				dryRun: true,
				fileBytes: bytes,
				fileName: file.name,
			});
			// 期间用户又拖了新文件：这个响应已过期，不得再改任何状态
			// （连 setBusy 都不能碰，否则会把新请求的 busy 抹掉）
			if (isStale()) return;
			setBusy('');
			if (!res.ok) {
				say('bad', res.error.message);
				// 宿主对 pdf/doc/xls 会带 hint：直接展示，别只说"失败"
				if (res.error.details && res.error.details.hint) {
					say('warn', res.error.details.hint);
				}
				// 入口已把会话清空，这里无需再清一次
				return;
			}
			// 同内容文件已导过：明确告知，不重复入库
			if (res.value.alreadyImported) {
				say('warn', '《' + file.name + '》之前已导入过（内容完全一致），本次跳过，没有重复入库');
				if (res.value.previous && res.value.previous.at) {
					say('ok', '首次导入时间：' + String(res.value.previous.at).replace('T', ' ').slice(0, 19));
				}
				setImportSession(dshec_emptyImportSession('file'));
				return;
			}

			say('ok', '《' + file.name + '》切出 ' + res.value.summary.afterDedupe + ' 题（未入库，确认后点「确认入库」）');

			// 字节 + 预览 + 归属题库必须一次落地。
			// 分两次 set 会留下「有预览、无字节」的半状态（「确认入库」可点但必报没有文件）。
			setImportSession({
				kind: 'file',
				panelMode: (importSession && importSession.panelMode) || 'paste',
				text: '',
				path: '',
				bytes: { bytes: bytes },
				name: file.name,
				bankId: bankId,
				preview: res.value,
			});
		}

		/**
		 * 导入：dryRun=true 只试切分。
		 *
		 * 来源完全由 importSession.kind 决定，不再从多个平级 state 里「看谁非空」猜：
		 *   kind === 'file'  → 用 importSession.bytes（fileBytes）
		 *   kind === 'path'  → 用 importSession.path（filePath）
		 *   kind === 'paste' → 用 importSession.text
		 * 一次只发一个来源字段，客户端与宿主端的优先级差异（S1）因此不可能被触发。
		 */
		async function dshec_act_doBankImport(P, dryRun) {
			const {
				setBusy, bankId, importSession, setImportSession, say, refreshBankAll,
			} = P;
			if (!bankId) {
				say('warn', '先选题库');
				return;
			}

			const session = importSession;
			if (!session || dshec_importSourceEmpty(session)) {
				say('warn', session && session.kind === 'file' ? '先拖入文件或点选择文件' : '先粘贴题目文本或填写路径');
				return;
			}
			// 会话属于旧题库：先确定它仍然属于当前题库，不然就是跨库误导
			if (session.bankId && session.bankId !== bankId) {
				say('warn', '当前导入内容属于之前选的题库，已作废，请重新试切分');
				setImportSession(dshec_emptyImportSession(session.kind));
				return;
			}

			setBusy(dryRun ? 'bank-dry' : 'bank-import');
			const payload = { bankId, dryRun };
			if (session.kind === 'file') {
				payload.fileBytes = session.bytes.bytes;
				payload.fileName = session.name;
			} else if (session.kind === 'path') {
				payload.filePath = String(session.path).trim();
			} else {
				payload.text = session.text;
			}

			const res = await dshec_call('banks.import', payload);
			setBusy('');
			if (!res.ok) {
				say('bad', res.error.message);
				if (res.error.details && res.error.details.hint) say('warn', res.error.details.hint);
				// 失败必须把预览一并作废（F2）：否则旧预览还挂着，「确认入库」依然可点。
				setImportSession({
					kind: session.kind,
					panelMode: session.panelMode,
					text: session.text,
					path: session.path,
					bytes: session.bytes,
					name: session.name,
					bankId: session.bankId,
					preview: null,
				});
				return;
			}
			// 同内容文件已导过：明确告知，不入库
			if (res.value.alreadyImported) {
				say('warn', '这个文件之前已导入过（内容完全一致），本次跳过，没有重复入库');
				if (res.value.previous && res.value.previous.at) {
					say('ok', '首次导入时间：' + String(res.value.previous.at).replace('T', ' ').slice(0, 19));
				}
				setImportSession(dshec_emptyImportSession(session.kind));
				return;
			}

			if (dryRun) {
				// 试切分：预览回写到会话，并记下它归属的题库
				setImportSession({
					kind: session.kind,
					panelMode: session.panelMode,
					text: session.text,
					path: session.path,
					bytes: session.bytes,
					name: session.name,
					bankId: bankId,
					preview: res.value,
				});
				say('ok', '试切分完成：' + res.value.summary.afterDedupe + ' 题（未入库）');
			} else {
				// 明确区分「新增」与「库内重复跳过」—— 用户最关心后者
				say('ok', '新增 ' + (res.value.added || 0) + ' 题，题库现在 ' + (res.value.total || 0) + ' 题');
				if (res.value.skipped > 0) {
					say('warn', '有 ' + res.value.skipped + ' 条与库内已有题目重复，已跳过');
				}
				if (res.value.conflicts > 0) {
					say('warn', res.value.conflicts + ' 条题干相同但答案不同，已按不同版本保留');
				}
				// 入库成功后清空会话，避免用户改动文件后误用旧字节
				setImportSession(dshec_emptyImportSession(session.kind));
				await refreshBankAll();
			}
		}

		/**
		 * 试切分结果的渲染。做成组件内函数是为了直接读 importPreview 这些 state，
		 * 不必把一堆 props 层层传下来。
		 *
		 * 展示重点：
		 *   ① 切出多少题、多少题带答案 —— 一眼看出「切分到底有没有用」
		 *   ② 每题的答案类型（字母/判断/数字/文本）—— 这是旧版本静默丢答案的地方
		 *   ③ 答案与题型不自洽的样本 —— 入库前就知道哪几条要人工核对
		 */
		function dshec_act_dshec_importPreview(P) { // dsh-skip-func-length: 导入预览依赖局部统计与配色变量，保持一体
			const {
				importSession,
			} = P;
			const importPreview = importSession && importSession.preview;
			if (!importPreview) return null;
			const s = importPreview.summary || {};
			const KIND_LABEL = { choice: '字母', bool: '判断', number: '数字', text: '文本', empty: '无' };
			const KIND_COLOR = {
				choice: dshec_COLOR.ok,
				bool: dshec_COLOR.accent,
				number: dshec_COLOR.warn,
				text: dshec_COLOR.dim,
				empty: dshec_COLOR.bad,
			};

			return dshec_el(
				'div',
				{ style: { marginTop: '12px' } },
				// 概览
				dshec_el(
					dshec_Row,
					null,
					dshec_el(dshec_Tag, { color: dshec_COLOR.ok }, '切出 ' + (s.afterDedupe || 0) + ' 题'),
					dshec_el(
						dshec_Tag,
						{
							color:
								(s.withAnswer || 0) === (s.afterDedupe || 0) ? dshec_COLOR.ok : dshec_COLOR.warn,
						},
						'带答案 ' + (s.withAnswer || 0) + '/' + (s.afterDedupe || 0)
					),
					s.dropped ? dshec_el(dshec_Tag, { color: dshec_COLOR.warn }, '跳过 ' + s.dropped) : null,
					s.answerIssueCount
						? dshec_el(dshec_Tag, { color: dshec_COLOR.bad }, '答案可疑 ' + s.answerIssueCount)
						: null,
					importPreview.sourceName
						? dshec_el(dshec_Dim, null, '来源：' + importPreview.sourceName)
						: null
				),

				// 警告
				(s.warnings || []).map(function (w, i) {
					return dshec_el(
						'div',
						{ key: i, style: { fontSize: '11px', color: dshec_COLOR.warn, lineHeight: 1.6 } },
						'⚠ ' + w
					);
				}),

				// 答案问题样本
				(s.answerIssueSamples || []).length
					? dshec_el(
							'div',
							{
								style: {
									marginTop: '8px',
									padding: '8px',
									borderRadius: '7px',
									border: '1px solid ' + dshec_COLOR.warn,
								},
							},
							dshec_el(
								'div',
								{ style: { fontSize: '11px', color: dshec_COLOR.warn, marginBottom: '4px' } },
								'这些题的答案与题型不自洽，建议入库后逐条改：'
							),
							(s.answerIssueSamples || []).map(function (it, i) {
								return dshec_el(
									'div',
									{
										key: i,
										style: { fontSize: '11px', lineHeight: 1.7, color: dshec_COLOR.dim },
									},
									'• ' +
										String(it.stem || '').slice(0, 50) +
										'（答案：' +
										(it.answer || '空') +
										'）→ ' +
										(it.issues || []).join('；')
								);
							})
					  )
					: null,

				// 题目样本
				dshec_el(
					'div',
					{ style: { marginTop: '8px', maxHeight: '280px', overflowY: 'auto' } },
					(importPreview.preview || []).slice(0, 20).map(function (it, i) {
						const kind = it.answerKind || (it.answer ? 'choice' : 'empty');
						return dshec_el(
							'div',
							{
								key: i,
								style: {
									fontSize: '12px',
									lineHeight: 1.7,
									padding: '6px 0',
									borderBottom: '1px solid ' + dshec_COLOR.line,
								},
							},
							dshec_el(
								'span',
								{
									style: {
										color: KIND_COLOR[kind] || dshec_COLOR.dim,
										marginRight: '6px',
										fontWeight: 600,
									},
								},
								it.answer || '?'
							),
							dshec_el(
								'span',
								{
									style: { fontSize: '10px', color: dshec_COLOR.dim, marginRight: '6px' },
								},
								(KIND_LABEL[kind] || kind) + ' · ' + (it.qtype || '未判题型')
							),
							dshec_el('span', null, String(it.stem || '').slice(0, 70)),
							dshec_el(
								'span',
								{ style: { color: dshec_COLOR.dim, marginLeft: '6px' } },
								'(' + (it.options || []).length + ' 选项)'
							)
						);
					}),
					(importPreview.preview || []).length === 0
						? dshec_el(
								dshec_Dim,
								null,
								'没有切出题目 —— 确认文件里有「1. 题干 / A. 选项 / 答案：A」这样的结构'
							)
						: null
				),
				(importPreview.all || 0) > 20
					? dshec_el(dshec_Dim, null, '仅显示前 20 条，共 ' + importPreview.all + ' 条')
					: null
			);
		}
		function dshec_usePageState1() {
			const [tab, setTab] = react.useState('overview');
			const [status, setStatus] = react.useState(null);
			const [busy, setBusy] = react.useState('');
			const [toast, setToast] = react.useState(null);
			const [profiles, setProfiles] = react.useState([]);
			const [activeId, setActiveId] = react.useState(null);
			const [profile, setProfile] = react.useState(null);
			const [zoneMeta, setZoneMeta] = react.useState({ roles: [], required: [] });
			const [preview, setPreview] = react.useState(null);
			const [previewInfo, setPreviewInfo] = react.useState(null);
			// 预览那张图的落盘路径：自检复用它，做到"看到什么就识别什么"
			// 预览/识别针对哪个区域：'__all__' = 全部识别范围
			const [previewRole, setPreviewRole] = react.useState('__all__');
			const [warnings, setWarnings] = react.useState([]);
			// S2：运行相关
			const [dshec_run, setRun] = react.useState(null);
			const [runMode, setRunMode] = react.useState('copilot');
			// 内联表单状态（替代 window.prompt）
			const [creatingProfile, setCreatingProfile] = react.useState(false);
			const [newProfileName, setNewProfileName] = react.useState('');
			const [confirmDelete, setConfirmDelete] = react.useState(false);
			const [pendingZone, setPendingZone] = react.useState(null);
			const [pendingRole, setPendingRole] = react.useState('question');
			// 能力清单（可用模型、动作白名单），面板据此渲染模型选择器
			const [capabilities, setCapabilities] = react.useState(null);
			return {
				tab, setTab, status, setStatus, busy, setBusy, toast, setToast, profiles, setProfiles, activeId,
				setActiveId, profile, setProfile, zoneMeta, setZoneMeta, preview, setPreview, previewInfo, setPreviewInfo,
				previewRole, setPreviewRole, warnings,
				setWarnings, dshec_run, setRun, runMode, setRunMode, creatingProfile, setCreatingProfile, newProfileName,
				setNewProfileName, confirmDelete, setConfirmDelete, pendingZone, setPendingZone, pendingRole,
				setPendingRole, capabilities, setCapabilities,
			};
		}
		/**
		 * 导入会话的空白形态。kind 必须保留：它是「用户当前选了哪个输入源」。
		 *
		 * 为什么整个导入链路只允许有这一个对象：来源、草稿、字节、归属题库、预览
		 * 必须同生共死。拆成 importBytes / importPath / importText / importFileName /
		 * importPreview 五个平级 state 时，任何一处漏清都会让「确认入库」用上早已过期的数据：
		 *   - 旧文件字节顶掉新填的路径（来源优先级靠「谁非空」猜，而不是显式声明）
		 *   - 改完文本仍提交上一条预览切出来的内容
		 *   - 切了题库，预览属于旧库、题却进新库
		 * 收敛成一个对象后，「作废」只有一种动作：换一个新对象。
		 */
		function dshec_emptyImportSession(kind, panelMode) {
			const k = kind || 'paste';
			return {
				// kind = 「当前真正生效的来源」；panelMode = 「高级区下拉框选的是哪一个」
				// 两者分开：拖入文件后 kind 是 file，但下拉框不该自己跳到「粘贴文本」，
				// 否则用户回头想填路径时看到的是一块无关的文本框。
				kind: k,
				panelMode: panelMode || (k === 'path' ? 'file' : 'paste'),
				text: '',
				path: '',
				bytes: null,
				name: '',
				bankId: null,
				preview: null,
			};
		}

		/** importSession 当前来源的正文是否为空（空就不值得发请求）。 */
		function dshec_importSourceEmpty(s) {
			if (!s) return true;
			if (s.kind === 'file') return !(s.bytes && s.bytes.bytes);
			if (s.kind === 'path') return !String(s.path || '').trim();
			return !String(s.text || '').trim();
		}

		/**
		 * 会话能否直接「确认入库」：预览必须属于当前来源、且属于当前题库。
		 * 只看「有没有预览」是不够的——预览可能在换来源 / 换题库之后才残留下来。
		 */
		function dshec_importSessionReady(s, bankId) {
			return !!(s && s.preview && bankId && s.bankId === bankId && !dshec_importSourceEmpty(s));
		}

		/** 当前会话的来源标题，用于「已收到 / 待入库」这类状态行。 */
		function dshec_importSourceLabel(s) {
			if (!s) return '';
			if (s.kind === 'file') return s.name || '已选文件';
			if (s.kind === 'path') return String(s.path || '').trim();
			return '粘贴的文本';
		}

		function dshec_usePageState2() {
			// S3：题库
			const [banks, setBanks] = react.useState([]);
			const [bankId, setBankId] = react.useState(null);
			const [bankDetail, setBankDetail] = react.useState(null);
			const [creatingBank, setCreatingBank] = react.useState(false);
			const [newBankName, setNewBankName] = react.useState('');
			const [confirmDeleteBank, setConfirmDeleteBank] = react.useState(false);
			const [bankQuery, setBankQuery] = react.useState('');
			const [bankHits, setBankHits] = react.useState(null);
			// 题库的来源文件列表（每个文件导入了多少题、什么时候导的）
			const [bankSources, setBankSources] = react.useState(null);
			// 待删除的来源文件（内联确认，不用 window.confirm）
			const [pendingDeleteSource, setPendingDeleteSource] = react.useState(null);
			// 未命中记录：题库漏了哪些题
			const [misses, setMisses] = react.useState(null);
			// 正在补的那条 miss（内联表单用，不用 prompt）
			const [fillMiss, setFillMiss] = react.useState(null);
			const [fillAnswer, setFillAnswer] = react.useState('');
			// 导入相关的所有状态见 dshec_usePageState3 的 importSession
			// 拖入高亮（拖拽经过时给视觉反馈，否则用户不知道这里能放）
			const [dragOver, setDragOver] = react.useState(false);
			// 浏览器 DOM 通道检测结果（null=没测过）
			const [browserProbe, setBrowserProbe] = react.useState(null);
			// 最近日志（插件 logs.recent），每 2 秒刷新；面板展开时才显示
			const [logLines, setLogLines] = react.useState([]);
			return {
				banks, setBanks, bankId, setBankId, bankDetail, setBankDetail, creatingBank, setCreatingBank,
				newBankName, setNewBankName, confirmDeleteBank, setConfirmDeleteBank, bankQuery, setBankQuery,
				bankHits, setBankHits, bankSources, setBankSources, pendingDeleteSource, setPendingDeleteSource,
				misses, setMisses, fillMiss, setFillMiss, fillAnswer, setFillAnswer,
				dragOver, setDragOver,
				browserProbe, setBrowserProbe, logLines, setLogLines,
			};
		}
		function dshec_usePageState3() {
			const [logOpen, setLogOpen] = react.useState(false);
			// 本机已安装的浏览器（任务 2：让用户选哪个用来考试）
			const [browsers, setBrowsers] = react.useState([]);
			const [browserId, setBrowserId] = react.useState(null);
			// 导入会话：一次导入 = 一个来源 + 一份预览 + 归属题库。
			// 这里刻意不再拆成 importMode / importText / importPath / importPreview /
			// importBytes / importFileName 六个平级 state —— 详见 dshec_emptyImportSession 的注释。
			const [importSession, setImportSession] = react.useState(dshec_emptyImportSession('paste'));
			// 「高级：填路径 / 粘贴」的展开状态，默认收起
			const [importMoreOpen, setImportMoreOpen] = react.useState(false);
			// 拖入请求序号：连续拖两个文件时只接受最后一次的结果。
			// 为什么需要：两次 banks.import 各自 await，先发的可能后回；
			// 不设序号就会「慢的旧请求覆盖新文件」，而界面毫无提示。
			const importSeqRef = react.useRef(0);
			// 被路径 / 粘贴输入顶掉的暂存文件名（作废后仍要说明，否则文件像凭空消失）
			const [importDroppedFile, setImportDroppedFile] = react.useState('');
			// 新手向导（追加在末尾，保持既有 hook 顺序不变）
			const [wizardStep, setWizardStep] = react.useState(1);
			const [wizardPreset, setWizardPreset] = react.useState({ channel: 'web', preset: 'safe', windowTitle: '' });
			const [wizardEnv, setWizardEnv] = react.useState(null);
			const [wizardTry, setWizardTry] = react.useState(null);
			const [wizardSuggest, setWizardSuggest] = react.useState(false);
			return {
				logOpen, setLogOpen, browsers, setBrowsers, browserId, setBrowserId, importMoreOpen, setImportMoreOpen,
				importSession, setImportSession, importSeqRef, importDroppedFile, setImportDroppedFile,
				wizardStep, setWizardStep, wizardPreset, setWizardPreset, wizardEnv, setWizardEnv, wizardTry, setWizardTry,
				wizardSuggest, setWizardSuggest,
			};
		}
		function dshec_Page() { // dsh-skip-func-length: React 组件，hook 必须在同一函数顶层按固定顺序调用
			const {
				tab, setTab, status, setStatus, busy, setBusy, toast, setToast, profiles, setProfiles, activeId,
				setActiveId, profile, setProfile, zoneMeta, setZoneMeta, preview, setPreview, previewInfo, setPreviewInfo,
				previewRole, setPreviewRole, warnings,
				setWarnings, dshec_run, setRun, runMode, setRunMode, creatingProfile, setCreatingProfile, newProfileName,
				setNewProfileName, confirmDelete, setConfirmDelete, pendingZone, setPendingZone, pendingRole,
				setPendingRole, capabilities, setCapabilities,
			} = dshec_usePageState1();
			const {
				banks, setBanks, bankId, setBankId, bankDetail, setBankDetail, creatingBank, setCreatingBank,
				newBankName, setNewBankName, confirmDeleteBank, setConfirmDeleteBank, bankQuery, setBankQuery,
				bankHits, setBankHits, bankSources, setBankSources, pendingDeleteSource, setPendingDeleteSource,
				misses, setMisses, fillMiss, setFillMiss, fillAnswer, setFillAnswer,
				dragOver, setDragOver,
				browserProbe, setBrowserProbe, logLines, setLogLines,
			} = dshec_usePageState2();
			const {
				logOpen, setLogOpen, browsers, setBrowsers, browserId, setBrowserId, importMoreOpen, setImportMoreOpen,
				importSession, setImportSession, importSeqRef, importDroppedFile, setImportDroppedFile,
				wizardStep, setWizardStep, wizardPreset, setWizardPreset, wizardEnv, setWizardEnv, wizardTry, setWizardTry,
				wizardSuggest, setWizardSuggest,
			} = dshec_usePageState3();
			react.useEffect(function () {
				if (!logOpen) return undefined;
				let alive = true;
				function pull() {
					dshec_call('logs.recent', {}).then(function (res) {
						if (alive && res && res.ok) setLogLines(res.value.lines || []);
					});
				}
				pull();
				const timer = setInterval(pull, 2000);
				return function () {
					alive = false;
					clearInterval(timer);
				};
			}, [logOpen]);


			const refreshStatus = react.useCallback(async function () {
				const res = await dshec_call('status');
				if (res.ok) setStatus(res.value);
				else setStatus({ error: res.error });
			}, []);

			const refreshProfiles = react.useCallback(async function () {
				const res = await dshec_call('profiles.list');
				if (res.ok) setProfiles(res.value || []);
			}, []);

			/** 拉取运行状态。运行中时由下面的定时器高频调用。 */
			const refreshRun = react.useCallback(async function () {
				const res = await dshec_call('run.state');
				if (res.ok) setRun(res.value);
			}, []);

			// 运行中轮询：running / paused 时每 1.2s 刷新一次，其余状态不动。
			// 刻意不做 WebSocket —— 面板是配置界面，不需要毫秒级实时，
			// 轮询实现简单且不会因为长连接断开而"看起来在跑其实死了"。
			react.useEffect(
				function () {
					if (tab !== 'run') return;
					void refreshRun();
					const timer = window.setInterval(function () {
						void refreshRun();
					}, 1200);
					return function () {
						window.clearInterval(timer);
					};
				},
				[tab]
			);

			// 恢复上次的配置/页签完成前不回写设置（定义在 dshec_Page 顶层，与使用它的 effect 同一作用域）
			const uiRestoredRef = react.useRef(false);
			react.useEffect(function () {
				void refreshStatus();
				void refreshProfiles();
				// 首次使用：只在总览页提示，不强制跳转（不打断老用户，也不抢页签）
				dshec_call('settings.get').then(function (res) {
					const ob = res && res.ok && res.value && res.value.onboarding;
					setWizardSuggest(Boolean(res && res.ok && !(ob && ob.wizardDone === true)));
					// 恢复上次选中的配置与页签（面板关掉再开不用重新选）
					// 只恢复一次：之后用户的切换（含进入向导）不能被旧记录拉回去
					if (!uiRestoredRef.current) {
						const ui = (res && res.ok && res.value && res.value.ui) || {};
						if (typeof ui.activeId === 'string' && ui.activeId) setActiveId(function (prev) { return prev || ui.activeId; });
						if (['overview', 'zones', 'bank', 'model', 'run'].indexOf(ui.tab) >= 0) setTab(ui.tab);
						uiRestoredRef.current = true;
					}
				});
				dshec_call('zones.meta').then(function (res) {
					if (res.ok) setZoneMeta(res.value);
				});
				// 能力清单：可用模型列表（供模型页选择器）
				dshec_call('run.capabilities').then(function (res) {
					if (res.ok) setCapabilities(res.value);
				});
				// 题库列表
				dshec_call('banks.list').then(function (res) {
					if (res.ok) setBanks(res.value.banks || []);
				});
				// 本机已安装的浏览器（任务 2：网页模式让用户选哪个用来考试）
				//
				// 注意：这个请求必须放在**顶层、无条件**的 effect 里。
				// 之前我把它放进 dshec_channelMode()，而那个函数是条件调用的
				// （tab === zones ? … : null），导致 hook 数量随 tab 变化，
				// React 抛错 → 整个卡片白屏。
				dshec_call('browsers.list').then(function (res) {
					if (!res.ok) return;
					const list = (res.value && res.value.browsers) || [];
					setBrowsers(list);
					if (list.length > 0) {
						setBrowserId(function (prev) {
							return prev || list[0].id;
						});
					}
				});
			}, []);

			// 选中 profile 时拉全文
			react.useEffect(
				function () {
					if (!activeId) {
						setProfile(null);
						return;
					}
					dshec_call('profiles.get', { id: activeId }).then(function (res) {
						if (res.ok && res.value) setProfile(res.value);
						// 记住的配置已被删除：当作没选，不报错
						else setActiveId(null);
					});
				},
				[activeId]
			);

			// 记住选中的配置与页签（恢复完成前不写，避免用默认值覆盖）；向导页不记
			react.useEffect(
				function () {
					if (!uiRestoredRef.current) return;
					void dshec_call('settings.save', { patch: { ui: { activeId: activeId || '', tab: tab === 'wizard' ? 'overview' : tab } } });
				},
				[activeId, tab]
			);

			/**
			 * 自动保存：profile 任何字段改动后防抖落盘，不再要求用户记得点「保存」按钮。
			 *
			 * 为什么要加：navigation/filters 等设置改完只是 setProfile（纯内存状态），
			 * 不点旁边那个全局「保存」按钮就不会落盘——关键词表这类"看起来像输入即生效"
			 * 的交互（标签式编辑器，回车就加进列表）尤其容易让人误以为已经保存，
			 * 重启后发现改动消失。统一改成自动保存，不再要求用户记住这件事。
			 *
			 * 实现要点：
			 *   · 用 lastSavedRef 记录"上一次已保存/已加载"的 profile 引用，
			 *     区分"profile 是刚从 profiles.get 加载进来的"（不该再存一遍，
			 *     否则切换 profile 那一刻就会立刻发一次多余的保存请求）
			 *     和"用户真的改了某个字段"（该存）。
			 *   · 防抖：频繁敲字符/连续加关键词时不会每次按键都发请求，
			 *     安静下来 800ms 后才真正保存。
			 *   · 成功静默（不弹 toast，否则输入时会被打断），失败才提示——
			 *     和手动点保存时"失败才需要用户注意"的体验一致。
			 *   · 区域组没配好（缺内容区）也算保存成功：改动照样落盘，
			 *     问题列在「校验提示」块里，不反复弹提示打断输入。
			 */
			const lastSavedRef = react.useRef(null);
			const saveTimerRef = react.useRef(null);
			const lastSaveErrRef = react.useRef('');
			react.useEffect(
				function () {
					// 刚加载（或清空）时，把当前引用记为"已知状态"，不触发保存
					if (profile === lastSavedRef.current) return;
					if (!profile || !profile.id) {
						lastSavedRef.current = profile;
						return;
					}
					// 首次出现、或与上次保存/加载的 profile 是不同 id（说明是切换/新建，
					// 由各自的流程负责落盘），只更新引用，不在这里重复保存
					if (!lastSavedRef.current || lastSavedRef.current.id !== profile.id) {
						lastSavedRef.current = profile;
						return;
					}
					if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
					saveTimerRef.current = setTimeout(function () {
						// allowInvalid：区域组还没配好时也照落盘，
						// 否则改窗口标题/提示词会因为「区域不合法」整体存不下去。
						// 区域不合法由「校验提示」块列出，不弹 toast（弹了会把人从输入框里打断）。
						dshec_call('profiles.save', { profile: profile, allowInvalid: true }).then(function (res) {
							if (res.ok) {
								lastSavedRef.current = profile;
								lastSaveErrRef.current = '';
								const val = res.value || {};
								setWarnings((val.errors || []).concat(val.warnings || []));
							} else {
								const details = (res.error && res.error.details) || {};
								setWarnings((details.errors || []).concat(details.warnings || []));
								// 同一条错误只弹一次：保存失败往往随每次改动复现，
								// 反复弹提示会把用户从正在输入的框里打断出来。
								const msg = String((res.error && res.error.message) || '未知错误');
								if (lastSaveErrRef.current !== msg) {
									lastSaveErrRef.current = msg;
									say('bad', '自动保存失败：' + msg);
								}
							}
						});
					}, 800);
					return function () {
						if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
					};
				},
				[profile]
			);



			/* ── 内联表单：替代 window.prompt ─────────────────────
			 * DSH 的 Electron 设了 disableDialogs:true（防插件用原生弹窗劫持输入），
			 * window.prompt() 会**静默返回 null** —— 既不报错也无提示。
			 * 所以任何需要用户输入的地方都必须用面板内联表单。
			 * 新建配置和圈选指派角色都曾因此点击无反应。
			 * ──────────────────────────────────────────────────── */





























			/* ── S2：运行控制 ── */

			/** 悬浮窗：运行开始时挂载，停下时卸载。
			 *
			 *  为什么在这里挂而不是全局 apply 里挂：
			 *    只有用户真的点了「开始」，才该出现覆盖层；
			 * 常驻一个悬浮窗会挡住考试界面。
			 */
			const overlayRef = react.useRef(null);







			/* ── S3：题库 ── */

			const loadBanks = react.useCallback(async function () {
				const res = await dshec_call('banks.list');
				if (res.ok) setBanks(res.value.banks || []);
			}, []);

			// 选中题库时拉详情
			react.useEffect(
				function () {
					if (!bankId) {
						setBankDetail(null);
						return;
					}
					dshec_call('banks.get', { id: bankId }).then(function (res) {
						if (res.ok) setBankDetail(res.value.meta);
					// 同时拉来源文件列表 —— 用户要能在这看到「这个库由哪些文件组成」，
					// 并单独删掉某个文件导入的题。
					void loadBankSources(bankId);
					// 换题库时把上一次的搜索结果清掉：
					// 不清的话，上一个库的命中会挂在新库下面，用户会以为是新库的题。
					setBankHits(null);
					setBankQuery('');
					});
				},
				[bankId]
			);















			


			/* ── 渲染 ── */
			// 当前选中题库（bankId 对应的条目），供详情区使用
			const selectedBank = (banks || []).find(function (b) {
				return b.id === bankId;
			}) || bankDetail;
			if (!status) {
				return dshec_el(
					'div',
					{ style: { height: '100%', overflowY: 'auto', padding: '24px', color: dshec_COLOR.dim } },
					'正在读取状态…'
				);
			}

			const engineOk = status.engineRunning && status.engine && status.engine.ok;
			const mode = String(tab).indexOf('tutor') === 0 ? 'practice' : 'exam';
			const tabs = mode === 'practice'
				? [['tutor', '① 做题'], ['tutor-source', '② 读题来源'], ['tutor-bank', '③ 练习题库'], ['tutor-mistakes', '④ 错题本']]
				: (wizardSuggest || tab === 'wizard' ? [['wizard', '新手向导']] : []).concat([
					['overview', '总览'],
					['zones', '① 识别区域'],
					['bank', '② 题库'],
					['model', '③ 解题模型'],
					['run', '④ 运行'],
				]);
			const runBusy = !!(dshec_run && (dshec_run.run === 'running' || dshec_run.run === 'paused'));
			// 切到练习前实时拉一次运行状态：页面只在运行页轮询，停在别的页时本地状态可能是旧的
			async function switchMode(m) {
				if (m === mode) return;
				if (m === 'practice') {
					const rs = await dshec_call('run.state');
					const st = rs && rs.ok ? rs.value : dshec_run;
					const busyNow = runBusy || !!(st && (st.run === 'running' || st.run === 'paused'));
					if (busyNow) { dshec_act_say({ setToast: setToast }, 'warn', '考试辅助正在运行，先停止运行再切到练习辅助'); return; }
				}
				if (m === 'exam') {
					// 练习悬浮窗仍在进行时不允许切走：切走后练习页卸载，悬浮窗会变成无人看管的状态机；
					// 查询失败按放行处理，不能因为一次 RPC 失败把用户锁在练习模式里
					let still = null;
					try {
						const os = await dshec_call('tutor.overlay.status', {});
						if (os && os.ok && os.value) still = os.value;
					} catch (_e) { still = null; }
					if (still && still.active) {
						dshec_act_say({ setToast: setToast }, 'warn', '练习悬浮窗还在进行，请先在练习辅助里点「停止练习」或从悬浮窗「停止并返回」');
						return;
					}
				}
				setTab(m === 'practice' ? 'tutor' : 'overview');
			}

			// 各页渲染函数共享的状态与操作
			// dsh-skip-style: P 是全前端共享的状态包，引用数百处，保留短名
			const P = {
				tab, setTab, status, setStatus, busy, setBusy, toast, setToast, profiles, setProfiles, activeId,
				setActiveId, profile, setProfile, zoneMeta, setZoneMeta, preview, setPreview, previewInfo, setPreviewInfo,
				previewRole, setPreviewRole, warnings,
				setWarnings, dshec_run, setRun, runMode, setRunMode, creatingProfile, setCreatingProfile, newProfileName,
				setNewProfileName, confirmDelete, setConfirmDelete, pendingZone, setPendingZone, pendingRole,
				setPendingRole, capabilities, setCapabilities, banks, setBanks, bankId,
				setBankId, bankDetail, setBankDetail, creatingBank, setCreatingBank, newBankName, setNewBankName,
				confirmDeleteBank, setConfirmDeleteBank, bankQuery, setBankQuery, bankHits, setBankHits, bankSources,
				setBankSources, pendingDeleteSource, setPendingDeleteSource, misses, setMisses, fillMiss, setFillMiss,
				fillAnswer, setFillAnswer,
				importSession, setImportSession, importSeqRef,
				dragOver, setDragOver, browserProbe, setBrowserProbe,
				logLines, setLogLines, logOpen, setLogOpen, browsers, setBrowsers, browserId, setBrowserId, importMoreOpen,
				setImportMoreOpen, importDroppedFile, setImportDroppedFile, refreshStatus,
				refreshProfiles, refreshRun, overlayRef, loadBanks, selectedBank, engineOk, tabs,
				wizardStep, setWizardStep, wizardPreset, setWizardPreset, wizardEnv, setWizardEnv, wizardTry, setWizardTry,
				wizardSuggest, setWizardSuggest,
			};
			// 操作函数在工厂层定义，这里按当前渲染的状态绑定
			const acts = {
				say: dshec_act_say, doStartEngine: dshec_act_doStartEngine, doStopEngine: dshec_act_doStopEngine,
				dshec_InlineInput: dshec_act_dshec_InlineInput, dshec_InlineSelect: dshec_act_dshec_InlineSelect,
				dshec_modelPicker: dshec_act_dshec_modelPicker, dshec_selStyle: dshec_act_dshec_selStyle,
				dshec_modelRow: dshec_act_dshec_modelRow, currentModelLabel: dshec_act_currentModelLabel,
				dshec_navMode: dshec_act_dshec_navMode, dshec_channelMode: dshec_act_dshec_channelMode,
				updateNav: dshec_act_updateNav, dshec_num: dshec_act_dshec_num, dshec_prompt: dshec_act_dshec_prompt,
				updateFilters: dshec_act_updateFilters, dshec_filterKeywords: dshec_act_dshec_filterKeywords,
				updateAnswer: dshec_act_updateAnswer, updateAnswerPatch: dshec_act_updateAnswerPatch,
				doDeleteProfile: dshec_act_doDeleteProfile, confirmDeleteProfile: dshec_act_confirmDeleteProfile,
				doCreateProfile: dshec_act_doCreateProfile, confirmCreateProfile: dshec_act_confirmCreateProfile,
				doDetectZones: dshec_act_doDetectZones, doPickZone: dshec_act_doPickZone, confirmAssignRole: dshec_act_confirmAssignRole,
				doRemoveZone: dshec_act_doRemoveZone, doSave: dshec_act_doSave, doClearManualZones: dshec_act_doClearManualZones,
				currentReadRegion: dshec_act_currentReadRegion, unionOfZones: dshec_act_unionOfZones,
				mountOverlayIfNeeded: dshec_act_mountOverlayIfNeeded,
				unmountOverlay: dshec_act_unmountOverlay, doRunStart: dshec_act_doRunStart, doRunPause: dshec_act_doRunPause,
				doRunResume: dshec_act_doRunResume, doRunStop: dshec_act_doRunStop, doPanic: dshec_act_doPanic,
				doConfirmSubmit: dshec_act_doConfirmSubmit, confirmCreateBank: dshec_act_confirmCreateBank,
				confirmDeleteBankNow: dshec_act_confirmDeleteBankNow, toggleBankInProfile: dshec_act_toggleBankInProfile,
				doFullPreview: dshec_act_doFullPreview, doProbeBrowser: dshec_act_doProbeBrowser, doBankSearch: dshec_act_doBankSearch,
				loadBankSources: dshec_act_loadBankSources, refreshBankAll: dshec_act_refreshBankAll,
				doRemoveSource: dshec_act_doRemoveSource, clearSearch: dshec_act_clearSearch, loadMisses: dshec_act_loadMisses,
				doFillMiss: dshec_act_doFillMiss, doClearMisses: dshec_act_doClearMisses, dshec_bindDropZone: dshec_act_dshec_bindDropZone,
				doImportFromFile: dshec_act_doImportFromFile, doBankImport: dshec_act_doBankImport,
				dshec_importPreview: dshec_act_dshec_importPreview,
				changeImportPath: dshec_act_changeImportPath, changeImportText: dshec_act_changeImportText,
				setImportMode: dshec_act_setImportMode, selectBank: dshec_act_selectBank,
			};
			Object.keys(acts).forEach(function (k) {
				P[k] = function () {
					return acts[k].apply(null, [P].concat(Array.prototype.slice.call(arguments)));
				};
			});
			// 每次渲染都刷新「最新 P」。
			// 拖入区的原生监听器只绑一次，但它的事件回调都从 dshecPRef 现取，
			// 所以这里写入的才是它们真正看到的那一份（包含最新的 bankId）。
			dshecPRef.current = P;
			const {
				say, doStartEngine, doStopEngine, dshec_InlineInput, dshec_InlineSelect, dshec_modelPicker, dshec_selStyle,
				dshec_modelRow, currentModelLabel, dshec_navMode, dshec_channelMode, updateNav, dshec_num, dshec_prompt,
				updateFilters, dshec_filterKeywords,
				updateAnswer, updateAnswerPatch, doDeleteProfile,
				confirmDeleteProfile, doCreateProfile, confirmCreateProfile, doDetectZones, doPickZone, confirmAssignRole,
				doRemoveZone, doSave, currentReadRegion, unionOfZones, mountOverlayIfNeeded,
				unmountOverlay, doRunStart, doRunPause, doRunResume, doRunStop, doPanic, doConfirmSubmit, confirmCreateBank,
				confirmDeleteBankNow, toggleBankInProfile, doFullPreview, doProbeBrowser, doBankSearch, loadBankSources,
				refreshBankAll, doRemoveSource, clearSearch, loadMisses, doFillMiss, doClearMisses, dshec_bindDropZone,
				doImportFromFile, doBankImport, dshec_importPreview,
			} = P;
			/* 主面板容器（.mP3x-q_mainPanel）是 flex 纵向 + min-height:0，**不自带滚动**：*/
			/* 页面根容器必须自己撑满高度并在内部滚动，否则长内容被直接裁掉。        */
			/* 不写 maxWidth：面板占满主列宽度且随侧栏收起/展开变化，              */
			/* 固定宽度会在某一档留下大片空白或把行挤断。                          */
			return dshec_el(
				'div',
				{
					style: {
						height: '100%',
						overflowY: 'auto',
						overflowX: 'hidden',
						boxSizing: 'border-box',
						padding: '12px 16px',
						color: dshec_COLOR.fg,
						fontSize: '13px',
					},
				},
				// 标题 + 状态
				dshec_el(
					dshec_Row,
					null,
					dshec_el('div', { style: { fontSize: '16px', fontWeight: 600 } }, '考试助手'),
					// 后端版本（来自 status.pluginVersion）
					dshec_el(dshec_Tag, { color: dshec_COLOR.dim }, 'v' + status.pluginVersion),
					// 前端构建标识（写死在 client.js 里）。
					// 为什么要单独一个：上面那个版本号来自**后端**，
					// 只能证明宿主代码是新的，证明不了浏览器加载到的 client.js 是新的。
					// 排查「改了代码但界面没变」时，这两个数字一致才说明真的同步了。
					dshec_el(
						dshec_Tag,
						{ color: dshec_COLOR.accent },
						'前端 ' + dshec_CLIENT_BUILD
					),
					engineOk
						? dshec_el(dshec_Tag, { color: dshec_COLOR.ok }, '引擎运行中')
						: dshec_el(dshec_Tag, { color: dshec_COLOR.bad }, '引擎未启动'),
					status.engine && status.engine.screen
						? dshec_el(dshec_Tag, { color: dshec_COLOR.dim }, status.engine.screen.w + '×' + status.engine.screen.h)
						: null,
					status.engine && status.engine.ocrEngines
						? dshec_el(dshec_Tag, { color: dshec_COLOR.dim }, 'OCR: ' + status.engine.ocrEngines.join('+'))
						: null
				),

				// 页签（分段控件样式：整条浅底，选中项高亮）
				// 模式切换：考试辅助 / 练习辅助，各自只显示自己的页签
				dshec_el('div', { style: { display: 'flex', justifyContent: 'center', gap: '0', margin: '4px 0 10px' } },
					[['exam', '考试辅助'], ['practice', '练习辅助']].map(function (m, i) {
						const on = mode === m[0];
						return dshec_el('button', { key: m[0], type: 'button', 'aria-pressed': on, onClick: function () { void switchMode(m[0]); }, style: { padding: '8px 28px', fontSize: '14px', fontWeight: on ? 600 : 400, cursor: 'pointer', border: '1px solid ' + (on ? dshec_COLOR.accent : dshec_COLOR.line), background: on ? dshec_COLOR.accent : 'transparent', color: on ? '#fff' : dshec_COLOR.fg, borderRadius: i === 0 ? '9px 0 0 9px' : '0 9px 9px 0' } }, m[1]);
					})
				),
				dshec_el(
					'div',
					{ style: { display: 'flex', flexWrap: 'wrap', gap: '4px', padding: '4px', marginBottom: '12px', borderRadius: '10px', border: '1px solid ' + dshec_COLOR.line, background: dshec_COLOR.card } },
					tabs.map(function (t) {
						const on = tab === t[0];
						return dshec_el(
							'button',
							{
								key: t[0],
								type: 'button',
								onClick: function () {
									setTab(t[0]);
								},
								style: {
									padding: '6px 16px',
									borderRadius: '8px',
									border: '1px solid ' + (on ? dshec_COLOR.accent : 'transparent'),
									background: on ? dshec_COLOR.accent : 'transparent',
									fontWeight: on ? 600 : 400,
									boxShadow: on ? '0 1px 3px rgba(0,0,0,0.15)' : 'none',
									color: on ? '#fff' : dshec_COLOR.fg,
									cursor: 'pointer',
									fontSize: '13px',
								},
							},
							t[1]
						);
					})
				),

				// toast
				toast
					? dshec_el(
							'div',
							{
								style: {
									padding: '9px 12px',
									borderRadius: '9px',
									marginBottom: '12px',
									fontSize: '12.5px',
									lineHeight: 1.6,
									border: '1px solid color-mix(in srgb, ' + (toast.kind === 'bad' ? dshec_COLOR.bad : toast.kind === 'warn' ? dshec_COLOR.warn : dshec_COLOR.ok) + ' 40%, transparent)',
									background: 'color-mix(in srgb, ' + (toast.kind === 'bad' ? dshec_COLOR.bad : toast.kind === 'warn' ? dshec_COLOR.warn : dshec_COLOR.ok) + ' 10%, transparent)',
									color: toast.kind === 'bad' ? dshec_COLOR.bad : toast.kind === 'warn' ? dshec_COLOR.warn : dshec_COLOR.ok,
								},
							},
							(toast.kind === 'bad' ? '✕ ' : toast.kind === 'warn' ? '⚠ ' : '✓ ') + toast.text,
							toast.action ? dshec_el('button', { type: 'button', onClick: function () { const a = toast.action; setToast(null); void a.run(); }, style: { marginLeft: '10px', border: '1px solid currentColor', background: 'transparent', color: 'inherit', borderRadius: '6px', padding: '1px 8px', cursor: 'pointer', fontSize: '12px' } }, toast.action.label || '撤销') : null
					  )
					: null,

				/* ── 新手向导 ── */
				tab === 'wizard' ? dshec_tabWizard(P) : null,

				/* ── 总览 ── */
				tab === 'overview' ? dshec_tabOverview(P) : null,

				/* ── 区域 ── */
				tab === 'zones' ? dshec_tabZones(P) : null,

				/* ── 其余页签（S1 占位，S3/S4 落地） ── */
				tab === 'bank' ? dshec_tabBank(P) : null,

				tab === 'model' ? dshec_tabModel(P) : null,

	
				tab === 'run' ? dshec_tabRun(P) : null,
				String(tab).indexOf('tutor') === 0 ? dshec_el(dshec_Tutor, { say: P.say, section: tab, onNavigate: setTab, profileId: P.activeId, channel: P.profile && P.profile.channel === 'web' ? 'web' : 'desktop', profileWindowTitle: (P.profile && P.profile.window && P.profile.window.title) || '' }) : null,

			);
		}

		/* 面板注册三处。sidebar.panellist 与 main 共用 dshec_PANEL_ID：
		 *   · sidebar.panellist 的 id 与 main 的 key 必须字面一致，
		 *     宿主 LayoutController.selectPanel 用 entries('main').some(e => e.options.key === id)
		 *     校验点击目标，不一致时点击直接抛 main panel "…" is not registered；
		 *   · 面板只此一个实例，不存在多实例各自持有状态的问题。
		 * 单个插槽注册失败不应连累其它插槽 —— 各自 try/catch，
		 * 失败时 console.error 带 stack，让宿主页面上的 failed 有可查的原因。
		 * 全部包在 ctx.slots.inject 内：宿主按插槽惰性执行注册函数，
		 * 直接 register 会在插槽尚未声明时被丢弃且没有任何提示。 */
		function dshec_apply(ctx) {
			if (!ctx || !ctx.slots) {
				throw new Error('slots 服务不可用');
			}

			/* 一级侧栏入口。条目组件同时负责图标与文字：
			 * 宽态由宿主在旁边补 label，收起态（56px）只剩这个图标。 */
			try {
				ctx.slots.inject('sidebar.panellist', () =>
					ctx.slots.register(
						{
							name: 'sidebar.panellist',
							id: dshec_PANEL_ID,
							order: 42,
							label: () => '考试助手',
						},
						dshec_PanelIcon
					)
				);
			} catch (e) {
				console.error('[dsh-exam-copilot] 侧栏入口注册失败：', (e && (e.stack || e.message)) || String(e));
			}

			/* 主面板。key 与侧栏 id 同值，点击侧栏条目时宿主按 key 取这一项。 */
			try {
				ctx.slots.inject('main', () =>
					ctx.slots.register(
						{
							name: 'main',
							key: dshec_PANEL_ID,
						},
						() => react.createElement(dshec_Page, null)
					)
				);
			} catch (e) {
				console.error('[dsh-exam-copilot] 主面板注册失败：', (e && (e.stack || e.message)) || String(e));
			}

			/* 会话输入区的运行常驻条。会话作用域，由 docked composer 排版，
			 * 组件内部不得用 position:fixed。 */
			try {
				ctx.slots.inject('conversation.composer.dock', () =>
					ctx.slots.register(
						{
							name: 'conversation.composer.dock',
							id: 'exam-copilot-run',
							order: 10,
						},
						() => react.createElement(dshec_RunDock, null)
					)
				);
			} catch (e) {
				console.error('[dsh-exam-copilot] 运行常驻条注册失败：', (e && (e.stack || e.message)) || String(e));
			}
		}

		exports.apply = dshec_apply;
		exports.inject = ['slots'];
		exports.name = 'dsh-exam-copilot';
		// 悬浮窗挂载点：主要给面板内部用，同时便于单测直接验证行为。
		// 挂在 window 而非 exports，是因为宿主只读 exports 的 apply/inject/name。
		try {
			window.__DSHEC_OVERLAY__ = { mountOverlay: dshec_mountOverlay, remove: dshec_removeOverlay };
			// 组件引用：让测试能按「组件语义」而不是「DOM 语义」驱动输入。
			// 两者 onChange 的入参不同（前者字符串、后者事件），测试混用会静默丢值。
			// el 也一并暴露：dshec_el 的空位占位规则只能从它产出的 children 数组验证。
			window.__DSHEC_UI__ = { Input: dshec_Input, TextArea: dshec_TextArea, el: dshec_el };
		} catch {
			/* 非浏览器环境下忽略 */
		}
		return module.exports;
	},
});
