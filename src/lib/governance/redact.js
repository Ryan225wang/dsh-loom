// dsh-loom 治理层：敏感信息检测（只识别，不替换）。
// 依据：design/04-IMPL.md §18、SRS FR-21、TEST T-602。
//
// 契约：
//   detectSensitive(text) → {hit:true, kind, sample, index, length} | null
//   rejectReason(text)    → string | null（给工具返回的可读拒绝理由）
//
// 原则：
// 1. 只报告命中信息，替换策略留给调用方（工具拒绝 / 导出脱敏 / 审计打码）。
// 2. sample 是**打码后的**片段，绝不回传凭据原文 —— 否则拒绝理由/日志又成了泄漏点。
// 3. 宁可多报不可漏报，但用"结构"压误报：卡号必须过 Luhn 且排除微秒/纳秒时间戳；
//    身份证必须省份代码合法 + 生日是真实日期；`sk-` 这类前缀要求 16 位以上 token；
//    `Bearer` 后面必须是 token 形态，避免把 "Bearer authentication" 当密钥。
// 4. 纯数字时间戳：10/13 位因长度不在 16–19 的卡号窗口内，天然不会命中；
//    16 位微秒 / 19 位纳秒时间戳另有范围守卫（见 looksLikeTimestamp）。

/** 命中类别 → 中文名（rejectReason 用）。 */
const KIND_LABEL = Object.freeze({
  'api-key': 'API Key',
  'private-key': '私钥',
  'id-card': '身份证号',
  card: '银行卡号',
  credential: '口令/凭据',
})

// --- 1) 私钥：PEM / OpenSSH / PGP 的 armor 头 -------------------------------
// "-----BEGIN RSA PRIVATE KEY-----"、"-----BEGIN OPENSSH PRIVATE KEY-----"、
// "-----BEGIN PGP PRIVATE KEY BLOCK-----" 都覆盖。
const PRIVATE_KEY_RE = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/i

