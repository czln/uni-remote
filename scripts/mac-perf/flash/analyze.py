"""Compare paired Flash trials without reading any application profile or media.

python3 -B analyze.py HOST.jsonl VIEWER.jsonl --profile full -o REPORT.md
Both inputs contain only {"trialResult": {...}} records in original order.
An explicit --partial accepts a synchronized prefix, never an inner join.
"""
import argparse
import csv
import io
import json
import math
import re
import sys
from dataclasses import dataclass
from pathlib import Path


VARIANTS = {"base": (0, "node"), "fresh": (1, "node"), "tiles": (2, "node"),
            "tcp": (0, "tls"), "quic": (0, "quic"), "combined": (3, "node")}
PROFILES = {"pilot": ("base", "fresh", "tiles", "tcp", "quic"),
            "full": tuple(VARIANTS), "codec": ("base", "fresh", "tiles", "combined"),
            "network": ("base", "tcp", "quic")}
SCENES = ("文字", "拖动", "滚动", "高动态")
GROUPS = {"base": "基线", "fresh": "最新帧", "tiles": "分块", "tcp": "原生 TLS",
          "quic": "QUIC", "combined": "最新帧＋分块"}
AUTO = set(("presented intervals partialIntervals ageValid ageMissing marks echoed echoMissed "
            "invalidPresent duplicatePresent latePresent ignoredMarker droppedSamples "
            "pulseFailures pulseMissedSlots").split())
FRESH = set("extraBlocked vtBlocked pressureEntries staleReplaced tailAllowed creditBlockedCandidates creditReplaced".split())
TILES = set("tileAttempts tileIdentical tileFallback tileCostFallback tileRawBytes tileZlib patchBytes".split())
HOST = set("captured replaced codecDropped stillRepairs hevc keyframes sent".split()) | TILES | FRESH
VIEWER = set("received decoded decoderDropped skippedPresent".split())
HOST_SAMPLES = set("captureMs unacked hevcMs admissionMs writeMs ackMs tileCompareMs tileCount deliveryMBps".split())
VIEWER_SAMPLES = set(("frameIntervalMs frameAgeMs decodeToPresentMs visibleAgeMs clockUncertaintyMs echoMs "
                      "sharpness rttMs assemblyMs hevcDecodeMs patchDecodeMs drawableW drawableH "
                      "renderMs gpuMs").split())
MAX_LINE = 128 * 1024
LIMIT = (1 << 53) - 1


def require(ok, message):
    if not ok:
        raise ValueError(message)


@dataclass(frozen=True)
class Spec:
    trial: int
    phase: int
    fps: int
    block: int
    group: str
    duration: int


def schedule(profile):
    # Mirror flash-profile.cjs. Order matters, including the alternating FPS.
    require(profile in PROFILES, "方案无效")
    groups = PROFILES[profile]
    forward = [(group, fps) for i, group in enumerate(groups)
               for fps in ((60, 120) if i % 2 == 0 else (120, 60))]
    order = forward if profile == "pilot" else forward + forward[::-1]
    for trial, (group, fps) in enumerate(order, 1):
        for phase in range(1, 5):
            yield Spec(trial, phase, fps, 1 if trial <= len(forward) else 2,
                       group, 1500 if profile == "pilot" else 4250)


def unique(pairs):
    result = dict(pairs)
    require(len(pairs) == len(result), "重复 JSON 字段")
    return result


def bad_number(_):
    raise ValueError("非有限数")


