#!/usr/bin/env python3
"""Check and reduce the three-round, six-second dual-Mac transport run.

With no arguments, regenerate both documents from work/lan/wire-real.jsonl.
Use --check alone to reproduce the report from the published CSV, or supply
the original JSONL alongside --check to compare both published files.
"""
import argparse
import csv
import hashlib
import io
import json
import math
from pathlib import Path
import re
import statistics
import sys


ROOT = Path(__file__).resolve().parents[3]
RAW = ROOT / "work/lan/wire-real.jsonl"
CSV = ROOT / "docs/mac-flash-transport.csv"
REPORT = ROOT / "docs/mac-flash-transport.md"
PATHS = ("node", "tls", "quic")
LABEL = dict(node="Node TLS", tls="原生 TLS", quic="原生 QUIC")
# Same whole-packet sizes, pacing and credit as lan-probe.cjs. Not a decoder.
RATES = {60: (60, 125000, 3), 120: (100, 104167, 5)}
SCHEDULE = ("trial", "round", "path", "fps", "targetMbps", "frameBytes",
            "credit", "warmupFrames", "targetFrames")
COUNTS = ("frames", "sentFrames", "videoBytes", "writePressure",
          "peakUnacked", "creditWaits", "missedSlots", "ackN")
TIMING = ("elapsedMs", "cpuPct", "pressureMs", "deliveredMbps", "deliveredFps")
ACK = ("ackP50Ms", "ackP95Ms", "ackP99Ms", "ackMaxMs")
SIDES = ("sender", "receiver")
COLUMNS = (*SCHEDULE, "host_connectMs", "viewer_connectMs", *(
    side + "_" + k for side in SIDES
    for k in (*COUNTS, *TIMING, *(ACK if side == "sender" else ()))))
INT_COLS = {*SCHEDULE, *(side + "_" + k for side in SIDES for k in COUNTS)} - {"path"}


def require(cond, why):
    if not cond:
        raise ValueError(why)


def objects(pairs):
    d = dict(pairs)
    require(len(d) == len(pairs), "JSON 存在重复键")
    return d


def read_bounded(filename):
    with filename.open("rb") as source:
        b = source.read(131073)
    require(len(b) <= 131072, "输入超过 128 KiB")
    return b.decode("utf-8")


def exact(obj, keys):
    require(type(obj) is dict and set(obj) == set(keys), "缺少字段或存在未批准字段")


def flatten(row):
    exact(row, (*SCHEDULE, "type", "ok", "phase", "host", "viewer", *SIDES))
    require(row["type"] == "trial" and row["ok"] is True and row["phase"] == "steady",
            "存在失败、预热或未完成试验")
    out = {k: row[k] for k in SCHEDULE}
    for side in ("host", "viewer"):
        exact(row[side], ("code", "connectMs"))
        require(row[side]["code"] == "ok", "连接未成功")
        out[side + "_connectMs"] = row[side]["connectMs"]
    for side in SIDES:
        stats = row[side]
        exact(stats, ("code", *COUNTS, *TIMING, *ACK))
        require(stats["code"] == "ok", "传输未成功")
        for k in (*COUNTS, *TIMING, *ACK):
            if side == "receiver" and k in ACK:
                require(stats[k] is None, "接收端不应生成 ACK 分位数")
            else:
                out[side + "_" + k] = stats[k]
    return out


def from_raw(text):
    lines = text.splitlines()
    require(len(lines) == 19 and all(0 < len(s) <= 4096 for s in lines), "应为 18 个试验和一个结束标记")
    rows = [json.loads(s, object_pairs_hook=objects) for s in lines]
    end = rows.pop()
    exact(end, ("type", "quick", "allPassed", "trials"))
    require(end["type"] == "finished" and end["quick"] is False and end["allPassed"] is True
            and type(end["trials"]) is int and end["trials"] == 18, "结束标记不符合正式试验")
    return validate([flatten(r) for r in rows])


