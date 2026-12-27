# -*- coding: utf-8 -*-
"""练习辅助置顶悬浮窗：用户在外部网页/软件里自己作答，本窗陪同显示题目并接收交互。

与 overlay.py 的 Overlay（考试辅助悬浮窗）刻意不是同一个类，即使两者共享大半 Win32 技巧——
两者的职责方向是反的：

  Overlay（考试辅助）      ：引擎自己点击/翻页，悬浮窗只是**状态显示器**；
                            刻意不显示题干（安全边界：怕被共享屏幕录进去）；
                            需要 WDA_EXCLUDEFROMCAPTURE（截图时不能截到自己，
                            因为引擎的 OCR 识别就是靠截图）。
  TutorOverlay（练习辅助）：用户自己在外部作答，悬浮窗是**交互面板**——
                            题干本来就是用户自己的材料，必须显示才有意义；
                            不加 WDA_EXCLUDEFROMCAPTURE（用户可能想截图记录练习过程，
                            而且题干显示出来本就不怕被截到）。

共用的 Win32 细节（从 overlay.py 原样复用，别重复踩坑）：
  * ensure_dpi_aware() / work_area() / _hwnd_of()：直接从 overlay 模块导入。
  * WS_EX_TOOLWINDOW（不进 Alt-Tab / 任务栏）+ WS_EX_NOACTIVATE（点按钮不抢焦点，
    用户在外部软件里的输入焦点不受影响）。
  * tkinter 的 mainloop 必须在创建它的线程里跑；HTTP handler 只写 self._state 字典，
    UI 线程用 root.after(N) 自己读并重绘。

新增的能力（exam 悬浮窗没有）：
  * 可拖动定位：标题栏绑定鼠标按下/拖动，用户可以把窗口挪到不挡题的位置。
  * 选项按钮：点击即把 "choose:<letter>" 推进 take_actions()，不是显示用，
    是真正的输入——调用方（tutor.grade）判分后把结果通过 update() 推回来渲染。
  * 选项数量不固定（2~6+）：用固定上限的 slot（MAX_OPTIONS）隐藏多余的，
    不逐帧销毁重建 —— 和 overlay.py 的 _track_rows 同一个「不跳动」思路。
"""

import ctypes
import ctypes.wintypes as wt
import threading
import time

from overlay import ensure_dpi_aware, work_area, _hwnd_of, GWL_EXSTYLE, WS_EX_TOOLWINDOW, WS_EX_NOACTIVATE

# 窗口外观：比 exam 悬浮窗（420）宽一截——要放题干+选项+解析，内容量明显更大。
_WIDTH = 520
_MIN_HEIGHT = 220
_MAX_HEIGHT = 680
_MARGIN = 24
_NOTE_WRAP = _WIDTH - 40
_STEM_WRAP = _WIDTH - 40
# 选项按钮上限：超过这个数量的异常题目只显示前 N 个，不无限长高把窗口撑出屏幕。
MAX_OPTIONS = 8

_BG = "#101318"
_FG = "#e5e7eb"
_DIM = "#9aa4b2"
_OK = "#22c55e"
_WARN = "#f59e0b"
_BAD = "#ef4444"
_ACCENT = "#7dd3fc"
_OPT_BG = "#1b1f27"
_OPT_BG_HOVER = "#232834"


