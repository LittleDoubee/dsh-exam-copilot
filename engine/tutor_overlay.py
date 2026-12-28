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
import hashlib
import json
import os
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
# 题干+选项滚动区的固定可见高度（像素）；内容超出后靠纵向滚动看全，窗口高度不再被撑爆。
_SCROLL_HEIGHT = 200
# 滚动区内文字换行宽度：扣掉滚动条与内边距。
_SCROLL_WRAP = _STEM_WRAP - 20

_BG = "#101318"
_FG = "#e5e7eb"
_DIM = "#9aa4b2"
_OK = "#22c55e"
_WARN = "#f59e0b"
_BAD = "#ef4444"
_ACCENT = "#7dd3fc"
_OPT_BG = "#1b1f27"
_OPT_BG_HOVER = "#232834"

# busy 单飞进行中仍可点击的动作：停止/返回与拖动类
_BUSY_ALLOWED_ACTIONS = ("stop_and_back", "moved")

# × 两段确认的有效期（秒）与确认期标题提示
CLOSE_TTL = 3.0
CLOSE_ARM_TEXT = "练习辅助 · 再点一次 × 结束"
# 填空/问答型题目无法在悬浮窗内作答时的引导文案
TEXT_MODE_HINT = "本题为填空/问答：请点「停止并返回」，在面板里作答"
# 全局热键：Ctrl+Alt+1..8 选/切选项，Ctrl+Alt+Enter 提交，H/E/N/S 对应提示/解析/下一题/停止。
MOD_ALT = 0x0001
MOD_CONTROL = 0x0002
MOD_NOREPEAT = 0x4000
_HOTKEY_MODS = MOD_CONTROL | MOD_ALT | MOD_NOREPEAT
WM_HOTKEY = 0x0312
WM_QUIT = 0x0012
# 位置偏好文件：放在本模块旁，运行时生成；不随包分发。
_PREFS_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_tutor_overlay_prefs.json")


def build_hotkey_map():
    """默认全局热键表：id/vk/modifiers/action 四项，按注册顺序排列。"""
    items = []
    for i in range(8):
        items.append({"id": 1 + i, "vk": 0x31 + i, "modifiers": _HOTKEY_MODS, "action": f"choice:{i}"})
    items.extend([
        {"id": 9, "vk": 0x0D, "modifiers": _HOTKEY_MODS, "action": "submit"},
        {"id": 10, "vk": 0x48, "modifiers": _HOTKEY_MODS, "action": "hint"},
        {"id": 11, "vk": 0x45, "modifiers": _HOTKEY_MODS, "action": "explain"},
        {"id": 12, "vk": 0x4E, "modifiers": _HOTKEY_MODS, "action": "next"},
        {"id": 13, "vk": 0x53, "modifiers": _HOTKEY_MODS, "action": "stop_and_back"},
    ])
    return items


def hotkey_action(action, state):
    """热键动作名 → 待执行动作 dict；choice 项越界或无状态时返回 None。"""
    action = str(action or "")
    if not action.startswith("choice:"):
        return {"action": action, "value": None} if action else None
    if not isinstance(state, dict):
        return None
    try:
        idx = int(action.split(":", 1)[1])
    except (TypeError, ValueError):
        return None
    if idx < 0:
        return None
    choices = resolve_choices(state)
    if idx >= len(choices):
        return None
    choice = choices[idx]
    mode = answer_mode(state)
    name = "toggle" if mode == "multi" else "choose"
    return {"action": name, "value": choice_value(choice)}


def clamp_pos(x, y, work_area, width, height):
    """把窗口位置夹进工作区；工作区比窗口还小时退化为工作区左上角。非法输入返回 None。"""
    try:
        x, y = int(x), int(y)
        wx, wy, ww, wh = [int(v) for v in work_area]
        width, height = int(width), int(height)
    except (TypeError, ValueError):
        return None
    if ww <= 0 or wh <= 0 or width <= 0 or height <= 0:
        return None
    if ww < width:
        cx = wx
    else:
        cx = min(max(x, wx), wx + ww - width)
    if wh < height:
        cy = wy
    else:
        cy = min(max(y, wy), wy + wh - height)
    return (cx, cy)


