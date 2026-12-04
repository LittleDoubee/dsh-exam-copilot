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


if __name__ == "__main__":
    unittest.main(verbosity=2)
