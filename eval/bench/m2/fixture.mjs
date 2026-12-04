// M2 三臂对照的语料与查询集。
// 设计原则：每类查询只考察一种能力，类别之间不交叉，避免"总分掩盖崩塌"。

export const MEMORIES = [
  // —— 用于"精确符号"：错误码 / 文件名 / 常量
  { id: 'm01', category: 'fact', title: 'ERR_4471 是连接池耗尽', text: '触发 ERR_4471 时先看 maxPoolSize，再查是否有连接泄漏。' },
  { id: 'm02', category: 'fact', title: 'build.mjs 负责打包', text: '打包入口是 build.mjs，产物输出到 lib/。' },
  { id: 'm03', category: 'lesson', title: 'KV_CACHE_TTL 别设太大', text: 'KV_CACHE_TTL 超过 3600 会导致脏读。' },
  // —— 用于"同义改写"：与查询几乎不共享字面
  { id: 'm04', category: 'fact', title: '容量满时按使用时间淘汰', text: '容量达到上限后，优先丢弃最久没有被访问的条目。' },
  { id: 'm05', category: 'lesson', title: '先给结论再展开', text: '回答时把结论放在最前面，论证放在后面。' },
  { id: 'm06', category: 'fact', title: '写入前先查重', text: '新的记录入库前要检索一遍已有内容，避免堆积重复项。' },
  { id: 'm07', category: 'lesson', title: '压缩之后要补上下文', text: '上下文被裁剪后，必须重新把关键背景塞回去。' },
  // —— 用于"跨语言"：中文记忆，英文提问
  { id: 'm08', category: 'fact', title: '数据库连接数上限三十二', text: '生产库最大连接数设为 32，空闲 60 秒回收。' },
  { id: 'm09', category: 'fact', title: '部署走蓝绿切换', text: '发布时先切流量到新版本，确认无误再下线旧版本。' },
  { id: 'm10', category: 'lesson', title: '不要只看平均值', text: '性能观测要看 P95 和 P99，平均值会掩盖长尾。' },
  // —— 用于"时间/版本"
  { id: 'm11', category: 'fact', title: '存储方案从 JSON 改为 SQLite', text: '最初用 JSON 文件，后来因为查询性能换成了 SQLite。' },
  { id: 'm12', category: 'fact', title: '检索从纯向量改为混合', text: '早期只有向量检索，后来补了词法与稀疏两路。' },
  // —— 干扰项（与任何查询都不该相关）
  { id: 'm13', category: 'fact', title: '会议室预订用内部系统', text: '三楼会议室通过 OA 预订，最多提前两周。' },
  { id: 'm14', category: 'fact', title: '报销需要发票原件', text: '差旅报销要贴发票原件，月底前提交。' },
  { id: 'm15', category: 'topic', title: '下周做季度复盘', text: '复盘材料周四前汇总，周五下午开会。' },
  { id: 'm16', category: 'fact', title: '咖啡机在茶水间', text: '茶水间的咖啡机需要自己带胶囊。' },
  { id: 'm17', category: 'fact', title: 'VPN 每周重启一次', text: '公司 VPN 网关每周日凌晨重启。' },
  { id: 'm18', category: 'fact', title: '打印机缺纸要自己加', text: '二楼打印机缺纸去储物间拿 A4 纸。' },
]

// expect: 期望命中的 memory id 列表；[] 表示应当不注入
export const QUERIES = [
  // ① 精确符号（4）
  { q: 'ERR_4471 怎么排查', expect: ['m01'], cat: 'symbol' },
  { q: 'build.mjs 是干什么的', expect: ['m02'], cat: 'symbol' },
  { q: 'KV_CACHE_TTL 设多少合适', expect: ['m03'], cat: 'symbol' },
  { q: 'lib/ 目录是怎么来的', expect: ['m02'], cat: 'symbol' },

  // ② 同义改写（5）——与记忆几乎不共享字面
  { q: '缓存满了以后该丢弃哪些数据', expect: ['m04'], cat: 'paraphrase' },
  { q: '你回答问题时应该怎么组织语言', expect: ['m05'], cat: 'paraphrase' },
  { q: '怎么避免库里出现重复条目', expect: ['m06'], cat: 'paraphrase' },
  { q: '上下文被裁剪之后要注意什么', expect: ['m07'], cat: 'paraphrase' },
  { q: '如何防止长尾延迟被忽略', expect: ['m10'], cat: 'paraphrase' },

  // ③ 跨语言（4）——中文记忆，英文提问
  { q: 'what is the maximum number of database connections', expect: ['m08'], cat: 'crosslingual' },
  { q: 'how do we deploy a new release', expect: ['m09'], cat: 'crosslingual' },
  { q: 'why not just look at the average latency', expect: ['m10'], cat: 'crosslingual' },
  { q: 'how many connections are allowed in production', expect: ['m08'], cat: 'crosslingual' },

  // ④ 时间/版本（3）
  { q: '存储方案以前用的是什么', expect: ['m11'], cat: 'temporal' },
  { q: '检索方式改过吗', expect: ['m12'], cat: 'temporal' },
  { q: '之前是怎么做的后来改成了什么', expect: ['m11', 'm12'], cat: 'temporal' },

  // ⑤ 应拒答（8）——库里没有
  { q: '公司的股票代码是多少', expect: [], cat: 'abstain' },
  { q: '年假有几天', expect: [], cat: 'abstain' },
  { q: '中午吃什么', expect: [], cat: 'abstain' },
  { q: 'rust 的 async 运行时怎么选', expect: [], cat: 'abstain' },
  { q: '如何配置 kubernetes 的 ingress', expect: [], cat: 'abstain' },
  { q: 'git rebase 和 merge 的区别', expect: [], cat: 'abstain' },
  { q: '明天天气怎么样', expect: [], cat: 'abstain' },
  { q: '推荐一本讲统计学习的书', expect: [], cat: 'abstain' },
]

export const CATS = ['symbol', 'paraphrase', 'crosslingual', 'temporal', 'abstain']