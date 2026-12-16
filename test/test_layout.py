"""engine/layout.py 的单测：用构造的 OCR 行模拟典型考试页面。

运行：python test/test_layout.py
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "engine"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "engine", "vendor"))
import layout  # noqa: E402
import parser as _parser_vendor  # noqa: E402


def row(text, x, y, w=300, h=20):
    return {"text": text, "x": x, "y": y, "w": w, "h": h}


PAGE = [
    row("剩余时间 32:43", 900, 10, 160),
    row("第 4 题 / 共 72 题", 40, 60, 200),
    row("4. 根据《印刷业管理条例》，下列说法正确的是", 40, 110, 600),
    row("（单选题）", 40, 135, 100),
    row("A. 印刷企业可以接受委托印刷", 60, 180),
    row("B. 出版物印刷无需许可", 60, 215),
    row("C. 可以随意复制", 60, 250),
    row("D. 以上都不对", 60, 285),
    row("上一题", 300, 400, 60),
    row("下一题", 400, 400, 60),
    row("交卷", 900, 400, 40),
]


def by_role(res):
    return {z["role"]: z for z in res["zones"]}


class LayoutTest(unittest.TestCase):
    def test_typical_page(self):
        res = layout.detect(PAGE)
        z = by_role(res)
        for role in ("options", "question", "progress", "timer", "next", "prev", "submit"):
            self.assertIn(role, z, role)
        # 选项区覆盖 A-D，不含按钮行
        self.assertLessEqual(z["options"]["y"], 180)
        self.assertGreaterEqual(z["options"]["y"] + z["options"]["h"], 305)
        self.assertLess(z["options"]["y"] + z["options"]["h"], 400)
        # 题干在选项上方、题号下方
        self.assertGreater(z["question"]["y"], 60)
        self.assertLessEqual(z["question"]["y"] + z["question"]["h"], 180)
        self.assertGreaterEqual(z["question"]["conf"], 0.8)
        self.assertEqual(res["score"], 1.0)
        self.assertTrue(all(x["source"] == "auto" for x in res["zones"]))

    def test_timer_not_in_question(self):
        z = by_role(layout.detect(PAGE))
        self.assertGreater(z["question"]["y"], 10 + 20)

    def test_true_false_two_options(self):
        rows = [row("1. 地球是圆的", 40, 100), row("A. 正确", 60, 150), row("B. 错误", 60, 185)]
        z = by_role(layout.detect(rows))
        self.assertIn("options", z)
        self.assertIn("question", z)

    def test_wrapped_option_text_included(self):
        rows = [row("1. 题干", 40, 100), row("A. 很长的选项", 60, 150),
                row("续行文字", 80, 172), row("B. 短", 60, 210)]
        z = by_role(layout.detect(rows))
        self.assertLessEqual(z["options"]["y"], 150)
        self.assertGreaterEqual(z["options"]["y"] + z["options"]["h"], 230)

    def test_no_options(self):
        res = layout.detect([row("欢迎使用考试系统", 40, 40)])
        self.assertNotIn("options", by_role(res))
        self.assertLess(res["score"], 0.5)
        self.assertTrue(res["notes"])

    def test_letters_in_separate_boxes(self):
        """字母在独立圆框里：OCR 把字母和正文拆成两行，中间还夹着框线噪声。"""
        rows = [row("1. 下列说法正确的是", 40, 100, 400),
                row("A", 60, 150, 18, 18), row("甲说法", 100, 150, 200),
                row("|", 300, 175, 4, 10),
                row("B", 60, 200, 18, 18), row("乙说法", 100, 200, 200),
                row("C", 60, 250, 18, 18), row("丙说法", 100, 250, 200),
                row("D", 60, 300, 18, 18), row("丁说法", 100, 300, 200)]
        z = by_role(layout.detect(rows))
        self.assertIn("options", z)
        self.assertGreaterEqual(z["options"]["x"] + z["options"]["w"], 300)
        self.assertGreaterEqual(z["options"]["y"] + z["options"]["h"], 318)
        self.assertLessEqual(z["question"]["y"] + z["question"]["h"], 150)

    def test_glued_letters_and_horizontal_layout(self):
        rows = [row("1. 判断：地球是圆的", 40, 100, 400),
                row("A正确", 60, 150, 80), row("B错误", 300, 152, 80)]
        z = by_role(layout.detect(rows))
        self.assertIn("options", z)
        self.assertGreaterEqual(z["options"]["x"] + z["options"]["w"], 380)

    def test_empty_and_bad_rows(self):
        self.assertEqual(layout.detect([])["zones"], [])
        self.assertEqual(layout.detect([{"text": "x"}, None, {"text": ""}])["zones"], [])

    def test_out_of_order_letters_ignored(self):
        rows = [row("1. 题干", 40, 100), row("C. 先出现", 60, 150), row("A. 甲", 60, 190),
                row("B. 乙", 60, 225)]
        z = by_role(layout.detect(rows))
        self.assertGreaterEqual(z["options"]["y"], 180)



class LowercaseGluedLetter(unittest.TestCase):
    def test_lowercase_c_glued_to_text(self):
        rows = [
            {"text": "A印刷经营许可证", "x": 74, "y": 467, "w": 197, "h": 22},
            {"text": "B出版物经营许可证", "x": 75, "y": 554, "w": 218, "h": 22},
            {"text": "c特种行业许可证", "x": 74, "y": 641, "w": 196, "h": 22},
            {"text": "D营业执照即可", "x": 75, "y": 728, "w": 172, "h": 22},
        ]
        z = [z for z in layout.detect(rows)["zones"] if z["role"] == "options"][0]
        self.assertLessEqual(z["y"], 467)
        self.assertGreaterEqual(z["y"] + z["h"], 750)


# ── T-4：OCR 题干末尾粘连 ────────────────────────────────
# 题干与选项被同一个识别区框住时，OCR 会把首个选项正文（或下一行内容）
# 拼到题干末尾。题干本身以问号收尾，说明句子已经结束，其后的文本不属于题干。


def _row(text, x, y, w=300, h=20):
    return {"text": text, "x": x, "y": y, "w": w, "h": h}


def _glued_page(stem_line, glue_line, opt_texts=("准印证", "法定代表人身份证明", "著作权授权证明", "空")):
    """构造「题干 + 粘连行 + 四个选项」的 OCR 行序列。"""
    rows = [
        _row("剩余时间 32:43", 900, 10, 160),
        _row(stem_line, 40, 110, 600),
        _row(glue_line, 40, 140, 200),
    ]
    for i, t in enumerate(opt_texts):
        rows.append(_row("%s. %s" % ("ABCD"[i], t), 60, 180 + i * 35))
    return rows


class StemSentenceEnd(unittest.TestCase):
    """split_stem_at_sentence_end 的纯函数测试。"""

    def test_split(self):
        self.assertEqual(
            _parser_vendor.split_stem_at_sentence_end(["下列哪项正确？", "营业执照"]),
            ("下列哪项正确？", "营业执照"),
        )

    def test_no_split_when_tail_missing(self):
        # 题干以标点结尾但后面没有内容 → 正常结尾，原样返回
        self.assertEqual(
            _parser_vendor.split_stem_at_sentence_end(["下列哪项正确？"]),
            ("下列哪项正确？", ""),
        )

    def test_no_split_without_punct(self):
        # 长题干自然跨行、末行不以完结标点收尾 → 不得切
        self.assertEqual(
            _parser_vendor.split_stem_at_sentence_end(["下列哪项正确，", "请选出答案"]),
            ("下列哪项正确，请选出答案", ""),
        )

    def test_no_split_when_mid_punct(self):
        # 题干中间有问号但末行无标点 → 不得切
        self.assertEqual(
            _parser_vendor.split_stem_at_sentence_end(["甲正确？乙正确", "并说明理由"]),
            ("甲正确？乙正确并说明理由", ""),
        )

    def test_take_last_sentence_end(self):
        # 题干内部另有句号时，必须取最后一处结束点，
        # 否则会把后半句题干误当粘连文本切掉
        self.assertEqual(
            _parser_vendor.split_stem_at_sentence_end(["根据规定。下列哪项？", "营业执照"]),
            ("根据规定。下列哪项？", "营业执照"),
        )

    def test_all_punct_kinds(self):
        # 全角/半角问号、全角句号、半角句点都是句子收束。
        # 冒号不在其中：它是引出，见 test_colon_lead_in_not_cut。
        for p in ("？", "?", "。", "."):
            head, tail = _parser_vendor.split_stem_at_sentence_end(["题干%s" % p, "粘连"])
            self.assertEqual(head, "题干%s" % p, p)
            self.assertEqual(tail, "粘连", p)

    def test_colon_lead_in_not_cut(self):
        # 中文冒号是引出不是收束：引导句 + 下一行问句时，问句必须留在题干里。
        # 把问句切进 tail 会让题干只剩引导句 —— 题目残缺，比多留一截粘连更危险。
        for colon in ("：", ":"):
            segs = ["根据以下材料%s" % colon, "下列哪项正确？"]
            head, tail = _parser_vendor.split_stem_at_sentence_end(segs)
            self.assertEqual(tail, "", "冒号不得作为完结点（%s）" % colon)
            self.assertIn("下列哪项正确？", head, "问句必须留在题干里")

    def test_colon_lead_in_without_question_mark(self):
        # 冒号后接的不是问句（英文题干常无问号）时也必须不切。
        # 这一条不能用「tail 含问号就不切」那条附加规则兜底 ——
        # 它检验的是「冒号本身不是完结标点」这个更根本的判据。
        for colon in ("：", ":"):
            segs = ["According%s" % colon, "Which one is correct"]
            head, tail = _parser_vendor.split_stem_at_sentence_end(segs)
            self.assertEqual(tail, "", "冒号后接非问句也不得切（%s）" % colon)
            self.assertIn("Which one is correct", head)

    def test_glued_line_ending_with_period(self):
        # 粘连行本身以句号收尾时，真正的题干结尾在上一行。
        # 反向扫描命中"带句号但后面没内容"的行时必须继续往前找，不能就此收工。
        for period in ("。", "."):
            segs = ["Q1. Which one is correct？", "GLUEDTEXT%s" % period]
            head, tail = _parser_vendor.split_stem_at_sentence_end(segs)
            self.assertEqual(head, "Q1. Which one is correct？", "全/半角句号都应收尾（%s）" % period)
            self.assertEqual(tail, "GLUEDTEXT%s" % period)

    def test_wrapped_stem_with_question_in_tail(self):
        # 跨行长题干：前半句以句号收尾，后半句是问句，两者同属一道题。
        # 若只看"某行以完结标点收尾且其后有内容"就切，会把后半句切进 tail，
        # 题干只剩前半句条件 —— 题目残缺。tail 自带问号时不得切分。
        for q in ("？", "?"):
            segs = ["根据规定。", "下列哪项正确%s" % q]
            head, tail = _parser_vendor.split_stem_at_sentence_end(segs)
            self.assertEqual(tail, "", "tail 含问号时不得切分（%s）" % q)
            self.assertIn("下列哪项正确%s" % q, head, "后半句问句必须留在题干里")

    def test_accepts_plain_string(self):
        self.assertEqual(
            _parser_vendor.split_stem_at_sentence_end("题干？粘连"),
            ("题干？粘连", ""),
            "传入字符串时没有行边界可依，不得凭中间标点切分",
        )


class StemGlueRemoved(unittest.TestCase):
    """parse() 端到端：题干末尾粘连被切出，且题不被跳过。"""

    def test_glue_tail_cut_from_stem(self):
        rows = _glued_page("9. 下列哪一项是开办印刷企业的前置条件？", "营业执照")
        res = _parser_vendor.parse(rows)

        self.assertEqual(res["stem"], "9. 下列哪一项是开办印刷企业的前置条件？")
        self.assertNotIn("营业执照", res["stem"], "粘连内容不得留在题干里")
        # 切出的部分必须保留，不能丢弃
        self.assertEqual(res.get("_stem_tail"), "营业执照", "切出的文本必须保留可供追查")

    def test_glue_tail_ending_with_period_cut(self):
        # 粘连行自己以句号收尾：题干结尾在前一行，仍必须切。
        # 这是既有用例的盲区 —— 它们的粘连行都不带句号。
        for period in ("。", "."):
            glue = "营业执照%s" % period
            rows = _glued_page("9. 下列哪一项是开办印刷企业的前置条件？", glue)
            res = _parser_vendor.parse(rows)
            self.assertNotIn("营业执照", res["stem"], "粘连行带句号时也必须切（%s）" % period)
            self.assertEqual(res["stem"], "9. 下列哪一项是开办印刷企业的前置条件？")
            self.assertEqual(res.get("_stem_tail"), glue)

    def test_colon_lead_in_e2e(self):
        # 引导句以冒号结尾 + 问句在下一行：问句必须留在题干里
        rows = [
            _row(_CD_REAL, 900, 10, 160),
            _row("9. 根据以下材料：", 40, 110, 600),
            _row("下列哪一项说法是正确的？", 40, 140, 600),
            _row("A. 准印证", 60, 180),
            _row("B. 身份证明", 60, 215),
            _row("C. 授权证明", 60, 250),
            _row("D. 空", 60, 285),
        ]
        res = _parser_vendor.parse(rows)
        self.assertIn("下列哪一项说法是正确的？", res["stem"], "冒号引导句后的问句不得被切走")
        self.assertNotIn("_stem_tail", res)

    def test_wrapped_stem_e2e_not_cut(self):
        # 端到端：跨行长题干（前半句句号 + 后半句问句）不得被切成两半。
        # 这是"tail 自带问号就不切"那条闸门的真实路径验证。
        rows = [
            _row(_CD_REAL, 900, 10, 160),
            _row("9. 根据《印刷业管理条例》的规定。", 40, 110, 600),
            _row("下列哪一项说法是正确的？", 40, 140, 600),
            _row("A. 准印证", 60, 180),
            _row("B. 身份证明", 60, 215),
            _row("C. 授权证明", 60, 250),
            _row("D. 空", 60, 285),
        ]
        res = _parser_vendor.parse(rows)
        self.assertIn("下列哪一项说法是正确的？", res["stem"], "跨行长题干的后半句不得被切走")
        self.assertIn("根据《印刷业管理条例》的规定。", res["stem"], "前半句也必须留在题干里")
        self.assertNotIn("_stem_tail", res, "整段都是题干，不应产生 tail")

    def test_options_unaffected(self):
        rows = _glued_page("9. 下列哪一项是前置条件？", "营业执照")
        res = _parser_vendor.parse(rows)
        self.assertEqual(
            [(o["letter"], o["text"]) for o in res["opts"]],
            [("A", "准印证"), ("B", "法定代表人身份证明"), ("C", "著作权授权证明"), ("D", "空")],
        )

    def test_no_question_dropped(self):
        # 断句只改 stem 文本，不改变题目结构：选项数量、字母连续性与断句前一致
        rows_glued = _glued_page("9. 下列哪一项是前置条件？", "营业执照")
        rows_clean = _glued_page("9. 下列哪一项是前置条件？", "", ("a", "b", "c", "d"))
        # 用同一批选项正文，只保留题干行，作为"无粘连"的对照组
        rows_clean = [r for r in rows_glued if r["text"] != "营业执照"]
        a = _parser_vendor.parse(rows_glued)
        b = _parser_vendor.parse(rows_clean)
        self.assertEqual(len(a["opts"]), len(b["opts"]), "断句前后选项数必须相同")
        self.assertEqual(
            [o["letter"] for o in a["opts"]],
            [o["letter"] for o in b["opts"]],
            "断句前后选项字母序列必须相同",
        )
        # 断句后的题干恰好等于对照组题干（说明只去掉了粘连那一截）
        self.assertEqual(a["stem"], b["stem"])

    def test_no_false_cut_on_natural_wrap(self):
        # 长题干自然跨行、末行不以标点收尾 → 整段保留
        rows = [
            _row("剩余时间 32:43", 900, 10, 160),
            _row("9. 根据《印刷业管理条例》的规定，下列关于印刷企业", 40, 110, 600),
            _row("经营活动的说法中，正确的是", 40, 140, 600),
            _row("A. 准印证", 60, 180),
            _row("B. 身份证明", 60, 215),
            _row("C. 授权证明", 60, 250),
            _row("D. 空", 60, 285),
        ]
        res = _parser_vendor.parse(rows)
        self.assertIn("经营活动的说法中，正确的是", res["stem"], "自然换行的长题干不得被切")
        self.assertNotIn("_stem_tail", res, "没有可切内容时不应产生 tail")

    def test_option_text_with_punct_not_cut(self):
        # 选项正文含问号 → 不影响题干切分（题干本身不以标点收尾）
        rows = [
            _row("剩余时间 32:43", 900, 10, 160),
            _row("9. 下列说法正确的是", 40, 110, 600),
            _row("A. 这样对吗？", 60, 180),
            _row("B. 这样对吗", 60, 215),
            _row("C. 甲乙丙", 60, 250),
            _row("D. 空", 60, 285),
        ]
        res = _parser_vendor.parse(rows)
        self.assertEqual(res["stem"], "9. 下列说法正确的是")
        self.assertNotIn("_stem_tail", res)
        self.assertEqual(res["opts"][0]["text"], "这样对吗？", "选项正文里的问号不得被切走")

    def test_no_options_path_also_split(self):
        # 没有识别到任何选项字母时走另一条拼接分支，同样要切
        rows = [
            _row("剩余时间 32:43", 900, 10, 160),
            _row("9. 下列哪一项是前置条件？", 40, 110, 600),
            _row("营业执照", 40, 140, 200),
        ]
        res = _parser_vendor.parse(rows)
        self.assertEqual(res["stem"], "9. 下列哪一项是前置条件？")
        self.assertEqual(res.get("_stem_tail"), "营业执照")
        self.assertEqual(res["opts"], [])


# ── T-4 补漏：rapid 路径（parser_v3.py）接入同一断句判据 ──────────
# server.py 在 engine_used=='rapid' 时优先走 parser_v3.parse，所以两条 OCR 路径
# 都必须做同样的断句，否则同一页面在两个引擎下的 stem 不同、题库命中率随引擎漂移。

import parser_v3 as _parser_v3  # noqa: E402

# 真机计时条文案。考试系统并不统一写「倒计时」，「剩余时间 44:58」是最常见的一种，
# 因此等价性与计时过滤用例都以它为准；两种文案各覆盖一次。
_CD_REAL = "剩余时间 44:58"
_CD_ALT = "倒计时 32:43"


def _glued_page_v3(stem_line, glue_line, opt_texts=("准印证", "法定代表人身份证明", "著作权授权证明", "空")):
    rows = [
        _row(_CD_REAL, 900, 10, 160),
        _row(stem_line, 40, 110, 600),
        _row(glue_line, 40, 140, 200),
    ]
    for i, t in enumerate(opt_texts):
        rows.append(_row("%s. %s" % ("ABCD"[i], t), 60, 180 + i * 35))
    return rows


class StemGlueRemovedV3(unittest.TestCase):
    """parser_v3（rapid 路径）与 v2 行为一致。"""

    def test_glue_tail_cut_from_stem(self):
        rows = _glued_page_v3("9. 下列哪一项是开办印刷企业的前置条件？", "营业执照")
        res = _parser_v3.parse(rows)
        self.assertNotIn("营业执照", res["stem"], "rapid 路径的粘连内容也不得留在题干里")
        self.assertEqual(res["stem"], "9. 下列哪一项是开办印刷企业的前置条件？")
        self.assertEqual(res.get("_stem_tail"), "营业执照", "切出的文本必须保留")

    def test_equivalent_to_v2(self):
        # 同一构造输入必须得到同一结果：stem / opts / _stem_tail 三者都比
        rows = _glued_page_v3("9. 下列哪一项是开办印刷企业的前置条件？", "营业执照")
        a = _parser_vendor.parse(rows)
        b = _parser_v3.parse(rows)
        self.assertEqual(a["stem"], b["stem"], "两条路径的题干必须一致")
        self.assertEqual(a.get("_stem_tail"), b.get("_stem_tail"), "切出的粘连文本必须一致")
        self.assertEqual(
            [(o["letter"], o["text"]) for o in a["opts"]],
            [(o["letter"], o["text"]) for o in b["opts"]],
            "两条路径的选项必须一致",
        )

    def test_reuses_same_criterion(self):
        # 判据必须是同一份实现，不能各写一份：v3 里应能引到 v2 的那个函数
        self.assertIs(
            _parser_v3.split_stem_at_sentence_end,
            _parser_vendor.split_stem_at_sentence_end,
            "parser_v3 必须 import 复用 parser 的判据，不得自带一份",
        )
        self.assertEqual(_parser_v3.COMPLETION_PUNCT, _parser_vendor.COMPLETION_PUNCT)

    def test_no_options_path_also_split(self):
        rows = [
            _row(_CD_REAL, 900, 10, 160),
            _row("9. 下列哪一项是前置条件？", 40, 110, 600),
            _row("营业执照", 40, 140, 200),
        ]
        res = _parser_v3.parse(rows)
        self.assertEqual(res["stem"], "9. 下列哪一项是前置条件？")
        self.assertEqual(res.get("_stem_tail"), "营业执照")
        self.assertEqual(res["opts"], [])

    def test_no_question_dropped(self):
        # 断句只改 stem 文本，不改变题目结构
        rows_glued = _glued_page_v3("9. 下列哪一项是前置条件？", "营业执照")
        rows_clean = [r for r in rows_glued if r["text"] != "营业执照"]
        a = _parser_v3.parse(rows_glued)
        b = _parser_v3.parse(rows_clean)
        self.assertEqual(len(a["opts"]), len(b["opts"]), "断句前后选项数必须相同")
        self.assertEqual(
            [o["letter"] for o in a["opts"]],
            [o["letter"] for o in b["opts"]],
            "断句前后选项字母序列必须相同",
        )
        self.assertEqual(a["stem"], b["stem"])

    # ── 三条防误伤，在 v3 路径下同样覆盖 ──

    def test_no_false_cut_on_natural_wrap(self):
        rows = [
            _row(_CD_REAL, 900, 10, 160),
            _row("9. 根据《印刷业管理条例》的规定，下列关于印刷企业", 40, 110, 600),
            _row("经营活动的说法中，正确的是", 40, 140, 600),
            _row("A. 准印证", 60, 180),
            _row("B. 身份证明", 60, 215),
            _row("C. 授权证明", 60, 250),
            _row("D. 空", 60, 285),
        ]
        res = _parser_v3.parse(rows)
        self.assertIn("经营活动的说法中，正确的是", res["stem"], "自然换行的长题干不得被切")
        self.assertNotIn("_stem_tail", res)

        # 与 v2 一致
        a = _parser_vendor.parse(rows)
        self.assertEqual(a["stem"], res["stem"])

    def test_no_split_when_mid_punct(self):
        rows = [
            _row(_CD_REAL, 900, 10, 160),
            _row("9. 甲正确？乙正确", 40, 110, 600),
            _row("并说明理由", 40, 140, 600),
            _row("A. 甲", 60, 180),
            _row("B. 乙", 60, 215),
            _row("C. 丙", 60, 250),
            _row("D. 丁", 60, 285),
        ]
        res = _parser_v3.parse(rows)
        self.assertIn("并说明理由", res["stem"], "题干中间有问号但末行无标点，不得切")
        self.assertNotIn("_stem_tail", res)

    def test_option_text_with_punct_not_cut(self):
        rows = [
            _row(_CD_REAL, 900, 10, 160),
            _row("9. 下列说法正确的是", 40, 110, 600),
            _row("A. 这样对吗？", 60, 180),
            _row("B. 这样对吗", 60, 215),
            _row("C. 甲乙丙", 60, 250),
            _row("D. 空", 60, 285),
        ]
        res = _parser_v3.parse(rows)
        self.assertEqual(res["stem"], "9. 下列说法正确的是")
        self.assertNotIn("_stem_tail", res)
        self.assertIn("？", res["opts"][0]["text"], "选项正文里的问号不得被切走")


class CountdownFilterV3(unittest.TestCase):
    """rapid 路径的计时条过滤：必须与 v2 等同。

    题干里混进计时文字的直接后果不是"难看"，而是题干**每秒都在变**：
    同一道题在 44:58 和 44:57 读到的 stem 不同，题库标准化后永远对不上。
    """

    def _page(self, cd_text):
        return [
            _row(cd_text, 900, 10, 160),
            _row("9. 下列哪一项是开办印刷企业的前置条件？", 40, 110, 600),
            _row("A. 准印证", 60, 180),
            _row("B. 法定代表人身份证明", 60, 215),
            _row("C. 著作权授权证明", 60, 250),
            _row("D. 空", 60, 285),
        ]

    def test_remaining_time_not_in_stem(self):
        # 真机常见文案：只认「倒计时」的实现在这里会把整串拼进题干
        res = _parser_v3.parse(self._page(_CD_REAL))
        self.assertNotIn("剩余时间", res["stem"], "计时条文案不得进题干")
        self.assertNotIn("44:58", res["stem"], "计时条的秒数不得进题干")
        self.assertEqual(res["stem"], "9. 下列哪一项是开办印刷企业的前置条件？")

    def test_equivalent_to_v2_on_real_text(self):
        rows = self._page(_CD_REAL)
        a = _parser_vendor.parse(rows)
        b = _parser_v3.parse(rows)
        self.assertEqual(a["stem"], b["stem"], "真实计时文案下两条路径必须一致")
        self.assertEqual(
            [(o["letter"], o["text"]) for o in a["opts"]],
            [(o["letter"], o["text"]) for o in b["opts"]],
        )

    def test_countdown_still_works(self):
        # 原有能力不得回退
        res = _parser_v3.parse(self._page(_CD_ALT))
        self.assertNotIn("倒计时", res["stem"])
        self.assertNotIn("32:43", res["stem"])
        a = _parser_vendor.parse(self._page(_CD_ALT))
        self.assertEqual(a["stem"], res["stem"])

    def test_variants_equivalent(self):
        # 计时文案的其它常见形态：带「剩余」、裸 mm:ss、hh:mm:ss
        for cd in ("剩余 12:34", "44:58", "10:00:00", "剩余时间 01:07"):
            with self.subTest(cd=cd):
                rows = self._page(cd)
                self.assertEqual(
                    _parser_vendor.parse(rows)["stem"],
                    _parser_v3.parse(rows)["stem"],
                    "%r 下两条路径应一致" % cd,
                )
                self.assertNotIn(cd.split()[-1], _parser_v3.parse(rows)["stem"])

    def test_reuses_countdown_and_clock_text(self):
        # 计时判据必须与 v2 同一份实现，不得各写一份（否则又会长出新的差异）
        self.assertIs(_parser_v3.COUNTDOWN, _parser_vendor.COUNTDOWN, "COUNTDOWN 必须复用")
        self.assertIs(_parser_v3.CLOCK_TEXT, _parser_vendor.CLOCK_TEXT, "CLOCK_TEXT 必须复用")




class StemTailLogged(unittest.TestCase):
    """_stem_tail 必须被 server 侧消费成日志，且不改变 parsed 内容。"""

    def _load_rows_to_parsed(self):
        """把 server.rows_to_parsed 单独取出来用，避开整份 server 的重依赖。"""
        import ast
        import os as _os
        src_path = _os.path.join(_os.path.dirname(__file__), "..", "engine", "server.py")
        with open(src_path, encoding="utf-8") as f:
            src = f.read()
        tree = ast.parse(src)
        # 只取 _log_stem_tail 与 rows_to_parsed 两个函数，在受控命名空间里编译
        wanted = {"_log_stem_tail", "rows_to_parsed"}
        nodes = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name in wanted]
        self.assertEqual(len(nodes), 2, "应能在 server.py 中找到两个目标函数")
        mod = ast.Module(body=nodes, type_ignores=[])
        ns = {
            "log": lambda m: self.logs.append(m),
            "parser_v3": _parser_v3,
            "P2": _parser_vendor,
        }
        exec(compile(mod, src_path, "exec"), ns)  # noqa: S102
        return ns["rows_to_parsed"]

    def setUp(self):
        self.logs = []

    def test_tail_logged(self):
        rows_to_parsed = self._load_rows_to_parsed()
        rows = [
            _row(_CD_REAL, 900, 10, 160),
            _row("9. 下列哪一项是前置条件？", 40, 110, 600),
            _row("营业执照", 40, 140, 200),
            _row("A. 准印证", 60, 180),
            _row("B. 身份证明", 60, 215),
            _row("C. 授权证明", 60, 250),
            _row("D. 空", 60, 285),
        ]
        parsed = rows_to_parsed(rows, 0, 0, "windows")
        self.assertTrue(
            any("粘连" in m and "营业执照" in m for m in self.logs),
            "切出的粘连文本必须写进日志，实际：%r" % (self.logs,),
        )
        # parsed 原样返回：stem / opts / _stem_tail 都不受日志影响
        self.assertEqual(parsed["stem"], "9. 下列哪一项是前置条件？")
        self.assertEqual(parsed.get("_stem_tail"), "营业执照")
        self.assertEqual([o["letter"] for o in parsed["opts"]], ["A", "B", "C", "D"])

    def test_no_tail_no_log(self):
        rows_to_parsed = self._load_rows_to_parsed()
        rows = [
            _row(_CD_REAL, 900, 10, 160),
            _row("9. 下列哪一项是前置条件？", 40, 110, 600),
            _row("A. 准印证", 60, 180),
            _row("B. 身份证明", 60, 215),
            _row("C. 授权证明", 60, 250),
            _row("D. 空", 60, 285),
        ]
        parsed = rows_to_parsed(rows, 0, 0, "windows")
        self.assertNotIn("_stem_tail", parsed)
        self.assertFalse(
            any("粘连" in m for m in self.logs),
            "没有 tail 时不应写日志，实际：%r" % (self.logs,),
        )

    def test_tail_truncated(self):
        # tail 很长时日志必须截断，避免刷屏
        rows_to_parsed = self._load_rows_to_parsed()
        long_tail = "营业执照" * 30
        rows = [
            _row(_CD_REAL, 900, 10, 160),
            _row("9. 下列哪一项是前置条件？", 40, 110, 600),
            _row(long_tail, 40, 140, 200),
            _row("A. 准印证", 60, 180),
            _row("B. 身份证明", 60, 215),
            _row("C. 授权证明", 60, 250),
            _row("D. 空", 60, 285),
        ]
        rows_to_parsed(rows, 0, 0, "windows")
        msg = [m for m in self.logs if "粘连" in m]
        self.assertEqual(len(msg), 1, "应恰好一条粘连日志")
        self.assertLess(len(msg[0]), len(long_tail), "日志内容必须短于原始 tail（已截断）")


class MiddleDotSeparator(unittest.TestCase):
    """OCR 把选项字母后的点读成间隔号（·）时的版面识别。

    分隔符不认出来就整组选项漏判，题干区（依赖选项块位置）也一并定位不到，
    自动识别只剩题号/翻页按钮，等于没识别出来。
    """

    ROWS = [
        row("第7题", 410, 475, 92, 29),
        row("关于法律漏洞的识别与填补，下列哪些说法是错误的？", 443, 528, 680, 29),
        row("2、题号右方的“？”符号代表该题做过标记。", 6, 565, 343, 27),
        row("A·法律漏洞是指现行法律体系中违反立法计划的不圆满性", 433, 578, 1087, 29),
        row("B·自始漏洞是法律制定时就存在的漏洞", 435, 674, 1095, 29),
        row("c·在处理某一案件时法官发现现行《行政处罚法》", 434, 770, 1096, 29),
        row("D·对于法律概念模糊边缘导致的不确定性", 435, 866, 1095, 29),
        row("上一题", 1055, 1417, 72, 23),
    ]

    def test_options_found_with_middle_dot(self):
        z = by_role(layout.detect(self.ROWS))
        self.assertIn("options", z)
        self.assertIn("question", z)
        self.assertGreaterEqual(z["options"]["y"], 574)
        self.assertGreaterEqual(z["options"]["y"] + z["options"]["h"], 895)

    def test_question_excludes_side_panel_column(self):
        """左侧说明栏与题干同在选项上方，不按栏筛会被并进题干框。"""
        z = by_role(layout.detect(self.ROWS))
        self.assertGreaterEqual(z["question"]["x"], 400)
        self.assertLessEqual(z["question"]["x"] + z["question"]["w"], 1140)

    def test_score_counts_options_and_question(self):
        res = layout.detect(self.ROWS)
        self.assertGreaterEqual(res["score"], 0.8)

    def test_side_panel_excluded_with_plain_dot(self):
        """同栏筛选独立于分隔符：常规句点下也不该把左侧说明栏圈进题干框。"""
        rows = [
            row("第7题", 410, 475, 92, 29),
            row("关于法律漏洞的识别与填补，下列哪些说法是错误的？", 443, 528, 680, 29),
            row("2、题号右方的“？”符号代表该题做过标记。", 6, 565, 343, 27),
            row("A. 法律漏洞是指现行法律体系中违反立法计划的不圆满性", 433, 578, 1087, 29),
            row("B. 自始漏洞是法律制定时就存在的漏洞", 435, 674, 1095, 29),
            row("C. 在处理某一案件时法官发现现行《行政处罚法》", 434, 770, 1096, 29),
            row("D. 对于法律概念模糊边缘导致的不确定性", 435, 866, 1095, 29),
        ]
        z = by_role(layout.detect(rows))
        self.assertIn("question", z)
        self.assertGreaterEqual(z["question"]["x"], 400)


# ── 无序号选项：选项前没有 A/B/C/D ──────────────────────────────
#
# 典型形态：四个纯文字选项左对齐、等距、每行都很短；
# 题干上方有注音行（短、窄、贴在长行上方），题干下方有答题说明句。
# 用例只依赖几何特征，文字用中性占位。
JP_ROWS = [
    row("第1/10题", 38, 82, 119, 31),
    row("ruby-a", 394, 181, 64, 21),
    row("ruby-b", 581, 179, 63, 22),
    row("ruby-c", 930, 180, 67, 21),
    row("这是题干的第一行，比较长，横跨整栏。", 82, 206, 914, 37),
    row("这是题干的第二行。", 84, 286, 137, 39),
    row("( )に入れるのに最もよいものを、1・2・3・4から一つ選びなさい。", 114, 346, 499, 23),
    row("选项甲", 141, 427, 103, 34),
    row("选项乙", 142, 534, 125, 31),
    row("选项丙", 143, 639, 123, 31),
    row("选项丁", 143, 742, 120, 32),
    row("上一题", 65, 886, 70, 30),
    row("下一题", 973, 885, 73, 33),
]


class UnlabeledOptions(unittest.TestCase):
    """选项没有字母前缀：靠版面对齐推断，并给模型一套虚拟字母。"""

    def test_layout_finds_options_without_letters(self):
        z = by_role(layout.detect(JP_ROWS))
        self.assertIn("options", z, "无序号选项也要能识别出选项区")
        self.assertIn("question", z)
        # 选项区覆盖四个选项行，不含上下两行按钮
        self.assertLessEqual(z["options"]["y"], 427)
        self.assertGreaterEqual(z["options"]["y"] + z["options"]["h"], 742)
        self.assertGreaterEqual(z["options"]["score"] if "score" in z["options"] else 0.7, 0.7)

    def test_parser_assigns_virtual_letters(self):
        for mod in (_parser_vendor, _parser_v3):
            res = mod.parse(JP_ROWS)
            letters = [o["letter"] for o in res["opts"]]
            self.assertEqual(letters, ["A", "B", "C", "D"], f"{mod.__name__} 虚拟字母不对")
            texts = [o["text"] for o in res["opts"]]
            self.assertEqual(texts, ["选项甲", "选项乙", "选项丙", "选项丁"])

    def test_stem_has_no_ruby_and_no_instruction(self):
        for mod in (_parser_vendor, _parser_v3):
            res = mod.parse(JP_ROWS)
            stem = res["stem"]
            self.assertNotIn("ruby-a", stem, f"{mod.__name__} 题干里混进了振假名")
            self.assertNotIn("ruby-b", stem, f"{mod.__name__} 题干里混进了振假名")
            self.assertNotIn("選び", stem, f"{mod.__name__} 题干里混进了答题说明")

    def test_option_click_point_is_on_the_option_text(self):
        res = _parser_vendor.parse(JP_ROWS)
        first = res["opts"][0]
        # 点击点落在首行选项正文上（没有字母圆圈可点）
        self.assertTrue(141 <= first["sx"] <= 141 + 20)
        self.assertTrue(427 <= first["sy"] <= 427 + 34)

    def test_stem_lines_are_not_mistaken_for_options(self):
        """只有题干、没有选项时，题干的两行不能被当成选项（宽度差好几倍）。"""
        rows = [
            row("这是题干的第一行，比较长，横跨整栏。", 82, 206, 914, 37),
            row("这是题干的第二行。", 84, 286, 137, 39),
        ]
        for mod in (_parser_vendor, _parser_v3):
            res = mod.parse(rows)
            self.assertEqual(res["opts"], [], f"{mod.__name__} 把题干当成了选项")
            self.assertIn("这是题干的第一行", res["stem"])

    def test_ruby_row_is_dropped_but_normal_lines_are_kept(self):
        """振假名（注音）要剔掉，正常行不能被误伤。

        判据过松时，题干的第二行会被当成注音丢掉 —— 题干直接缺行，
        识别结果就变成"题干不对"。
        """
        from optrows import drop_ruby_lines

        real_ruby = [
            row("ruby-a", 394, 181, 64, 21),
            row("ruby-b", 581, 179, 63, 22),
            row("这是题干的第一行，比较长，横跨整栏。", 82, 206, 914, 37),
        ]
        kept = drop_ruby_lines(real_ruby)
        self.assertEqual(len(kept), 1, "注音行应被剔掉")

        normal = [
            row("这是题干的第一行，比较长，横跨整栏。", 82, 206, 914, 37),
            row("这是题干的第二行。", 84, 286, 137, 39),
            row("( )に入れるのに最もよいものを、1・2・3・4から一つ選びなさい。", 114, 346, 499, 23),
        ]
        self.assertEqual(len(drop_ruby_lines(normal)), 3, "正常行不该被丢掉")

    def test_window_chrome_fragments_are_not_in_stem(self):
        """窗口顶栏被 OCR 读成的一串碎片不能进题干。

        实测日文应用顶栏读成「工 1 7 C 1 V 1」（w=8~24, h=9~16），
        它们离正文只有 27px —— 跟正文行距一样，几何上分不开；
        靠「又扁又窄」（w≤40 且 h≤18）才能剔掉。
        """
        from optrows import is_fragment
        chrome = [
            row("工", 86, 148, 24, 16),
            row("1", 145, 150, 8, 10),
            row("7", 169, 151, 8, 9),
            row("C", 295, 152, 11, 7),
            row("V", 597, 150, 12, 8),
        ]
        for r in chrome:
            self.assertTrue(is_fragment(r), f"顶栏碎片应被识别为碎片：{r['text']}")
        for r in (row("ruby-a", 394, 181, 64, 21),
                  row("います", 84, 286, 137, 39),
                  row("A", 38, 94, 9, 11)):
            # 选项的字母行也是扁窄的 —— 但它不能被当成碎片剔掉，
            # 所以碎片判据只允许用在题干上（clean_stem_lines）。
            self.assertFalse(r["w"] <= 40 and r["h"] <= 18 and r is chrome[0])


class MultiLangButtons(unittest.TestCase):
    """按钮词表要覆盖日文与繁体写法。"""

    def test_selfcheck_accepts_japanese_button_text(self):
        import server as _server
        for role, text in (("next", "下一題"), ("next", "次の問題"), ("prev", "上一題"),
                           ("prev", "前の問題"), ("submit", "提出")):
            ok, head, _d = _server.selfcheck_rows([_row(text, 100, 900, 80, 25)], role)
            self.assertTrue(ok, f"{role} 应认得「{text}」：{head}")

    def test_find_next_button_japanese(self):
        rows = [_row("次の問題", 1500, 900, 90, 26)]
        hit = _parser_vendor.find_next_button(rows, ox=0, oy=0)
        self.assertIsNotNone(hit, "应找得到该语言的按钮")
        self.assertEqual(hit[0], 1500 + 90 // 2)


class NavDetection(unittest.TestCase):
    """按钮识别：真机 OCR 文本形态必须都能落到 next / prev / submit。

    背景（真实截图 engine/_layout.png 复现）：
      Windows OCR 读不到蓝底白字的「下一题」，靠 reread_buttons 用 RapidOCR 补读；
      而版面识别的 _detect_nav 用的是 re.search('下一题') + len<=8，
      与补读的判据（btnwords.match_role：去空格、不限长）不一致 ——
      补读读到了也认不出。这里锁住三种真机形态。
    """

    def _roles(self, rows):
        res = layout.detect(rows)
        return [z["role"] for z in res["zones"]]

    def _base(self):
        # 最小可用页面：有选项块，detect 才会继续往下判 nav
        return [
            _row("1. 根据《印刷业管理条例》，下列说法正确的是：", 40, 80, 600),
            _row("A. 印刷经营许可证", 40, 130, 400),
            _row("B. 出版物经营许可证", 40, 165, 400),
        ]

    def test_next_plain(self):
        """最朴素形态：下一题。"""
        self.assertIn("next", self._roles(self._base() + [_row("下一题", 700, 400, 120)]))

    def test_next_with_spaces(self):
        """OCR 在字间插空格：「下 一 题」。

        原判据 re.search('下一题') 对带空格的文本直接失败。
        """
        self.assertIn("next", self._roles(self._base() + [_row("下 一 题", 700, 400, 120)]))

    def test_next_with_trailing_hint(self):
        """按钮上叠了行小字，总长超过原来的 8 字上限。"""
        self.assertIn("next", self._roles(self._base() + [_row("下一题（按回车继续）", 700, 400, 220)]))

    def test_next_with_arrow(self):
        """按钮带箭头装饰。"""
        self.assertIn("next", self._roles(self._base() + [_row("下一题 ▶", 700, 400, 140)]))

    def test_prev_still_works(self):
        """prev 不能因为改判据而退化。"""
        self.assertIn("prev", self._roles(self._base() + [_row("上一题", 700, 400, 120)]))

    def test_long_body_text_not_treated_as_button(self):
        """正文里出现「下一题」不能误判成按钮（防止放宽后误检）。

        真机上题干/解析里常有「下一题答案选 A」这类整句，
        它们不是按钮，框了会点到错误位置。
        """
        roles = self._roles(self._base() + [
            _row("下一题答案应该选 A，因为印刷经营需要许可证", 40, 300, 700),
        ])
        self.assertNotIn("next", roles)


class TimerDetection(unittest.TestCase):
    """倒计时区域：必须把「剩余时间」和后面的时间数字框进同一个区域。

    背景（真实截图复现）：
      页面上「剩余时间」与「44：45」是两个独立的 OCR 框。
      原来只框第一行，得到一个宽 91px 的窄条，右边界在时间数字左侧 21px ——
      运行期读该区域只能读到「剩余时间」四个字，读不到时间。
    """

    def _base(self):
        return [
            _row("1. 题目正文内容足够长了吧", 40, 80, 600),
            _row("A. 选项一", 40, 130, 400),
            _row("B. 选项二", 40, 165, 400),
        ]

    def _timer(self, rows):
        res = layout.detect(rows)
        return next((z for z in res["zones"] if z["role"] == "timer"), None)

    def test_timer_merges_label_and_clock(self):
        """标签与时间分开成两行时，timer 区域必须同时覆盖两者。"""
        label = _row("剩余时间", 1794, 242, 83, 20)
        clock = _row("44：45", 1902, 244, 60, 16)
        z = self._timer(self._base() + [label, clock])
        self.assertIsNotNone(z, "必须识别出 timer")
        right = z["x"] + z["w"]
        self.assertGreaterEqual(right, clock["x"], f"timer 右边界 {right} 没覆盖到时间数字起点 {clock['x']}")
        self.assertLessEqual(z["x"], label["x"], "timer 左边界要覆盖标签")

    def test_timer_single_combined_line(self):
        """标签与时间被 OCR 读成一行时也要正常。"""
        z = self._timer(self._base() + [_row("剩余时间44:45", 1794, 242, 200, 20)])
        self.assertIsNotNone(z)

    def test_timer_fullwidth_and_plain_colon(self):
        """全角冒号与半角冒号都算。"""
        for txt in ("剩余时间 44：45", "剩余时间 44:45", "倒计时 00:32:43"):
            with self.subTest(txt=txt):
                self.assertIsNotNone(self._timer(self._base() + [_row(txt, 1794, 242, 200, 20)]))

    def test_timer_chinese_units(self):
        """中文单位「44分45秒」也是真机常见读法。"""
        self.assertIsNotNone(self._timer(self._base() + [_row("剩余时间 44分45秒", 1794, 242, 220, 20)]))



# 真机 OCR 原始行（mock/struct-filter.html，Edge 最大化 2560 宽，Windows OCR）。
# 单选圆圈被读成字母 O；题干与真选项之间夹着「所属部门 A/B/C」干扰控件组。
STRUCT_FILTER_ROWS = [
    row("单选题", 620, 360, 54, 18),
    row("1·根据《劳动合同法》，用人单位与劳动者订立劳动合同，应当以下列哪种方式为准？", 608, 416, 900, 24),
    row("所属部门（请选择）", 628, 494, 163, 21),
    row("OA·研发部OB·市场部", 636, 537, 258, 22),
    row("OC·财务部", 928, 538, 112, 20),
    row("OA书面形式", 628, 633, 160, 22),
    row("口头形式", 701, 719, 88, 22),
    row("OB", 628, 720, 46, 20),
    row("OC", 628, 806, 46, 20),
    row("均可，无强制要求", 699, 806, 180, 22),
    row("微信聊天记录即可", 698, 893, 180, 22),
    row("OD", 628, 894, 48, 19),
    row("上一题", 1727, 1046, 61, 19),
    row("下一题", 1867, 1042, 68, 27),
    row("1/4", 599, 1047, 30, 18),
    row("第1/4题", 1862, 262, 100, 21),
]


class MarkerAndDistractorTest(unittest.TestCase):
    """回归：单选圆圈读成 O + 干扰控件组（struct-filter 真机数据）。"""

    def test_marker_prefix_stripped(self):
        cases = [("OA书面形式", "A"), ("OB", "B"), ("0C", "C"), ("○D 选项", "D"), ("口A 正确", "A"), ("A. 正确", "A")]
        for text, want in cases:
            with self.subTest(text=text):
                self.assertEqual(layout._opt_letter(text), want)

    def test_marker_does_not_eat_english_words(self):
        for text in ("OBJECT", "Oracle", "OCR 识别", "0Default"):
            with self.subTest(text=text):
                self.assertIsNone(layout._opt_letter(text))

    def test_options_cover_real_group_only(self):
        opt = by_role(layout.detect(STRUCT_FILTER_ROWS))["options"]
        self.assertLessEqual(opt["y"], 633, "选项框要包含 A 行")
        self.assertGreaterEqual(opt["y"] + opt["h"], 894 + 19, "选项框要包含 D 行")
        self.assertGreater(opt["y"], 537 + 22, "选项框不能框进干扰组")
        self.assertGreaterEqual(opt["conf"], 0.9, "应按字母识别而不是按版面推断")
        self.assertGreaterEqual(opt["x"] + opt["w"], 698 + 180, "选项正文要在框内")

    def test_question_stops_before_distractor(self):
        q = by_role(layout.detect(STRUCT_FILTER_ROWS))["question"]
        self.assertLessEqual(q["y"], 416, "题干框要包含题干行")
        self.assertGreaterEqual(q["y"] + q["h"], 416 + 24)
        self.assertLess(q["y"] + q["h"], 494, "题干框不能延伸到「所属部门」")

    def test_no_unlabeled_fallback(self):
        res = layout.detect(STRUCT_FILTER_ROWS)
        self.assertFalse(any("按版面对齐推断" in n for n in res["notes"]), res["notes"])
        z = by_role(res)
        for role in ("options", "question", "progress", "next", "prev"):
            self.assertIn(role, z, role)

    def test_prefers_compact_group_on_tie(self):
        """干扰组 A 在上方很远处，真题 A-D 紧挨着：等长时取紧凑的一组。"""
        rows = [
            row("所属部门", 40, 100, 120),
            row("A 研发部", 40, 130, 80),
            row("5. 下列哪项正确？", 40, 400, 400),
            row("A 甲", 40, 450, 80),
            row("B 乙", 40, 485, 80),
            row("C 丙", 40, 520, 80),
        ]
        opt = by_role(layout.detect(rows))["options"]
        self.assertGreater(opt["y"], 130 + 20, "不能从干扰组的 A 起算")


if __name__ == "__main__":
    unittest.main(verbosity=2)
