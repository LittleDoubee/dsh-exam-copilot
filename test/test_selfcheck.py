"""engine/server.py 的区域自检：小区域用多张候选图逐个试。

为什么要有候选图（实测结论）：
  同一块裁图，原样能读出的放大 2 倍反而读空；留边距能读出的题号，
  彩底按钮会读成「交眷」。差别来自字形与背景的搭配，不是尺寸本身，
  所以没有一种处理对所有区域都成立 —— 只能逐个候选试，任一读通即通过。

运行：python test/test_selfcheck.py
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "engine"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "engine", "vendor"))
import server as S  # noqa: E402

from PIL import Image  # noqa: E402


class _StubOcr:
    """只在指定宽度上"读得出"，并记录每次调用的宽度。"""

    def __init__(self, only_width, rows):
        self.only_width = only_width
        self.rows = rows
        self.calls = []

    def recognize(self, path, box=None, **kw):
        with Image.open(path) as im:
            w = im.width
        self.calls.append(w)
        if w == self.only_width:
            return (list(self.rows), None, "windows", "")
        return ([], None, "windows", "")


def _row(text, w=120, h=20):
    return {"text": text, "x": 0, "y": 0, "w": w, "h": h}


def _grow(text, x=0, y=0, w=120, h=20):
    """带坐标的 OCR 行。

    为什么要另起一个：既有的 _row 固定 x=y=0，
    而判据（选项字母连续、题干长度、无字母前缀的版面等距）都依赖坐标 ——
    行必须按 y 分开、宽度要接近，判据才认得出「一组选项」。
    """
    return {"text": text, "x": x, "y": y, "w": w, "h": h}


class SelfCheckCandidates(unittest.TestCase):
    def setUp(self):
        self.im = Image.new("RGB", (100, 30), (240, 240, 240))
        self._orig_hybrid = S.ocr_hybrid
        self._orig_engine = S.ocr_engine
        S.ocr_engine = None  # 关掉反色兜底，只测候选图这一条路

    def tearDown(self):
        S.ocr_hybrid = self._orig_hybrid
        S.ocr_engine = self._orig_engine

    def test_first_candidate_passes_stops_immediately(self):
        """原样就能读出的区域：一次 OCR 就够，不做无谓的额外尝试。"""
        stub = _StubOcr(100, [_row("下一题")])
        S.ocr_hybrid = stub
        ok, head, _detail = S.check_region_image(self.im, "next", tag="chk_t1")
        self.assertTrue(ok, head)
        self.assertIn("下一题", head)
        self.assertEqual(len(stub.calls), 1, "读通了就不该再试其它候选")

    def test_later_candidate_passes(self):
        """只有外扩边距那张读得出的区域，也要判通过。"""
        # 外扩 14px 后宽度 = 100 + 28 = 128
        stub = _StubOcr(128, [_row("第1题")])
        S.ocr_hybrid = stub
        ok, head, _detail = S.check_region_image(self.im, "progress", tag="chk_t2")
        self.assertTrue(ok, head)
        self.assertIn("第1题", head)
        self.assertGreaterEqual(len(stub.calls), 2, "前一张读不出才该换下一张")

    def test_upscaled_candidate_passes(self):
        """只有放大那张读得出的区域，也要判通过。"""
        stub = _StubOcr(200, [_row("交卷")])  # 2 倍放大
        S.ocr_hybrid = stub
        ok, head, _detail = S.check_region_image(self.im, "submit", tag="chk_t3")
        self.assertTrue(ok, head)
        self.assertIn("交卷", head)

    def test_all_candidates_fail_returns_failure(self):
        """全都不读得出时判不通过（不能因为"试了很多张"就放行）。"""
        stub = _StubOcr(-1, [])
        S.ocr_hybrid = stub
        ok, head, _detail = S.check_region_image(self.im, "next", tag="chk_t4")
        self.assertFalse(ok)
        self.assertIn("下一题", head)

    def test_candidate_widths_are_stable(self):
        """候选图顺序固定：原样 → 反色 → 外扩 14px → 2x/3x/4x。"""
        stub = _StubOcr(-1, [])
        S.ocr_hybrid = stub
        S.check_region_image(self.im, "next", tag="chk_t5")
        self.assertEqual(stub.calls[0], 100)
        self.assertEqual(stub.calls[1], 100, "反色那张尺寸与原图相同")
        self.assertEqual(stub.calls[2], 128)
        self.assertEqual(stub.calls[3], 200)
        self.assertEqual(stub.calls[4], 300)
        self.assertEqual(stub.calls[5], 400)


class HybridEngineChoice(unittest.TestCase):
    """引擎取舍：Windows 读空而 Rapid 读到时，必须用 Rapid 的结果。

    为什么这条要单独锁：按钮区、题号区没有选项结构，
    "谁的选项结构更合法"两边都是空、比不出高低，
    结果空白的 Windows 结果被留下，而 Rapid 其实已经读对了
    （实测：粉底「下一题」按钮，Rapid 读出「下一题」，被丢掉后自检永远不过）。
    """

    def setUp(self):
        import ocr_hybrid
        self.hybrid = ocr_hybrid
        self._orig_engine = ocr_hybrid.ocr_engine
        self._orig_rapid = ocr_hybrid.rapid_recognize

    def tearDown(self):
        self.hybrid.ocr_engine = self._orig_engine
        self.hybrid.rapid_recognize = self._orig_rapid

    def test_windows_empty_uses_rapid_rows(self):
        class _FakeEngine:
            @staticmethod
            def recognize(path, scale=2.5, timeout=60):
                return []

        self.hybrid.ocr_engine = _FakeEngine
        self.hybrid.rapid_recognize = lambda path, box=None: [
            {"text": "下一题", "x": 0, "y": 0, "w": 30, "h": 12}
        ]
        rows, _parsed, used, _why = self.hybrid.recognize("dummy.png", box=None)
        self.assertEqual(used, "rapid")
        self.assertTrue(any(r["text"] == "下一题" for r in rows), "应采用 Rapid 读到的文字")

    def test_windows_has_content_keeps_windows(self):
        class _FakeEngine:
            @staticmethod
            def recognize(path, scale=2.5, timeout=60):
                return [{"text": "1. 题干", "x": 0, "y": 0, "w": 200, "h": 20}]

        self.hybrid.ocr_engine = _FakeEngine
        self.hybrid.rapid_recognize = lambda path, box=None: [
            {"text": "别的东西", "x": 0, "y": 0, "w": 30, "h": 12}
        ]
        rows, _parsed, used, _why = self.hybrid.recognize("dummy.png", box=None)
        self.assertEqual(used, "windows", "Windows 读到了内容就不该换引擎")
        self.assertTrue(any(r["text"] == "1. 题干" for r in rows))


class SelfCheckMetaLines(unittest.TestCase):
    """自检明细里的元信息行（引擎/耗时、题型/题号）。

    为什么这些要单独锁：
      这些行纯粹是给人看的，但它们是「自检到底读了什么」的**唯一凭据**。
      一旦改成伪造（比如固定写「引擎: fake」），用户看到的自检结果就与真实
      OCR 行为脱节 —— 而测试**照样全绿**，因为没有任何断言在看这些行的内容。
      这里的判据：拿不到就省略、拿到了必须是真的。

    注意 rows_to_parsed 的签名带 silent_log（自检调用时不该写运行期诊断日志），
    打桩时必须把该参数一起接住，否则桩会被调用打爆、异常被 except 吞掉，
    断言就会变成「什么都没发生」而假绿。
    """

    def setUp(self):
        self._orig_rows_to_parsed = S.rows_to_parsed

    def tearDown(self):
        S.rows_to_parsed = self._orig_rows_to_parsed

    def _stub_parsed(self, prog=None, qtype=""):
        """把 rows_to_parsed 换成固定返回值（签名与真函数一致）。"""

        def _stub(rows, ox, oy, engine_used, silent_log=False):
            return {"stem": "题干", "opts": [], "prog": prog, "qtype": qtype}

        S.rows_to_parsed = _stub

    def _meta_text(self, lines):
        return "\n".join(lines)

    def test_engine_name_comes_from_real_ocr_result(self):
        """引擎名必须是 OCR 实际用的那个（与 ocr.read 同源），不能写死。"""
        self._stub_parsed(prog=[3, 20], qtype="单选题")
        lines = S._selfcheck_meta_lines([_grow("3/20")], "question", "rapid", 12.0)
        text = self._meta_text(lines)
        self.assertIn("引擎: rapid", text, "引擎名应来自 OCR 返回的 used")

        # 换成另一个引擎名，输出必须跟着变 —— 说明它不是写死的
        lines2 = S._selfcheck_meta_lines([_grow("3/20")], "question", "windows", 12.0)
        text2 = self._meta_text(lines2)
        self.assertIn("引擎: windows", text2)
        self.assertNotIn("引擎: rapid", text2)

    def test_elapsed_ms_shown_when_available(self):
        """耗时取得到时必须显示出来（用户要靠它判断自检慢在哪一步）。"""
        self._stub_parsed()
        lines = S._selfcheck_meta_lines([_grow("x")], "question", "rapid", 12.4)
        text = self._meta_text(lines)
        self.assertIn("ms", text, "有耗时应显示 ms 字样")
        self.assertIn("12ms", text, "耗时应四舍五入到整数显示")

    def test_elapsed_absent_when_unknown(self):
        """耗时取不到时不得显示假值（None / 0ms 之类）。"""
        self._stub_parsed()
        lines = S._selfcheck_meta_lines([_grow("x")], "question", "rapid", None)
        text = self._meta_text(lines)
        self.assertNotIn("None", text, "耗时未知时不得显示 None")
        self.assertNotIn("0ms", text, "耗时未知时不得显示 0ms 这类假值")
        self.assertNotIn("ms", text, "耗时未知时整行都不该带 ms 字样")

    def test_engine_line_omitted_when_engine_unknown(self):
        """引擎取不到就整行省略 —— 宁可少一行，也不伪造。"""
        self._stub_parsed()
        lines = S._selfcheck_meta_lines([_grow("x")], "question", "", 12.0)
        text = self._meta_text(lines)
        self.assertNotIn("引擎:", text, "引擎未知时不得出现「引擎:」行")
        self.assertNotIn("引擎: ", text, "引擎未知时不得出现「引擎: 」行")

    def test_qtype_line_omitted_when_no_qtype(self):
        """纯图形/纯数字的题没有题型标签，不得凭空造一行「题型:」。"""
        self._stub_parsed(prog=None, qtype="")
        lines = S._selfcheck_meta_lines([_grow("3.20")], "question", "rapid", 5.0)
        text = self._meta_text(lines)
        self.assertNotIn("题型:", text, "没有题型时不得出现「题型:」行")

    def test_prog_list_form(self):
        """prog 是 [cur, total] 时输出「题号: cur/total」。"""
        self._stub_parsed(prog=[3, 20], qtype="单选题")
        lines = S._selfcheck_meta_lines([_grow("x")], "question", "rapid", 3.0)
        self.assertIn("题号: 3/20", self._meta_text(lines))

    def test_prog_dict_form(self):
        """prog 是 {'cur':..,'total':..} 时输出同样格式。"""
        self._stub_parsed(prog={"cur": 3, "total": 20}, qtype="单选题")
        lines = S._selfcheck_meta_lines([_grow("x")], "question", "rapid", 3.0)
        self.assertIn("题号: 3/20", self._meta_text(lines))

    def test_prog_str_form(self):
        """prog 是字符串 '3/20' 时输出同样格式。"""
        self._stub_parsed(prog="3/20", qtype="单选题")
        lines = S._selfcheck_meta_lines([_grow("x")], "question", "rapid", 3.0)
        self.assertIn("题号: 3/20", self._meta_text(lines))

    def test_prog_forms_agree(self):
        """三种 prog 形态必须归一到同一串输出（判据不能因解析器不同而变）。"""
        outs = []
        for prog in ([3, 20], {"cur": 3, "total": 20}, "3/20"):
            self._stub_parsed(prog=prog, qtype="单选题")
            lines = S._selfcheck_meta_lines([_grow("x")], "question", "rapid", 3.0)
            outs.append(self._meta_text(lines))
        self.assertEqual(outs[0], outs[1], "list 与 dict 形态的输出应一致")
        self.assertEqual(outs[1], outs[2], "dict 与 str 形态的输出应一致")

    def test_meta_lines_do_not_affect_ok_judgement(self):
        """元信息只进 detail，不改 ok 判据（加展示信息不该顺手改判据）。"""
        self._stub_parsed(prog=[3, 20], qtype="单选题")
        rows = [_grow(t, y=i * 30) for i, t in enumerate(["A.甲", "B.乙", "C.丙"])]
        ok_before = S.selfcheck_rows(rows, "options")
        lines = S._selfcheck_meta_lines(rows, "options", "rapid", 9.0)
        ok_after = S.selfcheck_rows(rows, "options")
        self.assertEqual(ok_before[0], ok_after[0], "补元信息前后 ok 必须一致")
        self.assertEqual(ok_before[1], ok_after[1], "补元信息前后结论必须一致")
        self.assertTrue(lines, "元信息行应当有内容")


class SelfCheckJudgements(unittest.TestCase):
    """selfcheck_rows 的两条核心判据：选项字母必须连续、题干不能太短。

    为什么这两条要锁：
      项目明确要求「ok 判据必须与运行期严格一致」——
      判据松一点，界面上就会显示「自检通过」，实际却识别不出东西。
      而这两条判据此前没有任何测试保护：把阈值从 6 改成 1、
      或者把字母连续性判定删掉，全仓测试照样全绿。
    """

    def test_option_letters_must_be_continuous(self):
        """字母跳号（A/B/D）判不通过 —— 中间缺一个说明漏读了。"""
        rows = [_grow(t, y=i * 30) for i, t in enumerate(["A.甲", "B.乙", "D.丁"])]
        ok, head, _detail = S.selfcheck_rows(rows, "options")
        self.assertFalse(ok, "字母跳号必须判不通过")
        self.assertIn("不连续", head)

    def test_option_letters_continuous_passes(self):
        """字母连续（A/B/C）判通过。"""
        rows = [_grow(t, y=i * 30) for i, t in enumerate(["A.甲", "B.乙", "C.丙"])]
        ok, head, _detail = S.selfcheck_rows(rows, "options")
        self.assertTrue(ok, head)
        self.assertIn("ABC", head)

    def test_single_option_letter_fails(self):
        """只有一个字母不算选项组（判据要求 ≥2 个）。"""
        rows = [_grow("A.甲", y=0)]
        ok, _head, _detail = S.selfcheck_rows(rows, "options")
        self.assertFalse(ok, "单个选项字母必须判不通过")

    def test_stem_shorter_than_threshold_fails(self):
        """题干长度 5（阈值 6 以下）判不通过。"""
        rows = [_grow("甲乙丙丁戊")]
        ok, head, _detail = S.selfcheck_rows(rows, "question")
        self.assertFalse(ok, "5 字题干必须判不通过")
        self.assertIn("过短", head)

    def test_stem_at_threshold_passes(self):
        """题干长度正好 6（阈值边界）判通过。"""
        rows = [_grow("甲乙丙丁戊己")]
        ok, head, _detail = S.selfcheck_rows(rows, "question")
        self.assertTrue(ok, head)
        self.assertIn("6", head)

    def test_stem_longer_than_threshold_passes(self):
        """题干长度 7 判通过。"""
        rows = [_grow("甲乙丙丁戊己庚")]
        ok, head, _detail = S.selfcheck_rows(rows, "question")
        self.assertTrue(ok, head)

    def test_empty_stem_fails(self):
        """空题干判不通过。"""
        ok, _head, _detail = S.selfcheck_rows([], "question")
        self.assertFalse(ok, "空题干必须判不通过")

    def test_unlabeled_options_fallback(self):
        """无字母前缀的选项（版面等距）走降级分支判通过。

        依赖 optrows（vendor 里的无序号选项识别）。该模块缺失时跳过，
        不能静默当成通过 —— 那是另一种假绿。
        """
        try:
            from optrows import find_unlabeled_options  # noqa: F401
        except Exception as exc:  # pragma: no cover - 依赖缺失时的退路
            self.skipTest(f"optrows 不可用，跳过无字母前缀降级用例：{exc}")
        rows = [
            _grow("选项甲内容", x=100, y=200, w=120, h=20),
            _grow("选项乙内容", x=100, y=230, w=120, h=20),
            _grow("选项丙内容", x=100, y=260, w=120, h=20),
        ]
        ok, head, detail = S.selfcheck_rows(rows, "options")
        self.assertTrue(ok, head)
        self.assertIn("无字母前缀", head)
        self.assertEqual(len(detail), 3, "明细应列出识别到的三个选项")

    def test_figure_role_short_circuits(self):
        """图形区不跑 OCR，直接判通过且没有明细。"""
        ok, head, detail = S.check_region_image(None, "figure")
        self.assertTrue(ok)
        self.assertEqual(detail, [], "图形区不应有明细行")
        self.assertTrue(head)


if __name__ == "__main__":
    unittest.main(verbosity=2)
