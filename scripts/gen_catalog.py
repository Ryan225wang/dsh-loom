import re, sys

def norm(t):
    return t.replace('\\\\_', '_').replace('\\_', '_').replace('\\\\[', '[').replace('\\\\]', ']')

def items(path):
    raw = norm(open(path, encoding='utf-8', errors='replace').read())
    out = []
    names = list(re.finditer(r'"full_name":\s*"([^"]+)"', raw))
    for i, m in enumerate(names):
        window = raw[m.end(): names[i+1].start() if i+1 < len(names) else len(raw)]
        dm = re.search(r'"description":\s*(null|"(?:[^"\\]|\\.)*")', window)
        sm = re.search(r'"stargazers_count":\s*(\d+)', window)
        if not sm:
            continue
        desc = ''
        if dm and dm.group(1) != 'null':
            desc = dm.group(1).strip('"').replace('\\n', ' ').replace('\\"', '"')
        out.append((int(sm.group(1)), m.group(1), desc))
    return out

OVERRIDE = {
 'omdsh-dev/dsh-mnemon': '全功能框架',
 'csyangwen/dsh-memory-evolve': '全功能框架',
 'MemTensor/MemOS': '全功能框架 / 云端',
 'volcengine/OpenViking': '全功能框架 / 云端',
 'Yuuyuko-uu/dsh-fish-memory': '陪伴·会遗忘',
 'FuRongJun-1999/dsh-memory': '可读文件 + 可追溯',
 'mnemon-dev/mnemon': '图谱 / 独立二进制',
 'adoresever/graph-memory': '知识图谱',
 'syncable-dev/memtrace-public': '图谱 / MCP',
 'EternalNight996/memory-eternal': '可审计 + 基准评测',
 'kenz1117/dsh-engram': '可审计 / 证据门',
 'PerryLink/dsh-memento': '可审计 / 审批门',
 'AskTheWay/dsh-auto-memory': '可读文件 / 信任状态机',
 'Aik358/dsh-auto-memory': '自动召回 / 三层合并',
 'Qinling-Melon-Farmers/dsh-memoir': 'Markdown + Web GUI',
 'hr98w/dsh-memory': 'Markdown / Auto Memory',
 'isheng-eqi/dsh-hermes-memory': 'Markdown / Hermes 移植',
 'justhalfbit/dsh-plugin-memory': 'Markdown 项目记忆',
 'tinqiao-oss/engramory': 'Markdown 索引注入',
 'lovezi0/dsh-memory-palace': 'Markdown 可编辑',
 'zilliztech/memsearch': 'Markdown + 向量 / MCP',
 'EverMind-AI/EverOS': '可移植记忆层 / MCP',
 'lna-lab/distill-kura': '蒸馏 + 证据门 / MCP',
 'KKL08/dsh-plastic-memory': '沉淀检索治理一体',
 '00080000/dsh-project-memory': '项目记忆 / read-time',
 '1129742588/dsh-memory-tiers': '分层 + 遗忘省钱',
 'JunNanLYS/dsh-layered-memory': '分层 生活/工作分离',
 'RestRegular/dsh-memory': 'JSONL + 本地向量',
 'QIANLING-0831/dsh-memory-pro': '回溯原文 + 来源',
 'Tkingxiao/dsh-memu-memory': '陪伴 / 会不确定',
 'Elio896/dsh-familiar-memory': '陪伴 / 本地',
 'y083245/dsh-memory-brain': '可视化星图',
 'S3K926/dsh-memory-board': '可视化面板',
 'leesingx/dsh-Memory-Galaxy': '可视化',
 'detongz/dsh-client-ui-obsidian-memory': 'Obsidian 集成',
 'flywalker68/dsh-memory-keeper': 'embedding + rerank',
 'Scorp1o117/dsh-tdai-memory': '通用记忆',
 'Xavier14-aqua/DSH_memory': '通用记忆 / worker',
 'drscrewdriver/dsh-prime-memory': '通用记忆',
 'seriousz158/dsh-memory': '通用记忆',
 'LittleBlackTong/dsh-plugin-memory': '通用记忆',
 'kalozamf233/dsh-plastic-memory': '数字生命 / 双网络',
 'Britneycode/dsh-fish-soul': '陪伴 + QQ',
 'minedalang/dsh-dafeiyu-life': '陪伴 / 长期生活',
 'phoiex/AAAAGENT': '陪伴 / Live2D',
 'Amakurai/dsh-liketavern': 'RP / 酒馆',
 'a86582751/dsh-nexttavern': 'RP / 酒馆',
 'gulagala001/oh-my-dsh': '全家桶（含记忆）',
 'Subaru486desuwa/dsh-beluga': '对话导入 + 受控记忆',
 'kadaliao/dsh-bots': '多 bot 各自记忆',
 'rlaope/deepseek-bot': '记忆网关',
 'MJ-CJM/DSH-Bot': '个人 agent',
 'lcestou/dsh-oh-my-claude': 'Claude Code 桥接',
 'louke6572/dsh-Dfy': '全家桶',
 'ZSeven-W/dsh-noema': '通用记忆 + 设置页',
 'rohitg00/agentmemory': '通用（跨 agent）',
 'plastic-labs/honcho': '通用（跨 agent）',
}

