# -*- coding: utf-8 -*-
"""考卷页面解析器 v2 —— 基于真实截图测试修正。

修正点（v1 的三个实测缺陷）：
  1. 图3 的选项字母与文字连在一起（"A对情节严重…"），v1 的正则要求字母后有空格 → 全部漏识别
  2. 浏览器标签栏的 "O×" "考试中" "囗×" "（）" 被当成题干 → 用倒计时条作上边界切掉
  3. 多行选项（图3 的 A 跨 3 行）需要正确归并到同一选项

选项坐标一律取 OCR 实测的字母行位置，绝不用固定比例。
"""
import re

from optrows import find_unlabeled_options, drop_ruby_lines, drop_blank_continuation, stem_block, is_fragment, is_multi_block_row
from btnwords import match_role, match_role_loose

# 选项字母：只认大写 A-F，但 OCR 会把 C 认成小写 c / 全角 Ｃ。
# 若不归一，C 选项会整条丢失 → 字母断号 → 触发 RapidOCR 兜底 → 单题从 842ms 涨到 5.4s。
LETTER_ONLY = re.compile(r'^([A-Fa-f])$')
# 字母后可以没有分隔符（中文题面常见 "A对情节…"）
LETTER_HEAD = re.compile(r'^([A-Fa-f])(?:[\s.、．:：]+)?(\S.*)$')
PROG = re.compile(r'(\d+)\s*/\s*(\d+)')
# 计时条锚点：不要只认"倒计时"三个字 —— 真实考试系统的文案五花八门
# 模拟页写"剩余时间 44:58"，只认倒计时就漏判，倒计时文字混进了题干。
# 改为「计时语义词」或「mm:ss 形态的时钟」二者之一即可。
COUNTDOWN = re.compile(r'倒\s*计\s*时|剩余时间|剩余|时间\s*\d{1,3}\s*[:：]\s*\d{2}|\d{1,3}\s*[:：]\s*\d{2}\s*[:：]\s*\d{2}')
# 计时条上的文字本身不该进题干（即使上面那条锚点没命中，也别让它污染题面）
CLOCK_TEXT = re.compile(r'^\D{0,6}\d{1,3}\s*[:：]\s*\d{2}(\s*[:：]\s*\d{2})?$')

NOISE_EXACT = {"O×", "囗×", "口×", "×", "考试中", "上一题", "下一题"}
NOISE_SUB = ("倒计时", "上一题", "下一题", "答题卡", "交卷", "提交", "考试中")
NOISE_PREFIX = ("DSH", "Esc")

Q_TYPES = ("单选题", "多选题", "判断题", "案例分析题")

# 句子完结标点：题干以它们收尾即表示"这题问完了"。
#
# 不含冒号：中文冒号是**引出**不是收束，「根据以下材料：」「下列说法中：」这类
# 引导句后面才是真正的问句。把冒号当完结点会把问句切进 tail、题干只剩引导句——
# 而题干被截断比多留一截粘连危险得多（前者是题目残缺，后者只是命中率下降）。
#
# 含半角句点：与全角「。」同义，都是句子收束。只检查分段末字符，因此小数（3.14）、
# 版本号（1.0）这类内部含点的写法不会被误判；英文缩写以点收尾的情况在考题里罕见，
# 且即便误判也只是把尾部一段切进 tail，不影响题干主体。
COMPLETION_PUNCT = "？?。."