def read(lines, role):
    out = []
    for index, line in enumerate(lines, 1):
        try:
            require(index <= 96 and len(line) <= MAX_LINE, "超出记录上限")
            entry = json.loads(line, object_pairs_hook=unique, parse_constant=bad_number)
            require(type(entry) is dict and set(entry) == {"trialResult"}, "仅接受 trialResult 行")
            row = entry["trialResult"]
            require(type(row) is dict and set(row) == set((
                "trial phase mode path fps runTag role width height metrics cpuPct elapsedMs").split()),
                "字段不匹配")
            require(row["role"] == role, "两端角色不符")
            tag = row["runTag"]
            require(type(tag) is str and re.fullmatch("[0-9a-f]{16}", tag), "场次标识格式错误")
            require(not out or tag == out[0]["runTag"], "混入多次实验")
            out.append(row)
        except (TypeError, ValueError, OverflowError, RecursionError):
            # Never echo input, including unexpected metadata, in diagnostics.
            raise ValueError(f"{role} 第 {index} 行的 JSON、字段、角色或场次无效") from None
    require(out, "输入为空")
    return out


def integer(value):
    return type(value) is int and 0 <= value <= LIMIT


def number(value):
    return type(value) in (int, float) and 0 <= value <= LIMIT and math.isfinite(value)


def close(a, b):
    return math.isclose(a, b, rel_tol=1e-9, abs_tol=1e-7)


def distribution(name, metric, visible_ms):
    require(type(metric) is dict and set(metric) == {"n", "sum", "p50", "p95", "p99", "max"},
            "分布字段错误")
    n, total = metric["n"], metric["sum"]
    require(integer(n) and 0 < n <= 4096 and all(map(number, metric.values())), "分布数值错误")
    values = [metric[x] for x in ("p50", "p95", "p99", "max")]
    require(values == sorted(values), "分位数顺序错误")
    if name in ("drawableW", "drawableH"):
        require(all(integer(x) and 1 <= x <= 32768 for x in values), "绘制尺寸错误")
    if name == "sharpness":
        require(values[-1] <= 100, "细线对比度越界")
    if name == "visibleAgeMs":
        # Stats integrates linear ramps over time. Its sum is in ms².
        require(0 < visible_ms <= n*500 and total <= visible_ms*values[-1]+1e-6,
                "可见帧龄积分或时长错误")
        return
    # Stats uses nearest ranks. The reported quantiles bound the sum even
    # without the original samples. Repeated ranks must represent one value.
    lo = hi = rank = previous = 0
    for percent, value in zip((50, 95, 99, 100), values):
        target = (n*percent+99)//100
        if target == rank:
            require(close(previous, value), "同一秩次有多个数值")
        else:
            lo += (target-rank-1)*previous+value
            hi += (target-rank)*value
            rank, previous = target, value
    require((lo <= total or close(lo, total)) and (total <= hi or close(total, hi)), "样本总和不符")


