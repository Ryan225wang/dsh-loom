"""分会话拆开看：observation 臂 vs 对话轮臂，逐 sample 的官方 F1 与非对抗 F1。

用途：确认全量 Δ 不是被某个会话拉出来的，同时给出「抽取覆盖率 → 实际评测题数」的对应关系。

用法：
    python score-by-sample.py preds.obs-multi.reader-*.json preds.dlg-multi.reader-*.json
"""

import json
import os
import sys
import types
from collections import defaultdict

_stub = types.ModuleType("bert_score")
_stub.score = lambda *a, **k: (_ for _ in ()).throw(RuntimeError("bert_score 未安装（本评测不需要）"))
sys.modules.setdefault("bert_score", _stub)
sys.path.insert(0, "official")
from evaluation import eval_question_answering  # noqa: E402

DATA = "data/locomo10.json"
NONADV = (1, 2, 3, 4)


def per_arm(path):
    qas = json.load(open(path, encoding="utf-8"))
    f1s, _, recalls = eval_question_answering(qas, eval_key="prediction", metric="f1")
    rows = defaultdict(lambda: {"f1": [], "rec": [], "non": [], "cats": defaultdict(int)})
    for q, f, r in zip(qas, f1s, recalls):
        s = q["sample_id"]
        rows[s]["f1"].append(f)
        rows[s]["rec"].append(r)
        if int(q["category"]) in NONADV:
            rows[s]["non"].append(f)
        rows[s]["cats"][int(q["category"])] += 1
    return qas, rows


def main(paths):
    if len(paths) != 2:
        print(__doc__)
        sys.exit(2)
    obs_qas, obs = per_arm(paths[0])
    _, dlg = per_arm(paths[1])
    totals = {}
    for c in json.load(open(DATA, encoding="utf-8")):
        totals[c["sample_id"]] = len(c["qa"])

    print(f"{'sample':<9} {'总QA':>5} {'评测QA':>6} {'obsF1':>7} {'dlgF1':>7} {'ΔF1':>7} "
          f"{'obs非对抗':>9} {'dlg非对抗':>9} {'Δ非对抗':>8}")
    agg = {"n": 0, "obsF1": [], "dlgF1": [], "obsN": [], "dlgN": []}
    out = {}
    for s in totals:
        o, d = obs.get(s), dlg.get(s)
        if not o or not d:
            print(f"{s:<9} {totals[s]:>5} {0:>6}     未评测")
            continue
        of1 = sum(o["f1"]) / len(o["f1"])
        df1 = sum(d["f1"]) / len(d["f1"]) if d["f1"] else 0
        on = sum(o["non"]) / len(o["non"]) if o["non"] else 0
        dn = sum(d["non"]) / len(d["non"]) if d["non"] else 0
        print(f"{s:<9} {totals[s]:>5} {len(o['f1']):>6} {of1:>7.4f} {df1:>7.4f} {of1 - df1:>+7.4f} "
              f"{on:>9.4f} {dn:>9.4f} {on - dn:>+8.4f}")
        agg["n"] += len(o["f1"])
        agg["obsF1"] += o["f1"]
        agg["dlgF1"] += d["f1"]
        agg["obsN"] += o["non"]
        agg["dlgN"] += d["non"]
        out[s] = {
            "qa_total": totals[s], "qa_eval": len(o["f1"]),
            "obs": {"f1": round(of1, 4), "nonadv": round(on, 4), "recall": round(sum(o["rec"]) / len(o["rec"]), 4)},
            "dlg": {"f1": round(df1, 4), "nonadv": round(dn, 4), "recall": round(sum(d["rec"]) / len(d["rec"]), 4)},
        }

    def m(xs):
        return sum(xs) / max(1, len(xs))

    print()
    print(f"合计评测 {agg['n']} 题")
    print(f"  obs F1 {m(agg['obsF1']):.4f}  dlg F1 {m(agg['dlgF1']):.4f}  Δ {(m(agg['obsF1']) - m(agg['dlgF1'])) * 100:+.2f}")
    print(f"  obs 非对抗 {m(agg['obsN']):.4f}  dlg 非对抗 {m(agg['dlgN']):.4f}  Δ {(m(agg['obsN']) - m(agg['dlgN'])) * 100:+.2f}")

    out["_total"] = {
        "qa_eval": agg["n"],
        "obs_f1": round(m(agg["obsF1"]), 4), "dlg_f1": round(m(agg["dlgF1"]), 4),
        "obs_nonadv": round(m(agg["obsN"]), 4), "dlg_nonadv": round(m(agg["dlgN"]), 4),
    }
    json.dump(out, open("by-sample.json", "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    print("\n已写入 by-sample.json")


if __name__ == "__main__":
    main(sys.argv[1:])