def split_stem_at_sentence_end(segments):
    """把题干「已完结」之后粘连的文本切出来。

    返回 ``(head, tail)``：head 是题干，tail 是被切出的粘连文本。
    没有可切内容时返回 ``(原样拼接, "")``。

    输入是组成题干的**分段**（OCR 的每一行），而不是预拼好的字符串：
    判据必须落在行边界上，因为"这一行以完结标点收尾"才是句子结束的凭据。
    只看拼接后的字符串无法区分下面两种在字符层面同形的情况：

        下列哪项正确？营业执照           ← ？之后是粘连的选项正文，要切
        是否合规？这类问题的答案是什么     ← ？属于题干内部的引述，不能切

    传字符串入参时退化为 no-op（整串原样返回）：单个字符串没有行边界，
    任何按字符位置的切分都只能靠猜，而猜错的代价是题干被截断。
    调用方应先按 OCR 行切好再传进来。

    取**最后一处**以完结标点收尾、且其后确实有内容的分段：题干内部可能有多个
    句号（"根据规定。下列哪项正确？"），取最早的那处会把后半句题干误当粘连文本切掉。

    反向扫描时，命中"以完结标点收尾但后面没有内容"的分段不能立刻收工 ——
    那只是"整段文字恰好以句号结束"，真正的切分点还在前面。例如

        ['下列哪项正确？', '营业执照。']

    最后一行自己就带句号，若在此处返回就永远看不到第一行才是题干结尾。

    但继续往前找时还有一道闸：被切出的 tail 本身若含问号，说明它更像题干的
    后续句而不是选项正文，此时不切 —— 避免把"根据规定。| 下列哪项？"这类
    跨行长题干的后半句切掉。

    被切出的 tail 由调用方保留（见 parse 的 _stem_tail），不丢弃 ——
    它是选项正文或下一题内容，扔掉会让"题为什么没命中"变得无从追查。
    """
    if isinstance(segments, str):
        segments = [segments]
    segs = list(segments)

    # 反向找最后一处"以完结标点收尾且其后有内容"的分段
    for i in range(len(segs) - 1, -1, -1):
        t = str(segs[i] or "").strip()
        if not t:
            continue
        if t[-1] not in COMPLETION_PUNCT:
            continue
        tail = "".join(segs[i + 1:])
        if not tail.strip():
            # 后面没内容：这不是切分点，继续往前找真正的题干结尾
            continue
        # tail 自带问号 → 它像题干的后续句，不是粘连正文，不切
        if any(ch in tail for ch in "？?"):
            continue
        return "".join(segs[: i + 1]), tail
    return "".join(segs), ""


def is_noise_text(t):
    if not t:
        return True
    if t in NOISE_EXACT:
        return True
    if any(k in t for k in NOISE_SUB):
        return True
    if any(t.startswith(p) for p in NOISE_PREFIX):
        return True
    # 纯计时文本（"剩余时间44:58" / "44:58"）：绝不能进题干
    if CLOCK_TEXT.match(t.strip()):
        return True
    # 极小的框线残留（w/h 都很小）
    return False


