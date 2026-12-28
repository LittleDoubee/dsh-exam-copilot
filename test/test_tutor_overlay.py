"""engine/tutor_overlay.py 的纯逻辑单测：提示区文本、busy 点击闸门、busy 渲染决策。

不启动 Tk mainloop / 线程：直接构造 TutorOverlay() 实例或用假 widget 调 _render。
"""

import os
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "engine"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "engine", "vendor"))
import tutor_overlay as T  # noqa: E402


class _FakeWidget:
    """记录 config 调用并模拟 Text / Frame 的必要方法。"""

    def __init__(self, mapped=False):
        self.mapped = mapped
        self.configs = []
        self.packed = 0
        self.forgotten = 0
        self.deletes = 0
        self.scroll_moveto = []
        self.text = ""

    def config(self, **kw):
        self.configs.append(kw)
        if "text" in kw:
            self.text = str(kw["text"])

    def winfo_ismapped(self):
        return self.mapped

    def pack(self, *a, **kw):
        self.packed += 1
        self.mapped = True

    def pack_forget(self):
        self.forgotten += 1
        self.mapped = False

    def delete(self, *a):
        self.deletes += 1
        self.text = ""

    def insert(self, _index, value):
        self.text += value

    def see(self, *a):
        pass

    def yview_moveto(self, frac):
        self.scroll_moveto.append(frac)

    @property
    def last(self):
        return self.configs[-1] if self.configs else {}


def _fake_labels():
    names = ["dot", "title", "source", "stem", "hint", "hintFrame",
             "status", "btnHint", "btnExplain", "btnNext",
             "btnSubmit", "btnStop", "textHint", "moreOpts"]
    return {n: _FakeWidget(mapped=False) for n in names}


def _overlay_with_fake_labels():
    ov = T.TutorOverlay()
    ov._labels = _fake_labels()
    return ov


# ── hint_display_text ──────────────────────────────────────────

def test_hint_display_text_prefers_hint_panel():
    st = {"hintPanel": "① 思路方向：先审题\n\n④ 完整解析：选 A",
          "hintText": "旧提示", "explanation": "旧解析"}
    assert T.hint_display_text(st) == "① 思路方向：先审题\n\n④ 完整解析：选 A"


def test_hint_display_text_falls_back_to_legacy_fields():
    st = {"hintPanel": "", "hintText": "旧提示", "explanation": "旧解析"}
    assert T.hint_display_text(st) == "旧提示\n\n旧解析"
    assert T.hint_display_text({"hintPanel": "", "hintText": "仅提示"}) == "仅提示"
    assert T.hint_display_text({"hintPanel": "", "explanation": "仅解析"}) == "仅解析"


def test_hint_display_text_empty_returns_empty_string():
    assert T.hint_display_text({}) == ""
    assert T.hint_display_text({"hintPanel": "", "hintText": "", "explanation": ""}) == ""
    assert T.hint_display_text(None) == ""


# ── busy 点击闸门 ───────────────────────────────────────────────

def test_push_action_ignored_while_busy_for_interactive_actions():
    ov = T.TutorOverlay()
    ov._last_state = {"busy": "grade"}
    for name in ("choose:A", "hint", "explain", "next"):
        ov._push_action(name)
    assert ov.take_actions() == []


def test_push_action_stop_and_back_and_moved_allowed_while_busy():
    ov = T.TutorOverlay()
    ov._last_state = {"busy": "hint"}
    ov._push_action("stop_and_back")
    ov._push_action("moved", {"dx": 3, "dy": 4})
    actions = ov.take_actions()
    assert [a["action"] for a in actions] == ["stop_and_back", "moved"]
    assert actions[1]["value"] == {"dx": 3, "dy": 4}


def test_push_action_enqueues_when_idle_with_value_and_at():
    ov = T.TutorOverlay()
    ov._last_state = {"busy": ""}
    before = time.time()
    ov._push_action("choose", "B")
    ov._push_action("next")
    after = time.time()
    actions = ov.take_actions()
    assert [a["action"] for a in actions] == ["choose", "next"]
    assert actions[0]["value"] == "B"
    assert actions[1]["value"] is None
    for a in actions:
        assert before <= a["at"] <= after


def test_busy_now_also_blocks_click_even_if_last_state_stale():
    ov = T.TutorOverlay()
    ov._last_state = {"busy": ""}
    ov._busy_now = True
    ov._push_action("next")
    assert ov.take_actions() == []


