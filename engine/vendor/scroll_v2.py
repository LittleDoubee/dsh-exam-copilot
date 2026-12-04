# -*- coding: utf-8 -*-
"""滚轮截图 v2：接入 daemon 的正式版本。

与 scroll_capture.py 的区别：
  * 判据从「只看选项数」扩展为 5 条（见 needs_scroll）
  * 拼接时保留屏幕坐标，使点击坐标可直接使用
  * 滚动量按实际视觉位移估算，不依赖滚轮格数的固定换算

关键：滚动后选项的屏幕坐标会变，必须用「虚拟 y - 累计滚动量」换算回当前屏幕坐标。

本轮的三处修正（都是通用问题，与具体页面无关）：
  1. OCR 走**混合引擎**（Windows 优先、读不出时 Rapid 兜底）——
     原实现只调 ocr_engine（Windows），在非中文页面上读出来是乱码，
     滚动补全等于没做。
  2. 滚动位移**实测**：用相邻两帧的相同行算出内容实际移动了多少，
     不再假设「一格 = 100px」。假设错了会让拼接后的坐标整体平移，
     表现是"选项间距变得很怪、点击落到别的行上"。
  3. 拼接时**保留每帧的真实屏幕坐标**，并标注每行来自第几帧 ——
     坐标要能直接用来点击；来自别的帧的行要标出来（点它之前得先滚回去）。
"""
import os
import sys
import time
import hashlib

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import winio
import ocr_engine
import parser as P
from PIL import Image

SHOT = os.path.join(HERE, "screen.png")

WHEEL_UP = 120      # 一格
SCROLL_STEP_PX = 300   # 每次滚动约 300px（3 格 × 100px）


def _recognize(path):
    """OCR 一张图：混合引擎优先（Windows 读不出时 Rapid 兜底）。

    必须走混合引擎：Windows 的语言包是系统级的，非中文页面它读出来是
    乱码而不是空 —— 那种情况下滚动补全拼出来的是一堆乱码，
    比不补还糟。
    """
    try:
        import ocr_hybrid
        rows, _parsed, _used, _why = ocr_hybrid.recognize(path, box=None)
        if rows:
            return rows
    except Exception:
        pass
    return ocr_engine.recognize(path, scale=2.5)


def _grab():
    winio.grab(SHOT)
    return Image.open(SHOT).convert("RGB")


def _area_sig(im, box):
    ox, oy, w, h = box
    area = im.crop((ox, oy + int(h * 0.10), ox + w, oy + int(h * 0.90)))
    g = area.convert("L").resize((96, 72), Image.BILINEAR)
    return hashlib.md5(g.tobytes()).hexdigest()


def _scroll(box, notches, up=False):
    ox, oy, w, h = box
    cx = ox + w // 2
    cy = oy + int(h * 0.55)
    delta = WHEEL_UP * notches if up else -WHEEL_UP * notches
    winio.scroll(cx, cy, delta)
    time.sleep(0.5)


