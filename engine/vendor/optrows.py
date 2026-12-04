# -*- coding: utf-8 -*-
"""没有字母前缀的选项行识别 + 行级清理（振假名、答题说明续行）。

为什么需要：
  不少页面的选项前没有 A/B/C/D，只有一行文字（尤其日文考试页）。
  靠字母认选项的路完全走不通 —— 自动识别找不到选项区，
  运行期也解析不出选项，题目被判为"不完整"直接转人工。

几何判据（三条同时成立才算一组选项）：
  ① 左边界对齐：同组各行 x 相差在 ALIGN_TOL 内
  ② 垂直等距：相邻行间距彼此接近（不是随机散落的行）
  ③ 数量 ≥2：单行不成组
再加一条长度上限：选项正文通常不长，而题干与答题说明往往很长，
这一刀能把它们挡在外面。
"""

import re

ALIGN_TOL = 12       # 左边界对齐容差（px）
SPREAD_TOL = 0.35    # 间距不均匀度上限（相对最大间距）
MAX_LEN = 40         # 选项行的最大字符数
WIDTH_RATIO = 2.5    # 组内最长行 / 最短行 的上限（超出说明这不是一组并列的选项）

# 形如题干的行不能当选项：「9. 下列哪一项…」「（3）以上都对」或以问号收尾。
# 不排掉的话，题干本身会被当成一组选项，题干就空了。
QUESTION_HEAD_RE = re.compile(
    r"^\s*(\d{1,3}\s*[\.．、\)）]|[（(]\s*\d{1,3}\s*[)）]|第\s*\d{1,3}\s*[题問])"
)
# 选项编号枚举（1,2,3 / 1.2.3）—— 答题说明句的特征
OPTION_ENUM_RE = re.compile(r"\d\s*[,、.・･]\s*\d\s*[,、.・･]\s*\d")


def is_fragment(line):
    """又扁又窄的碎片行（图标、窗口 chrome 上的小字、误识别的符号）。

    为什么需要：日文应用顶栏被 OCR 读成「工 1 7 C 1 V 1」这一串碎片
    （w=8~24, h=9~16），它们离正文只有 27px —— 和正文的行距一样，
    **靠几何分不开**。但正文行是长句（w=137 以上），
    用「窄且扁」就能把碎片剔掉，而真正的短行（w>=40）不受影响。
    """
    w = line.get("w", 0) or 0
    h = line.get("h", 0) or 0
    return w <= 40 and h <= 18


def stem_block(lines, first_index):
    """题干块 = 首个选项之前、**紧邻**选项的那一段连续行。

    为什么不能取"选项之前的全部行"：
      页面顶部常有窗口标题栏 / 浏览器 chrome，OCR 会把它们读成乱码
      （实测日文应用顶栏读成「工 1 7 C 1 V 1」）。它们离正文有一段空隙，
      把它们一起当题干，题干就带上了乱码 —— 识别结果"看起来不对"。
    紧邻判据：自下往上收集，遇到明显的行间距断层就停。
    """
    if first_index <= 0:
        return []
    seg = []
    for i in range(first_index - 1, -1, -1):
        l = lines[i]
        if seg:
            prev = seg[-1]
            gap = prev.get("y", 0) - l.get("y", 0)
            if gap > max(prev.get("h", 0) or 0, l.get("h", 0) or 0) * 2.5:
                break
        seg.append(l)
    seg.reverse()
    return seg


def looks_like_question(text):
    """这行像题干（而不是选项）吗？"""
    t = str(text or "").strip()
    if not t:
        return False
    if QUESTION_HEAD_RE.match(t):
        return True
    return t.endswith(("？", "?"))


def _text(line):
    return str((line or {}).get("text") or "").strip()


def _group_by_x(lines, tol=ALIGN_TOL):
    """按左边界把行分组（x 相差在 tol 内的算同一列）。"""
    groups = []
    for l in sorted(lines, key=lambda r: (r.get("x", 0), r.get("y", 0))):
        for g in groups:
            if abs(l.get("x", 0) - g["x"]) <= tol:
                g["rows"].append(l)
                break
        else:
            groups.append({"x": l.get("x", 0), "rows": [l]})
    return groups


def _longest_even_run(rows):
    """在按 y 排好的一组行里，找最长的「等距连续段」。"""
    best = []
    for i in range(len(rows)):
        run = [rows[i]]
        for j in range(i + 1, len(rows)):
            gap = rows[j].get("y", 0) - run[-1].get("y", 0)
            if gap <= 0:
                break
            if len(run) > 1:
                prev = run[-1].get("y", 0) - run[-2].get("y", 0)
                if abs(gap - prev) > max(prev, gap) * SPREAD_TOL:
                    break
            run.append(rows[j])
        if len(run) > len(best):
            best = run
    return best