def test_push_action_hint_ignored_when_can_hint_false_but_explain_still_enqueues():
    ov = T.TutorOverlay()
    ov._last_state = {"busy": "", "canHint": False}
    ov._push_action("hint")
    ov._push_action("explain")
    actions = ov.take_actions()
    assert [a["action"] for a in actions] == ["explain"]


def test_push_action_hint_enqueues_when_can_hint_true_or_missing():
    ov = T.TutorOverlay()
    ov._last_state = {"busy": "", "canHint": True}
    ov._push_action("hint")
    assert [a["action"] for a in ov.take_actions()] == ["hint"]

    ov._last_state = {"busy": ""}
    ov._push_action("hint")
    assert [a["action"] for a in ov.take_actions()] == ["hint"]

    assert T.hint_action_blocked({"canHint": False}) is True
    assert T.hint_action_blocked({"canHint": True}) is False
    assert T.hint_action_blocked({}) is False
    assert T.hint_action_blocked(None) is False


# ── busy 渲染决策（纯函数） ──────────────────────────────────────

def test_status_view_busy_shows_busy_text_and_no_other_parts():
    st = {"busy": "grade", "busyText": "正在判分…", "run": "done",
          "graded": {"correct": True, "note": "题库标准答案"}, "note": "补充"}
    text, fg = T.status_view(st)
    assert text == "正在判分…"
    assert fg == T._WARN


def test_status_view_idle_keeps_existing_composition():
    st = {"busy": "", "run": "active",
          "graded": {"correct": False, "correctAnswer": "A", "note": "模型判断"}}
    text, fg = T.status_view(st)
    assert "✗ 回答有误，正确答案 A" in text
    assert "模型判断" in text
    assert fg == T._BAD

    text, fg = T.status_view({"run": "done"})
    assert "已结束" in text
    assert fg == T._DIM


def test_button_colors_busy_all_dim_and_idle_restores():
    busy = {"busy": "explain", "busyText": "正在获取解析…", "run": "active", "stem": "题干"}
    assert T.button_colors(busy) == {
        "btnHint": T._DIM, "btnExplain": T._DIM, "btnNext": T._DIM,
    }
    idle = {"busy": "", "run": "active", "stem": "题干"}
    assert T.button_colors(idle) == {
        "btnHint": T._WARN, "btnExplain": T._ACCENT, "btnNext": T._OK,
    }
    done = {"busy": "", "run": "done", "stem": "题干"}
    assert T.button_colors(done) == {
        "btnHint": T._DIM, "btnExplain": T._DIM, "btnNext": T._OK,
    }


def test_option_style_busy_forces_disabled_colors_and_idle_restores():
    busy = {"busy": "next", "selected": "A", "graded": {"correct": True, "correctAnswer": "A"}}
    for letter in ("A", "B", "C"):
        assert T.option_style(busy, letter) == (T._OPT_BG, T._DIM)

    graded = {"busy": "", "selected": "B",
              "graded": {"correct": False, "correctAnswer": "A"}}
    assert T.option_style(graded, "A") == ("#163a22", T._OK)
    assert T.option_style(graded, "B") == ("#3a1620", T._BAD)
    assert T.option_style(graded, "C") == (T._OPT_BG, T._DIM)

    selected = {"busy": "", "selected": "A", "graded": None}
    assert T.option_style(selected, "A") == ("#1f2b3a", T._ACCENT)
    assert T.option_style(selected, "B") == (T._OPT_BG, T._FG)


# ── 真实 TutorOverlay 实例：_render / _hover 状态 ───────────────

def test_render_records_busy_state_and_applies_widget_config():
    ov = _overlay_with_fake_labels()
    ov._labels["hintFrame"].mapped = True
    st = {"run": "active", "busy": "grade", "busyText": "正在判分…",
          "stem": "题干", "hintPanel": "", "hintText": "", "explanation": ""}
    ov._render(st)
    assert ov._last_state is st
    assert ov._busy_now is True
    assert ov._labels["status"].last.get("text") == "正在判分…"
    assert ov._labels["status"].last.get("fg") == T._WARN
    for name in ("btnHint", "btnExplain", "btnNext"):
        assert ov._labels[name].last.get("fg") == T._DIM
    assert ov._labels["hintFrame"].forgotten == 1