def load_prefs(path):
    """读取位置/热键偏好；文件缺失、损坏或非 dict 时返回空字典，不抛错。"""
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_prefs(path, data):
    """写偏好文件；先写临时文件再替换，避免中途失败留下半截 JSON。"""
    try:
        tmp = str(path) + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False)
        os.replace(tmp, path)
        return True
    except Exception:
        try:
            if os.path.exists(str(path) + ".tmp"):
                os.remove(str(path) + ".tmp")
        except Exception:
            pass
        return False


def hint_display_text(st):
    """提示区整段文本：优先用视图组好的 hintPanel，旧帧回退 hintText + explanation。"""
    st = st or {}
    panel = st.get("hintPanel")
    if isinstance(panel, str) and panel:
        return panel
    hint_text = str(st.get("hintText") or "")
    explanation = str(st.get("explanation") or "")
    return "\n\n".join(x for x in (hint_text, explanation) if x)


def action_blocked(name, busy):
    """busy 单飞期间忽略非停止类动作。"""
    return bool(busy) and name not in _BUSY_ALLOWED_ACTIONS


def hint_action_blocked(state):
    """视图明确给出 canHint=False 时忽略提示点击（按钮置灰与点击闸门一致）。

    canHint 缺省视为旧帧，交回原有行为判定；只有显式为假才拦截。
    """
    if not isinstance(state, dict) or state.get("canHint") is None:
        return False
    return not bool(state.get("canHint"))


def answer_mode(st):
    """题型语义：缺字段或非法值时按单选处理（兼容旧帧）。"""
    st = st or {}
    mode = str(st.get("answerMode") or "")
    if mode in ("single", "multi", "judge", "text"):
        return mode
    return "single"


def resolve_choices(st):
    """选项列表：优先视图 choices；旧帧缺 choices 时由 options 按单选语义回退。"""
    st = st or {}
    choices = st.get("choices")
    if isinstance(choices, list):
        return [c for c in choices if isinstance(c, dict)]
    out = []
    for i, opt in enumerate(st.get("options") or []):
        if not isinstance(opt, dict):
            continue
        letter = str(opt.get("letter") or chr(65 + i))
        out.append({"value": letter, "label": letter, "text": str(opt.get("text") or "")})
    return out


def choice_value(choice):
    """选项的提交值：字母或判断题的 对/错。"""
    choice = choice or {}
    return str(choice.get("value") or choice.get("label") or "")


def choice_label(choice):
    """选项按钮文案：有选项文字时为「字母. 文字」，判断题/无文字时只有 label。"""
    choice = choice or {}
    label = str(choice.get("label") or choice.get("value") or "")
    text = str(choice.get("text") or "").strip()
    if text:
        return f"{label}. {text}" if label else text
    return label


def choice_to_action(choice, mode="single"):
    """选项点击对应的动作对象：多选 toggle，其余（单选/判断）choose。"""
    name = "toggle" if mode == "multi" else "choose"
    return {"action": name, "value": choice_value(choice)}


def choice_state(st, value, mode="single"):
    """单个选项的状态：correct / wrong / selected / idle。"""
    st = st or {}
    if bool(st.get("busy")):
        return "idle"
    value = str(value or "")
    if not value:
        return "idle"
    selected = str(st.get("selected") or "")
    graded = st.get("graded") or None
    is_multi = mode == "multi"
    in_selected = (value in selected) if is_multi else (value == selected)
    if graded:
        correct_answer = str(graded.get("correctAnswer") or "")
        in_correct = (value in correct_answer) if is_multi else (value == correct_answer)
        if in_correct:
            return "correct"
        if in_selected:
            return "wrong"
        return "idle"
    return "selected" if in_selected else "idle"


def choice_style(st, value, mode="single"):
    """选项行（背景色, 前景色）：busy 全禁用；其余按 choice_state 配色。"""
    st = st or {}
    if bool(st.get("busy")):
        return _OPT_BG, _DIM
    state = choice_state(st, value, mode)
    if state == "correct":
        return "#163a22", _OK
    if state == "wrong":
        return "#3a1620", _BAD
    if state == "selected":
        return "#1f2b3a", _ACCENT
    return _OPT_BG, (_DIM if st.get("graded") else _FG)