def _median(values):
    v = sorted(values)
    if not v:
        return 0
    n = len(v)
    return v[n // 2] if n % 2 else (v[n // 2 - 1] + v[n // 2]) / 2.0


def find_unlabeled_options(lines, max_len=MAX_LEN, min_count=2):
    """找出「无序号选项块」，返回 [(行, 虚拟字母)]；找不到返回 []。

    虚拟字母按阅读顺序分配 A、B、C…：模型照常答字母，
    点击时用这个顺序索引回原坐标，页面上没有字母也不影响。

    三条结构约束（都是页面的通用结构，不是某个应用的特例）：
      ① 选项在「答题说明行」之下 —— 说明行形如"（ ）…1・2・3・4…"，
         它下面才是选项。这一条把题干的换行挡在外面。
      ② 按钮行不算选项 —— 「下一题」「下一題」这类是按钮。
      ③ 同组各行宽度相近（用中位数判断）—— 少数 OCR 碎片行（w 很小）
         不该把整组否掉，但碎片本身不参与。
    """
    from btnwords import match_role

    cands = []
    for l in (lines or []):
        t = _text(l)
        if not t or len(t) > max_len:
            continue
        if looks_like_question(t):
            continue
        if OPTION_ENUM_RE.search(t):        # 答题说明行
            continue
        if match_role(t, "next") or match_role(t, "prev") or match_role(t, "submit"):
            continue                      # 按钮行
        cands.append(l)
    if not cands:
        return []

    # 答题说明行的高度：它下面的行才是选项
    instr_y = None
    for l in lines or []:
        if OPTION_ENUM_RE.search(_text(l)):
            y = l.get("y", 0)
            instr_y = y if instr_y is None else max(instr_y, y)
    if instr_y is not None:
        below = [l for l in cands if l.get("y", 0) > instr_y]
        if len(below) >= min_count:
            cands = below

    best = []
    for g in _group_by_x(cands):
        rows_g = sorted(g["rows"], key=lambda r: r.get("y", 0))
        # 先按宽度剔掉离群行（OCR 把一行读成两段时，中间那块碎片很窄）。
        # 碎片插在中间会把等距段打断，真选项反而被丢掉。
        widths = [max(1, int(l.get("w") or 0)) for l in rows_g]
        med = _median(widths)
        if med > 0:
            rows_g = [l for l, w in zip(rows_g, widths)
                      if med / WIDTH_RATIO <= w <= med * WIDTH_RATIO]
        run = _longest_even_run(rows_g)
        if len(run) <= len(best):
            continue
        best = run
    if len(best) < min_count:
        return []
    return [(l, chr(ord("A") + i)) for i, l in enumerate(best)]


def is_multi_block_row(line, lines):
    """这一行是不是「多个分离的小块」组成的标签行。

    页面上的题型标签、题号、按钮都是这样：同一水平线上摆着几个互不相连的
    小块（例：题号 / 题型标签 / 难度标签 / 来源标签）。
    正文（题干、选项）是一整块长文本 —— 一行只有一块。
    用这个能把标签行从题干里剔掉，而不必知道它写了什么词。
    """
    cy = (line.get("y", 0) or 0) + (line.get("h", 0) or 0) / 2.0
    lh = max(1, line.get("h", 0) or 0)
    blocks = 0
    for other in lines:
        if other is line:
            continue
        ocy = (other.get("y", 0) or 0) + (other.get("h", 0) or 0) / 2.0
        if abs(ocy - cy) > lh * 0.6:
            continue
        blocks += 1
    return blocks >= 2


def _is_ruby(line, lines):
    """是不是振假名（注音）行。

    判据必须够严，否则会吃掉正常的行 —— 题干的第二行就曾被
    当成注音丢掉，题干直接缺行。三条同时成立才算注音：
      ① 紧贴在长行正上方（间距 ≤10px；段落行距是 20~40px）
      ② 缩进在长行起始处之后（注音压在某个汉字上方，不会与段落首行左对齐）
      ③ 明显比长行窄（不超过一半）
    """
    t = _text(line)
    if not t or len(t) > 12:
        return False
    lx = line.get("x", 0)
    lw = line.get("w", 0) or 0
    lbottom = line.get("y", 0) + (line.get("h", 0) or 0)
    for other in lines:
        if other is line:
            continue
        ot = _text(other)
        if len(ot) <= len(t):
            continue
        gap = other.get("y", 0) - lbottom
        if not (0 <= gap <= 10):
            continue
        ox = other.get("x", 0)
        ow = other.get("w", 0) or 0
        if lx <= ox + 8:
            continue
        if lw * 2 > ow:
            continue
        return True
    return False


def drop_ruby_lines(lines):
    """剔掉振假名行。

    日文页面把假名注音排在汉字正上方，OCR 会把它读成独立的一行。
    直接进题干就是用户看到的"题干里混入了不属于题干的内容"。
    """
    return [l for l in (lines or []) if not _is_ruby(l, lines or [])]


def drop_blank_continuation(lines):
    """剔掉答题说明那几行（不属于题干）。

    两种形态都算：
      ① 以括号开头的行 —— 填空题的空「（　）」被排版拆到两行，
         上一行留半个括号，下一行从括号开始接上。
      ② 列了选项编号的行 —— "…1・2・3・4から一つ選びなさい。"这种
         说明句会跟着题干一起进识别区，它不是题目本身。
    """
    out = []
    for l in (lines or []):
        t = _text(l)
        if t[:1] in ("（", "(", "）", ")", "［", "[", "］", "]"):
            continue
        if OPTION_ENUM_RE.search(t):
            continue
        out.append(l)
    return out