def check_row(row, spec):
    host = row["role"] == "host"
    require(all(integer(row[k]) for k in ("trial", "phase", "mode", "fps", "width", "height")),
            "实验参数必须是整数")
    require((row["width"], row["height"]) == (3840, 2160), "视频尺寸不是 3840 × 2160")
    require((row["trial"], row["phase"], row["fps"]) == (spec.trial, spec.phase, spec.fps)
            and (row["mode"], row["path"]) == VARIANTS[spec.group], "轮次、场景、帧率或组别不符")
    require(number(row["cpuPct"]) and row["cpuPct"] <= 100000 and number(row["elapsedMs"])
            and 0 < row["elapsedMs"] <= 90000, "计时或 CPU 数值无效")
    m = row["metrics"]
    root = {"ms", "counts", "samples", "visibleDurationMs"}
    require(type(m) is dict and root <= m.keys() <= root | {"clockCoverage", "echoCoverage"},
            "指标字段错误")
    require(number(m["ms"]) and 0 < m["ms"] <= 90000 and number(m["visibleDurationMs"])
            and m["visibleDurationMs"] <= m["ms"]+1, "原生计时无效")
    c, s = m["counts"], m["samples"]
    pulse = "pulseApplied" if host else "pulseSent"
    mandatory = AUTO | {pulse}
    allowed = mandatory | {"patches", "bytes"} | (HOST if host else VIEWER)
    require(type(c) is dict and mandatory <= c.keys() <= allowed and all(map(integer, c.values())),
            "计数缺失、角色错误或数值无效")
    require(type(s) is dict and s.keys() <= (HOST_SAMPLES if host else VIEWER_SAMPLES), "分布字段或角色错误")
    for key, values in s.items():
        distribution(key, values, m["visibleDurationMs"])
    require(row["mode"] & 2 or not (c.keys() & (TILES | {"patches"}) or
            s.keys() & {"tileCompareMs", "tileCount", "deliveryMBps", "patchDecodeMs"}), "非分块组出现分块数据")
    require(row["mode"] & 1 or not c.keys() & FRESH, "非最新帧组出现额外准入计数")
    require(c[pulse] + c["pulseMissedSlots"] == math.ceil((spec.duration-200)/100) and c[pulse] > 0
            and c["pulseFailures"] <= c[pulse], "事件时隙计数错误")
    require((not host or c["pulseFailures"] == c["presented"] == c["marks"] == 0)
            and (host or c["marks"]+c["pulseFailures"] == c[pulse]), "事件登记与角色不符")
    require(c["presented"] <= 4096 and c["intervals"] == max(0, c["presented"]-1)
            and c["partialIntervals"] <= c["intervals"]
            and c["ageValid"]+c["ageMissing"] == c["presented"]
            and c["echoed"]+c["echoMissed"] == c["marks"]
            and c["echoed"] <= c["presented"], "帧数或回显计数矛盾")
    for key, denom, valid in (("clockCoverage", "presented", "ageValid"), ("echoCoverage", "marks", "echoed")):
        if c[denom]:
            require(number(m.get(key)) and m[key] <= 1 and close(m[key], c[valid]/c[denom]), "覆盖率与计数不符")
        else:
            require(key not in m, "无有效分母时不得报告覆盖率")
    held = c["intervals"]-c["partialIntervals"]
    require(held <= c["ageValid"] and (held > 0) == (m["visibleDurationMs"] > 0)
            and m["visibleDurationMs"] <= s.get("frameIntervalMs", {}).get("sum", 0)+1e-6,
            "可见帧龄有效时长不符")
    expected = {"frameIntervalMs": c["intervals"], "decodeToPresentMs": c["presented"],
                "frameAgeMs": c["ageValid"], "clockUncertaintyMs": c["ageValid"],
                "echoMs": c["echoed"], "visibleAgeMs": held}
    require(all(s.get(name, {}).get("n", 0) == count for name, count in expected.items())
            and s.get("sharpness", {}).get("n", 0) <= c["echoed"], "分布样本数与计数不符")