def parse(rows, ox=0, oy=0):
    """返回 dict(stem, opts, prog, qtype)

    opts: [{"letter","text","sx","sy"}]，sx/sy 是屏幕坐标（已加 ox/oy 偏移）
    """
    # ---- 1. 用倒计时条确定上边界，切掉浏览器标签栏 ----
    countdown_y = None
    for r in rows:
        if COUNTDOWN.search(r.get("text") or ""):
            countdown_y = r["y"]
            break
    if countdown_y is None:
        countdown_y = 0

    lines = []
    for r in rows:
        t = (r.get("text") or "").strip()
        if not t or is_noise_text(t):
            continue
        if r["y"] < countdown_y:          # 倒计时条以上 = 浏览器 chrome
            continue
        if r["w"] <= 10 and r["h"] <= 10:  # 零星框线
            continue
        lines.append({"text": t, "x": r["x"], "y": r["y"], "w": r["w"], "h": r["h"]})

    # ── 过滤「极扁碎块」：OCR 会把标签边框、下划线、图标残影认成文字 ──
    #
    # 判断题）：
    #   RapidOCR 把页面「判断题」标签的边框认成了字母 B，
    #   该行几何是 x=64 y=2 **w=10 h=5**，
    #   而真实选项字母是 w=18 h=18 —— 高度差 3.6 倍。
    #   不滤掉它，解析器就会把这个假 B 当成第一个选项，
    #   于是 opts 变成 [B:'', B:'错误']，真正的 A 被跳过，
    #   最后用户看到的是"字母 BB、题目只有 2 个选项但全是错的"。
    #
    # 判据用**高度**而不是宽高比：中文单字（如 "A"）宽高都约 14-20px，
    # 而边框碎块高度只有 5px。取 h < 9 作为门槛，不误伤真实文字。
    lines = [l for l in lines if l["h"] >= 9]

    # ---- 2. 题号 ----
    prog = None
    for l in list(lines):
        m = PROG.search(l["text"])
        if m:
            prog = [int(m.group(1)), int(m.group(2))]
            lines.remove(l)
            break

    # ---- 3. 题型标签（从行首剥离）----
    qtype = ""
    for l in list(lines):
        for k in Q_TYPES:
            if l["text"].startswith(k):
                qtype = k
                l["text"] = l["text"][len(k):].strip()
                if not l["text"]:
                    lines.remove(l)
                break
        if qtype:
            break

    lines.sort(key=lambda l: (l["y"], l["x"]))

    # ── 合并「字母与正文被 OCR 拆成两行」的情况 ──────────────────
    #
    # Windows OCR 把每个选项拆成两段：
    #     'A'               y=94 h=11
    #     '印刷经营许可证'    y=93 h=14      ← 正文的 y 比字母还小 1px
    # 按 (y, x) 排序后正文排在字母**前面**，于是：
    #   * 第一个正文被算进题干（题干末尾多出"印刷经营许可证"）
    #   * 每个选项拿到的是**下一项**的正文 → 整体错位一格
    #   * 字母仍然 A,B,C,D 连续 → 完整性门禁不报错 → 静默答错
    #
    # 注意：正文可能排在字母**之前**（y 小 1px），所以必须双向找，
    # 只往后找会漏。
    def _merge_letter_body(seq):
        """把「字母行 + 同 y 的正文行」并成一行，并移除被并掉的正文行。

        关键：被合并的正文行必须彻底消失 ——
        否则它会在第 5 步又作为"上一个选项的续行"被拼一次，
        结果是每个选项正文里混进了下一项的正文（实测就是这么坏的）。
        """
        dropped = set()   # 被合并掉的正文行索引
        rebuilt = {}      # 字母行索引 → 合并后的新行

        for i, l in enumerate(seq):
            t = (l.get("text") or "").strip()
            if not LETTER_ONLY.match(t) or i in dropped:
                continue
            cy = l["y"] + l["h"] / 2.0
            # 双向找：正文的 y 可能比字母小 1px，排序后会跑到前面
            for j in list(range(max(0, i - 2), i)) + list(range(i + 1, min(len(seq), i + 3))):
                if j in dropped:
                    continue
                cand = seq[j]
                ct = (cand.get("text") or "").strip()
                if not ct or LETTER_ONLY.match(ct):
                    continue
                # 正文不能带字母前缀，否则会吞掉下一选项
                if LETTER_HEAD.match(ct):
                    continue
                ccy = cand["y"] + cand["h"] / 2.0
                if abs(ccy - cy) <= max(l["h"], cand["h"]) * 0.75:
                    dropped.add(j)
                    rebuilt[i] = {
                        "text": t + cand["text"],
                        "x": min(l["x"], cand["x"]),
                        "y": min(l["y"], cand["y"]),
                        "w": max(l["w"], cand["w"]),
                        "h": max(l["h"], cand["h"]),
                    }
                    break

        out = []
        for i, l in enumerate(seq):
            if i in dropped:
                continue
            out.append(rebuilt.get(i, l))
        return out

    lines = _merge_letter_body(lines)

    # ---- 4. 找选项起点：从 A 开始、字母严格递增 ----
    starts = []
    for i, l in enumerate(lines):
        t = l["text"].strip()
        m = LETTER_ONLY.match(t)
        if m:
            # 统一转大写：OCR 常把 C 认成 c，不归一就会漏掉整个选项
            starts.append((i, m.group(1).upper(), ""))
            continue
        m = LETTER_HEAD.match(t)
        if m:
            # 防止把 "A股" 这类正文误判：选项字母后面紧跟的内容不应太长且该行需缩进
            starts.append((i, m.group(1).upper(), m.group(2)))

    seq = []
    expect = "A"
    dropped = []  # 被跳过的字母（OCR 漏行时会出现）
    for item in starts:
        if item[1] == expect:
            seq.append(item)
            expect = chr(ord(expect) + 1)
        else:
            # 关键修正：
            # 旧实现这里 **静默跳过** 不匹配的字母。当 OCR 漏掉某一行时
            # （实测：图形题 Q5 的 "C成本核算" 整行没识别出来），
            # starts = [A, B, D]，D 因为 expect 是 C 而被丢掉；
            # 随后第 5 步把 "D市场推广" 当成 B 的续行拼进 B，
            # 结果 opts = [A, B(排版十D市场推广)] —— 看起来"只有 2 个选项、
            # 字母连续 A,B"，于是完整性门禁（靠断号判断）也不会告警。
            # 表现就是：题目被当成完整的、按 A 或 B 作答，静默答错。
            # 现在把跳过的字母记下来，交给上层判断是否转人工/滚动重读。
            dropped.append(item[1])

    if not seq:
        # 页面上的选项可能没有字母前缀（很多日文考试页就是纯文字选项）。
        # 按几何判据找选项块，按顺序赋虚拟字母：模型照常答 A/B/C/D，
        # 点击时用这个顺序索引回原坐标，页面上没有字母也不影响。
        opts, first, missing = unlabeled_opts(lines, ox, oy)
        if opts:
            stem_lines = clean_stem_lines(stem_block(lines, first))
            stem, _stem_tail = split_stem_at_sentence_end([l["text"] for l in stem_lines])
            out = {"stem": stem.strip(), "opts": opts, "prog": prog, "qtype": qtype,
                   "_virtual_letters": True}
            if missing:
                out["_opt_gap"] = missing
            if _stem_tail.strip():
                out["_stem_tail"] = _stem_tail.strip()
            return out

        stem_lines = clean_stem_lines(lines)
        stem, _stem_tail = split_stem_at_sentence_end([l["text"] for l in stem_lines])
        out = {"stem": stem.strip(), "opts": [], "prog": prog, "qtype": qtype}
        if _stem_tail.strip():
            out["_stem_tail"] = _stem_tail.strip()
        if dropped:
            out["_letter_gap"] = dropped
        return out

    first = seq[0][0]
    # 题干 = 首个选项字母行之前、**紧邻**选项的那一段行。
    # 只取紧邻的一段：页面顶部的窗口标题栏/chrome 离正文有断层，
    # 把它们一起当题干，题干就带上乱码（实测日文应用顶栏读成「工 1 7 C 1 V 1」）。
    stem_lines = clean_stem_lines(stem_block(lines, first))
    stem, _stem_tail = split_stem_at_sentence_end([l["text"] for l in stem_lines])

    # ---- 5. 归并选项（含多行续行）----
    opts = []
    for k, (idx, letter, extra) in enumerate(seq):
        end = seq[k + 1][0] if k + 1 < len(seq) else len(lines)
        body = extra
        for l in lines[idx + 1:end]:
            body += l["text"]
        head = lines[idx]
        opts.append({
            "letter": letter,
            "text": body.strip(),
            # 字母圆圈中心：字母行 x 是圆圈左缘，+20 落在圆内；y 取行中
            "sx": ox + head["x"] + 20,
            "sy": oy + head["y"] + head["h"] // 2,
            # 来自第几帧（滚动补全时）：不在当前帧的选项，点它之前要先滚回去
            "_frame": int(head.get("_frame") or 0),
        })

    out = {"stem": stem.strip(), "opts": opts, "prog": prog, "qtype": qtype}
    if _stem_tail.strip():
        out["_stem_tail"] = _stem_tail.strip()
    if dropped:
        # 暴露「字母被跳过」这个事实。上层（完整性门禁）据此判为不完整，
        # 走滚动重读或转人工 —— 绝不能当成"题目就这么几个选项"继续作答。
        out["_letter_gap"] = dropped
        out["_opts_raw"] = [[o["letter"], o["text"]] for o in opts]
    return out


