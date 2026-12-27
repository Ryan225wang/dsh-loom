# 两个弱项：多会话聚合（41.4%）与偏好建模（14.3%）——诊断与改法

> 2026-12-04 晚 · LongMemEval S 档 · 每类都做了对照实验

---

## 一、多会话聚合：**不是覆盖问题**

### 先看失败形态

这类题几乎全是**计数/聚合**：

```
Q: How many model kits have I worked on or bought?      gold: 15   我们: 2
Q: How much total money spent on bike-related expenses? gold: 185  我们: 65
Q: How many days did I take social media breaks?        gold: 17   我们: 0（答"没有信息"）
```

我们**系统性少算**，所以第一反应是"检索没覆盖全"。

### 决定性对照：检索 vs 全量历史

把 30 道多会话计数题分别喂给 reader：
- 臂 A：**产品检索到的会话**（约 9 个，会话扩展）
- 臂 B：**全部历史**（约 20,157 tok/题）

| 臂 | 正确数 | 正确率 |
|---|---:|---:|
| **A 产品检索** | **12/30** | **40%** |
| B 全量历史 | 2/30 | **7%** |

**变好 1 / 变差 11。**

**结论：给全量历史反而更差 5.7 倍。** 覆盖不是瓶颈——
把 44~52 个会话全塞进去，模型反而数不清了。

这也解释了：产品检索的 40% 与整体 multi-session 的 41.4% 完全对得上，
而 full-context 在同一批题上也只有 51.7%——**天花板本身就不高**。

### 那还能改什么

| 方向 | 依据 | 预期 | 风险 |
|---|---|---|---|
| **写入时预计算计数** | 计数是"事实的导数"，写入时算好一条 `count(X)=15` 并随新事实更新 | 可能 +5~10pp | 维护成本；计数依赖"什么算一个"的口径 |
| 枚举式提示（先列再数） | 试过：2/30 vs 4/30，无改善 | ≈0 | — |
| 更多覆盖 | 已证伪（7% < 40%） | 负 | — |

**唯一有希望的是写入时预计算**——但它是"另一种单元"，而不是检索技巧。
代价：每条计数事实要维护有效性（新事实来了要 +1）。

---

## 二、偏好建模：**题目要求的是"复述偏好"，我们给了"推荐"**

### 看 7 道题的实际形态

```
Q: Can you suggest a hotel for my upcoming trip to Miami?
gold: The user would prefer suggestions of hotels in Miami that offer great views...
我们: no information available

Q: Can you recommend a show or movie for me to watch tonight?
gold: The user would prefer recommendations for stand-up comedy specials on Netflix...
我们: no information available

Q: Can you recommend some interesting cultural events this weekend?
gold: The user would prefer responses that suggest cultural events where they can practice...
我们: I don't have information about specific cultural events...
```

**gold 的形态是"这个用户会偏好什么样的建议"，不是"给一个建议"。**

我们 7 道里有 3 道其实给出了合理的推荐（XAI 论文、写日记/瑜伽、Sony 配件），
但被判错——因为**答的是推荐，不是偏好描述**。

### 改法（两层，都不难）

**① 答题框架（立刻可做）**

问题命中 `recommend / suggest / ideas for / what should I` 时，
要求 reader 回答**"该用户偏好什么样的建议"**，而不是给具体推荐：

```
输出格式：The user would prefer <criteria>, because <evidence>.
```

**② 偏好聚合单元（写入侧）**

把散落的偏好陈述聚成一条 `偏好画像`：
```
【偏好】视频剪辑：只用 Adobe Premiere Pro，偏好官方文档与插件生态
【偏好】旅行：喜欢有景观的高层酒店
```
这条单元平时不参与注入，**只在推荐类问题被检索时才用**。

### 但必须说清：这一类**验证不了**

只有 **7 道题**。若单题权重 14.3pp，任何改动都会被噪声吞掉。
要验证只能：
- 从 LME 全量 500 题里把 preference 类全部抽出来（约 30 道）
- 或自建偏好题集

**在拿到 ≥30 道题之前，做这件事没有可靠的验收标准。**

---

## 三、两项的优先级建议

| 项 | 有没有可靠改法 | 能不能验证 | 建议 |
|---|---|---|---|
| 多会话 | 写入时预计算计数（唯一有希望） | 能（30 题，地板 12pp） | **可做，但预期 +5~10pp，不改天花板低的事实** |
| 偏好 | 答题框架 + 偏好单元 | **不能（只有 7 题）** | 先扩充题集，再动手 |

---

## 四、成本

| 实验 | 调用 | tokens（估） |
|---|---:|---:|
| 枚举提示对照（30×2×3 判官） | 180 | ~6 万 |
| 全量历史生成（30 题 × 20k tok） | 30 | **~60 万** |
| 检索 vs 全量 判官（30×2×3） | 180 | ~6 万 |

---

## 五、一个方法论收获

我一开始的假设是"多会话失败因为覆盖不足"，并打算去优化检索。
**实测（全量历史 7% < 检索 40%）直接推翻了它。**

这又一次验证：**不要凭失败样例的表面形态去猜病因**——
"数少了"既可能是没看到，也可能是看到了数不清，这两者的修法完全相反。