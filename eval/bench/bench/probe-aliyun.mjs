// 探测阿里云 token-plan 网关：列模型 + 一次最小 chat 调用。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const key = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]
const base = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const H = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }

const r = await fetch(`${base}/models`, { headers: H })
console.log('GET /models ->', r.status)
const t = await r.text()
if (r.ok) {
  const ids = (JSON.parse(t).data ?? []).map((x) => x.id)
  console.log(`models: ${ids.length}`)
  console.log(ids.slice(0, 15).join('\n'))
} else {
  console.log(t.slice(0, 300))
}

const body = {
  model: 'deepseek-v4.1-flash',
  messages: [{ role: 'user', content: '只回四个字：连接成功' }],
  max_tokens: 32,
  temperature: 0,
}
const r2 = await fetch(`${base}/chat/completions`, {
  method: 'POST',
  headers: H,
  body: JSON.stringify(body),
})
console.log('\nPOST /chat/completions ->', r2.status)
const t2 = await r2.text()
console.log(t2.slice(0, 400))