@dataclass
class Pair:
    spec: Spec
    host: dict
    viewer: dict

    def __post_init__(self):
        self.h, self.v = self.host["metrics"], self.viewer["metrics"]
        self.hc, self.vc = self.h["counts"], self.v["counts"]
        self.hs, self.vs = self.h["samples"], self.v["samples"]
        require(self.hc["pulseApplied"] == self.vc["pulseSent"], "双端脉冲计数不匹配")

    def rate(self, field, host=False, scale=1000):
        data = self.h if host else self.v
        return data["counts"].get(field, 0)*scale/data["ms"]

    def mbps(self, host=False):
        # bytes * 8 / (ms * 1000) gives decimal megabits per second.
        return self.rate("bytes", host, 8/1000)

    def val(self, key, q="p95"):
        return self.vs.get(key, {}).get(q)

    def size(self):
        wh = [self.vs.get(x) for x in ("drawableW", "drawableH")]
        if any(not x or not close(x["sum"], x["max"]*x["n"]) for x in wh):
            return None
        return tuple(x["max"] for x in wh)

    def warnings(self):
        notes = []
        for row in (self.host, self.viewer):
            m = row["metrics"]
            if abs(row["elapsedMs"]-self.spec.duration) > self.spec.duration*.05 or abs(m["ms"]-row["elapsedMs"]) > 50:
                notes.append("采样时长偏移")
            if m["counts"]["droppedSamples"]:
                notes.append("统计截断")
        if self.vc["pulseMissedSlots"] or self.vc["pulseFailures"]:
            notes.append("脉冲未发齐或未登记")
        if self.v.get("echoCoverage", 0) < .9:
            notes.append("回显覆盖不足")
        if self.v.get("clockCoverage", 0) < .95:
            notes.append("校时覆盖不足")
        if self.v["visibleDurationMs"] < .8*self.v["ms"]:
            notes.append("可见时长不足")
        if not self.size():
            notes.append("绘制尺寸缺测或变化")
        if not self.vc["presented"]:
            notes.append("无呈现")
        if self.vs.get("sharpness", {}).get("n", 0) < 10:
            notes.append("清晰度样本少")
        if self.vc["echoed"] < 20 or self.vc["intervals"] < 20:
            notes.append("P95 样本少")
        if self.spec.group in ("tiles", "combined") and not self.hc.get("patches"):
            notes.append("无实际分块")
        if self.spec.group in ("fresh", "combined") and not self.hc.get("extraBlocked"):
            notes.append("无额外限流")
        sent = self.hc.get("sent", 0)
        if abs(sent-self.vc.get("received", 0)) > max(6, sent*.05):
            notes.append("收发计数差较大")
        if (not self.hc.get("captured") or not sent or not self.vc.get("decoded")
                or not self.hc.get("bytes") or not self.vc.get("bytes")):
            notes.append("链路计数不全")
        if any(x not in self.vs for x in ("gpuMs", "renderMs", "rttMs")):
            notes.append("GPU、呈现或 RTT 缺测")
        return "、".join(dict.fromkeys(notes)) or "—"


def pair_rows(host_lines, viewer_lines, profile=None, partial=False):
    host, viewer = read(host_lines, "host"), read(viewer_lines, "viewer")
    require(len(host) == len(viewer) and host[0]["runTag"] == viewer[0]["runTag"], "双端场次或行数不同")
    if profile is None:
        require(not partial, "分析连续前缀时须显式指定方案")
        choices = [key for key in PROFILES if len(list(schedule(key))) == len(host)]
        require(len(choices) == 1, "缺失场景或无法识别完整方案")
        profile = choices[0]
    plan = list(schedule(profile))
    require(len(host) == len(plan) or (partial and len(host) < len(plan)), "记录长度与方案不符")
    rows = []
    for i, (spec, h, v) in enumerate(zip(plan, host, viewer), 1):
        try:
            check_row(h, spec)
            check_row(v, spec)
            rows.append(Pair(spec, h, v))
        except ValueError as error:
            raise ValueError(f"第 {i} 对记录无效，{error}") from None
    return profile, rows


def num(value, signed=False):
    if value is None:
        return "—"
    return format(value, "+.2f" if signed else ".2f")


def summary(values):
    if not values:
        return "—"
    n = values["n"]
    flag = "†" if n < 20 else ("‡" if n < 100 else "")
    return f"{n}{flag} · " + " / ".join(num(values[k]) for k in ("p50", "p95", "p99", "max"))


def table(lines, title, labels, data):
    lines.extend(["", "## "+title, "", "| "+" | ".join(labels)+" |", "|"+"---|"*len(labels)])
    for row in data:
        lines.append("| "+" | ".join(map(str, row))+" |")


def row_label(pair):
    s = pair.spec
    return f"{s.trial}.{s.phase} · {s.block}轮 · {s.fps} · {SCENES[s.phase-1]} · {GROUPS[s.group]}"


def comparisons(rows):
    matches = {(p.spec.block, p.spec.fps, p.spec.phase, p.spec.group): p for p in rows}
    for current in rows:
        s = current.spec
        if s.group == "base":
            continue
        for group in (("base", "tcp") if s.group == "quic" else ("base",)):
            other = matches.get((s.block, s.fps, s.phase, group))
            yield current, group, other