def test_render_hint_panel_shown_and_idle_restores_colors():
    ov = _overlay_with_fake_labels()
    st = {"run": "active", "busy": "", "stem": "题干",
          "option": [], "hintPanel": "① 思路方向：先审题", "hintText": "旧", "explanation": "旧"}
    ov._render(st)
    assert ov._busy_now is False
    assert ov._labels["hint"].text == "① 思路方向：先审题"
    assert ov._labels["hintFrame"].packed >= 1
    assert ov._labels["btnHint"].last.get("fg") == T._WARN
    assert ov._labels["btnExplain"].last.get("fg") == T._ACCENT
    assert ov._labels["btnNext"].last.get("fg") == T._OK


def test_hover_is_noop_while_busy_and_works_when_idle():
    ov = T.TutorOverlay()
    widget = _FakeWidget()
    ov._last_state = {"busy": "hint"}
    ov._hover(widget, True)
    assert widget.configs == []
    ov._last_state = {"busy": ""}
    ov._hover(widget, True)
    assert widget.last.get("bg") == T._OPT_BG_HOVER
    ov._hover(widget, False)
    assert widget.last.get("bg") == T._OPT_BG


def test_overlay_last_state_drives_push_action_busy_gate():
    ov = T.TutorOverlay()
    ov._last_state = {"busy": "next", "busyText": "正在读取下一题…"}
    ov._push_action("choose:A")
    ov._push_action("stop_and_back")
    actions = ov.take_actions()
    assert [a["action"] for a in actions] == ["stop_and_back"]


def test_render_options_busy_uses_disabled_colors_and_keeps_slots():
    ov = T.TutorOverlay()
    rows = [_FakeWidget(mapped=True) for _ in range(T.MAX_OPTIONS)]
    ov._option_rows = rows
    st = {"busy": "grade", "options": [{"letter": "A", "text": "甲"}, {"letter": "B", "text": "乙"}],
          "selected": "A", "graded": {"correct": True, "correctAnswer": "A"}}
    ov._render_options(st)
    for i in range(2):
        assert rows[i].last.get("bg") == T._OPT_BG
        assert rows[i].last.get("fg") == T._DIM
    for i in range(2, T.MAX_OPTIONS):
        assert rows[i].forgotten == 1

    ov._render_options({"busy": "", "options": [{"letter": "A", "text": "甲"}],
                        "selected": "A", "graded": None})
    assert rows[0].last.get("fg") == T._ACCENT
    assert rows[0].last.get("bg") == "#1f2b3a"


# ── 第二批：choices / 判断题 / 多选 / 填空 / 徽标 / × 确认 ──────────

def test_choice_label_prefers_text_and_keeps_judge_labels():
    assert T.choice_label({"value": "A", "label": "A", "text": "甲"}) == "A. 甲"
    assert T.choice_label({"value": "A", "label": "A", "text": "  "}) == "A"
    assert T.choice_label({"value": "对", "label": "对", "text": ""}) == "对"
    assert T.choice_label({"value": "错", "label": "错"}) == "错"
    assert T.choice_label({}) == ""
    assert T.choice_label(None) == ""


def test_answer_mode_defaults_to_single_and_resolve_choices_falls_back_to_options():
    assert T.answer_mode({"answerMode": "multi"}) == "multi"
    assert T.answer_mode({"answerMode": "judge"}) == "judge"
    assert T.answer_mode({"answerMode": "text"}) == "text"
    assert T.answer_mode({"answerMode": "weird"}) == "single"
    assert T.answer_mode({}) == "single"
    legacy = {"options": [{"letter": "A", "text": "甲"}, {"text": "乙"}]}
    assert T.resolve_choices(legacy) == [
        {"value": "A", "label": "A", "text": "甲"},
        {"value": "B", "label": "B", "text": "乙"},
    ]
    assert T.resolve_choices({"choices": [{"value": "对", "label": "对", "text": ""}]}) == [
        {"value": "对", "label": "对", "text": ""}
    ]


def test_choice_to_action_uses_choose_for_single_and_judge_and_toggle_for_multi():
    assert T.choice_to_action({"value": "B", "label": "B"}, "single") == {"action": "choose", "value": "B"}
    assert T.choice_to_action({"value": "对", "label": "对"}, "judge") == {"action": "choose", "value": "对"}
    assert T.choice_to_action({"value": "C", "label": "C"}, "multi") == {"action": "toggle", "value": "C"}
    ov = T.TutorOverlay()
    ov._push_choice({"value": "A", "label": "A"}, "multi")
    ov._push_choice({"value": "对", "label": "对"}, "judge")
    actions = ov.take_actions()
    assert [(a["action"], a["value"]) for a in actions] == [("toggle", "A"), ("choose", "对")]


