# 安装与运行依赖

> 这份文档存在的唯一原因：我们在这上面踩过一次坑，而且**症状是静默的**。

## 正确的安装方式

插件目录（`dist/dsh-loom` 或任何发布包）必须用**不省略 optional 依赖**的方式安装：

```bash
npm install --omit=dev --no-audit --no-fund
```

**不要**加 `--omit=optional`。原因见下。

## 为什么不能省略 optional 依赖

三个运行时依赖都是以 optional/平台相关的方式声明的，省略后会**静默降级**：

| 包 | 声明在 | 省略后的症状 |
|---|---|---|
| `sqlite-vec-windows-x64` | 是 `sqlite-vec` 的 **optionalDependency** | `loadExtension` 报 `Cannot find module 'sqlite-vec-windows-x64/vec0.dll'` → `vecEnabled=false` → **整个向量通道消失，但插件照常启动** |
| `onnxruntime-node` | 我们的 `optionalDependencies` | 编码器加载失败 → 降级为纯词法 |
| `@huggingface/transformers` | 我们的 `optionalDependencies` | 同上（它还硬依赖 `sharp`，`sharp` 再依赖 `detect-libc` 等，**手工拷包会一路缺下去**） |

前两条尤其危险：插件不会报错，只是"没有向量"。我们曾因此让插件以纯词法模式跑了整轮验证而未察觉。

## 安装后必须验证的三件事

```bash
cd <插件目录>
node -e "import('@huggingface/transformers').then(()=>console.log('transformers OK'))"
node -e "import('onnxruntime-node').then(m=>console.log('ort OK', typeof m.InferenceSession))"
node -e "const v=require('sqlite-vec');console.log(v.getLoadablePath())"
```

前两条打印 OK、第三条打印出 `.dll` 路径，才算齐。

运行日志里也应看到 `vec=true`：

```
[loom] db=...\loom.db vec=true trusted=true
```

## 模型

`embedBackend` 默认 `off`。开启需要模型目录（含 `model.onnx` + `model.onnx.data`，BGE-M3 fp32 约 2.27 GB），
按以下优先级解析：

1. 配置项 `embedModelPath`
2. 环境变量 `LOOM_MODEL_DIR`
3. `~/.dsh/memory/models/bge-m3`

## 配置怎么改

设置面板目前对 bundle 安装的插件是**只读**的（拿不到宿主 `form`，见 `lib/config-overlay.js` 的说明），
所以改配置有两个入口：

- `/memory config set embedBackend=dml`
- 直接编辑 `~/.dsh/memory/config.json`（覆盖层，优先级高于宿主 loader config）

改完需要重载插件（`remove_bundle` + `install_bundle`）才生效。

## 已有的数据怎么补向量

写入时模型没就绪的行会标 `embed_state='pending'`。
插件在每次会话开始（`agent/created`）会调一次 backfill，最多补 50 条。

若想立刻补，可通过任意一次新会话触发，或直接跑一次：

```bash
node --experimental-sqlite -e "
const {apply}=await import('./lib/index.js');
const hooks=new Map();
apply({logger:console,tools:{register:()=>()=>{}},commands:{register:()=>()=>{}},
  on:(e,f)=>(hooks.set(e,f),()=>{}),effect:()=>()=>{}},{enabled:true,embedBackend:'dml'});
await hooks.get('agent/created')({agent:{id:'backfill'}});
"
```