def deltas(rows):
    for pair, reference, other in comparisons(rows):
        label = [row_label(pair), GROUPS[reference]]
        if not other or not pair.size() or pair.size() != other.size():
            yield label+["—"]*10+["缺对照" if not other else "绘制尺寸未知或不一致"]
            continue
        def values(row):
            return [row.rate("presented"), row.mbps(True), row.host["cpuPct"],
                    row.viewer["cpuPct"], row.val("frameIntervalMs"), row.val("frameAgeMs"),
                    row.val("visibleAgeMs"), row.val("echoMs"), row.val("gpuMs"), row.val("sharpness", "p50")]
        differences = [num(a-b, True) if a is not None and b is not None else "—"
                       for a, b in zip(values(pair), values(other))]
        flagged = pair.warnings() != "—" or other.warnings() != "—"
        yield label+differences+["谨慎，见限制" if flagged else "—"]


def paired_view(rows):
    """Keep both deltas side by side. Do not pool P95 over blocks."""
    groups = {}
    for cur, ref, base in comparisons(rows):
        key = (cur.spec.fps, cur.spec.phase, cur.spec.group, ref)
        groups.setdefault(key, {})[cur.spec.block] = (cur, base)
    for (fps, scene, group, ref), blocks in sorted(groups.items()):
        if len(blocks) != 2 or any(not pair[1] for pair in blocks.values()):
            continue
        pairs = [blocks[x] for x in (1, 2)]
        items = [item for pair in pairs for item in pair]
        label = [fps, SCENES[scene-1], GROUPS[group]+" 相对 "+GROUPS[ref]]
        if any(p.size() is None or p.size() != items[0].size() or
               any(abs(r["elapsedMs"]-p.spec.duration) > p.spec.duration*.05 or
                   abs(r["metrics"]["ms"]-r["elapsedMs"]) > 50 or r["metrics"]["counts"]["droppedSamples"]
                   for r in (p.host, p.viewer)) for p in items):
            yield label+["—"]*5+["尺寸或时间不可比"]
            continue

        def delta(value, ok):
            if any(not ok(p) or value(p) is None for p in items):
                return "—"
            return " / ".join(num(value(a)-value(b), True) for a, b in pairs)

        feedback = delta(lambda p: p.val("echoMs"),
                         lambda p: p.vc["echoed"] >= 20 and p.v.get("echoCoverage", 0) >= .9
                         and not p.vc["pulseFailures"] and not p.vc["pulseMissedSlots"])
        age = delta(lambda p: p.val("visibleAgeMs"),
                    lambda p: p.v.get("clockCoverage", 0) >= .95 and
                    p.v["visibleDurationMs"] >= .8*p.v["ms"] and
                    p.vs.get("visibleAgeMs", {}).get("n", 0) >= 20)
        rate = delta(lambda p: p.rate("presented"), lambda p: p.vc["presented"] > 0)
        mbps = delta(lambda p: p.mbps(True), lambda p: p.hc.get("bytes", 0) > 0)
        cpu = delta(lambda p: p.host["cpuPct"], lambda p: True)
        if group in ("tiles", "fresh", "combined"):
            fields = {"tiles": ["patches"], "fresh": ["extraBlocked"],
                      "combined": ["patches", "extraBlocked"]}[group]
            events = " / ".join("+".join(str(p.hc.get(key, 0)) for key in fields) for p, _ in pairs)
        else:
            events = "不适用"
        yield label+[feedback, age, rate, mbps, cpu, events]