def test_choice_state_single_and_judge_before_and_after_grading():
    ungraded = {"busy": "", "selected": "B", "graded": None}
    assert T.choice_state(ungraded, "B", "single") == "selected"
    assert T.choice_state(ungraded, "A", "single") == "idle"
    assert T.choice_style(ungraded, "B", "single") == ("#1f2b3a", T._ACCENT)
    assert T.choice_style(ungraded, "A", "single") == (T._OPT_BG, T._FG)

    graded = {"busy": "", "selected": "B", "graded": {"correct": False, "correctAnswer": "A"}}
    assert T.choice_state(graded, "A", "single") == "correct"
    assert T.choice_state(graded, "B", "single") == "wrong"
    assert T.choice_state(graded, "C", "single") == "idle"
    assert T.choice_style(graded, "A", "single") == ("#163a22", T._OK)
    assert T.choice_style(graded, "B", "single") == ("#3a1620", T._BAD)
    assert T.choice_style(graded, "C", "single") == (T._OPT_BG, T._DIM)

    judge = {"busy": "", "selected": "对", "graded": {"correct": True, "correctAnswer": "对"}}
    assert T.choice_state(judge, "对", "judge") == "correct"
    assert T.choice_style(judge, "错", "judge") == (T._OPT_BG, T._DIM)


def test_choice_state_multi_toggle_selection_and_partial_wrong():
    ungraded = {"busy": "", "selected": "AC", "graded": None}
    assert T.choice_state(ungraded, "A", "multi") == "selected"
    assert T.choice_state(ungraded, "B", "multi") == "idle"
    assert T.choice_state(ungraded, "C", "multi") == "selected"
    assert T.choice_state(ungraded, "D", "multi") == "idle"
    assert T.choice_style(ungraded, "A", "multi") == ("#1f2b3a", T._ACCENT)

    graded = {"busy": "", "selected": "AC",
              "graded": {"correct": False, "correctAnswer": "AB"}}
    assert T.choice_state(graded, "A", "multi") == "correct"
    assert T.choice_state(graded, "B", "multi") == "correct"
    assert T.choice_state(graded, "C", "multi") == "wrong"
    assert T.choice_state(graded, "D", "multi") == "idle"

    busy = {"busy": "grade", "selected": "A", "graded": {"correct": True, "correctAnswer": "A"}}
    for value in ("A", "B", "对", "错"):
        assert T.choice_state(busy, value, "multi") == "idle"
        assert T.choice_style(busy, value, "multi") == (T._OPT_BG, T._DIM)
        assert T.choice_style(busy, value, "judge") == (T._OPT_BG, T._DIM)


def test_submit_visible_only_for_ungraded_multi_with_choices():
    choices = [{"value": "A", "label": "A", "text": "甲"}]
    assert T.submit_visible({"answerMode": "multi", "choices": choices}) is True
    assert T.submit_visible({"answerMode": "multi", "choices": choices, "graded": {"correct": True}}) is False
    assert T.submit_visible({"answerMode": "single", "choices": choices}) is False
    assert T.submit_visible({"answerMode": "judge", "choices": choices}) is False
    assert T.submit_visible({"answerMode": "text", "choices": []}) is False
    assert T.submit_visible({"answerMode": "multi", "choices": []}) is False


def test_hidden_options_text_counts_only_positive():
    assert T.hidden_options_text({"hiddenOptions": 3}) == "……还有 3 个选项，请在原页面查看"
    assert T.hidden_options_text({"hiddenOptions": 0}) == ""
    assert T.hidden_options_text({}) == ""
    assert T.hidden_options_text({"hiddenOptions": None}) == ""


def test_status_view_bank_badge_appended_once_and_model_does_not_duplicate_label():
    bank = {"busy": "", "run": "active",
            "graded": {"correct": True, "correctAnswer": "A", "judgedBy": "bank",
                       "label": "题库标准答案", "note": ""}}
    text, fg = T.status_view(bank)
    assert text == "✓ 回答正确 · 题库标准答案"
    assert text.count("题库标准答案") == 1
    assert fg == T._OK

    model = {"busy": "", "run": "active",
             "graded": {"correct": False, "correctAnswer": "A", "judgedBy": "model",
                        "label": "模型判断 · 仅供参考",
                        "note": "（模型判断，仅供参考，不保证正确）"}}
    text, fg = T.status_view(model)
    assert "模型判断 · 仅供参考" not in text
    assert "（模型判断，仅供参考，不保证正确）" in text
    assert fg == T._BAD

    legacy = {"busy": "", "run": "active",
              "graded": {"correct": True, "correctAnswer": "A", "note": "模型判断"}}
    text, _ = T.status_view(legacy)
    assert "题库标准答案" not in text


