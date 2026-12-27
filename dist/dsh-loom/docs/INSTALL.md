# 安装与运行依赖

> 这份文档存在的唯一原因：我们在这上面踩过一次坑，而且**症状是静默的**。

## 正确的安装方式

插件目录（`dist/dsh-loom` 或任何发布包）必须用**不省略 optional 依赖**的方式安装：

```bash
npm install --omit=dev --no-audit --no-fund
```

**不要**加 `--omit=optional`。原因见下。

## 为什么不能省略 optional 依赖

三个运行时依赖以 optional / 平台相关方式声明，省略后会**静默降级**：

| 包 | 声明 | 省略后的症状 |
|---|---|---|
| `sqlite-vec-windows-x64` | `sqlite-vec` 的 optionalDependency | `loadExtension` 找不到 `vec0.dll` → `vecEnabled=false` → **整个向量通道消失，插件照常启动** |
| `onnxruntime-node` | 我们的 optionalDependencies | 编码器加载失败 → 降级为纯词法 |
| `@huggingface/transformers` | 我们的 optionalDependencies | 同上 |

插件不会报错，只是"没有向量"。我们曾因此让插件以纯词法模式跑了整轮验证而未察觉。

## 安装后必须验证

```bash
cd <插件目录>
node -e "import('@huggingface/transformers').then(()=>console.log('transformers OK'))"
node -e "import('onnxruntime-node').then(m=>console.log('ort OK', typeof m.InferenceSession))"
node -e "const v=require('sqlite-vec');console.log(v.getLoadablePath())"
```

前两条打印 OK、第三条打印 `.dll` 路径，才算齐。日志里也应看到 `vec=true`。

## 模型

`embedBackend` 默认 `cpu`。开启向量能力需要 BGE-M3 ONNX 模型目录
（`model.onnx` + `model.onnx.data`，约 2.27 GB），按优先级解析：

1. 配置项 `embedModelPath`
2. 环境变量 `LOOM_MODEL_DIR`
3. `~/.dsh/memory/models/bge-m3`

`off` / `cpu` / `dml` 三个后端；缺模型或依赖自动退回词法。

## 配置怎么改

- DSH 设置页可热更 `enabled` / `rejudge` 等 volatile 字段；
- 其他配置通过 `/memory config set key=value` 或直接编辑 `~/.dsh/memory/config.json` 覆盖层；
- 非热更字段（`embedBackend`、`observe*`、`directInject`、`injectMode` 等）改后需重载插件；
- 重载会短暂让当前 turn 的工具不可见，避免在用户正在对话时 disable→enable。

覆盖层键清单见 `src/lib/config-overlay.js` 的 `OVERLAY_KEYS`；`src/lib/config.js` 是默认值唯一来源。

## 已有的数据怎么补向量

写入时模型没就绪的行会标 `embed_state='pending'`。

- `agent/created` 触发后台 `drainBackfill`（单飞 + rerun），一次把所有 pending 补完；
- `restoreAll` 恢复后会置 pending 并触发后台回填；
- `/memory dream` 的向量自检会对缺 `memory_vec` 的 active+superseded 行再标 pending 并触发 drain；
- 也可通过新会话触发 `/memory doctor` / `/memory dream` 查看并补。

背景回填可能需要数分钟（BGE-M3 CPU 约 80ms/条）。`embedBackend=off` 时不会回填，pending 会保留。