def report(profile, rows):
    planned = len(list(schedule(profile)))
    incomplete = len(rows) < planned
    lines = ["# 无屏 4K 双机对照", "",
             f"方案 `{profile}`，两端配对 {len(rows)}/{planned} 个场景窗口，视频 3840 × 2160。",
             "本报告只读应用内实验的数字汇总。发送和呈现帧率按各端原生有效时间计算，目标帧率不代表实收帧率。",
             "文字、拖动卡片、滚动和高动态由受控面板产生。每 100 ms 触发一次数字事件，测量末尾 200 ms 只等待回显。回显从主控发送前算至画面首次实际呈现，"
             "未测物理鼠标、系统输入投递、任意应用响应或面板扫描。",
             "基线沿用 Node TLS。最新帧和分块分别单独启用，组合组同时启用二者。原生 TLS 与 QUIC 使用同一网络框架，"
             "QUIC 采用持久单可靠流。编解码、网络和呈现阶段有重叠，分段耗时不相加。"]
    if incomplete:
        lines.extend(["", "**本次仅有连续前缀，不能据此判定完整方案的收益。**"])
    if profile == "pilot":
        lines.extend(["", "**短试只有一轮，主要用于验证链路，尾部分位数不稳定。**"])
    lines.extend(["", "各行以实验号、场景号、正反轮次、目标 FPS、场景及组别定位。"
                  "比较只取同轮、同目标帧率、同场景、同稳定绘制尺寸的两组。差值为实验组减参照组，时间单位为 ms，"
                  "CPU 和清晰度差值为百分点。分位数逐场景保留，未把分位数平均或当成合并分布。",
                  "分布列格式为样本数 · P50 / P95 / P99 / 最大值。† 表示不足 20 个样本，P95、P99 需谨慎。"
                  "‡ 表示不足 100 个样本，P99 需谨慎。未测项保留为 —。"])
    if not incomplete and profile != "pilot":
        table(lines, "正反两轮对照", ["目标 FPS", "场景", "比较", "回显 P95", "可见帧龄 P95",
                                    "呈现 FPS", "发送 Mbps", "主机 CPU", "实际触发次数"], paired_view(rows))
        lines.extend(["", "每格为正序 / 反序两次差值。两轮方向相反的结果须复测，方向一致也不代表具有统计显著性。"
                      "末列为实验组的补丁帧数或额外限流次数，组合列按补丁帧数＋额外限流次数给出。"
                      "组间绘制尺寸、采样时长或统计完整性不符时不作比较。回显有漏发、登记失败、覆盖低于 90%，"
                      "或可见帧龄对应的校时、有效时长覆盖低于 95%、80%，或分位数样本不足 20 个时，对应差值留空。"])
    table(lines, "同轮差值", ["场次", "参照", "呈现 FPS", "发送 Mbps", "主机 CPU", "主控 CPU",
                           "帧间隔 P95", "帧龄 P95", "可见帧龄 P95", "回显 P95", "GPU P95",
                           "对比度 P50", "备注"], deltas(rows))
    table(lines, "吞吐与资源", ["场次", "绘制像素", "主机 / 主控 ms", "采集 FPS", "发送 FPS", "接收 FPS",
                              "解码 FPS", "呈现 FPS", "发送 / 接收 Mbps", "主机 / 主控 CPU %"],
          ([row_label(p), " × ".join(map(str, p.size())) if p.size() else "—",
            num(p.h["ms"])+" / "+num(p.v["ms"]), num(p.rate("captured", True)), num(p.rate("sent", True)),
            num(p.rate("received")), num(p.rate("decoded")), num(p.rate("presented")),
            num(p.mbps(True))+" / "+num(p.mbps()),
            num(p.host["cpuPct"])+" / "+num(p.viewer["cpuPct"])] for p in rows))
    lines.extend(["", "带宽只含视频有效载荷与应用帧头，未包含 TLS、QUIC 和链路开销。CPU 是各端主进程的 CPU 时间与墙钟时间之比，"
                  "100% 对应一个逻辑核。GPU 列记录主控 Metal 命令耗时，不能换算为整机 GPU 利用率。"])
    table(lines, "覆盖率与限制", ["场次", "发送 / 应用 / 回显", "漏时隙 / 未登记", "回显 %", "校时 %", "可见 ms", "无效区间", "限制"],
          ([row_label(p), f"{p.vc['pulseSent']} / {p.hc['pulseApplied']} / {p.vc['echoed']}",
            f"{p.vc['pulseMissedSlots']} / {p.vc['pulseFailures']}",
            num(p.v["echoCoverage"]*100 if "echoCoverage" in p.v else None),
            num(p.v["clockCoverage"]*100 if "clockCoverage" in p.v else None),
            num(p.v["visibleDurationMs"]), p.vc["partialIntervals"], p.warnings()] for p in rows))
    lines.extend(["", "回显覆盖率分母为已登记事件数，末尾未呈现的事件计入缺失。校时覆盖率分母为有效呈现数。"
                  "回显低于 90%、校时低于 95%、有效可见时长低于 80% 时提示风险，均为分析提示阈值。"
                  "帧龄由校时估算，可见帧龄按实际停留时间加权，仅包括可校时且不超过 500 ms 的已闭合区间。"
                  "清晰度为标记区明暗细线的对比度百分比，不能替代文字主观评价。"])
    for title, source, columns in (
            ("呈现与反馈", "vs", [("frameIntervalMs", "帧间隔"), ("frameAgeMs", "帧龄"),
                                ("visibleAgeMs", "可见帧龄"), ("echoMs", "事件回显"), ("sharpness", "细线对比度 %")]),
            ("主机分段", "hs", [("captureMs", "显示至采集"), ("admissionMs", "采集至提交"), ("hevcMs", "HEVC 编码"),
                              ("writeMs", "编码至写出"), ("ackMs", "编码至确认"), ("unacked", "未确认帧数")]),
            ("主控分段", "vs", [("assemblyMs", "组帧"), ("hevcDecodeMs", "HEVC 解码"), ("patchDecodeMs", "分块解码"),
                              ("decodeToPresentMs", "解码至呈现"), ("renderMs", "提交至呈现"), ("gpuMs", "GPU 命令")]),
            ("网络与绘制", "vs", [("rttMs", "视频往返"), ("clockUncertaintyMs", "校时半往返"),
                                ("drawableW", "绘制宽度 px"), ("drawableH", "绘制高度 px")]),
            ("分块决策", "hs", [("tileCompareMs", "比较与打包"), ("tileCount", "候选块数"),
                              ("deliveryMBps", "估计吞吐 MB/s")])):
        table(lines, title, ["场次"]+[name for _, name in columns],
              ([row_label(p)]+[summary(getattr(p, source).get(key)) for key, _ in columns] for p in rows))
    for title, source, columns in (
            ("发送与替换计数", "hc", [("captured", "采集"), ("replaced", "替换"), ("codecDropped", "编码丢弃"),
                                    ("stillRepairs", "静止补帧"), ("hevc", "HEVC"), ("keyframes", "关键帧"), ("sent", "发送")]),
            ("最新帧策略计数", "hc", [("creditBlockedCandidates", "受限候选"), ("creditReplaced", "受限后被替换"),
                                    ("extraBlocked", "额外限流"), ("vtBlocked", "编码在途受限"),
                                    ("pressureEntries", "进入压力状态"), ("staleReplaced", "过期替换"),
                                    ("tailAllowed", "尾帧放行")]),
            ("分块计数", "hc", [("tileAttempts", "尝试"), ("tileIdentical", "相同"), ("tileFallback", "回退"),
                              ("tileCostFallback", "成本回退"), ("tileZlib", "压缩"), ("patches", "分块帧"),
                              ("tileRawBytes", "变化块原始字节"), ("patchBytes", "分块载荷字节")]),
            ("接收与丢弃计数", "vc", [("received", "接收"), ("patches", "分块帧"), ("decoded", "解码"),
                                    ("decoderDropped", "解码丢弃"), ("skippedPresent", "呈现前覆盖"),
                                    ("presented", "已呈现"), ("latePresent", "迟到"), ("duplicatePresent", "重复"),
                                    ("invalidPresent", "无效")])):
        table(lines, title, ["场次"]+[name for _, name in columns],
              ([row_label(p)]+[getattr(p, source).get(key, 0) for key, _ in columns] for p in rows))
    lines.extend(["", "原生计数按事件递增，未触发时为 0。采集替换、编码/解码丢弃、呈现前覆盖互不等价。"
                  "阶段边界允许在途帧，收发计数差不能直接解释为网络丢包。"])
    return "\n".join(lines)+"\n"