// --- 2) 常见 API Key / Token 形态 ------------------------------------------
// sk- / pk- / rk-：16 位以上；前置 lookbehind 防止 "task-runner-…" 这类误命中。
const API_KEY_RE = /(?<![A-Za-z0-9_-])(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/
// GitHub：ghp_/gho_/ghu_/ghs_/ghr_ + fine-grained github_pat_
const GITHUB_RE = /(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/
// AWS access key id：AKIA + 16 位大写字母/数字
const AWS_KEY_RE = /(?<![A-Z0-9])AKIA[0-9A-Z]{16}(?![A-Z0-9])/
// Authorization: Bearer <token>
const BEARER_RE = /\bBearer[ \t]+([A-Za-z0-9._~+\/-]{8,}=*)/i

// --- 3) 显式凭据赋值：password= / passwd: / token= / secret= … --------------
// 值只收 ASCII（中文值如 "password=密码" 不命中）；至少 4 位，排除 null/none 这类占位。
const CREDENTIAL_RE =
  /\b(?:password|passwd|pwd|passphrase|token|secret|api[_-]?key|apikey|access[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key)\s*[:=]\s*["']?([A-Za-z0-9!@#$%^&*()_+=[\]{}:.?\/~-]{4,})/i

// 中文标签写法（2026-12-26 评审发现）："密码：123456" / "PPPoE 密码是 abc123" /
// "路由器管理口令 abc123" —— CREDENTIAL_RE 只认 ASCII `password=`，曾让这类凭据；
// 以及 `admin/admin` 这种 "用户名/口令" 弱口令写法整条漏过 detectSensitive。
const CN_CREDENTIAL_RE =
  /(?:密码|口令)\s*(?:(?:是|为)\s*[:：=]?|[:：=]|->)\s*[`'"“]?([A-Za-z0-9!@#$%^&*()_+=[\]{}:.?\/~-]{4,})/ig
const CN_QUOTED_CREDENTIAL_RE =
  /(?:密码|口令)\s*[`'"“]([A-Za-z0-9!@#$%^&*()_+=[\]{}:.?\/~-]{4,})[`'"”]/ig
const USER_PASS_RE =
  /(?<![A-Za-z0-9_\/-])(admin|root|user|administrator)\s*\/\s*([A-Za-z0-9!@#$%^&*_.-]{3,})(?![A-Za-z0-9])/ig
const USER_PASS_EQUAL_RE =
  /(?<![A-Za-z0-9_\/-])(admin|root|user|administrator)\s*\/\s*\1(?![A-Za-z0-9])/ig
const WEAK_PAIRS = new Set(['admin', 'root', 'password', '123456', '12345678', '123456789', '1234', 'toor', 'guest', 'test'])
// gs_initdb -w 'password'：命令行里的 -w/--password 不属于上面的“密码标签”形式，
// 2026-12-27 安全复核发现 live 里有一条 gsql 初始化口令因此漏脱敏。
const CMD_PASSWORD_RE =
  /\b(?:gs_initdb|gsql|gaussdb|initdb|mysql|mysqldump|psql)\b[^\n]{0,120}?\s(?:-w|--password)\s+['"]?([A-Za-z0-9!@#$%^&*_.@-]{4,})/ig

const PLACEHOLDER_VALUES = new Set(['null', 'none', 'true', 'false', 'undefined'])

// --- 4) 身份证：18 位，校验省份 + 生日 --------------------------------------
const ID_CARD_RE = /(?<!\d)(\d{17}[\dXx])(?!\d)/g
const PROVINCE_CODES = new Set([
  11, 12, 13, 14, 15,
  21, 22, 23,
  31, 32, 33, 34, 35, 36, 37,
  41, 42, 43, 44, 45, 46,
  50, 51, 52, 53, 54,
  61, 62, 63, 64, 65,
  71, 81, 82,
])

// --- 5) 银行卡：16–19 位 + Luhn --------------------------------------------
const CARD_RE = /(?<!\d)(\d{16,19})(?!\d)/g

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

/** 打码：保留前缀/后缀便于人工判断"这是哪类东西"，中间一律隐藏。 */
function maskSample(raw) {
  const s = String(raw)
  if (s.length <= 6) return `${s.slice(0, 1)}***`
  if (s.length <= 12) return `${s.slice(0, 2)}…${s.slice(-2)}`
  return `${s.slice(0, 6)}…${s.slice(-2)}`
}

function hitAt(kind, text, index, length) {
  return {
    hit: true,
    kind,
    sample: maskSample(text.slice(index, index + length)),
    index,
    length,
  }
}

/**
 * Bearer 后的值是否像 token。
 * 排除 "Bearer authentication" 这类英文短语；真实 token 通常含数字/符号/大小写混合。
 */
function tokenish(value) {
  if (typeof value !== 'string' || value.length < 8) return false
  if (!/[A-Za-z0-9]/.test(value)) return false
  if (/\d/.test(value) || /[._~+\/-]/.test(value)) return true
  if (/[a-z]/.test(value) && /[A-Z]/.test(value)) return true
  return value.length >= 20
}

/** 凭据赋值的值是否有效（排除 null / none 等占位）。 */
function credentialish(value) {
  if (typeof value !== 'string') return false
  const bare = value.replace(/[.,;:]+$/, '')
  if (bare.length < 4) return false
  return !PLACEHOLDER_VALUES.has(bare.toLowerCase())
}

function isRealDate(y, mo, d) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false
  const dt = new Date(Date.UTC(y, mo - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d
}

/**
 * 身份证启发式：省份代码合法 + 生日是真实日期 + 年龄 0–130。
 * 不做校验位（GB 11643 校验位对随机 18 位数的误报率约 1/11；生日+省份组合误报率约 1e-4，
 * 且能覆盖校验位写错的真实号码）。
 */
function plausibleIdCard(id) {
  if (!/^\d{17}[\dXx]$/.test(id)) return false
  if (!PROVINCE_CODES.has(Number(id.slice(0, 2)))) return false
  const year = Number(id.slice(6, 10))
  const month = Number(id.slice(10, 12))
  const day = Number(id.slice(12, 14))
  if (!isRealDate(year, month, day)) return false
  const nowYear = new Date().getUTCFullYear()
  return year >= 1900 && year <= nowYear && nowYear - year <= 130
}

/** Luhn 校验（MOD-10）。 */
function luhnOk(digits) {
  let sum = 0
  let double = false
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48
    if (double) {
      n *= 2
      if (n > 9) n -= 9
    }
    sum += n
    double = !double
  }
  return sum % 10 === 0
}

/**
 * 16/19 位数字串是否是时间戳（微秒 ≈ 1e15–2e15，纳秒 ≈ 1e18–2e18）。
 * 10/13 位（秒/毫秒）根本进不了卡号正则的 16–19 位窗口，无需判断。
 * 用定长字符串比较，避免 19 位数字超出 Number.MAX_SAFE_INTEGER 的精度问题。
 */
function looksLikeTimestamp(digits) {
  if (digits.length === 16) {
    return digits >= '1000000000000000' && digits <= '2000000000000000'
  }
  if (digits.length === 19) {
    return digits >= '1000000000000000000' && digits <= '2000000000000000000'
  }
  return false
}

function findIdCard(text) {
  for (const m of text.matchAll(ID_CARD_RE)) {
    if (plausibleIdCard(m[1])) return hitAt('id-card', text, m.index, m[1].length)
  }
  return null
}

function findCard(text) {
  for (const m of text.matchAll(CARD_RE)) {
    const digits = m[1]
    if (!luhnOk(digits)) continue
    if (looksLikeTimestamp(digits)) continue
    if (/^(\d)\1+$/.test(digits)) continue // 1111 1111 1111 1111 之类的占位
    // JSON 里的 16 位小数（score：0.5116999319614926）不是卡号：前一位是小数点就跳过。
    if (text[m.index - 1] === '.' || text[m.index + digits.length] === '.') continue
    return hitAt('card', text, m.index, digits.length)
  }
  return null
}

// ---------------------------------------------------------------------------
// 公开 API
// ---------------------------------------------------------------------------

/**
 * 检测敏感信息。按危险度排序返回**第一个**命中：
 * 私钥 > API Key/Token > 凭据赋值 > 身份证 > 银行卡。
 *
 * @param {string} text
 * @returns {{hit: true, kind: 'api-key'|'private-key'|'id-card'|'card'|'credential',
 *            sample: string, index: number, length: number}|null}
 */
export function detectSensitive(text) {
  if (typeof text !== 'string' || text.length === 0) return null

  const key = PRIVATE_KEY_RE.exec(text)
  if (key) {
    // 头部本身不含密钥材料，直接给固定样本，避免把 BEGIN 行打码成乱码
    return { hit: true, kind: 'private-key', sample: '-----BEGIN … PRIVATE KEY-----', index: key.index, length: key[0].length }
  }

  let m = API_KEY_RE.exec(text)
  if (m) return hitAt('api-key', text, m.index, m[0].length)

  m = GITHUB_RE.exec(text)
  if (m) return hitAt('api-key', text, m.index, m[0].length)

  m = AWS_KEY_RE.exec(text)
  if (m) return hitAt('api-key', text, m.index, m[0].length)

  m = BEARER_RE.exec(text)
  if (m && tokenish(m[1])) {
    const start = m.index + m[0].lastIndexOf(m[1])
    return hitAt('api-key', text, start, m[1].length)
  }

  m = CREDENTIAL_RE.exec(text)
  if (m && credentialish(m[1])) {
    const start = m.index + m[0].lastIndexOf(m[1])
    return hitAt('credential', text, start, m[1].length)
  }

  CN_CREDENTIAL_RE.lastIndex = 0
  m = CN_CREDENTIAL_RE.exec(text)
  if (m && credentialish(m[1])) {
    const start = m.index + m[0].lastIndexOf(m[1])
    return hitAt('credential', text, start, m[1].length)
  }
  CN_QUOTED_CREDENTIAL_RE.lastIndex = 0
  m = CN_QUOTED_CREDENTIAL_RE.exec(text)
  if (m && credentialish(m[1])) {
    const start = m.index + m[0].lastIndexOf(m[1])
    return hitAt('credential', text, start, m[1].length)
  }

  USER_PASS_RE.lastIndex = 0
  m = USER_PASS_RE.exec(text)
  if (m && credentialish(m[2]) && (/[!@#$%^&*]/.test(m[2]) || WEAK_PAIRS.has(m[2].toLowerCase()))) {
    return hitAt('credential', text, m.index, m[0].length)
  }

  USER_PASS_EQUAL_RE.lastIndex = 0
  m = USER_PASS_EQUAL_RE.exec(text)
  if (m) {
    return hitAt('credential', text, m.index, m[0].length)
  }

  CMD_PASSWORD_RE.lastIndex = 0
  m = CMD_PASSWORD_RE.exec(text)
  if (m && credentialish(m[1])) {
    const start = m.index + m[0].lastIndexOf(m[1])
    return hitAt('credential', text, start, m[1].length)
  }

  const idCard = findIdCard(text)
  if (idCard) return idCard

  return findCard(text)
}

/**
 * 给工具返回的拒绝理由（可读中文 + 建议）。
 * 不含原文，只含打码样本；未命中返回 null。
 * @returns {string|null}
 */
export function rejectReason(text) {
  const hit = detectSensitive(text)
  if (!hit) return null
  const label = KIND_LABEL[hit.kind] ?? '敏感信息'
  return (
    `拒绝写入：检测到疑似${label}（${hit.sample}）。` +
    '长期记忆会跨会话持久留存，凭据与证件号不应入库；请改用环境变量或密钥管理服务引用。' +
    '若确实要记，请显式确认，并先手动脱敏。'
  )
}

/**
 * 替换检测到的敏感片段为占位符（仅用于不允许拒绝的自动摘要/观察路径；
 * 显式 memory_remember 仍用 rejectReason 拒绝写入）。
 */
export function redactSensitive(text) {
  let s = String(text ?? '')
  if (!s) return s
  for (let guard = 0; guard < 100; guard++) {
    const hit = detectSensitive(s)
    if (!hit) return s
    const label = KIND_LABEL[hit.kind] ?? hit.kind ?? 'sensitive'
    const secret = s.slice(hit.index, hit.index + hit.length)
    if (!secret) return s
    // detectSensitive 抓到的可能只是"password=..."这一处；同一明文密码在文中重复出现时
    // （例：digest 里既写 `SSH：root / xxx` 又写 `password='xxx'`），按值全部替换。
    // 用中文括号占位（[REDACTED:…] 会被 password= 的 ASCII 值正则再次当成凭据）。
    s = s.split(secret).join(`【已脱敏：${label}】`)
  }
  return s
}