def from_csv(text):
    reader = csv.reader(io.StringIO(text), strict=True)
    require(next(reader, []) == list(COLUMNS), "CSV 表头不一致")
    parsed = []
    for cells in reader:
        require(len(cells) == len(COLUMNS), "CSV 列数不一致")
        row = dict(zip(COLUMNS, cells))
        for k, v in row.items():
            if k != "path":
                require(re.fullmatch(r"[0-9]{1,10}(?:\.[0-9]{1,3})?", v), "CSV 数值不合法")
                row[k] = int(v) if k in INT_COLS else float(v)
        parsed.append(row)
    return validate(parsed)


def planned():
    trial = 0
    for i in range(3):
        rotated = PATHS[i:] + PATHS[:i]
        for fps in ([120, 60] if i == 1 else [60, 120]):
            for p in (rotated if fps == 60 else rotated[::-1]):
                trial += 1
                yield trial, i + 1, p, fps, *RATES[fps], fps, fps * 6


def validate(rows):
    require(len(rows) == 18, "组数不符")
    for row, expected in zip(rows, planned()):
        exact(row, COLUMNS)
        require(tuple(row[k] for k in SCHEDULE) == expected, "试验顺序、档位或负载参数不符")
        for k, x in row.items():
            if k in INT_COLS:
                require(type(x) is int and 0 <= x < 10**10, "计数器越界")
            elif k != "path":
                require(type(x) in (int, float) and 0 <= x < 10**6 and math.isfinite(x)
                        and round(x, 3) == x, "测量值无效")
        for k in ("host_connectMs", "viewer_connectMs"):
            require(0 < row[k] < 60000, "建连耗时无效")
        n = row["targetFrames"]
        for side in SIDES:
            def value(key):
                return row[side + "_" + key]
            require(value("frames") == value("sentFrames") == n and
                    value("videoBytes") == n * row["frameBytes"] and
                    value("ackN") == (n if side == "sender" else 0), "帧数、字节或 ACK 数矛盾")
            require(value("writePressure") <= n and value("pressureMs") <= value("elapsedMs")
                    and (value("writePressure") > 0 or value("pressureMs") == 0), "写背压异常")
            require((1 <= value("peakUnacked") <= row["credit"]) if side == "sender"
                    else value("peakUnacked") == value("creditWaits") == value("missedSlots") == 0,
                    "在途或调度计数异常")
            # Both derived rates were independently rounded to 0.001.
            b = row["frameBytes"] * 8 / 1e6
            require(value("deliveredFps") > 0 and value("deliveredMbps") > 0 and
                    abs(value("deliveredMbps") - value("deliveredFps") * b) <= .000501 * (1 + b),
                    "交付速率与应用字节不一致")
            require(1000 * (n - 1) / (value("deliveredFps") + .0005) <= value("elapsedMs") + .0005
                    and value("elapsedMs") <= 17001, "交付时间窗越界")
        q = [row["sender_" + k] for k in ACK]
        require(0 < q[0] <= q[1] <= q[2] <= q[3] <= row["sender_elapsedMs"], "ACK 分位数不单调")
    return rows


def as_csv(rows):
    result = io.StringIO(newline="")
    writer = csv.writer(result, lineterminator="\n")
    writer.writerow(COLUMNS)
    for row in rows:
        writer.writerow(row[k] if k in INT_COLS or k == "path" else f"{row[k]:.3f}" for k in COLUMNS)
    return result.getvalue()


def median(group, key):
    return statistics.median(r[key] for r in group)


