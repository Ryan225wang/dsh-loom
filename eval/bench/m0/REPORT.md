# M0 技术验证报告

> 日期：2026-12-02 · 环境：Windows 11 26200 / Node v24.14.0 / RTX 4060 8 GB / i5-12400F / 16 GB
> 结论：**GO**（带 3 项方案修订）

---

## 0. 四项验证总表

| # | 验证项 | 结果 | 判定 |
|---|---|---|---|
| 1 | BGE-M3 能否出 sparse | **能**，但需指定第三方导出 + 直调 onnxruntime | ✅ 通过（**方案需改**） |
| 2 | 编码延迟 / 显存 | DML **11.8 ms** p50；CPU 56.1 ms；RSS ≈1.5 GB | ✅ 通过 |
| 3 | sqlite-vec 加载 + 事务 | 全通过，**含业务表与向量表同事务回滚** | ✅ 通过 |
| 4 | FTS5 contentless 删除 | SQLite 3.51.2 支持 `contentless_delete=1` | ✅ 通过 |

**GO 判据**：四项全过 → 按修订后的方案进 M1。

---

## 1. Sparse 可得性（最关键的验证）

### 过程

| 候选导出 | 图内输出 | 结论 |
|---|---|---|
| `BAAI/bge-m3` 官方 `onnx/model.onnx` | `token_embeddings`, `sentence_embedding` | ❌ 只有 dense |
| `Xenova/bge-m3` | `last_hidden_state` | ❌ 连池化都没导 |
| `aapot/bge-m3-onnx` | `dense_vecs`, **`sparse_vecs`**, `colbert_vecs` | ✅ 三个头齐全 |

`BAAI/bge-m3` 的 `modules.json` 只有 `Transformer + Pooling + Normalize`——sparse/colbert 头在模型 forward 内部，标准 sentence-transformers 导出不会带出来。

### `sparse_vecs` 的真实语义（重要修正）

形状是 `[1, seq_len, 1]`，**不是** `[1, vocab]`。它给出的是**每个词元一个权重**，需要：

```
sparse = Σ (token_id → weight)     // 用 input_ids 散射，同 id 累加
```

实测（`aapot/bge-m3-onnx`，2.27 GB fp32）：

```
"我们用 KV cache 来减少重复计费"
  cache=0.315  KV=0.315  重复=0.235  减少=0.231
"这个报错 ERR_4471 上次是怎么解决的"
  471=0.334  ERR=0.209  解决=0.198  上次=0.134
"缓存命中率和前缀稳定性是 token 成本的关键"
  稳定性=0.187  缓=0.161  的关键=0.152
```

### 两个必须记住的结论

1. **它不是 SPLADE**：只在**输入中实际出现的词元**上打分，没有词表扩展。所以它是"学习式 TF 加权"，不是"查询扩展"。
2. **中文会被切碎**：`缓`、`计`、`费`、`471` 这类碎片权重很高——分词器把中文拆成子词。这正好命中风险 R5（中文 sparse 效果不及预期）。

⇒ **sparse 能不能真的打赢 BM25，必须等 M2 的三臂对照（B vs C）来回答，现在不能假设它更强。**

---

## 2. 延迟 / 显存

| 后端 | p50 | p95 | 备注 |
|---|---:|---:|---|
| `onnxruntime-node` + **DirectML** | **11.8 ms** | 14.3 ms | RTX 4060，开箱可用 |
| `onnxruntime-node` + CPU | 56.1 ms | 62.3 ms | 6C12T |
| `onnxruntime-node` + CUDA | — | — | `no available backend found`，默认包不带 CUDA |
| `transformers.js` + q8 + CPU | 18.1 ms | 20.7 ms | 但**拿不到 sparse** |

| 指标 | 实测 |
|---|---:|
| 模型加载 | 1.3 s（本地缓存）/ 13.4 s（含 q8 下载） |
| 进程 RSS | ≈1.5 GB |
| 权重体积 | 2.27 GB（fp32 单文件） |
| dense 维度 | 1024（与设计一致） |

**RSS ≈1.5 GB 正好卡在 NFR-03 的上限**，需要把该指标改为"含模型权重"并放宽到 2 GB，或改用量化权重。

---

