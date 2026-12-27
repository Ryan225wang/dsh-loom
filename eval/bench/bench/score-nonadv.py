"""在官方判分之外，补一个「非对抗 4 类」加权 F1。

动机：官方 F1 里 cat5（对抗）是靠「输出 no information available」得分的规则分，
它会把总分抬高。判断 observation 层到底有没有用，必须把 cat5 剔掉再看。

实现：不重新实现打分——直接调用官方 evaluation.eval_question_answering 拿逐题 F1，
再按 category 过滤/汇总。非对抗 F1 = cat 1-4 的逐题 F1 均值（等价于按题数加权）。

用法：
    python score-nonadv.py preds.dlg-multi.reader-*.json preds.obs-multi.reader-*.json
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

CAT = {1: "多跳", 2: "时序", 3: "开放域", 4: "单跳", 5: "对抗"}
NONADV = (1, 2, 3, 4)


def score(path):
    qas = json.load(open(path, encoding="utf-8"))
    f1s, _, recalls = eval_question_answering(qas, eval_key="prediction", metric="f1")
    by_cat = defaultdict(list)
    rec_by_cat = defaultdict(list)
    for q, f, r in zip(qas, f1s, recalls):
        c = int(q["category"])
        by_cat[c].append(f)
        rec_by_cat[c].append(r)
    n = len(f1s)
    mean = sum(f1s) / max(1, n)

    nonadv = [f for q, f in zip(qas, f1s) if int(q["category"]) in NONADV]
    nonadv_rec = [r for q, r in zip(qas, recalls) if int(q["category"]) in NONADV]
    adv = [f for q, f in zip(qas, f1s) if int(q["category"]) == 5]

    arm = os.path.basename(path).replace(".json", "")
    return {
        "arm": arm,
        "n": n,
        "f1": round(mean, 4),
        "recall": round(sum(recalls) / max(1, n), 4),
        "nonadv_n": len(nonadv),
        "nonadv_f1": round(sum(nonadv) / max(1, len(nonadv)), 4),
        "nonadv_recall": round(sum(nonadv_rec) / max(1, len(nonadv_rec)), 4),
        "adv_n": len(adv),
        "adv_f1": round(sum(adv) / max(1, len(adv)), 4),
        "byCat": {
            CAT[c]: {
                "n": len(v),
                "f1": round(sum(v) / max(1, len(v)), 4),
                "recall": round(sum(rec_by_cat[c]) / max(1, len(v)), 4),
            }
            for c, v in sorted(by_cat.items())
        },
    }


def main(paths):
    rows = [score(p) for p in paths]
    print(f"{'臂':<46} {'n':>5} {'F1':>7} {'recall':>7} {'非对抗n':>6} {'非对抗F1':>8} {'对抗F1':>7}")
    for r in rows:
        print(f"{r['arm']:<46} {r['n']:>5} {r['f1']:>7.4f} {r['recall']:>7.4f} "
              f"{r['nonadv_n']:>6} {r['nonadv_f1']:>8.4f} {r['adv_f1']:>7.4f}")

    print()
    for r in rows:
        print(f"{r['arm']}")
        print("  " + "  ".join(
            f"{k}: n={v['n']} F1={v['f1']:.4f} R={v['recall']:.4f}" for k, v in r["byCat"].items()
        ))

    if len(rows) == 2:
        a, b = rows
        print()
        print("Δ = 第二臂 − 第一臂")
        print(f"  总 F1        {(b['f1'] - a['f1']) * 100:+.2f}")
        print(f"  非对抗 F1    {(b['nonadv_f1'] - a['nonadv_f1']) * 100:+.2f}   （n={b['nonadv_n']}）")
        print(f"  对抗 F1      {(b['adv_f1'] - a['adv_f1']) * 100:+.2f}")
        for k in ["多跳", "时序", "开放域", "单跳"]:
            if k in a["byCat"] and k in b["byCat"]:
                d = b["byCat"][k]["f1"] - a["byCat"][k]["f1"]
                print(f"  {k:<6} {d * 100:+.2f}")

    out = "nonadv-scores.json"
    merged = {}
    if os.path.exists(out):
        try:
            merged = json.load(open(out, encoding="utf-8"))
        except Exception:
            merged = {}
    for r in rows:
        merged[r["arm"]] = r
    json.dump(merged, open(out, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    print(f"\n已写入 {out}")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(2)
    main(sys.argv[1:])