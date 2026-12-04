# -*- coding: utf-8 -*-
"""翻页/交卷按钮的多语言词表与匹配。

为什么要多语言：
  词表原先只有中文（下一题 / 上一题 / 交卷 / 提交）。目标页面是日文或
  繁体中文时，按钮文字对不上 —— 按钮区识别不出来（彩底按钮尤其明显，
  Windows OCR 常把整块漏读），运行期也就没法翻页。

  实测日文页的按钮文字被 OCR 读成「上一题」「下一题」（多语种模型把
  「題」归一成了「题」），但也可能输出「上一題」「下一題」原字，
  或者日文等语言自己的写法。所以两边都得收。
"""

NEXT_WORDS = ("下一题", "下一題", "下一页", "下一頁", "下一問",
               "次の問題", "次へ", "次問")
PREV_WORDS = ("上一题", "上一題", "上一页", "上一頁", "上一問",
               "前の問題", "前へ", "前問")
# 交卷类不加「終了」：日文里它更常见于「结束/退出」，误点会直接退出考试
SUBMIT_WORDS = ("交卷", "交卷", "提交", "提出", "答案送信")

ROLE_WORDS = {
    "next": NEXT_WORDS,
    "prev": PREV_WORDS,
    "submit": SUBMIT_WORDS,
}

# 宽松匹配：只看前两个字。
# 为什么需要：按钮区很小，OCR 常把最后一个字认错 ——
# 实测「上一题」被读成「上一必」，整词匹配直接判失败，
# 而按钮其实就在那儿、点得动。按钮词的关键信息在前两个字（下一/上一/提交）。
LOOSE_PATTERNS = {
    "next": ("下一", "次の", "次へ", "次问", "次問"),
    "prev": ("上一", "前の", "前へ", "前问", "前問"),
    "submit": ("交卷", "交巻", "提交", "提出", "送信"),
}


def match_role(text, role):
    """文本里是否含该角色的按钮词；命中返回词，没命中返回 None。"""
    t = str(text or "").replace(" ", "")
    for w in ROLE_WORDS.get(role, ()):
        if w in t:
            return w
    return None


def match_role_loose(text, role):
    """宽松匹配：整词没命中时，退到前两个字。

    返回命中的词（整词优先），都没命中返回 None。
    """
    hit = match_role(text, role)
    if hit:
        return hit
    t = str(text or "").replace(" ", "")
    for w in LOOSE_PATTERNS.get(role, ()):
        if w in t:
            return w
    return None


def role_of(text):
    """这段文字像哪个角色的按钮；都不像返回 None。"""
    for role in ("next", "prev", "submit"):
        if match_role(text, role):
            return role
    return None