def report(rows, published):
    groups = {(fps, p): [r for r in rows if r["fps"] == fps and r["path"] == p]
              for fps in RATES for p in PATHS}

    def delta(fps, p, ref, key):
        return median(groups[fps, p], key) - median(groups[fps, ref], key)

    def compare(ref, key):
        return " / ".join(f"{delta(fps, 'quic', ref, key):+.3f}" for fps in RATES)

    def fmt(g, *keys):
        return " / ".join(f"{median(g, k):.3f}" for k in keys)

    ack_n = sum(r["sender_ackN"] for r in rows)
    payload = sum(r["receiver_videoBytes"] for r in rows)
    mixed = all(delta(f, "quic", "node", "sender_" + k) * sign > 0 for f in RATES
                for k, sign in (("ackP50Ms", 1), ("ackP95Ms", 1), ("ackP99Ms", -1)))
    wins = [sum(a["sender_ackP95Ms"] < b["sender_ackP95Ms"]
                for a, b in zip(groups[f, "quic"], groups[f, "node"])) for f in RATES]
    verdict = ("**暂不建议用 QUIC 替换默认传输。** 相比 Node TLS，QUIC 在两档的 P99 都有下降，P50 和 P95 都变长。"
               if mixed else "**本轮分位数有变化，请结合下表和实际桌面复验。**")
    lines = [
        "# 双机加密传输对照",
        "",
        verdict + f"按相同轮次配对，QUIC 的 P95 在 60 档有 {wins[0]}/3 轮低于 Node，在 120 档有 {wins[1]}/3 轮低于 Node。",
        "",
        f"[双机探针](../scripts/mac-perf/flash/lan-probe.cjs)共完成 18 组，每组建连后在同一条流上预热 1 秒，再用 6 秒的目标帧数计量。"
        f"稳态共核验 {ack_n:,} 帧和同等数量的 ACK，收到 {payload:,} 个应用数据字节。三轮交错，每轮变换先后顺序。",
        "",
        "## 交付时间和吞吐",
        "",
        "从发送进程写入前，计到接收端收齐并校验整帧、发回 8 字节 ACK 且发送端验收完毕。时间包含两个方向、排队和进程调度。"
        "逐次计算最近秩分位数，再取同档同路径三次测量的中位数。未合并原始帧样本。单位为毫秒。",
        "",
        "| 目标帧/秒 | 路径 | ACK 总数 | P50 | P95 | P99 | 三轮 P95 范围 | 接收 Mbps | 接收帧/秒 |",
        "| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for (fps, p), g in groups.items():
        p95 = [r["sender_ackP95Ms"] for r in g]
        parts = [str(fps), LABEL[p], str(sum(r["sender_ackN"] for r in g)),
                 *(fmt(g, "sender_" + k) for k in ACK[:3]),
                 f"{min(p95):.3f}–{max(p95):.3f}", fmt(g, "receiver_deliveredMbps"),
                 fmt(g, "receiver_deliveredFps")]
        lines.append("| " + " | ".join(parts) + " |")
    lines += [
        "",
        "### 路径差异",
        "",
        "下表按 60 档 / 120 档给出两组中位数之差。时间增加为正。原生 TLS 和 QUIC 共用原生网络框架、进程内转发和本地套接字，"
        "更接近只换协议的比较。Node 与原生 TLS 的差异还包含运行时及队列开销。",
        "",
        "| 比较 | ΔP50（ms） | ΔP95（ms） | ΔP99（ms） |",
        "| --- | ---: | ---: | ---: |",
    ]
    for ref in ("node", "tls"):
        diff = [compare(ref, "sender_" + k) for k in ACK[:3]]
        lines.append(f"| QUIC 减 {LABEL[ref]} | " + " | ".join(diff) + " |")
    lines += [
        "",
        "## 资源和启动开销",
        "",
        "CPU 与建连时间依次为发送端 / 接收端。除最后一列外均取三轮中位数。CPU 使用各探针进程的用户与系统时间，满一个逻辑核为 100%，"
        "不覆盖独立系统服务。每组重新建立数据连接。耗时含监听、端口通告等待和认证，不含最初的 SSH 与控制 TLS 建立，不能当作纯协议握手耗时。",
        "",
        "| 目标帧/秒 | 路径 | CPU（%） | 建连（ms） | 发送端写背压次数 | 发送端累计背压（ms） | 峰值在途帧（三轮最高） |",
        "| ---: | --- | ---: | ---: | ---: | ---: | ---: |",
    ]
    for (fps, p), g in groups.items():
        parts = [str(fps), LABEL[p], fmt(g, "sender_cpuPct", "receiver_cpuPct"),
                 fmt(g, "host_connectMs", "viewer_connectMs"), str(median(g, "sender_writePressure")),
                 fmt(g, "sender_pressureMs"), str(max(r["sender_peakUnacked"] for r in g))]
        lines.append("| " + " | ".join(parts) + " |")
    missed = sum(r["sender_missedSlots"] for r in rows)
    waits = sum(r["sender_creditWaits"] for r in rows)
    first = "、".join(f"{LABEL[p]} {groups[60, p][0]['host_connectMs']:.3f} / "
                      f"{groups[60, p][0]['viewer_connectMs']:.3f}" for p in PATHS)
    lines += [
        "",
        f"各路径首次建连耗时为 {first} ms。首次均在 60 档，顺序固定，不能据此推定稳定的启动差异。",
        "",
        f"60 和 120 档分别限制最多 3 和 5 帧在途。18 组累计等待在途额度 {waits} 次，错过完整发送时隙 {missed} 个。"
        "背压计数指 Node 的写入返回 false，受流的缓冲水位影响。原生路径另有套接字和网络框架排队，零次写背压不表示零排队。",
        "",
        "## 适用边界",
        "",
        "- 两档按 4K 串流的量级发送固定字节样本，分别为每帧 125,000 和 104,167 字节，约 60 和 100 Mbps。接收吞吐按首帧至末帧的有效间隔计算，"
        "包括帧内 8 字节探针头，不计传输协议头、加密开销与反向 ACK。未测带宽上限。",
        "- 各路径均为持久可靠单流，QUIC 本轮未验证多流或不可靠数据报。应用层全部交付不能证明底层没有丢包、重传或队头阻塞。",
        "- 只有三轮，调度和局域网抖动会影响尾部。没有采集、编码、解码、上屏和真实键鼠输入，也没有模拟 HEVC 帧大小突变。"
        "这些 ACK 结果不能换算为鼠标到画面的延迟、呈现帧率、画质或 GPU 负载。",
        "",
        "## 核验和复算",
        "",
        "[18 组逐次测量](mac-flash-transport.csv)只保留路径枚举与数值。发送端 delivered 字段按收到 ACK 的时刻统计，"
        "接收端按收到完整数据帧的时刻统计。接收端 sentFrames 为发回的 ACK 数，ackN 为零。"
        "程序检查序次、两端计数、固定载荷、速率、分位数及结束标记，失败时拒绝发布。"
        "只有汇总数据，无法从 CSV 重新估计单轮的原始分位数。",
        "",
        "在仓库根目录仅凭 CSV 核对本报告。",
        "",
        "```sh",
        "python3 -IB scripts/mac-perf/flash/lan-summary.py --check",
        "```",
        "",
        "保留原始 JSONL 时，可对照全部记录或重新生成 CSV 与报告。只接受探针默认的三种路径和顺序，三轮、每组 6 秒。",
        "",
        "```sh",
        "python3 -IB scripts/mac-perf/flash/lan-summary.py work/lan/wire-real.jsonl --check",
        "python3 -IB scripts/mac-perf/flash/lan-summary.py work/lan/wire-real.jsonl",
        "```",
        "",
        "CSV SHA-256 为 " + "`" + hashlib.sha256(published).hexdigest() + chr(96) + "。",
        "",
    ]
    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser(description="检查并复现双机传输三轮对照报告")
    parser.add_argument("jsonl", nargs="?", type=Path, help="lan-probe 的正式 NDJSON")
    parser.add_argument("--check", action="store_true", help="只做逐字节核验，不改文件")
    args = parser.parse_args()
    if args.check and args.jsonl is None:
        rows = from_csv(read_bounded(CSV))
    else:
        src = args.jsonl or RAW
        require(src.resolve() not in {CSV.resolve(), REPORT.resolve()}, "输入与输出路径重合")
        rows = from_raw(read_bounded(src))
    csv_bytes = as_csv(rows).encode("utf-8")
    report_bytes = report(rows, csv_bytes).encode("utf-8")
    for target in (CSV, REPORT):
        require(not target.is_symlink(), "不写入符号链接")
    if args.check:
        require(read_bounded(CSV).encode("utf-8") == csv_bytes, "CSV 不一致")
        require(read_bounded(REPORT).encode("utf-8") == report_bytes, "Markdown 不一致")
    else:
        CSV.write_bytes(csv_bytes)
        REPORT.write_bytes(report_bytes)
    print("已核对 18 组传输记录，共", sum(r["sender_ackN"] for r in rows), "个 ACK。")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, csv.Error, RecursionError) as exc:
        reason = str(exc) if type(exc) is ValueError and not isinstance(exc, json.JSONDecodeError) else "输入或输出无效"
        sys.exit("核验失败，" + reason)
