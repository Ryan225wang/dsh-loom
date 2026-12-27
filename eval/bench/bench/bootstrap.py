"""配对 bootstrap：给「observation − 对话轮」的非对抗 ΔF1 一个置信区间。

逐题配对（按 sample_id + question），只保留 cat1-4。Δ 的 95% CI 由重采样题目得到，
不假设正态。纯只读，不碰任何库。

用法：
    python bootstrap.py preds.dlg-multi.reader-*.json preds.obs-multi.reader-*.json
"""

import json
import random
import sys
import types
from collections import defaultdict

_stub = types.ModuleType("bert_score")
_stub.score = lambda *a, **k: (_ for _ in ()).throw(RuntimeError("bert_score 未安装（本评测不需要）"))
sys.modules.setdefault("bert_score", _stub)
sys.path.insert(0, "official")
from evaluation import eval_question_answering  # noqa: E402

NONADV = (1, 2, 3, 4)
random.seed(20261203)


def per_item(path):
    qas = json.load(open(path, encoding="utf-8"))
    f1s, _, _ = eval_question_answering(qas, eval_key="prediction", metric="f1")
    # 同一会话里存在重复 question 文本（1980 题里有 12 条），用出现次数做后缀保证逐题配对。
    seen = defaultdict(int)
    out = {}
    for q, f in zip(qas, f1s):
        base = (q["sample_id"], q["question"])
        idx = seen[base]
        seen[base] += 1
        out[(base[0], base[1], idx)] = (int(q["category"]), f, q["sample_id"])
    return out


def boot(deltas, n=5000):
    m = []
    k = len(deltas)
    for _ in range(n):
        s = 0.0
        for _ in range(k):
            s += deltas[random.randrange(k)]
        m.append(s / k)
    m.sort()
    return m[int(0.025 * n)], m[int(0.975 * n)]


def main(paths):
    if len(paths) != 2:
        print(__doc__)
        sys.exit(2)
    dlg, obs = per_item(paths[0]), per_item(paths[1])
    keys = [k for k in obs if k in dlg]
    print(f"配对题数 {len(keys)}（两臂交集）")
    missing = len(obs) - len(keys)
    if missing:
        print(f"⚠ 有 {missing} 题在基线里找不到")

    for label, pred in [("全部", lambda k: True), ("非对抗", lambda k: obs[k][0] in NONADV),
                        ("conv-26", lambda k: obs[k][2] == "conv-26"),
                        ("非 conv-26", lambda k: obs[k][2] != "conv-26")]:
        ks = [k for k in keys if pred(k)]
        if not ks:
            continue
        deltas = [obs[k][1] - dlg[k][1] for k in ks]
        mean = sum(deltas) / len(deltas)
        lo, hi = boot(deltas)
        print(f"{label:<10} n={len(ks):>5}  meanΔF1={mean * 100:+.2f}  95%CI=[{lo * 100:+.2f}, {hi * 100:+.2f}]")

    # 按 sample 的 Δ（非对抗）也列一下，看是否每个会话都为正
    print("\n按 sample（非对抗 ΔF1）：")
    by = defaultdict(list)
    for k in keys:
        if obs[k][0] in NONADV:
            by[obs[k][2]].append(obs[k][1] - dlg[k][1])
    for s in sorted(by):
        d = by[s]
        print(f"  {s:<8} n={len(d):>4}  Δ={sum(d) / len(d) * 100:+.2f}")


if __name__ == "__main__":
    main(sys.argv[1:])