def hidden_options_text(st):
    """超限选项提示文案；没有隐藏选项时返回空串。"""
    st = st or {}
    choices = resolve_choices(st)
    _shown, truncated = truncate_choices(choices)
    try:
        declared = int(st.get("hiddenOptions") or 0)
    except (TypeError, ValueError):
        declared = 0
    n = max(truncated, declared)
    return f"……还有 {n} 个选项，请在原页面查看" if n > 0 else ""


def truncate_choices(choices, max_n=MAX_OPTIONS):
    """选项截断：返回 (可见列表前 max_n 项, 超出数量)。非列表按空处理。"""
    items = choices if isinstance(choices, list) else []
    limit = max(0, int(max_n))
    return items[:limit], max(0, len(items) - limit)


_SIG_FIELDS = ("run", "title", "source", "prog", "qtype", "stem", "options",
               "choices", "answerMode", "selected", "graded", "hintPanel",
               "hintText", "explanation", "busy", "busyText", "hiddenOptions",
               "hintLevel", "canHint", "note")
_QUESTION_SIG_FIELDS = ("prog", "qtype", "stem", "options", "choices")


def _canonical(value):
    """把任意嵌套结构规整成键序稳定的可序列化形态。"""
    if isinstance(value, dict):
        return {str(k): _canonical(v) for k, v in sorted(value.items(), key=lambda kv: str(kv[0]))}
    if isinstance(value, (list, tuple)):
        return [_canonical(v) for v in value]
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    return str(value)


def _signature(st, fields):
    st = st or {}
    payload = {key: _canonical(st.get(key)) for key in fields}
    raw = json.dumps(payload, sort_keys=True, ensure_ascii=False, default=str)
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()


def view_signature(st):
    """视图帧可见内容签名（忽略键序）：相同则跳过重建，避免每 200ms 重贴文本与把滚动拉回顶部。"""
    return _signature(st, _SIG_FIELDS)


def question_signature(st):
    """题目标识签名：只有题干/题型/选项/题号变化时才需要把滚动区复位到顶部。"""
    return _signature(st, _QUESTION_SIG_FIELDS)


def submit_visible(st):
    """多选提交按钮可见条件：多选题、尚未判分、且有选项。"""
    st = st or {}
    return (answer_mode(st) == "multi"
            and not st.get("graded")
            and bool(resolve_choices(st)))


def close_next_state(now, armed_until, ttl=CLOSE_TTL):
    """× 两段确认状态机：首次/过期只武装，确认期内再点才真正结束。"""
    now = float(now)
    if armed_until and now <= float(armed_until):
        return {"action": "stop_and_back", "armed_until": 0.0, "prompt": False}
    return {"action": "", "armed_until": now + float(ttl), "prompt": True}


def close_armed(now, armed_until):
    """确认期是否仍有效。"""
    return bool(armed_until) and float(now) <= float(armed_until)


def status_view(st):
    """底部状态栏文案与颜色：busy 时显示进行中文案，不拼接判分/完成文案。"""
    st = st or {}
    busy = bool(st.get("busy"))
    busy_text = str(st.get("busyText") or "")
    if busy:
        return busy_text, _WARN
    run = str(st.get("run") or "idle")
    graded = st.get("graded")
    note_parts = []
    if graded:
        correct = bool(graded.get("correct"))
        note_parts.append("✓ 回答正确" if correct else ("✗ 回答有误，正确答案 " + str(graded.get("correctAnswer") or "—")))
        # 题库判分时打上来源徽标；模型判分只保留 note 的免责说明，避免与 label 重复。
        if str(graded.get("judgedBy") or "") == "bank":
            note_parts.append("题库标准答案")
        # 判分来源的免责说明（"题库标准答案"还是"模型猜的，仅供参考"）由 JS 侧组好文字传进来，
        # 这里只负责贴上去——不能让用户以为悬浮窗里的"正确答案"都和题库一样可靠。
        extra_note = str(graded.get("note") or "")
        if extra_note:
            note_parts.append(extra_note)
    if run == "done":
        note_parts.append("已结束")
    note = str(st.get("note") or "")
    if note:
        note_parts.append(note)
    fg = _OK if graded and graded.get("correct") else (_BAD if graded else _DIM)
    return " · ".join(note_parts), fg