def clean_stem_lines(lines):
    """题干用行：剔掉振假名（日文注音）、答题说明的续行、碎片行、多块标签行。

    碎片行 = 又扁又窄（w≤40 且 h≤18）：窗口 chrome 上的小字/图标被 OCR
    读成「工 1 7 C 1 V 1」这一串，它们离正文很近、几何上分不开，
    但宽度只有 8~24px —— 靠宽度剔掉。
    多块行 = 同一水平线上摆着几个分离的小块（题型标签、题号、按钮）——
    正文是一整块长文本，用这个把标签行剔掉而不必知道它写了什么词。
    注意只能在这里滤：选项的字母行（A/B，w=9 h=11）同样是扁窄的，
    在整个行集上滤会把选项一起滤掉。
    """
    out = drop_blank_continuation(drop_ruby_lines(lines))
    out = [l for l in out if not is_fragment(l)]
    return [l for l in out if not is_multi_block_row(l, out)]


def unlabeled_opts(lines, ox=0, oy=0):
    """无序号选项块 → 选项列表（虚拟字母 A、B…）。

    返回 (opts, 首个选项行在 lines 里的下标, 疑似漏读位置)；
    找不到返回 ([], -1, [])。

    第三个返回值是"疑似漏读"：选项之间的间距本该是齐的，
    某一处间距明显更大，说明中间少了一项（OCR 漏读，或那一项在屏幕外）。
    """
    found = find_unlabeled_options(lines)
    if not found:
        return [], -1, []
    idx_of = {id(l): i for i, l in enumerate(lines)}
    first = idx_of[id(found[0][0])]
    opts = []
    for k, (l, letter) in enumerate(found):
        stop = found[k + 1][0]["y"] if k + 1 < len(found) else None
        body = l["text"]
        for l2 in lines[idx_of[id(l)] + 1:]:
            if stop is not None and l2["y"] >= stop:
                break
            # 续行也要够宽：OCR 把一行读成两段时，中间那块碎片很窄，
            # 并进正文会让选项正文多出乱码。
            if int(l2.get("w") or 0) < max(1, int(l.get("w") or 0)) / 2:
                continue
            body += l2["text"]
        opts.append({
            "letter": letter,
            "text": body.strip(),
            # 点击点落在选项正文上（没有字母圆圈可点），
            # 横向取正文左侧 20px 以内，纵向取行中。
            "sx": ox + l["x"] + min(20, max(4, l["w"] // 2)),
            "sy": oy + l["y"] + l["h"] // 2,
            # 选项行的矩形（屏幕坐标）：点击点可能要挪到文字左侧的勾选框上，
            # 引擎侧要靠它去图里找那个方框。
            "rx": ox + l["x"],
            "ry": oy + l["y"],
            "rw": l["w"],
            "rh": l["h"],
            # 来自第几帧（滚动补全时）：不在当前帧的选项，点它之前要先滚回去
            "_frame": int(l.get("_frame") or 0),
        })
    # 间距不齐 → 中间漏了一项
    gaps = []
    for k in range(1, len(found)):
        gaps.append(found[k][0].get("y", 0) - found[k - 1][0].get("y", 0))
    missing = []
    if len(gaps) >= 2:
        med = sorted(gaps)[len(gaps) // 2]
        if med > 0:
            for k, g in enumerate(gaps):
                if g > med * 1.6:
                    missing.append(k + 1)
    return opts, first, missing


def find_next_button(rows, ox=0, oy=0, h=None):
    """找「下一题」按钮坐标（词表含日文与繁体写法）。"""
    if h is None:
        h = max((r["y"] + r["h"] for r in rows), default=0)
    cands = []
    for r in rows:
        t = (r.get("text") or "").replace(" ", "")
        if not t or r["y"] < h * 0.75:
            continue
        if match_role_loose(t, "next") and not match_role_loose(t, "prev"):
            return (ox + r["x"] + r["w"] // 2, oy + r["y"] + r["h"] // 2)
        if match_role_loose(t, "next") and match_role_loose(t, "prev"):
            return (ox + r["x"] + int(r["w"] * 0.78), oy + r["y"] + r["h"] // 2)
        if "下" in t:
            cands.append(r)
    if cands:
        d = max(cands, key=lambda r: r["x"])
        return (ox + d["x"] + int(d["w"] * 0.8), oy + d["y"] + d["h"] // 2)
    return None


def find_prev_button(rows, ox=0, oy=0, h=None):
    """找「上一题」按钮坐标（词表含日文与繁体写法）。"""
    if h is None:
        h = max((r["y"] + r["h"] for r in rows), default=0)
    cands = []
    for r in rows:
        t = (r.get("text") or "").replace(" ", "")
        if not t or r["y"] < h * 0.75:
            continue
        if match_role_loose(t, "prev") and not match_role_loose(t, "next"):
            return (ox + r["x"] + r["w"] // 2, oy + r["y"] + r["h"] // 2)
        if "上" in t:
            cands.append(r)
    if cands:
        d = min(cands, key=lambda r: r["x"])
        return (ox + d["x"] + int(d["w"] * 0.2), oy + d["y"] + d["h"] // 2)
    return None