def _measured_shift(prev_rows, cur_rows):
    """实测两帧之间内容移动了多少像素（正数 = 内容向上移动）。

    做法：在两帧里找同样的文字，用它们各自的 y 差求中位数。
    通用且不依赖固定换算 —— 不同页面的滚动步长、滚轮格数都不一样，
    假设出来的位移一旦不对，拼接后的坐标就整体偏了。
    """
    if not prev_rows or not cur_rows:
        return None
    by_text = {}
    for r in prev_rows:
        t = str(r.get("text") or "").strip()
        if not t:
            continue
        by_text.setdefault(t, []).append(r.get("y", 0))
    deltas = []
    for r in cur_rows:
        t = str(r.get("text") or "").strip()
        if not t or t not in by_text:
            continue
        for py in by_text[t]:
            d = py - r.get("y", 0)
            if abs(d) < 4000:
                deltas.append(d)
                break
    if not deltas:
        return None
    deltas.sort()
    return deltas[len(deltas) // 2]


# ---------------- 5 条滚轮判据 ----------------

def needs_scroll(parsed, box, rows, verbose=False):
    """返回 (need, reason)。任一判据命中就需要滚轮。"""
    ox, oy, w, h = box
    opts = parsed["opts"]
    qtype = parsed["qtype"]
    stem = parsed["stem"]
    n = len(opts)

    reasons = []

    # 判据 5：完全没解析出选项
    if n == 0:
        reasons.append("no_options")

    # 判据 1：选项数不足
    if "多选" in qtype and n < 4:
        reasons.append(f"multi_lt4({n})")
    elif "单选" in qtype and n < 3:
        reasons.append(f"single_lt3({n})")
    elif "判断" in qtype and n < 2:
        reasons.append(f"judge_lt2({n})")
    elif "案例" in qtype and n < 2:
        reasons.append(f"case_lt2({n})")

    # 判据 2：选项字母断号（有 A 有 D 但缺 C）
    if n >= 2:
        letters = [o["letter"] for o in opts]
        expected = [chr(ord("A") + i) for i in range(len(letters))]
        if letters != expected:
            reasons.append(f"letter_gap({''.join(letters)})")

    # 判据 6：选项是**按版面对齐推断**的（页面上的选项没有字母前缀）。
    # 这类页面没法用字母断号判断完整性 —— 屏幕上 3 个、实际 4 个，
    # 虚拟字母照样是 A,B,C 连续，看不出少了。
    if parsed.get("_virtual_letters"):
        reasons.append("virtual_letters")

    # 判据 3：题干未完结
    # 注意：题库题干常以「是」「（）」结尾而省略标点，不能只看标点。
    # 实测误触发源：m3_34「…正确的操作是」、m3_37「…具有（）等特点」、m3_56「…误读率均」
    # 修正：只有当「题干末尾是半个字/半句话」时才判为未完结 —— 即末字是
    # 常见连接词或量词、且没有选项被解析出来时才可疑。
    # 更稳的做法：判据 3 只在「选项数明显不足」时作为补充，不单独触发。
    if stem and n > 0:
        pass  # 有选项时不靠题干判断，避免误触发
    elif stem:
        tail = stem.rstrip()[-2:]
        # 无选项 + 题干结尾是这些字，说明确实被切断
        if tail and tail[-1] in "的和与及或在为对把被将从向于以之其此该":
            reasons.append("stem_unfinished")

    # 判据 4：末行贴底
    # 注意：底部「上一题/下一题/题号」按钮行恒在 y>0.92h，会无条件触发本判据。
    # 考试模式）每题误触发一次滚动，白费 3.4s。
    # 修正：只在「选项明显不足」时才把贴底当作补充证据；选项已解析完整时不滚。
    # 这样既保住困难图的召回，又消除正常题的误触发。
    opts_short = (n == 0 or
                  ("多选" in qtype and n < 4) or
                  ("单选" in qtype and n < 3) or
                  ("判断" in qtype and n < 2))
    if rows and opts_short:
        # 只看正文行，排除底部按钮/题号区
        body = [r for r in rows if r["y"] < h * 0.90]
        if body:
            maxy = max(r["y"] + r["h"] for r in body)
            if maxy > h * 0.86:
                reasons.append(f"bottom_touch({maxy}/{h})")

    need = len(reasons) > 0
    if verbose:
        print(f"  [scroll判据] 选项{n} 题型{qtype} → {reasons if reasons else '无需滚动'}")
    return need, reasons


# ---------------- 多帧拼接 ----------------

def capture_full(box, max_shots=4, notches=3, verbose=False):
    """滚动截图并拼接。

    返回 (merged_rows, meta)
      merged_rows: 每行含 text/x/y/w/h，y 是**该行所在那一帧的真实屏幕坐标**
                   （可直接用于点击），并带 _frame 标明来自第几帧。
      meta: {shots, frames:[{scroll_step, shift}], reasons}
    """
    ox, oy, w, h = box
    frames = []          # [{rows, scroll_step, shift}]
    prev_rows = None
    prev_sig = None

    for i in range(max_shots):
        im = _grab()
        s = _area_sig(im, box)
        if i > 0 and s == prev_sig:
            if verbose:
                print(f"  [scroll] 帧{i+1} 与上帧相同，已到底")
            break
        prev_sig = s

        crop = im.crop((ox, oy, ox + w, oy + h))
        p = os.path.join(HERE, f"_sc_{i}.png")
        crop.save(p)
        rows = _recognize(p)
        # 实测这一帧相对上一帧的内容位移（正数 = 内容上移）
        shift = _measured_shift(prev_rows, rows) if prev_rows else 0
        frames.append({"rows": rows, "scroll_step": i, "shift": shift or 0})
        if verbose:
            print(f"  [scroll] 帧{i+1}: {len(rows)} 行, 实测位移 {shift}")

        prev_rows = rows
        if i == max_shots - 1:
            break
        _scroll(box, notches)

    # 拼接：跨帧按内容去重；**坐标一律用该行所在帧的图内坐标**。
    # 旧实现把图内坐标和滚动像素混算（vy = r.y + scrolled 再 - total_scroll），
    # 第二帧的行就变成了负数 —— 选项坐标整体错位，点下去落在别的行上。
    # 裁图后的行坐标本身就是"该帧的真实位置"（相对 region 原点），
    # 直接用即可，parse 时会再加上 region 原点，得到可直接点击的屏幕坐标。
    # 来自非当前帧的行标 _frame，点它之前要先滚回那一帧。
    seen = set()
    merged = []
    for fi, fr in enumerate(frames):
        for r in fr["rows"]:
            t = str(r.get("text") or "").strip()
            if not t:
                continue
            # 同一行内容在两帧里的 y 不同（差一个位移），x 相同 → 同一行
            key = (t, int(r.get("x", 0) / 12))
            if key in seen:
                continue
            seen.add(key)
            merged.append({
                "text": t,
                "x": r.get("x", 0),
                "y": r.get("y", 0),
                "w": r.get("w", 0),
                "h": r.get("h", 0),
                "_frame": fi,
            })

    merged.sort(key=lambda r: (r["y"], r["x"]))

    for i in range(max_shots):
        p = os.path.join(HERE, f"_sc_{i}.png")
        if os.path.exists(p):
            try:
                os.remove(p)
            except OSError:
                pass

    meta = {"shots": len(frames),
            "frames": [{"scroll_step": f["scroll_step"], "shift": f["shift"]} for f in frames],
            # 每帧的原始行：逐帧解析时要用（拼接后的行会丢项，见 read_question_full）
            "frame_rows": [{"rows": f["rows"], "scroll_step": f["scroll_step"]} for f in frames]}
    return merged, meta


def union_frame_options(frame_rows, ox=0, oy=0):
    """逐帧解析，取所有帧的选项**并集**（按文字去重，按页面顺序重排字母）。

    为什么不能只解析拼接后的行：某一帧里 OCR 可能把两个选项并成一行
    （两行被读成一行，如「选项丙选项丁」）。
    这种合并行的宽度/高度与正常行不同，会打断等距段 → 那一项整项丢失。
    而同一个选项在别的帧里通常读得对 —— 逐帧各解析一遍再取并集，
    就能把「某一帧读坏了」的影响消掉。
    """
    all_opts = []
    seen_text = set()
    for fr in frame_rows or []:
        try:
            p = P.parse(fr.get("rows") or [], ox, oy)
        except Exception:
            continue
        for o in (p.get("opts") or []):
            t = str(o.get("text") or "").strip()
            if not t or t in seen_text:
                continue
            seen_text.add(t)
            o = dict(o)
            o["_frame"] = int(fr.get("scroll_step") or 0)
            all_opts.append(o)
    # 按页面顺序（y）重排，字母重新分配成连续的 A、B、C…
    #
    # 先剔掉「合并行」的产物：某一帧把两个选项读成了一行，
    # 那行的文本会**包含**另一个选项的文本（合并成的那行里
    # 藏着完整的那一项）。它是假的，长的那个剔掉。
    texts = [str(o.get("text") or "").strip() for o in all_opts]
    drop = set()
    for i, a in enumerate(all_opts):
        ta = texts[i]
        if not ta:
            continue
        for j, b in enumerate(all_opts):
            if i == j:
                continue
            tb = texts[j]
            if not tb or ta == tb:
                continue
            if tb in ta and len(ta) > len(tb):
                drop.add(i)
                break
    if drop:
        all_opts = [o for i, o in enumerate(all_opts) if i not in drop]

    all_opts.sort(key=lambda o: (o.get("sy", 0), o.get("sx", 0)))
    for i, o in enumerate(all_opts):
        o["letter"] = chr(ord("A") + i)
    return all_opts


def read_question_full(box, max_shots=4, verbose=False):
    """读当前题；必要时滚轮补全。

    返回 (parsed, meta)
      parsed 里的 opts 坐标是该选项**当前可见**时的屏幕坐标；
      来自别的帧的选项带 _frame，点它之前要先滚回那一帧。
      meta 里带 rows（拼接后的行）和 next_btn（下一题按钮坐标）
    """
    ox, oy, w, h = box
    im = _grab()
    crop = im.crop((ox, oy, ox + w, oy + h))
    p = os.path.join(HERE, "_first.png")
    crop.save(p)
    rows = _recognize(p)
    parsed = P.parse(rows, ox, oy)
    next_btn = P.find_next_button(rows, ox, oy, h)

    need, reasons = needs_scroll(parsed, box, rows, verbose=verbose)
    if not need:
        return parsed, {"shots": 1, "scroll_px": 0, "reasons": [],
                        "rows": rows, "next_btn": next_btn, "frames": []}

    if verbose:
        print(f"  [scroll] 触发滚动：{reasons}")

    # 先滚回顶部，再逐帧采集
    _scroll(box, notches=10, up=True)
    time.sleep(0.3)

    merged, meta = capture_full(box, max_shots=max_shots, verbose=verbose)
    meta["reasons"] = reasons

    # 逐帧解析，取所有帧的选项**并集**（见 union_frame_options 的说明）
    all_opts = union_frame_options(meta.get("frame_rows") or [], ox, oy)

    parsed2 = P.parse(merged, ox, oy)
    parsed2["_scrolled"] = True
    if all_opts:
        # 选项以逐帧并集为准（更全）；题干仍取拼接后的解析
        parsed2["opts"] = all_opts
        parsed2["_virtual_letters"] = True
    meta["rows"] = merged
    # 滚到底后底部按钮仍在原位，重新定位
    meta["next_btn"] = P.find_next_button(merged, ox, oy, h)
    return parsed2, meta


if __name__ == "__main__":
    print("本模块需在有考试页面时调用 read_question_full()")
    print("判据说明：")
    print("  1. 选项数不足（多选<4 / 单选<3 / 判断<2）")
    print("  2. 选项字母断号（如只有 A、B、D）")
    print("  3. 选项是按版面对齐推断的（无字母前缀，无法用断号判断完整性）")
    print("  4. 题干末尾无收尾标点（可能被切断）")
    print("  5. 末行贴底（y > 区域高度 92%）")