NORM = {
 '全功能框架 / 云端': '全功能框架',
 '图谱 / 独立二进制': '图谱 / 结构化',
 '图谱 / MCP': '图谱 / 结构化',
 '可读文件 + 可追溯': 'Markdown 可读文件',
 '可审计 + 基准评测': '可审计 / 证据链',
 '可审计 / 证据门': '可审计 / 证据链',
 '可审计 / 审批门': '可审计 / 证据链',
 '可读文件 / 信任状态机': 'Markdown 可读文件',
 '自动召回 / 三层合并': '自动召回 / 全自动',
 'Markdown + Web GUI': 'Markdown 可读文件',
 'Markdown / Auto Memory': 'Markdown 可读文件',
 'Markdown / Hermes 移植': 'Markdown 可读文件',
 'Markdown 项目记忆': 'Markdown 可读文件',
 'Markdown 索引注入': 'Markdown 可读文件',
 'Markdown 可编辑': 'Markdown 可读文件',
 'Markdown + 向量 / MCP': 'Markdown 可读文件',
 '可移植记忆层 / MCP': 'MCP / 跨宿主',
 '蒸馏 + 证据门 / MCP': '可审计 / 证据链',
 '沉淀检索治理一体': '通用记忆',
 '项目记忆 / read-time': '通用记忆',
 '分层 + 遗忘省钱': '分层 / 遗忘',
 '分层 生活/工作分离': '分层 / 遗忘',
 'JSONL + 本地向量': '通用记忆',
 '回溯原文 + 来源': '可审计 / 证据链',
 '陪伴 / 会不确定': '陪伴 / 角色',
 '陪伴 / 本地': '陪伴 / 角色',
 '可视化星图': '可视化',
 '可视化面板': '可视化',
 'Obsidian 集成': 'Markdown 可读文件',
 'embedding + rerank': '通用记忆',
 '通用记忆 / worker': '通用记忆',
 '通用记忆 + 设置页': '通用记忆',
 '数字生命 / 双网络': '陪伴 / 角色',
 '陪伴 + QQ': '陪伴 / 角色',
 '陪伴 / 长期生活': '陪伴 / 角色',
 '陪伴 / Live2D': '陪伴 / 角色',
 'RP / 酒馆': '陪伴 / 角色',
 '全家桶（含记忆）': '全家桶 / 间接',
 '对话导入 + 受控记忆': '通用记忆',
 '多 bot 各自记忆': '多 agent / 间接',
 '记忆网关': 'MCP / 跨宿主',
 '个人 agent': '多 agent / 间接',
 'Claude Code 桥接': 'MCP / 跨宿主',
}

NORM.update({
 '图谱': '图谱 / 结构化',
 '知识图谱': '图谱 / 结构化',
 'Markdown 文件': 'Markdown 可读文件',
 '陪伴·会遗忘': '陪伴 / 角色',
 '通用（跨 agent）': 'MCP / 跨宿主',
 '全家桶': '周边 / 非纯记忆',
 '全家桶 / 间接': '周边 / 非纯记忆',
 '其他/间接': '周边 / 非纯记忆',
 'nexu-io/openmotion': '周边 / 非纯记忆',
 'huiliyi37/dsh-tianshu-tui': '周边 / 非纯记忆',
 'Phant0Meow/dsh-meow-memory': '通用记忆',
})

def group(name, desc):
    if name in OVERRIDE:
        base = OVERRIDE[name]
    else:
        d = desc.lower()
        if re.search(r'graph|知识图谱|triple|bi-temporal', d):
            base = '图谱'
        elif re.search(r'markdown|可读|readable', d):
            base = 'Markdown 文件'
        elif re.search(r'mcp|portable|跨', d):
            base = 'MCP / 跨宿主'
        else:
            base = '其他/间接'
    return NORM.get(base, base)

seen = {}
for p in sys.argv[1:]:
    for stars, name, desc in items(p):
        if name not in seen or stars > seen[name][0]:
            seen[name] = (stars, desc)

rows = []
for name, (stars, desc) in seen.items():
    if re.search(r'dsh|deepseek.?harness', name + ' ' + desc, re.I) or name in OVERRIDE:
        rows.append((stars, name, desc, group(name, desc)))
rows.sort(key=lambda r: (-r[0]))

def cell(s):
    return s.replace('|', '\\|').replace('\n', ' ').strip()

print('# DSH 记忆方案 GitHub 检索结果\n')
print(f'- 检索时间：2026-12-01')
print(f'- 数据源：GitHub Search API（4 组查询），解析 {len(seen)} 个去重仓库')
print(f'- 命中 DSH 相关 {len(rows)} 个；star 数为抓取时点快照，仅作热度参考\n')
groups = {}
for stars, name, desc, g in rows:
    groups.setdefault(g, []).append((stars, name, desc))

# 同名撞车检测
by_base = {}
for stars, name, desc, g in rows:
    base = name.split('/')[-1].lower()
    by_base.setdefault(base, []).append((stars, name))
dupes = {k: v for k, v in by_base.items() if len(v) > 1}
if dupes:
    print('## ⚠️ 同名撞车：同一个插件名对应多个来源\n')
    print('安装前务必核对 `package.json` 里的真实包名与 owner，别只按仓库名搜。\n')
    print('| 插件名 | 出现次数 | 仓库（star） |')
    print('|---|---:|---|')
    for base, v in sorted(dupes.items(), key=lambda kv: -len(kv[1])):
        lst = '、'.join(f'[{n}](https://github.com/{n}) ({s})' for s, n in sorted(v, key=lambda x: -x[0]))
        print(f'| `{base}` | {len(v)} | {lst} |')
    print()

for g in sorted(groups, key=lambda k: -max(x[0] for x in groups[k])):
    print(f'## {g}（{len(groups[g])}）\n')
    print('| Star | 仓库 | 说明 |')
    print('|---:|---|---|')
    for stars, name, desc in sorted(groups[g], key=lambda x: -x[0]):
        print(f'| {stars} | [{name}](https://github.com/{name}) | {cell(desc[:180])} |')
    print()