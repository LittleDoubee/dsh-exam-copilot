"""自动版面识别：对整窗 OCR 行做规则分析，推断各语义区域（zone）。

输入：OCR 行列表，每行 {text, x, y, w, h}（屏幕坐标或图内坐标均可，输出与输入同坐标系）。
输出：{"zones": [{role, x, y, w, h, conf, source:"auto"}], "score": 0..1, "notes": [...]}

角色与 lib/core/zones.js 的 ZONE_ROLES 一致：question / options / progress / timer / nav。
这里只做「定位」，不做题目解析；解析仍走 parser_v2/v3，保证下游不变。

识别规则（有意保持简单、可解释，便于在失败时让用户圈选修正）：
  * options  ：行首是 A-H 选项字母（A. / A、 / (A) / A：），按 y 递增且字母连续
  * progress ：「第 N 题」「N/M」「N / M 题」
  * timer    ：「剩余时间」「倒计时」或 hh:mm(:ss)
  * nav      ：上一题 / 下一题 / 提交 / 交卷 / 标记
  * question ：选项块上方、progress 下方的文字行
"""

import re

from optrows import find_unlabeled_options, drop_ruby_lines, drop_blank_continuation, is_fragment
try:
    from btnwords import match_role as _btn_match_role
except Exception:  # vendor 路径不在时退化为 None，走下面的内置兜底
    _btn_match_role = None

# 选项字母与正文之间的分隔符：句点（半角/全角）、顿号、冒号、间隔号族，以及空白。
# OCR 经常把字母后的点读成间隔号（·），这一族不收进来就会整组选项漏判，
# 连带题干区也定位不到（题干依赖选项块的位置）。
OPT_RE = re.compile(r"^\s*[\(（]?([A-Ha-h])[\)）]?\s*[\.．、:：·‧•\s]+\S|^\s*[\(（]([A-Ha-h])[\)）]\s*\S")
PROG_RE = re.compile(r"第\s*\d+\s*[题道]|(?<!\d)\d{1,3}\s*/\s*\d{1,3}(?!\d)")
# 倒计时形态（真机都见过）：
#   ① 中文标签「剩余时间」「倒计时行情」
#   ② 冒号式 32:43 / 32 : 43 / 00:32:43（全角、半角、复合名冒号 ∶）
#   ③ 中文单位 44分45秒 / 5分3秒 —— Windows OCR 常把冒号读成「分/秒」或干脆
#      把彩底白字的数字读成中文单位，纯冒号正则抓不到
TIMER_RE = re.compile(
    r"剩余时间|倒计时|剩余\s*\d"
    r"|(?<!\d)\d{1,2}\s*[:：∶]\s*\d{2}(\s*[:：∶]\s*\d{2})?(?!\d)"
    r"|(?<!\d)\d{1,3}\s*分\s*\d{1,2}\s*秒?(?!\d)"
)
NAV_RE = re.compile(r"上一题|下一题|提交|交卷|标记|跳过")
QNUM_RE = re.compile(r"^\s*\d{1,3}\s*[\.．、]\s*\S")
QTYPE_RE = re.compile(r"单选|多选|判断|填空")


def _box(rows, pad=4):
    x0 = min(r["x"] for r in rows)
    y0 = min(r["y"] for r in rows)
    x1 = max(r["x"] + r["w"] for r in rows)
    y1 = max(r["y"] + r["h"] for r in rows)
    return {"x": int(x0 - pad), "y": int(y0 - pad), "w": int(x1 - x0 + 2 * pad), "h": int(y1 - y0 + 2 * pad)}


def _box_wide_x(rows, pad_x=16, pad_y=4):
    """左右留宽、上下照旧。

    为什么左右要宽：两次 OCR 的行宽/行位会有几像素差，
    框得刚好齐就会把最长的那条选项切掉半个字，OCR 直接读不到那条选项。
    上下不能留宽 —— 上面紧挨着题干与答题说明，留宽会把它们框进来。
    """
    x0 = min(r["x"] for r in rows)
    y0 = min(r["y"] for r in rows)
    x1 = max(r["x"] + r["w"] for r in rows)
    y1 = max(r["y"] + r["h"] for r in rows)
    return {"x": int(x0 - pad_x), "y": int(y0 - pad_y), "w": int(x1 - x0 + 2 * pad_x), "h": int(y1 - y0 + 2 * pad_y)}


def _norm(rows):
    out = []
    for r in rows or []:
        try:
            t = str(r.get("text") or "").strip()
            if not t:
                continue
            out.append({"text": t, "x": float(r["x"]), "y": float(r["y"]),
                        "w": float(r["w"]), "h": float(r["h"])})
        except (KeyError, TypeError, ValueError, AttributeError):
            continue
    out.sort(key=lambda r: (r["y"], r["x"]))
    return out