def test_button_colors_can_hint_drives_disabled_state_with_legacy_fallback():
    assert T.button_colors({"busy": "", "run": "active", "stem": "题干", "canHint": False})["btnHint"] == T._DIM
    assert T.button_colors({"busy": "", "run": "active", "stem": "题干", "canHint": True})["btnHint"] == T._WARN
    assert T.button_colors({"busy": "", "run": "active", "stem": "题干", "hintLevel": 3})["btnHint"] == T._DIM
    assert T.button_colors({"busy": "", "run": "active", "stem": "题干", "hintLevel": 2})["btnHint"] == T._WARN
    assert T.button_colors({"busy": "", "run": "done", "stem": "题干", "canHint": True})["btnHint"] == T._WARN
    assert T.button_colors({"busy": "", "run": "active", "stem": "", "canHint": True})["btnExplain"] == T._DIM


def test_close_next_state_two_step_confirmation_and_expiry():
    first = T.close_next_state(100.0, 0.0)
    assert first == {"action": "", "armed_until": 103.0, "prompt": True}
    second = T.close_next_state(101.5, first["armed_until"])
    assert second == {"action": "stop_and_back", "armed_until": 0.0, "prompt": False}
    expired = T.close_next_state(103.1, first["armed_until"])
    assert expired == {"action": "", "armed_until": 106.1, "prompt": True}
    assert T.close_armed(102.9, first["armed_until"]) is True
    assert T.close_armed(103.0, first["armed_until"]) is True
    assert T.close_armed(103.1, first["armed_until"]) is False


def test_overlay_close_click_arms_then_confirms_and_rearms_after_expiry():
    ov = _overlay_with_fake_labels()
    assert ov._on_close_clicked(100.0) is False
    assert ov.take_actions() == []
    assert ov._close_armed_until == 103.0
    assert ov._labels["title"].last.get("text") == T.CLOSE_ARM_TEXT

    assert ov._on_close_clicked(102.0) is True
    actions = ov.take_actions()
    assert [(a["action"], a["value"]) for a in actions] == [("stop_and_back", None)]
    assert ov._close_armed_until == 0.0

    assert ov._on_close_clicked(105.0) is False
    assert ov._close_armed_until == 108.0
    assert ov.take_actions() == []


def test_render_keeps_close_prompt_until_expiry_then_restores_title():
    ov = _overlay_with_fake_labels()
    ov._on_close_clicked(time.time())
    ov._render({"run": "active", "busy": "", "title": "练习辅助", "choices": []})
    assert ov._labels["title"].last.get("text") == T.CLOSE_ARM_TEXT
    ov._close_armed_until = time.time() - 1.0
    ov._render({"run": "active", "busy": "", "title": "练习辅助", "choices": []})
    assert ov._labels["title"].last.get("text") == "练习辅助"
    assert ov._close_armed_until == 0.0


def test_render_text_mode_shows_hint_line_and_hides_options_and_submit():
    ov = _overlay_with_fake_labels()
    rows = [_FakeWidget(mapped=True) for _ in range(T.MAX_OPTIONS)]
    ov._option_rows = rows
    st = {"run": "active", "busy": "", "answerMode": "text", "choices": [],
          "options": [], "stem": "简述题", "hintPanel": ""}
    ov._render(st)
    assert ov._labels["textHint"].packed == 1
    assert ov._labels["textHint"].text == T.TEXT_MODE_HINT
    assert all(r.forgotten == 1 for r in rows)
    assert ov._labels["btnSubmit"].packed == 0
    assert ov._labels["moreOpts"].packed == 0

    ov._render({"run": "active", "busy": "", "answerMode": "single",
                "choices": [{"value": "A", "label": "A", "text": "甲"}]})
    assert ov._labels["textHint"].forgotten == 1
    assert ov._labels["btnSubmit"].packed == 0