## 3. sqlite-vec（R2 风险解除）

| 验证 | 结果 |
|---|---|
| `db.loadExtension(vec0.dll)` | ✅ |
| 版本 | v0.1.9 |
| `vec0(memory_id text primary key, embedding float[N])` | ✅ 支持 text 主键 |
| KNN `where embedding match ? and k = 3` | ✅ 最近邻正确（distance 0 命中自身） |
| 事务回滚 | ✅ 回滚后向量不可见 |
| **业务表 + 向量表同事务回滚** | ✅ **`biz=0, vec=0`** |
| WAL + 重开库 | ✅ 数据可见 |

⇒ 设计里"向量单独写 + pending 补偿"的复杂度**可以省掉**：向量可以和业务表同事务写。`embed_state='pending'` 只保留给"编码失败"这一种情况。

---

## 4. FTS5 contentless（N-11 解除）

SQLite **3.51.2**。

| 写法 | 结果 |
|---|---|
| `content=''` + 普通 `DELETE` | ❌ `cannot DELETE from contentless fts5 table` |
| `content=''，contentless_delete=1` + `DELETE` | ✅ 正常，行数归零 |
| `'delete'` 命令式 | ✅ 不报错，但 `count(*)` 不下降 |

⇒ 采用 **`contentless_delete=1`**。`hardDelete` 不需要按版本分支，直接 `DELETE`。

**顺带验证**：trigram 对三字以上有效（`KV cache` 命中 1 条），**两字词 `缓存` 命中 0 条**——确认了 L3"两字词交给 dense/sparse"的设计前提。

---

## 5. 对方案的修订（必须回写 PLAN）

| 项 | 原计划 | 实测后 |
|---|---|---|
| 推理后端 | `transformers.js`(ONNX) 或 `node-llama-cpp`(GGUF) | **`onnxruntime-node` 直调**（pipeline 拿不到 sparse） |
| 模型来源 | BGE-M3 级 | **`aapot/bge-m3-onnx`**（唯一三头齐全的导出） |
| GPU 方案 | CUDA | **DirectML**（CUDA 默认包不含；DML 开箱可用） |
| 精度 | fp16 | **fp32**（该导出只有 fp32；DML 下 11.8 ms 已达标，fp16 降为可选优化） |
| vector 一致性 | 独立写 + pending 补偿 | **与业务表同事务**，pending 仅用于编码失败 |
| FTS 删除 | 按版本分支 | `contentless_delete=1` 直接删 |
| 风险 R1/R2/R3 | 中高/中/中 | **全部关闭** |
| 新风险 | — | R11 依赖第三方导出；R12 中文 sparse 碎片化 |
| NFR-03 | 显存 ≤1.5 GB | 改为 **≤2 GB（含权重）** |

---

## 6. 残留未知

| # | 未知 | 影响 | 何时解决 |
|---|---|---|---|
| U-1 | 2.27 GB 权重的分发方式（首次下载耗时/失败） | 安装体验 | M1 前定：预置 / 首次拉取 / 量化 |
| U-2 | fp16 或 int8 量化后 sparse 是否稳定 | 体积与速度 | M2（可选） |
| U-3 | sparse 相对 BM25 的真实增益 | 三通道是否值得 | **M2 三臂对照（B vs C）** |
| U-4 | DML 下的显存占用 | 与其它 GPU 任务冲突 | M2 |
| U-5 | `compaction/*` 事件 payload 形状 | digest 能否落地 | M1 首日 |

---

## 7. 复现方式

```bash
cd memory/eval/bench/m0
node --experimental-sqlite probe1-sqlite.mjs      # SQLite / FTS5 / contentless
node --experimental-sqlite probe2-vec.mjs         # sqlite-vec / 事务
node probe3-embed.mjs                             # transformers.js dense（q8, CPU）
node probe4-sparse.mjs                            # 三头导出：输出名与初测
node probe5-sparse-shape.mjs                      # 确认 sparse_vecs 形状为 [1,S,1]
node probe6-sparse-fixed.mjs                      # 正解：散射构造 sparse
node probe7-devices.mjs                           # CPU vs DML vs CUDA
```

模型权重（2.27 GB）在 `models/bge-m3-sparse/`，未纳入版本管理。