# 字母单独成行：选项字母画在自己的圆框/方框里时，OCR 往往把「A」和正文拆成两行，
# 或者干脆不带标点（「A正确」）。这些形态都要算作选项字母。
BARE_LETTER_RE = re.compile(r"^\s*[\(（\[【]?\s*([A-Ha-h])\s*[\)）\]】]?\s*[\.．、:：]?\s*$")
# OCR 常把大写 C 认成小写 c（字形只差大小），紧贴汉字时大小写一并接受
GLUED_LETTER_RE = re.compile(r"^\s*([A-Ha-h])(?=[\u4e00-\u9fa5])")


# 单选圆圈 / 复选方框常被 OCR 读成 O、0、〇、口 等，贴在字母前面：「OA书面形式」「OB」。
# 只在后面紧跟单个 A-H（且其后不是拉丁字母）时剥掉，避免误伤 OBJECT 这类英文词。
MARKER_HEAD_RE = re.compile(r"^\s*[Oo0ＯＯ〇○◯●◉□■☐口]\s*(?=[A-Ha-h](?![A-Za-z]))")


def _opt_letter(text):
    text = MARKER_HEAD_RE.sub("", text, count=1)
    m = OPT_RE.match(text)
    if m:
        return (m.group(1) or m.group(2)).upper()
    m = BARE_LETTER_RE.match(text)
    if m:
        return m.group(1).upper()
    m = GLUED_LETTER_RE.match(text)
    if m:
        return m.group(1).upper()
    return None


def _same_line(a, b):
    """两行在纵向上大部分重叠 → 视为同一视觉行（字母框与正文框并排）。"""
    top = max(a["y"], b["y"])
    bot = min(a["y"] + a["h"], b["y"] + b["h"])
    return bot - top >= 0.5 * min(a["h"], b["h"])


def _reading_key(rows):
    """阅读顺序：先按视觉行（纵向重叠归为一行），行内按 x。
    这样横排的「A 正确   B 错误」也能按 A→B 排好。"""
    lines = []
    for r in sorted(rows, key=lambda r: r["y"]):
        for ln in lines:
            if _same_line(ln[0], r):
                ln.append(r)
                break
        else:
            lines.append([r])
    order = {}
    k = 0
    for ln in lines:
        for r in sorted(ln, key=lambda r: r["x"]):
            order[id(r)] = k
            k += 1
    return order


def _option_block(rows):
    """找最长的连续字母选项序列（A,B,C… 按阅读顺序递增）。

    选项之间允许夹杂别的行（选项框边线、换行的正文、图标噪声），
    只要求字母本身按 A,B,C… 依次出现。返回 (块内所有行, 选项字母行)。
    """
    order = _reading_key(rows)
    cands = [(r, _opt_letter(r["text"])) for r in rows]
    cands = [(r, l) for r, l in cands if l]
    cands.sort(key=lambda c: order[id(c[0])])
    best = []
    for start, (r0, l0) in enumerate(cands):
        if l0 != "A":
            continue
        seq = [r0]
        want = ord("B")
        for r, l in cands[start + 1:]:
            if ord(l) == want:
                seq.append(r)
                want += 1
        # 等长时取纵向更紧凑的一组：干扰控件组（如「所属部门 A/B/C」）的 A 会和
        # 真题的 B/C/D 拼成等长序列，跨度大得多；真题的 A..D 是紧挨着的。
        span = lambda s: max(r["y"] for r in s) - min(r["y"] for r in s)
        if len(seq) > len(best) or (best and len(seq) == len(best) and span(seq) < span(best)):
            best = seq
    if len(best) < 2:
        return [], []
    opt_rows = best
    # 字母单独成行时，把与它同一视觉行、在它右侧的正文并进来
    paired = []
    for o in opt_rows:
        paired.append(o)
        for r in rows:
            if r is not o and r["x"] > o["x"] and _same_line(o, r):
                paired.append(r)
    y_first = min(r["y"] for r in paired)
    y_last = max(r["y"] for r in paired)
    line_h = max(1.0, sum(r["h"] for r in opt_rows) / len(opt_rows))
    left = min(r["x"] for r in opt_rows)
    block = [r for r in rows
             if (r in paired) or (y_first - 1 <= r["y"] <= y_last + line_h * 1.8 and r["x"] >= left - line_h
                                  and not NAV_RE.search(r["text"]) and not _opt_letter(r["text"]))]
    return block, opt_rows
    # 选项正文可能换行：把相邻两个选项之间、x 不明显靠左的行也并入选项块
    y_first, y_last = opt_rows[0]["y"], opt_rows[-1]["y"]
    line_h = max(1.0, sum(r["h"] for r in opt_rows) / len(opt_rows))
    left = min(r["x"] for r in opt_rows)
    block = [r for r in rows
             if y_first - 1 <= r["y"] <= y_last + line_h * 1.8 and r["x"] >= left - line_h
             and not NAV_RE.search(r["text"])]
    return block, opt_rows