def test_render_multi_shows_submit_and_hidden_options_notice():
    ov = _overlay_with_fake_labels()
    rows = [_FakeWidget() for _ in range(T.MAX_OPTIONS)]
    ov._option_rows = rows
    choices = [{"value": chr(65 + i), "label": chr(65 + i), "text": f"选项{i}"} for i in range(8)]
    st = {"run": "active", "busy": "", "answerMode": "multi", "choices": choices,
          "selected": "AC", "graded": None, "hiddenOptions": 2}
    ov._render(st)
    assert ov._labels["btnSubmit"].packed == 1
    assert ov._labels["btnSubmit"].last.get("fg") == T._OK
    assert ov._labels["moreOpts"].packed == 1
    assert ov._labels["moreOpts"].last.get("text") == "……还有 2 个选项，请在原页面查看"
    assert rows[0].last.get("text") == "A. 选项0"
    assert rows[0].last.get("fg") == T._ACCENT
    assert rows[1].last.get("fg") == T._FG
    assert rows[2].last.get("fg") == T._ACCENT

    ov._render({"run": "active", "busy": "grade", "answerMode": "multi",
                "choices": choices[:2], "hiddenOptions": 0})
    assert ov._labels["btnSubmit"].last.get("fg") == T._DIM
    assert ov._labels["moreOpts"].forgotten == 1

    ov._render({"run": "active", "busy": "", "answerMode": "multi",
                "choices": choices[:2], "graded": {"correct": True, "correctAnswer": "A"}})
    assert ov._labels["btnSubmit"].forgotten == 1


def test_render_options_uses_choices_and_judge_labels():
    ov = T.TutorOverlay()
    rows = [_FakeWidget() for _ in range(T.MAX_OPTIONS)]
    ov._option_rows = rows
    ov._render_options({"busy": "", "answerMode": "judge",
                        "choices": [{"value": "对", "label": "对", "text": ""},
                                    {"value": "错", "label": "错", "text": ""}],
                        "selected": "对", "graded": None})
    assert rows[0].last.get("text") == "对"
    assert rows[1].last.get("text") == "错"
    assert rows[0].last.get("fg") == T._ACCENT
    assert rows[1].last.get("fg") == T._FG


# ── 第四批 W3-1：滚动区 / 渲染签名防抖 ─────────────────────────

def test_truncate_choices_zero_three_eight_ten():
    assert T.truncate_choices([], 8) == ([], 0)
    three = [{"value": chr(65 + i), "label": chr(65 + i), "text": str(i)} for i in range(3)]
    assert T.truncate_choices(three, 8) == (three, 0)
    eight = [{"value": chr(65 + i), "label": chr(65 + i), "text": str(i)} for i in range(8)]
    shown, hidden = T.truncate_choices(eight, 8)
    assert len(shown) == 8 and hidden == 0
    ten = [{"value": chr(65 + i), "label": chr(65 + i), "text": str(i)} for i in range(10)]
    shown, hidden = T.truncate_choices(ten, 8)
    assert len(shown) == 8 and shown == ten[:8] and hidden == 2
    shown, hidden = T.truncate_choices(ten, 3)
    assert shown == ten[:3] and hidden == 7
    assert T.truncate_choices(None, 8) == ([], 0)


def test_hidden_options_text_combines_truncation_and_declared_count():
    ten = [{"value": chr(65 + i), "label": chr(65 + i), "text": ""} for i in range(10)]
    assert T.hidden_options_text({"choices": ten}) == "……还有 2 个选项，请在原页面查看"
    assert T.hidden_options_text({"choices": ten, "hiddenOptions": 5}) == "……还有 5 个选项，请在原页面查看"
    assert T.hidden_options_text({"choices": ten[:8], "hiddenOptions": 4}) == "……还有 4 个选项，请在原页面查看"


def test_view_signature_stable_and_changes_with_visible_fields():
    base = {"run": "active", "busy": "", "title": "练习辅助", "source": "网页",
            "stem": "题干", "qtype": "单选", "answerMode": "single",
            "choices": [{"value": "A", "label": "A", "text": "甲"}],
            "selected": "A", "graded": None, "hintPanel": "提示", "hintText": "",
            "explanation": "", "busyText": "", "hiddenOptions": 0, "hintLevel": 1,
            "canHint": True, "note": "", "prog": [1, 5]}
    reordered = {"prog": [1, 5], "note": "", "canHint": True, "hintLevel": 1,
                 "hiddenOptions": 0, "busyText": "", "explanation": "", "hintText": "",
                 "hintPanel": "提示", "graded": None, "selected": "A",
                 "choices": [{"text": "甲", "label": "A", "value": "A"}],
                 "answerMode": "single", "qtype": "单选", "stem": "题干",
                 "source": "网页", "title": "练习辅助", "busy": "", "run": "active"}
    assert T.view_signature(base) == T.view_signature(reordered)
    variants = [
        dict(base, stem="新题干"),
        dict(base, selected="B"),
        dict(base, graded={"correct": True, "correctAnswer": "A"}),
        dict(base, busy="grade"),
        dict(base, hintPanel="新提示"),
        dict(base, hintLevel=2),
        dict(base, hiddenOptions=2),
        dict(base, run="done"),
        dict(base, note="补充"),
        dict(base, prog=[2, 5]),
    ]
    assert all(T.view_signature(v) != T.view_signature(base) for v in variants)
    assert T.view_signature(None) == T.view_signature({})
    assert isinstance(T.view_signature(None), str)