def csv_report(rows):
    """One matched scenario per row. Publish only enums and whitelisted aggregates."""
    stream = io.StringIO(newline="")
    output = csv.writer(stream, lineterminator="\n")
    columns = ["trial", "block", "scene", "group", "targetFps", "width", "height",
               "drawableWidth", "drawableHeight", "captureFps", "sendFps", "receiveFps", "decodeFps",
               "presentFps", "sendMbps", "receiveMbps", "hostCpuPct", "viewerCpuPct", "limitations"]
    roles = ("host", "viewer")
    counters = {"host": sorted({k for p in rows for k in p.hc}),
                "viewer": sorted({k for p in rows for k in p.vc})}
    distributions = {"host": sorted(HOST_SAMPLES), "viewer": sorted(VIEWER_SAMPLES)}
    quantities = ("n", "sum", "p50", "p95", "p99", "max")
    scalar = ("ms", "visibleDurationMs", "echoCoverage", "clockCoverage")
    for role in roles:
        columns.extend(f"{role}.{key}" for key in scalar)
        columns.extend(f"{role}.count.{key}" for key in counters[role])
        columns.extend(f"{role}.{key}.{q}" for key in distributions[role] for q in quantities)
    output.writerow(columns)
    for p in rows:
        spec = p.spec
        row = [spec.trial, spec.block, SCENES[spec.phase-1], GROUPS[spec.group], spec.fps,
               p.viewer["width"], p.viewer["height"], *(p.size() or ("", "")),
               p.rate("captured", True), p.rate("sent", True), p.rate("received"), p.rate("decoded"),
               p.rate("presented"), p.mbps(True), p.mbps(), p.host["cpuPct"], p.viewer["cpuPct"], p.warnings()]
        for role, m in zip(roles, (p.h, p.v)):
            row.extend(m.get(key, "") for key in scalar)
            row.extend(m["counts"].get(key, 0) for key in counters[role])
            row.extend(m["samples"].get(key, {}).get(q, "") for key in distributions[role] for q in quantities)
        output.writerow(row)
    return stream.getvalue()