def _nav_match(text, role):
    """按钮词匹配：优先用 btnwords 的成熟判据（去空格、不限长，支持日文/繁体）。

    为什么不能自己写 re.search('下一题') + len<=8：
      OCR 常在字间插空格（"下 一 题"），或在按钮上叠一行小字
      （"下一题（按回车继续）"）。这两种都是真机常见形态，长度也不固定。
      而 reread_buttons 用的就是 btnwords.match_role —— 两处判据不一致，
      就会出现「补读读到了但版面识别不认」的漏检。
    """
    if _btn_match_role is not None:
        return _btn_match_role(text, role)
    # 兜底：vendor 不可用时，至少做到去空格 + 按前两字匹配
    t = re.sub(r"\s+", "", str(text or ""))
    for w in ("下一题", "次の", "次へ"):
        if role == "next" and w in t:
            return w
    for w in ("上一题", "前の", "前へ"):
        if role == "prev" and w in t:
            return w
    for w in ("交卷", "提交", "提出", "送信"):
        if role == "submit" and w in t:
            return w
    return None


# 正文里出现「下一题」这类字样时不能当成按钮：按钮是短标签，
# 而正文行通常很长。这个上限比原来的 8 宽一截（容下「下一题（按回车继续）」），
# 同时仍能把「下一题的答案应该选 A」这类整句正文排除掉。
NAV_MAX_CHARS = 20


def _detect_nav(rows, used):
    """按钮：角色与 zones.js 对齐（next / prev / submit），每个只取第一个匹配。"""
    nav_rows = []
    out = []
    for role in ("next", "prev", "submit"):
        hit = []
        for r in rows:
            if id(r) in used:
                continue
            if len(r["text"]) > NAV_MAX_CHARS:
                continue
            if _nav_match(r["text"], role):
                hit.append(r)
        if hit:
            out.append({"role": role, **_box(hit[:1], pad=2), "conf": 0.7})
            used.add(id(hit[0]))
            nav_rows.append(hit[0])
    return out, nav_rows


def _detect_question(rows, used, opt_rows, block, prog_rows, timer_rows):
    """题干区：选项块上方，进度/计时下方，与选项同栏，且是紧邻的一段。"""
    if not opt_rows:
        return None
    top_limit = opt_rows[0]["y"]
    floor = max([r["y"] + r["h"] for r in prog_rows[:1] + timer_rows[:1]
                 if r["y"] < top_limit] or [float("-inf")])
    q_rows = [r for r in rows if id(r) not in used and floor <= r["y"] < top_limit]
    # 题干与选项同栏：只保留与选项块横向重叠的行。
    # 页面左侧常有说明栏/目录，它们的文字行同样落在选项上方，
    # 不按栏筛会把说明文字并进题干框，框宽到横跨整页。
    opt_left = min(r["x"] for r in block)
    opt_right = max(r["x"] + r["w"] for r in block)
    same_col = [r for r in q_rows if r["x"] < opt_right and r["x"] + r["w"] > opt_left]
    if same_col:
        q_rows = same_col
    # 题干只取紧邻选项区的那一段（上方有断层就停）：
    # 页面顶部的窗口标题栏/chrome 离正文有断层，
    # 把它们框进题干区，识别结果就带上乱码。
    # 振假名（日文注音）与答题说明不属于题干，框之前先剔掉；
    # 碎片行（窗口 chrome 上的小字/图标）同样不是题干。
    q_rows = drop_blank_continuation(drop_ruby_lines(q_rows))
    q_rows = [r for r in q_rows if not is_fragment(r)]
    # 只取紧邻选项块的那一段：自下而上，遇到大段空白就停
    q_rows.sort(key=lambda r: r["y"])
    seg = []
    for r in reversed(q_rows):
        if seg and seg[-1]["y"] - (r["y"] + r["h"]) > max(r["h"], seg[-1]["h"]) * 2.5:
            break
        seg.append(r)
    seg.reverse()
    # 题干与选项之间可能夹着别的控件组（「所属部门（请选择） A/B/C」）：
    # 带选项字母的行不属于题干；题干以问号收尾时，截到问号行为止。
    seg = [r for r in seg if not _opt_letter(r["text"])]
    q_end = [i for i, r in enumerate(seg) if r["text"].rstrip().endswith(("？", "?"))]
    if q_end:
        seg = seg[: q_end[-1] + 1]
    if not seg:
        return None
    conf = 0.6
    if QNUM_RE.match(seg[0]["text"]) or QTYPE_RE.search(seg[0]["text"]):
        conf = 0.85
    return {"role": "question", **_box(seg), "conf": conf}