def test_render_skips_rebuild_and_scroll_reset_when_view_unchanged():
    ov = _overlay_with_fake_labels()
    ov._labels["scrollCanvas"] = _FakeWidget()
    rows = [_FakeWidget() for _ in range(T.MAX_OPTIONS)]
    ov._option_rows = rows
    st = {"run": "active", "busy": "", "answerMode": "single", "stem": "题干",
          "choices": [{"value": "A", "label": "A", "text": "甲"}],
          "selected": "A", "graded": None, "hintPanel": "① 提示内容"}
    ov._render(st)
    hint = ov._labels["hint"]
    assert hint.text == "① 提示内容"
    assert hint.deletes == 1
    assert ov._labels["scrollCanvas"].scroll_moveto == [0.0]
    assert ov._labels["stem"].last.get("text") == "题干"
    first_sig = ov._last_view_sig

    ov._render(st)
    assert hint.deletes == 1
    assert ov._labels["scrollCanvas"].scroll_moveto == [0.0]
    assert ov._last_view_sig == first_sig


def test_render_keeps_scroll_on_selection_change_but_resets_on_question_change():
    ov = _overlay_with_fake_labels()
    ov._labels["scrollCanvas"] = _FakeWidget()
    rows = [_FakeWidget() for _ in range(T.MAX_OPTIONS)]
    ov._option_rows = rows
    base = {"run": "active", "busy": "", "answerMode": "single", "stem": "题干",
            "choices": [{"value": "A", "label": "A", "text": "甲"},
                        {"value": "B", "label": "B", "text": "乙"}],
            "selected": "A", "graded": None, "hintPanel": "① 提示内容", "prog": [1, 5]}
    ov._render(base)
    canvas = ov._labels["scrollCanvas"]
    assert canvas.scroll_moveto == [0.0]

    # 同题改选：内容变了要重绘，但滚动位置不应复位，提示区文本不重写。
    ov._render(dict(base, selected="B"))
    assert canvas.scroll_moveto == [0.0]
    assert ov._labels["hint"].deletes == 1
    assert ov._labels["hint"].text == "① 提示内容"

    # 同题判分：内容变了要重绘，仍保持滚动位置。
    ov._render(dict(base, selected="B", graded={"correct": False, "correctAnswer": "A"}))
    assert canvas.scroll_moveto == [0.0]

    # 换题：题干/题号变化，复位滚动到顶部。
    ov._render(dict(base, stem="第二题题干", prog=[2, 5]))
    assert canvas.scroll_moveto == [0.0, 0.0]
    assert ov._labels["stem"].last.get("text") == "第二题题干"


def test_render_updates_hover_selection_and_aux_widgets_without_duplicate_hint_write():
    ov = _overlay_with_fake_labels()
    ov._labels["scrollCanvas"] = _FakeWidget()
    rows = [_FakeWidget() for _ in range(T.MAX_OPTIONS)]
    ov._option_rows = rows
    st = {"run": "active", "busy": "", "answerMode": "multi", "stem": "多选",
          "choices": [{"value": "A", "label": "A", "text": "甲"},
                      {"value": "B", "label": "B", "text": "乙"}],
          "selected": "AC", "graded": None, "hiddenOptions": 3,
          "hintPanel": "提示第一段"}
    ov._render(st)
    assert rows[0].last.get("fg") == T._ACCENT
    assert rows[1].last.get("fg") == T._FG
    assert ov._labels["moreOpts"].packed == 1
    assert ov._labels["btnSubmit"].packed == 1
    hint = ov._labels["hint"]
    hint.deletes = 0

    # 仅 busy 变化：重绘按钮配色，但提示区文本未变不应重写。
    ov._render(dict(st, busy="grade", busyText="正在判分…"))
    assert rows[0].last.get("fg") == T._DIM
    assert ov._labels["btnSubmit"].last.get("fg") == T._DIM
    assert hint.deletes == 0
    assert ov._labels["scrollCanvas"].scroll_moveto == [0.0]


# ── 第四批 W3-2：全局热键 + 位置偏好 ───────────────────────────