def bounded_lines(stream):
    while True:
        line = stream.readline(MAX_LINE+1)
        if not line:
            return
        yield line


def main():
    parser = argparse.ArgumentParser(description="核对一组无屏双机实验并生成中文 Markdown")
    parser.add_argument("host", type=Path)
    parser.add_argument("viewer", type=Path)
    parser.add_argument("--profile", choices=PROFILES)
    parser.add_argument("--csv", action="store_true", help="导出逐场景 CSV，缺失的时延留空")
    parser.add_argument("--partial", action="store_true", help="只读同一个方案的配对连续前缀")
    parser.add_argument("-o", "--output", type=Path, help="新建报告文件，默认输出到标准输出")
    args = parser.parse_args()
    try:
        require(all(p.is_file() and not p.is_symlink() for p in (args.host, args.viewer))
                and not args.host.samefile(args.viewer), "须提供两个独立的普通文件")
        with args.host.open("rb") as h, args.viewer.open("rb") as v:
            name, rows = pair_rows(bounded_lines(h), bounded_lines(v), args.profile, args.partial)
            result = csv_report(rows) if args.csv else report(name, rows)
        if args.output:
            with args.output.open("x", encoding="utf-8-sig" if args.csv else "utf-8", newline="") as stream:
                stream.write(result)
        else:
            sys.stdout.write(result)
    except ValueError as error:
        parser.error(str(error))
    except OSError:
        parser.error("文件不可读或输出文件已存在")


if __name__ == "__main__":
    main()