def _detect_options(rows, used, notes):
    """选项区：先找带字母前缀的选项块，找不到就按版面对齐推断无序号选项。

    返回 (box, opt_rows)。
    """
    block, opt_rows = _option_block(rows)
    unlabeled = False
    if not opt_rows:
        # 页面上的选项可能没有字母前缀（很多日文考试页就是纯文字选项）：
        # 按版面对齐（左边界 + 等距 + 数量）推断出选项块。
        found = find_unlabeled_options(rows)
        if found:
            opt_rows = [l for l, _ in found]
            block = list(opt_rows)
            unlabeled = True
            notes.append("选项没有字母前缀，按版面对齐推断")
    if not opt_rows:
        notes.append("未找到连续的 A/B/C 选项行")
        return None, []
    n = len(opt_rows)
    conf = 0.7 if unlabeled else round(min(0.95, 0.55 + 0.1 * n), 2)
    # 选项区留宽一点：两次 OCR 的行宽会有几像素差，
    # 框得刚好齐就会把最长的那条选项切掉半个字，OCR 直接读不到。
    used.update(id(r) for r in block)
    return {"role": "options", **_box_wide_x(block), "conf": conf}, opt_rows


def detect(rows, frame=None):
    """frame = 可选 {w,h}，用于把明显在边角的 timer/progress 置信度调高。"""
    rows = _norm(rows)
    zones, notes = [], []
    if not rows:
        return {"zones": [], "score": 0.0, "notes": ["没有 OCR 行"]}

    used = set()
    opt_zone, opt_rows = _detect_options(rows, used, notes)
    if opt_zone:
        zones.append(opt_zone)

    timer_rows = [r for r in rows if id(r) not in used and TIMER_RE.search(r["text"])]
    if timer_rows:
        # 关键：倒计时在页面上常被 OCR 拆成两个框 ——「剩余时间」一个、「44：45」另一个。
        # 只框第一行会得到一个宽 91px 的窄条，右边界刚好在时间数字左边一点，
        # 运行期读这个区域只能读到「剩余时间」四个字、读不到时间本身，
        # 于是「倒计时区域没识别出来」看起来像是漏检。
        # 所以要把同一视觉行、紧邻右侧的兄弟行一起并进来。
        r = timer_rows[0]
        y_tol = max(r["h"], 12) * 0.8
        group = [r]
        for other in rows:
            if other is r or id(other) in used:
                continue
            # 同一行：纵向中心接近
            if abs((other["y"] + other["h"] / 2) - (r["y"] + r["h"] / 2)) > y_tol:
                continue
            # 必须在右侧且不远离（同一横条内的标签+数字）
            if other["x"] < r["x"] + r["w"] - 1:
                continue
            if other["x"] - (r["x"] + r["w"]) > max(r["h"] * 6, 80):
                continue
            group.append(other)
        is_cn = "剩余" in r["text"] or "倒计时" in r["text"]
        for g in group:
            used.add(id(g))
        zones.append({"role": "timer", **_box(group), "conf": 0.8 if is_cn else 0.6})

    prog_rows = [r for r in rows if id(r) not in used and PROG_RE.search(r["text"])]
    if prog_rows:
        r = prog_rows[0]
        zones.append({"role": "progress", **_box([r]), "conf": 0.75})
        used.add(id(r))
    else:
        notes.append("未找到题号/进度")

    zones.extend(_detect_nav(rows, used)[0])

    block = opt_rows or []
    q = _detect_question(rows, used, opt_rows, block, prog_rows, timer_rows)
    if q:
        zones.append(q)
    elif opt_rows:
        notes.append("选项上方没有题干文字")

    for z in zones:
        z["source"] = "auto"

    roles = {z["role"] for z in zones}
    score = 0.0
    if "options" in roles:
        score += 0.45
    if "question" in roles:
        score += 0.35
    if "progress" in roles:
        score += 0.1
    if "timer" in roles or "next" in roles:
        score += 0.1
    return {"zones": zones, "score": round(score, 2), "notes": notes}