def test_build_hotkey_map_has_13_entries_with_expected_vk_and_mods():
    m = T.build_hotkey_map()
    assert len(m) == 13
    by_action = {it["action"]: it for it in m}
    for i in range(8):
        it = by_action["choice:%d" % i]
        assert it["vk"] == 0x31 + i
        assert it["modifiers"] == T.MOD_CONTROL | T.MOD_ALT | T.MOD_NOREPEAT
    assert by_action["submit"]["vk"] == 0x0D
    assert by_action["hint"]["vk"] == 0x48
    assert by_action["explain"]["vk"] == 0x45
    assert by_action["next"]["vk"] == 0x4E
    assert by_action["stop_and_back"]["vk"] == 0x53


def test_hotkey_action_choice_depends_on_mode_and_bounds():
    state_single = {"answerMode": "single", "choices": [{"value": "A", "label": "A", "text": "甲"}, {"value": "B", "label": "B", "text": "乙"}]}
    assert T.hotkey_action("choice:0", state_single) == {"action": "choose", "value": "A"}
    assert T.hotkey_action("choice:2", state_single) is None
    state_multi = dict(state_single, answerMode="multi")
    assert T.hotkey_action("choice:1", state_multi) == {"action": "toggle", "value": "B"}
    state_judge = {"answerMode": "judge", "choices": [{"value": "对", "label": "对"}, {"value": "错", "label": "错"}]}
    assert T.hotkey_action("choice:0", state_judge) == {"action": "choose", "value": "对"}
    assert T.hotkey_action("choice:1", state_judge) == {"action": "choose", "value": "错"}
    assert T.hotkey_action("choice:0", None) is None
    assert T.hotkey_action("choice:0", {}) is None


def test_hotkey_action_fixed_actions_and_empty():
    for a in ("submit", "hint", "explain", "next", "stop_and_back"):
        assert T.hotkey_action(a, {}) == {"action": a, "value": None}
    assert T.hotkey_action("", {}) is None
    assert T.hotkey_action(None, {}) is None


def test_clamp_pos_edges_and_small_work_area():
    assert T.clamp_pos(-100, -100, (0, 0, 1000, 800), 520, 300) == (0, 0)
    assert T.clamp_pos(900, 700, (0, 0, 1000, 800), 520, 300) == (480, 500)
    assert T.clamp_pos(100, 100, (0, 0, 1000, 800), 520, 300) == (100, 100)
    assert T.clamp_pos(100, 100, (0, 0, 300, 200), 520, 300) == (0, 0)
    assert T.clamp_pos(None, 100, (0, 0, 1000, 800), 520, 300) is None
    assert T.clamp_pos(100, 100, None, 520, 300) is None


def test_load_save_prefs_roundtrip_and_corrupt(tmp_path):
    p = str(tmp_path / "prefs.json")
    assert T.load_prefs(p) == {}
    assert T.save_prefs(p, {"x": 10, "y": 20}) is True
    assert T.load_prefs(p) == {"x": 10, "y": 20}
    with open(p, "w", encoding="utf-8") as f:
        f.write("{broken json")
    assert T.load_prefs(p) == {}
    with open(p, "w", encoding="utf-8") as f:
        f.write("[1,2,3]")
    assert T.load_prefs(p) == {}


def test_overlay_prefs_path_init(tmp_path):
    p = str(tmp_path / "prefs.json")
    T.save_prefs(p, {"x": 7, "y": 8})
    ov = T.TutorOverlay(prefs_path=p)
    assert ov._prefs == {"x": 7, "y": 8}
    assert ov._prefs_path == p


class _FakeRoot:
    def __init__(self, x, y):
        self._x, self._y = x, y

    def winfo_x(self):
        return self._x

    def winfo_y(self):
        return self._y


def test_on_drag_end_saves_prefs_and_emits_moved_action(tmp_path):
    p = str(tmp_path / "prefs.json")
    ov = T.TutorOverlay(prefs_path=p)
    ov._root = _FakeRoot(123, 456)
    ov._last_state = {"busy": ""}
    ov._on_drag_end()
    assert T.load_prefs(p) == {"x": 123, "y": 456}
    actions = ov.take_actions()
    assert [a["action"] for a in actions] == ["moved"]
    assert actions[0]["value"] == {"x": 123, "y": 456}


def test_stop_hotkeys_without_start_is_safe_noop():
    ov = T.TutorOverlay()
    # 未启动任何线程/注册任何热键时调用必须安全返回，不抛错
    ov.stop_hotkeys()
    ov.stop_hotkeys()
    assert ov._hotkey_thread is None
    assert ov._hotkey_ids == []
