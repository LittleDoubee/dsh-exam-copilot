"""engine/vendor/scroll_v2.py 的滚动补全：逐帧取并集、剔除合并行。

运行：python test/test_scroll_union.py
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "engine"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "engine", "vendor"))
import scroll_v2  # noqa: E402


def _row(text, x, y, w=100, h=30):
    return {"text": text, "x": x, "y": y, "w": w, "h": h}


# 四个选项。两个帧共用同一份文本（用常量保证逐字相同，
# 手写两遍很容易差一个字，会被当成两个不同选项）。
_O1 = "选项甲"
_O2 = "选项乙"
_O3 = "选项丙"
_O4 = "选项丁"

GOOD = [
    _row(_O1, 144, 430),
    _row(_O2, 144, 535),
    _row(_O3, 145, 638),
    _row(_O4, 144, 745),
]
# 某一帧把最后两个选项并成了一行（OCR 偶尔会跨行合并）
BAD = [
    _row(_O1, 144, 430),
    _row(_O2, 144, 535),
    _row(_O3, 145, 638),
    _row(_O4 + "合并", 144, 745),
]


class FrameUnion(unittest.TestCase):
    def test_single_good_frame(self):
        opts = scroll_v2.union_frame_options([{"rows": GOOD, "scroll_step": 0}], 0, 0)
        self.assertEqual([o["text"] for o in opts], [_O1, _O2, _O3, _O4])

    def test_single_bad_frame_keeps_merged_text(self):
        """只有坏帧时，合并行还在（没有别的帧可以对照）——但不该丢项。"""
        opts = scroll_v2.union_frame_options([{"rows": BAD, "scroll_step": 0}], 0, 0)
        self.assertEqual(len(opts), 4)

    def test_union_recovers_option_lost_in_bad_frame(self):
        """坏帧 + 好帧取并集：4 个选项都在，且合并行被剔掉。

        这是本轮的核心修复：某一帧把两个选项读成一行时，
        那一项在其它帧里仍读得对 —— 逐帧取并集就能救回来。
        """
        opts = scroll_v2.union_frame_options(
            [{"rows": GOOD, "scroll_step": 0}, {"rows": BAD, "scroll_step": 1}], 0, 0)
        texts = [o["text"] for o in opts]
        self.assertEqual(len(texts), 4, f"应恰好 4 个选项，实际 {texts}")
        self.assertIn(_O4, texts)
        self.assertNotIn(_O4 + "合并", texts, "合并行的产物应被剔掉")

    def test_letters_are_reassigned_continuously(self):
        opts = scroll_v2.union_frame_options(
            [{"rows": GOOD, "scroll_step": 0}, {"rows": BAD, "scroll_step": 1}], 0, 0)
        self.assertEqual([o["letter"] for o in opts], ["A", "B", "C", "D"])

    def test_frame_index_is_recorded(self):
        """来自第几帧要记下来：不在当前帧的选项，点它之前得先滚回去。"""
        opts = scroll_v2.union_frame_options(
            [{"rows": GOOD, "scroll_step": 0}, {"rows": BAD, "scroll_step": 1}], 0, 0)
        self.assertTrue(all("_frame" in o for o in opts))


if __name__ == "__main__":
    unittest.main(verbosity=2)