class TutorOverlay:
    """练习辅助交互悬浮窗。线程安全：update() 只写 dict，UI 线程自己读。"""

    def __init__(self, log=None):
        self._log = log or (lambda m: None)
        self._lock = threading.Lock()
        self._state = {}
        self._visible = False
        self._want_show = False
        self._want_hide = False
        self._actions = []  # 用户交互产生的事件，等宿主取走
        self._thread = None
        self._root = None
        self._hwnd = None
        self._ready = threading.Event()
        self._shown_evt = threading.Event()
        self._failed = None
        self._labels = {}
        self._option_rows = []  # 固定 MAX_OPTIONS 个槽位，运行期按需显示/隐藏
        self._cur_h = 0
        # 拖动：记录按下时鼠标相对窗口左上角的偏移，拖动时用它反推新的窗口位置
        self._drag = {"x": 0, "y": 0}

    # ── 对外接口（主线程可调）── 与 overlay.Overlay 同一套方法名，便于调用方统一处理
    def available(self):
        return self._ready.is_set() and self._failed is None

    def error(self):
        return self._failed

    def hwnd(self):
        return self._hwnd

    def show(self, state=None, wait=True):
        """请求显示。wait=True 时等到 UI 线程真的显示出来再返回（同 Overlay.show 的理由）。"""
        with self._lock:
            self._want_show = True
            self._want_hide = False
            self._shown_evt.clear()
            if state:
                self._state.update(state)
        if wait:
            self._shown_evt.wait(timeout=3.0)

    def update(self, state):
        with self._lock:
            self._state.update(state or {})

    def hide(self):
        with self._lock:
            self._want_hide = True
            self._want_show = False

    def take_actions(self):
        """取走并清空用户交互产生的事件（宿主轮询用）。"""
        with self._lock:
            out = list(self._actions)
            self._actions = []
            return out

    def is_visible(self):
        return self._visible

    def raise_top(self):
        root = self._root
        if root is None:
            return
        try:
            root.attributes("-topmost", True)
            if self._hwnd:
                u32 = ctypes.windll.user32
                u32.SetWindowPos(ctypes.c_void_p(self._hwnd), ctypes.c_void_p(-1),
                                 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010)  # NOSIZE|NOMOVE|NOACTIVATE
        except Exception:
            pass

    # ── 生命周期 ─────────────────────────────────────────
    def start(self):
        if self._thread and self._thread.is_alive():
            return True
        self._thread = threading.Thread(target=self._run, name="tutor-overlay", daemon=True)
        self._thread.start()
        ok = self._ready.wait(timeout=6.0)
        if not ok:
            self._failed = self._failed or "练习悬浮窗线程 6 秒内未就绪"
        return self.available()

    def stop(self):
        with self._lock:
            self._want_hide = True
        if self._root is not None:
            try:
                self._root.after(0, self._destroy)
            except Exception:
                pass

    # ── UI 线程 ──────────────────────────────────────────
    def _run(self):
        try:
            import tkinter as tk
        except Exception as e:  # pragma: no cover
            self._failed = f"tkinter 不可用: {e}"
            self._ready.set()
            return

        ensure_dpi_aware()
        try:
            root = tk.Tk()
        except Exception as e:  # pragma: no cover
            self._failed = f"创建窗口失败: {e}"
            self._ready.set()
            return

        try:
            root.withdraw()
            root.overrideredirect(True)
            root.attributes("-topmost", True)
            root.configure(bg=_BG)

            # 初始定位：屏幕右侧中部，避免和 exam 悬浮窗（右下角）叠在一起——
            # 两者互斥运行，但仍各自取不同锚点，给以后"万一同时存在"留余地。
            wx, wy, ww, wh = work_area()
            x = max(0, wx + ww - _WIDTH - _MARGIN)
            y = max(0, wy + (wh - _MIN_HEIGHT) // 2)

            self._build(root, tk)
            self._root = root
            root.update_idletasks()
            need_h = max(_MIN_HEIGHT, min(_MAX_HEIGHT, root.winfo_reqheight() + 4))
            root.geometry(f"{_WIDTH}x{need_h}+{x}+{y}")
            self._cur_h = need_h
            root.update_idletasks()
            root.update()

            self._apply_win32_style(root)
            self._ready.set()
            root.after(200, self._tick)
            root.mainloop()
        except Exception as e:  # pragma: no cover
            self._failed = f"练习悬浮窗异常: {e}"
            self._ready.set()
            try:
                root.destroy()
            except Exception:
                pass

    def _build(self, root, tk):
        outer = tk.Frame(root, bg=_BG, highlightthickness=1, highlightbackground="#2a2f3a")
        outer.pack(fill="both", expand=True)

        # ── 标题栏：可拖动 + 停止按钮（右上角 ×） ──────────────
        titlebar = tk.Frame(outer, bg="#171b22", cursor="fleur")
        titlebar.pack(fill="x")
        titlebar.bind("<ButtonPress-1>", self._drag_start)
        titlebar.bind("<B1-Motion>", self._drag_move)

        dot = tk.Label(titlebar, text="●", fg=_OK, bg="#171b22", font=("Microsoft YaHei", 10))
        dot.pack(side="left", padx=(10, 4), pady=6)
        dot.bind("<ButtonPress-1>", self._drag_start)
        dot.bind("<B1-Motion>", self._drag_move)
        self._labels["dot"] = dot

        title = tk.Label(titlebar, text="练习辅助", fg=_FG, bg="#171b22", font=("Microsoft YaHei", 10, "bold"))
        title.pack(side="left", pady=6)
        title.bind("<ButtonPress-1>", self._drag_start)
        title.bind("<B1-Motion>", self._drag_move)
        self._labels["title"] = title

        close_btn = tk.Label(titlebar, text="×", fg=_DIM, bg="#171b22", font=("Microsoft YaHei", 12), padx=8, cursor="hand2")
        close_btn.pack(side="right")
        close_btn.bind("<Button-1>", lambda _e: self._push_action("stop_and_back"))
        close_btn.bind("<Enter>", lambda _e: close_btn.config(fg=_BAD))
        close_btn.bind("<Leave>", lambda _e: close_btn.config(fg=_DIM))

        body = tk.Frame(outer, bg=_BG)
        body.pack(fill="both", expand=True, padx=14, pady=(8, 11))

        # ── 来源 / 进度（小字，置顶） ──────────────────────
        self._labels["source"] = tk.Label(body, text="", fg=_DIM, bg=_BG, font=("Microsoft YaHei", 9), anchor="w")
        self._labels["source"].pack(fill="x")

        # ── 题干 ──────────────────────────────────────────
        self._labels["stem"] = tk.Label(body, text="等待读题…", fg=_FG, bg=_BG, font=("Microsoft YaHei", 11),
                                        anchor="w", justify="left", wraplength=_STEM_WRAP)
        self._labels["stem"].pack(fill="x", pady=(6, 8))

        # ── 选项：固定 MAX_OPTIONS 个槽位，按需显示 ──────────
        opts_frame = tk.Frame(body, bg=_BG)
        opts_frame.pack(fill="x")
        self._labels["optsFrame"] = opts_frame
        for i in range(MAX_OPTIONS):
            letter = chr(65 + i)
            row = tk.Label(opts_frame, text="", fg=_FG, bg=_OPT_BG, font=("Microsoft YaHei", 10),
                           anchor="w", justify="left", wraplength=_STEM_WRAP - 16,
                           padx=10, pady=6, cursor="hand2")
            row.pack(fill="x", pady=(0, 6))
            row.bind("<Button-1>", lambda _e, lt=letter: self._push_action("choose:" + lt))
            row.bind("<Enter>", lambda _e, w=row: self._hover(w, True))
            row.bind("<Leave>", lambda _e, w=row: self._hover(w, False))
            row.pack_forget()
            self._option_rows.append(row)

        # ── 提示 / 解析展开区：可滚动（Text + Scrollbar），不是普通 Label ──────
        # 原来用 Label + wraplength：内容一长就被整窗高度上限（_MAX_HEIGHT）截掉，
        # 看不到后半截也滚不动。改用固定可见高度的 Text + 纵向滚动条，
        # 内容多少都能看完，窗口本身的高度不再随内容长度膨胀。
        hint_frame = tk.Frame(body, bg="#141922", highlightthickness=1, highlightbackground="#2a2f3a")
        hint_text = tk.Text(hint_frame, height=6, wrap="word", bg="#141922", fg=_ACCENT,
                            font=("Microsoft YaHei", 9), bd=0, highlightthickness=0,
                            padx=8, pady=6, cursor="arrow", state="disabled")
        hint_scroll = tk.Scrollbar(hint_frame, orient="vertical", command=hint_text.yview)
        hint_text.configure(yscrollcommand=hint_scroll.set)
        hint_text.pack(side="left", fill="both", expand=True)
        hint_scroll.pack(side="right", fill="y")
        hint_text.bind("<MouseWheel>", lambda e: hint_text.yview_scroll(int(-1 * (e.delta / 120)), "units"))
        self._labels["hint"] = hint_text
        self._labels["hintFrame"] = hint_frame

        # ── 按钮行（先 pack 到 bottom，和 overlay.py 同样的理由：
        #     pack 按调用顺序分配空间，后 pack 的会被挤出窗口；
        #     按钮必须先占住底部，内容多了也不会把按钮顶没） ──────
        row = tk.Frame(body, bg=_BG)
        row.pack(fill="x", side="bottom", pady=(8, 0))

        def mkbtn(text, color, cmd):
            b = tk.Label(row, text=text, fg=color, bg=_OPT_BG, font=("Microsoft YaHei", 9),
                        padx=10, pady=5, cursor="hand2")
            b.pack(side="left", padx=(0, 8))
            b.bind("<Button-1>", lambda _e: cmd())
            return b

        self._labels["btnHint"] = mkbtn("提示", _WARN, lambda: self._push_action("hint"))
        self._labels["btnExplain"] = mkbtn("看解析", _ACCENT, lambda: self._push_action("explain"))
        self._labels["btnNext"] = mkbtn("下一题", _OK, lambda: self._push_action("next"))
        mkbtn("停止并返回", _BAD, lambda: self._push_action("stop_and_back"))

        # ── 底部状态栏 ──────────────────────────────────────
        self._labels["status"] = tk.Label(body, text="", fg=_DIM, bg=_BG, font=("Microsoft YaHei", 9), anchor="w")
        self._labels["status"].pack(fill="x", side="bottom", pady=(0, 6))

    # ── 拖动：标题栏按下记偏移，移动时用屏幕坐标 - 偏移算新窗口位置 ──────
    def _drag_start(self, event):
        self._drag["x"] = event.x_root
        self._drag["y"] = event.y_root

    def _drag_move(self, event):
        root = self._root
        if root is None:
            return
        dx = event.x_root - self._drag["x"]
        dy = event.y_root - self._drag["y"]
        if dx == 0 and dy == 0:
            return
        x = root.winfo_x() + dx
        y = root.winfo_y() + dy
        root.geometry(f"+{x}+{y}")
        self._drag["x"] = event.x_root
        self._drag["y"] = event.y_root

    def _hover(self, widget, on):
        widget.config(bg=_OPT_BG_HOVER if on else _OPT_BG)

    def _push_action(self, name):
        with self._lock:
            self._actions.append({"action": name, "at": time.time()})

    def _apply_win32_style(self, root):
        """不进 Alt-Tab / 任务栏 + 点按钮不抢焦点。**刻意不加 WDA_EXCLUDEFROMCAPTURE**
        ——见文件头：练习场景题干本就要显示，用户可能想截图记录练习过程。"""
        u32 = ctypes.windll.user32
        try:
            h = _hwnd_of(root)
            self._hwnd = h
            ex = u32.GetWindowLongW(ctypes.c_void_p(h), GWL_EXSTYLE)
            ex |= WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE
            u32.SetWindowLongW(ctypes.c_void_p(h), GWL_EXSTYLE, ex)
            u32.SetWindowPos(ctypes.c_void_p(h), None, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0004 | 0x0010 | 0x0020)
            self._log("练习悬浮窗已就位（置顶 / 不进 Alt-Tab / 可拖动）")
        except Exception as e:  # pragma: no cover
            self._log(f"练习悬浮窗 Win32 样式设置失败: {e}")

    def _destroy(self):
        try:
            if self._root is not None:
                self._root.destroy()
        except Exception:
            pass

    # ── 每 200ms：应用宿主推送的新状态 ───────────────────
    def _tick(self):
        root = self._root
        if root is None:
            return
        try:
            with self._lock:
                st = dict(self._state)
                show = self._want_show
                hide = self._want_hide
                self._want_show = False
                self._want_hide = False

            if hide and self._visible:
                root.withdraw()
                self._visible = False
            elif show and not self._visible:
                root.deiconify()
                root.attributes("-topmost", True)
                root.lift()
                self._visible = True
                self._shown_evt.set()

            if self._visible:
                self._render(st)
                try:
                    root.update_idletasks()
                    want = min(_MAX_HEIGHT, max(_MIN_HEIGHT, root.winfo_reqheight() + 4))
                    if abs(want - self._cur_h) >= 4:
                        root.geometry(f"{_WIDTH}x{want}")
                        self._cur_h = want
                except Exception:
                    pass
        except Exception:
            pass
        try:
            root.after(200, self._tick)
        except Exception:
            pass

    def _render(self, st):
        """渲染一帧。字段由 buildTutorOverlayState（lib/core/overlay-view.js，步骤②新增）决定，
        这里只负责把内容贴上去，不做业务判断（同 overlay.py._render 的约定）。"""
        L = self._labels
        run = str(st.get("run") or "idle")
        done = run == "done"

        L["dot"].config(fg=(_OK if run == "active" else (_DIM if run == "idle" else _WARN)))
        L["title"].config(text=str(st.get("title") or "练习辅助"))

        source = str(st.get("source") or "")
        prog = st.get("prog")
        # prog[1]（总数）可能是 None——来自网页/桌面这类一题一题读的来源，事先不知道总数。
        # 不能因为没有总数就整段不显示：至少显示"第 N 题"，否则看起来像是 §一 N6 那类
        # "题号一直不变"的 bug，其实只是没有总数可配。
        if isinstance(prog, (list, tuple)) and len(prog) == 2 and prog[0]:
            source = (source + "  ·  " if source else "") + (f"第 {prog[0]}/{prog[1]} 题" if prog[1] else f"第 {prog[0]} 题")
        L["source"].config(text=source)

        qtype = str(st.get("qtype") or "")
        stem = str(st.get("stem") or "")
        L["stem"].config(text=((f"【{qtype}】" if qtype else "") + stem) if stem else "等待读题…")

        self._render_options(st)

        hint_text = str(st.get("hintText") or "")
        explanation = str(st.get("explanation") or "")
        combined = "\n\n".join(x for x in (hint_text, explanation) if x)
        # 按钮行 / 状态栏已用 side='bottom' 占住底部，这里按普通顺序 pack 即可
        # 落在选项区之后、按钮行之前，不需要 before。
        hl = L["hint"]
        hf = L["hintFrame"]
        if combined:
            # Text 组件必须先 normal 才能改内容，改完立刻 disabled 恢复只读（用户不能编辑提示文字）。
            hl.config(state="normal")
            hl.delete("1.0", "end")
            hl.insert("1.0", combined)
            hl.see("1.0")  # 每次换内容滚回顶部，不是停在上一条的滚动位置
            hl.config(state="disabled")
            if not hf.winfo_ismapped():
                hf.pack(fill="x", pady=(4, 0))
        elif hf.winfo_ismapped():
            hf.pack_forget()

        graded = st.get("graded")
        note_parts = []
        if graded:
            correct = bool(graded.get("correct"))
            note_parts.append("✓ 回答正确" if correct else ("✗ 回答有误，正确答案 " + str(graded.get("correctAnswer") or "—")))
            # 判分来源的免责说明（"题库标准答案"还是"模型猜的，仅供参考"）由 JS 侧组好文字传进来，
            # 这里只负责贴上去——不能让用户以为悬浮窗里的"正确答案"都和题库一样可靠。
            extra_note = str(graded.get("note") or "")
            if extra_note:
                note_parts.append(extra_note)
        if done:
            note_parts.append("已结束")
        note = str(st.get("note") or "")
        if note:
            note_parts.append(note)
        L["status"].config(text=" · ".join(note_parts), fg=(_OK if graded and graded.get("correct") else (_BAD if graded else _DIM)))

        has_hint_target = bool(stem) and not done
        L["btnHint"].config(fg=(_WARN if has_hint_target else _DIM))
        L["btnExplain"].config(fg=(_ACCENT if has_hint_target else _DIM))

    def _render_options(self, st):
        L = self._labels
        options = st.get("options") or []
        selected = str(st.get("selected") or "")
        graded = st.get("graded") or None
        correct_answer = str((graded or {}).get("correctAnswer") or "")

        for i, row in enumerate(self._option_rows):
            if i >= len(options) or i >= MAX_OPTIONS:
                if row.winfo_ismapped():
                    row.pack_forget()
                continue
            opt = options[i]
            letter = str(opt.get("letter") or chr(65 + i))
            text = str(opt.get("text") or "")
            row.config(text=f"{letter}.  {text}")
            # 配色优先级：已判分 → 按对错标色；未判分但用户选过 → 高亮已选；都没有 → 默认底色
            if graded:
                if letter in correct_answer:
                    row.config(bg="#163a22", fg=_OK)
                elif letter == selected:
                    row.config(bg="#3a1620", fg=_BAD)
                else:
                    row.config(bg=_OPT_BG, fg=_DIM)
            elif letter == selected:
                row.config(bg="#1f2b3a", fg=_ACCENT)
            else:
                row.config(bg=_OPT_BG, fg=_FG)
            if not row.winfo_ismapped():
                row.pack(fill="x", pady=(0, 6))