def button_colors(st):
    """提示/解析/下一题按钮前景色：busy 时禁用色，空闲时恢复原配色。"""
    st = st or {}
    if bool(st.get("busy")):
        return {"btnHint": _DIM, "btnExplain": _DIM, "btnNext": _DIM}
    run = str(st.get("run") or "idle")
    done = run == "done"
    stem = str(st.get("stem") or "")
    has_target = bool(stem) and not done
    if st.get("canHint") is not None:
        hint_on = bool(st.get("canHint"))
    else:
        try:
            hint_level = int(st.get("hintLevel") or 0)
        except (TypeError, ValueError):
            hint_level = 0
        hint_on = has_target and hint_level < 3
    return {
        "btnHint": _WARN if hint_on else _DIM,
        "btnExplain": _ACCENT if has_target else _DIM,
        "btnNext": _OK,
    }


def option_style(st, letter):
    """单选语义的旧入口，保留给旧调用/旧测试；新渲染走 choice_style。"""
    return choice_style(st, letter, "single")


class TutorOverlay:
    """练习辅助交互悬浮窗。线程安全：update() 只写 dict，UI 线程自己读。"""

    def __init__(self, log=None, prefs_path=None):
        self._log = log or (lambda m: None)
        self._prefs_path = prefs_path or _PREFS_FILE
        self._prefs = load_prefs(self._prefs_path)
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
        self._last_state = {}  # 最近一帧状态，供点击闸门判 busy
        self._busy_now = False  # 当前渲染帧是否处于 busy 单飞中
        self._rendered_choices = []  # 当前渲染出的选项，点击时按索引取提交值
        self._rendered_mode = "single"
        self._close_armed_until = 0.0  # × 两段确认的武装截止时间
        self._last_view_sig = None  # 上一帧可见内容签名，相同则跳过重建
        self._last_question_sig = None  # 上一帧题目标识签名，变化才复位滚动
        self._last_hint_text = ""  # 上一帧提示区文本，相同则不重写 Text（避免拉回顶部）
        self._hotkey_thread = None
        self._hotkey_tid = None
        self._hotkey_ids = []
        self._hotkey_stop = False
        self._hotkey_failed_logged = False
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
            # 上次拖动保存的位置优先，但要夹进当前工作区（换显示器/分辨率后可能越界）。
            pref_x = self._prefs.get("x")
            pref_y = self._prefs.get("y")
            if pref_x is not None and pref_y is not None:
                pos = clamp_pos(pref_x, pref_y, (wx, wy, ww, wh), _WIDTH, _MIN_HEIGHT)
                if pos is not None:
                    x, y = pos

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
        titlebar.bind("<ButtonRelease-1>", lambda _e: self._on_drag_end())

        dot = tk.Label(titlebar, text="●", fg=_OK, bg="#171b22", font=("Microsoft YaHei", 10))
        dot.pack(side="left", padx=(10, 4), pady=6)
        dot.bind("<ButtonPress-1>", self._drag_start)
        dot.bind("<B1-Motion>", self._drag_move)
        dot.bind("<ButtonRelease-1>", lambda _e: self._on_drag_end())
        self._labels["dot"] = dot

        title = tk.Label(titlebar, text="练习辅助", fg=_FG, bg="#171b22", font=("Microsoft YaHei", 10, "bold"))
        title.pack(side="left", pady=6)
        title.bind("<ButtonPress-1>", self._drag_start)
        title.bind("<B1-Motion>", self._drag_move)
        title.bind("<ButtonRelease-1>", lambda _e: self._on_drag_end())
        self._labels["title"] = title

        close_btn = tk.Label(titlebar, text="×", fg=_DIM, bg="#171b22", font=("Microsoft YaHei", 12), padx=8, cursor="hand2")
        close_btn.pack(side="right")
        close_btn.bind("<Button-1>", lambda _e: self._on_close_clicked())
        close_btn.bind("<Enter>", lambda _e: close_btn.config(fg=_BAD))
        close_btn.bind("<Leave>", lambda _e: close_btn.config(fg=_DIM))

        body = tk.Frame(outer, bg=_BG)
        body.pack(fill="both", expand=True, padx=14, pady=(8, 11))

        # ── 来源 / 进度（小字，置顶） ──────────────────────
        self._labels["source"] = tk.Label(body, text="", fg=_DIM, bg=_BG, font=("Microsoft YaHei", 9), anchor="w")
        self._labels["source"].pack(fill="x")

        # ── 可滚动内容区：题干 + 选项 + 填空引导/超限提示 ──────────
        # 长题干或多选项会超过窗口高度上限（_MAX_HEIGHT）；固定可见高度 + 纵向滚动
        # 让内容能滚全，而不是被裁掉。窗口总高仍由 reqheight 夹取逻辑决定。
        scroll_wrap = tk.Frame(body, bg=_BG)
        scroll_wrap.pack(fill="both", expand=True)
        scroll_canvas = tk.Canvas(scroll_wrap, bg=_BG, highlightthickness=0, bd=0,
                                  height=_SCROLL_HEIGHT)
        scrollbar = tk.Scrollbar(scroll_wrap, orient="vertical", command=scroll_canvas.yview)
        scroll_canvas.configure(yscrollcommand=scrollbar.set)
        scrollbar.pack(side="right", fill="y")
        scroll_canvas.pack(side="left", fill="both", expand=True)
        inner = tk.Frame(scroll_canvas, bg=_BG)
        inner_window = scroll_canvas.create_window((0, 0), window=inner, anchor="nw")
        inner.bind("<Configure>", lambda _e: scroll_canvas.configure(scrollregion=scroll_canvas.bbox("all")))
        scroll_canvas.bind("<Configure>", lambda e: scroll_canvas.itemconfigure(inner_window, width=e.width))
        self._labels["scrollCanvas"] = scroll_canvas
        self._labels["scrollInner"] = inner

        # 鼠标滚轮只在指针进入滚动区时生效：Enter 绑到全局，Leave 后等指针落点确认再解绑，
        # 避免在内嵌子控件之间移动时（帧→选项行）<Leave> 提前解绑导致滚轮失效。
        def _wheel(e):
            scroll_canvas.yview_scroll(int(-1 * (e.delta / 120)), "units")
            return "break"

        def _in_scroll_area():
            try:
                px, py = root.winfo_pointerxy()
                w = scroll_canvas.winfo_containing(px, py)
            except Exception:
                return False
            while w is not None:
                if w is scroll_canvas or w is inner:
                    return True
                w = getattr(w, "master", None)
            return False

        def _wheel_enter(_e):
            try:
                root.bind_all("<MouseWheel>", _wheel)
            except Exception:
                pass

        def _wheel_leave(_e):
            def _check():
                try:
                    if not _in_scroll_area():
                        root.unbind_all("<MouseWheel>")
                except Exception:
                    pass
            try:
                root.after(80, _check)
            except Exception:
                pass

        for w in (scroll_canvas, inner):
            w.bind("<Enter>", _wheel_enter)
            w.bind("<Leave>", _wheel_leave)

        # ── 题干 ──────────────────────────────────────────
        self._labels["stem"] = tk.Label(inner, text="等待读题…", fg=_FG, bg=_BG, font=("Microsoft YaHei", 11),
                                        anchor="w", justify="left", wraplength=_SCROLL_WRAP)
        self._labels["stem"].pack(fill="x", pady=(0, 8))
        self._labels["stem"].bind("<Enter>", _wheel_enter)
        self._labels["stem"].bind("<Leave>", _wheel_leave)

        # ── 选项：固定 MAX_OPTIONS 个槽位，按需显示 ──────────
        opts_frame = inner
        self._labels["optsFrame"] = opts_frame
        for i in range(MAX_OPTIONS):
            letter = chr(65 + i)
            row = tk.Label(opts_frame, text="", fg=_FG, bg=_OPT_BG, font=("Microsoft YaHei", 10),
                           anchor="w", justify="left", wraplength=_SCROLL_WRAP - 24,
                           padx=10, pady=6, cursor="hand2")
            row.pack(fill="x", pady=(0, 6))
            row.bind("<Button-1>", lambda _e, idx=i: self._on_option_click(idx))
            row.bind("<Enter>", lambda _e, w=row: self._hover(w, True))
            row.bind("<Leave>", lambda _e, w=row: self._hover(w, False))
            row.bind("<Enter>", _wheel_enter, add="+")
            row.bind("<Leave>", _wheel_leave, add="+")
            row.pack_forget()
            self._option_rows.append(row)

        # 填空/问答引导与超限选项提示：默认隐藏，_render 里按状态 pack / pack_forget。
        self._labels["textHint"] = tk.Label(opts_frame, text=TEXT_MODE_HINT, fg=_DIM, bg=_BG,
                                            font=("Microsoft YaHei", 9), anchor="w", justify="left",
                                            wraplength=_SCROLL_WRAP)
        self._labels["moreOpts"] = tk.Label(opts_frame, text="", fg=_DIM, bg=_BG,
                                            font=("Microsoft YaHei", 9), anchor="w", justify="left",
                                            wraplength=_SCROLL_WRAP)
        for name in ("textHint", "moreOpts"):
            self._labels[name].bind("<Enter>", _wheel_enter)
            self._labels[name].bind("<Leave>", _wheel_leave)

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
        btn_submit = mkbtn("提交", _OK, lambda: self._push_action("submit"))
        btn_submit.pack_forget()
        self._labels["btnSubmit"] = btn_submit
        btn_stop = mkbtn("停止并返回", _BAD, lambda: self._push_action("stop_and_back"))
        self._labels["btnStop"] = btn_stop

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

    def _on_drag_end(self):
        """拖动结束：把窗口位置写进偏好文件，并通知宿主（宿主可能也要记位置）。"""
        root = self._root
        if root is None:
            return
        try:
            x = int(root.winfo_x())
            y = int(root.winfo_y())
        except Exception:
            return
        data = dict(self._prefs or {})
        data["x"] = x
        data["y"] = y
        if save_prefs(self._prefs_path, data):
            self._prefs = data
        self._push_action("moved", {"x": x, "y": y})

    # ── 全局热键 ──────────────────────────────────────────
    def start_hotkeys(self):
        """启动热键消息线程（幂等）。非 Windows 或缺 API 时静默空操作。"""
        if self._hotkey_thread is not None and self._hotkey_thread.is_alive():
            return
        if os.name != "nt":
            return
        try:
            if not hasattr(ctypes, "windll"):
                return
            self._hotkey_stop = False
            self._hotkey_failed_logged = False
            th = threading.Thread(target=self._hotkey_loop, name="tutor-overlay-hotkeys", daemon=True)
            self._hotkey_thread = th
            th.start()
        except Exception as e:
            self._hotkey_thread = None
            self._log(f"练习悬浮窗热键启动失败: {e}")

    def stop_hotkeys(self):
        """停止热键消息线程并注销已注册热键；未启动时是安全空操作。"""
        self._hotkey_stop = True
        th = self._hotkey_thread
        self._hotkey_thread = None
        tid = self._hotkey_tid
        self._hotkey_tid = None
        if th is None and not self._hotkey_ids:
            return
        try:
            u32 = ctypes.windll.user32
            if th is not None and th.is_alive() and tid:
                try:
                    u32.PostThreadMessageW(ctypes.c_uint(tid), WM_QUIT, 0, 0)
                except Exception:
                    pass
            # 主线程兜底注销；热键线程退出时也会自行注销自己注册的那些。
            for hid in list(self._hotkey_ids or []):
                try:
                    u32.UnregisterHotKey(None, int(hid))
                except Exception:
                    pass
        except Exception as e:
            self._log(f"练习悬浮窗热键停止失败: {e}")
        self._hotkey_ids = []

    def _hotkey_loop(self):
        ids = []
        try:
            if os.name != "nt":
                return
            u32 = ctypes.windll.user32
            kernel32 = ctypes.windll.kernel32
            self._hotkey_tid = kernel32.GetCurrentThreadId()
            if self._hotkey_stop:
                return
            for item in build_hotkey_map():
                try:
                    ok = u32.RegisterHotKey(None, int(item["id"]), int(item["modifiers"]), int(item["vk"]))
                except Exception:
                    ok = 0
                if ok:
                    ids.append(int(item["id"]))
                    self._hotkey_ids.append(int(item["id"]))
                elif not self._hotkey_failed_logged:
                    # 组合键被别的程序占用时只记一次日志，其余热键继续注册。
                    self._hotkey_failed_logged = True
                    self._log(f"练习悬浮窗热键注册失败（可能被占用）: {item['action']}")
            msg = wt.MSG()
            while not self._hotkey_stop:
                r = u32.GetMessageW(ctypes.byref(msg), None, 0, 0)
                if r <= 0:
                    break
                if msg.message == WM_HOTKEY:
                    try:
                        self._on_hotkey(int(msg.wParam))
                    except Exception:
                        pass
        except Exception as e:
            try:
                self._log(f"练习悬浮窗热键线程异常: {e}")
            except Exception:
                pass
        finally:
            try:
                u32 = ctypes.windll.user32
                for hid in ids:
                    try:
                        u32.UnregisterHotKey(None, int(hid))
                    except Exception:
                        pass
            except Exception:
                pass
            keep = [h for h in (self._hotkey_ids or []) if h not in ids]
            self._hotkey_ids = keep

    def _on_hotkey(self, hid):
        """WM_HOTKEY 回调：按 id 查热键表 → 生成动作 → 走统一 _push_action 闸门。"""
        try:
            hid = int(hid)
        except (TypeError, ValueError):
            return
        action = None
        for item in build_hotkey_map():
            if int(item["id"]) == hid:
                action = item["action"]
                break
        if action is None:
            return
        act = hotkey_action(action, self._last_state)
        if isinstance(act, dict) and act.get("action"):
            self._push_action(act["action"], act.get("value"))

    def _hover(self, widget, on):
        if self._is_busy():
            return
        widget.config(bg=_OPT_BG_HOVER if on else _OPT_BG)

    def _on_option_click(self, idx):
        """选项点击：按最近一次渲染的选项与题型发 toggle（多选）或 choose（单选/判断）。"""
        choices = self._rendered_choices
        if idx < 0 or idx >= len(choices):
            return
        self._push_choice(choices[idx], self._rendered_mode)

    def _push_choice(self, choice, mode=None):
        spec = choice_to_action(choice, mode or self._rendered_mode)
        self._push_action(spec["action"], spec["value"])

    def _on_close_clicked(self, now=None):
        """× 两段确认：首次点击武装并提示，有效期内再点才真正结束；返回是否已推结束动作。"""
        now = time.time() if now is None else float(now)
        res = close_next_state(now, self._close_armed_until)
        self._close_armed_until = res["armed_until"]
        if res["action"]:
            self._push_action(res["action"])
            return True
        title = self._labels.get("title")
        if title is not None:
            try:
                title.config(text=CLOSE_ARM_TEXT)
            except Exception:
                pass
        return False

    def _is_busy(self):
        if self._busy_now:
            return True
        st = self._last_state if isinstance(self._last_state, dict) else {}
        return bool(st.get("busy"))

    def _reset_scroll(self):
        """把题干/选项滚动区复位到顶部（仅换题时调用）。"""
        canvas = self._labels.get("scrollCanvas")
        if canvas is None:
            return
        try:
            canvas.yview_moveto(0.0)
        except Exception:
            pass

    def _push_action(self, name, value=None):
        if action_blocked(name, self._is_busy()):
            return
        if name == "hint" and hint_action_blocked(self._last_state):
            return
        with self._lock:
            self._actions.append({"action": name, "value": value, "at": time.time()})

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
        self.stop_hotkeys()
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

            self._last_state = st

            if hide and self._visible:
                root.withdraw()
                self._visible = False
                self.stop_hotkeys()
            elif show and not self._visible:
                root.deiconify()
                root.attributes("-topmost", True)
                root.lift()
                self._visible = True
                self._shown_evt.set()
                self.start_hotkeys()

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
        st = st or {}
        self._last_state = st
        self._busy_now = bool(st.get("busy"))
        L = self._labels
        run = str(st.get("run") or "idle")

        # 标题/× 确认提示随武装状态独立更新：即便视图签名未变，过期后也要把标题恢复原样。
        close_armed_now = close_armed(time.time(), self._close_armed_until)
        if close_armed_now:
            L["title"].config(text=CLOSE_ARM_TEXT)
        else:
            if self._close_armed_until:
                self._close_armed_until = 0.0
            L["title"].config(text=str(st.get("title") or "练习辅助"))

        # 可见内容未变直接跳过重建：200ms 一次 tick 若每次重贴会重置滚动与提示区滚动条位置。
        view_sig = view_signature(st)
        if view_sig == self._last_view_sig:
            return
        self._last_view_sig = view_sig
        question_sig = question_signature(st)
        question_changed = question_sig != self._last_question_sig
        self._last_question_sig = question_sig

        L["dot"].config(fg=(_OK if run == "active" else (_DIM if run == "idle" else _WARN)))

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

        mode = answer_mode(st)
        self._rendered_mode = mode
        self._rendered_choices = resolve_choices(st)
        self._render_options(st)

        self._render_aux_labels(st, mode)

        combined = hint_display_text(st)
        # 按钮行 / 状态栏已用 side='bottom' 占住底部，这里按普通顺序 pack 即可
        # 落在选项区之后、按钮行之前，不需要 before。
        hl = L["hint"]
        hf = L["hintFrame"]
        if combined:
            # 内容相同不重写：delete/insert + see('1.0') 会把用户正在翻看的提示区拉回顶部。
            if combined != self._last_hint_text:
                self._last_hint_text = combined
                # Text 组件必须先 normal 才能改内容，改完立刻 disabled 恢复只读（用户不能编辑提示文字）。
                hl.config(state="normal")
                hl.delete("1.0", "end")
                hl.insert("1.0", combined)
                hl.see("1.0")  # 换内容才滚回顶部，不是停在上一条的滚动位置
                hl.config(state="disabled")
            if not hf.winfo_ismapped():
                hf.pack(fill="x", pady=(4, 0))
        else:
            self._last_hint_text = ""
            if hf.winfo_ismapped():
                hf.pack_forget()

        status_text, status_fg = status_view(st)
        L["status"].config(text=status_text, fg=status_fg)

        colors = button_colors(st)
        L["btnHint"].config(fg=colors["btnHint"])
        L["btnExplain"].config(fg=colors["btnExplain"])
        L["btnNext"].config(fg=colors["btnNext"])
        submit_btn = L.get("btnSubmit")
        if submit_btn is not None:
            if submit_visible(st):
                submit_btn.config(fg=(_DIM if self._busy_now else _OK))
                if not submit_btn.winfo_ismapped():
                    anchor = None
                    for cand in ("btnStop", "btnNext"):
                        w = L.get(cand)
                        if w is not None and w.winfo_ismapped():
                            anchor = w
                            break
                    if anchor is not None:
                        submit_btn.pack(side="left", padx=(0, 8), before=anchor)
                    else:
                        submit_btn.pack(side="left", padx=(0, 8))
            elif submit_btn.winfo_ismapped():
                submit_btn.pack_forget()

        # 只有换题（题号/题干/题型/选项列表变化）才把滚动区复位到顶部；
        # 选中选项或判分导致的重绘保留用户当前滚动位置。
        if question_changed:
            self._reset_scroll()

    def _render_aux_labels(self, st, mode):
        """选项区辅助行：填空引导（text 题）与超限选项提示，按需 pack / pack_forget。"""
        L = self._labels
        text_hint = L.get("textHint")
        more = L.get("moreOpts")
        if text_hint is not None:
            if mode == "text":
                text_hint.config(text=TEXT_MODE_HINT)
                if not text_hint.winfo_ismapped():
                    text_hint.pack(fill="x", pady=(0, 6))
            elif text_hint.winfo_ismapped():
                text_hint.pack_forget()
        if more is not None:
            more_text = hidden_options_text(st)
            if more_text:
                more.config(text=more_text)
                if not more.winfo_ismapped():
                    more.pack(fill="x", pady=(0, 6))
            elif more.winfo_ismapped():
                more.pack_forget()

    def _render_options(self, st):
        choices = resolve_choices(st)
        mode = answer_mode(st)
        anchor = self._pack_anchor()

        for i, row in enumerate(self._option_rows):
            if i >= len(choices) or i >= MAX_OPTIONS:
                if row.winfo_ismapped():
                    row.pack_forget()
                continue
            choice = choices[i]
            bg, fg = choice_style(st, choice_value(choice), mode)
            row.config(text=choice_label(choice), bg=bg, fg=fg)
            if not row.winfo_ismapped():
                if anchor is not None:
                    row.pack(fill="x", pady=(0, 6), before=anchor)
                else:
                    row.pack(fill="x", pady=(0, 6))

    def _pack_anchor(self):
        """选项行需要排在辅助提示行之前：返回第一个已显示的辅助行作为 pack before 目标。"""
        for name in ("textHint", "moreOpts"):
            w = self._labels.get(name)
            if w is not None:
                try:
                    if w.winfo_ismapped():
                        return w
                except Exception:
                    pass
        return None
