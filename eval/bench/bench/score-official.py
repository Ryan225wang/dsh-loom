"""用 LoCoMo 官方评分函数给我们的预测打分（官方 F1 + 官方 recall_acc）。

关键点：**不重新实现打分**，直接 import 仓库里的 `task_eval/evaluation.py`。
唯一的环境适配是在 import 前塞一个 `bert_score` 空壳——官方文件顶部 import 了它，
但 QA 打分路径（`eval_question_answering`）根本不用 bert_score；我们不想为了一个
没被调用的符号去装 torch。

用法：
    python score-official.py preds.B.json preds.C.json
"""

import json
import os
import sys
import types
from collections import defaultdict

# --- 环境适配：bert_score 空壳（仅为了能 import 官方模块） -------------------
_stub = types.ModuleType("bert_score")
_stub.score = lambda *a, **k: (_ for _ in ()).throw(RuntimeError("bert_score 未安装（本评测不需要）"))
sys.modules.setdefault("bert_score", _stub)

sys.path.insert(0, "official")            # 官方脚本所在目录
from evaluation import eval_question_answering   # noqa: E402  官方函数

CAT = {1: "多跳", 2: "时序", 3: "开放域", 4: "单跳", 5: "对抗"}


def main(paths):
    print(f"{'臂':<28} {'n':>5} {'F1均值':>8} {'官方recall':>10} " + " ".join(f"{v:>6}" for v in CAT.values()))
    detail = {}
    for p in paths:
        qas = json.load(open(p, encoding="utf-8"))
        f1s, _, recalls = eval_question_answering(qas, eval_key="prediction", metric="f1")
        by_cat = defaultdict(list)
        for q, f in zip(qas, f1s):
            by_cat[q["category"]].append(f)
        # 键用文件名（去掉 .json），避免 reader 模型名不同导致覆盖
        arm = p.replace("\\", "/").split("/")[-1].replace(".json", "")
        mean = sum(f1s) / len(f1s)
        rec = sum(recalls) / len(recalls)
        per = {CAT[c]: round(sum(v) / len(v), 3) for c, v in sorted(by_cat.items())}
        detail[arm] = {"n": len(f1s), "f1": round(mean, 4), "recall": round(rec, 4), "byCat": per}
        print(
            f"{arm:<28} {len(f1s):>5} {mean:>8.4f} {rec:>10.4f} "
            + " ".join(f"{per.get(v, 0):>6.3f}" for v in CAT.values())
        )
    out = "official-scores.json"
    # 合并已有结果，避免多次调用互相覆盖
    if os.path.exists(out):
        try:
            old = json.load(open(out, encoding="utf-8"))
            if isinstance(old, dict):
                old.update(detail)
                detail = old
        except Exception:
            pass
    json.dump(detail, open(out, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    print(f"\n已写入 {out}")
    print("说明：F1 由官方 f1_score/f1 计算；recall 是官方 recall_acc（逐 evidence 命中比例，不是 any-hit）")


if __name__ == "__main__":
    main(sys.argv[1:])