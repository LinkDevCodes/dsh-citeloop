/**
 * 凭据持久化：把用户常用站点的登录信息长期保存到 JSON 文件。
 *
 * 为什么单独拆一层：`auth.ts` 只负责“读出来用”，而“写进去、改、删、列出来”
 * 需要另外几件事——原子写（避免写一半断电把整个凭据文件弄坏）、
 * 目录自动创建、Unix 上 `0600` 权限、以及**永不把机密写进日志或报告**。
 * 这些都属于“存储”的职责，放在 `auth.ts` 里会让它既读又写、不好测试。
 *
 * 存储形状与 `auth.ts` 读取的文件格式完全一致：
 * ```json
 * { "nature.com": { "cookie": "session=…", "savedAt": 1733000000000 } }
 * ```
 * 多写的 `savedAt` / `note` 字段只是为了给用户看“什么时候存的”，
 * 读取侧忽略未知字段，因此手写这个文件（不带 `savedAt`）同样有效。
 *
 * 两条硬性约束（与 `auth.ts` 一致）：
 * - 任何日志、报告、命令回显里**只出现掩码**（`ma…on（长度 812）`），不出现明文；
 * - 写文件失败（权限、磁盘满）时返回错误对象，绝不抛异常把整轮校验带崩。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/** 已保存的单个站点凭据。 */
export interface StoredCredential {
  /** 浏览器会话 Cookie 整行（`a=1; b=2`）。 */
  readonly cookie?: string
  /** `authorization` 头，例如 `Bearer eyJ…`。 */
  readonly authorization?: string
  /** 站点要求的其它请求头（如 `x-api-key`）。 */
  readonly headers?: Readonly<Record<string, string>>
  /** 保存时间（毫秒时间戳），仅用于展示。 */
  readonly savedAt: number
  /** 用户自己写的备注（如“机构订阅账号”），可选。 */
  readonly note?: string
}

/** 凭据文件的内容：站点 → 凭据。 */
export type CredentialTable = Readonly<Record<string, StoredCredential>>

/** 用户要写入的一条凭据（不含 `savedAt`，由存储层补上）。 */
export interface CredentialInput {
  readonly cookie?: string
  readonly authorization?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly note?: string
}

/** 列表展示用的摘要：**不含任何密文**。 */
export interface CredentialSummary {
  /** 归一化域名。 */
  readonly host: string
  /** 该站点有哪些凭据（`cookie` / `authorization` / 自定义头名）。 */
  readonly kinds: readonly string[]
  /** 保存时间（毫秒）。 */
  readonly savedAt: number
  /** 各凭据的掩码长度描述，例如 `cookie 长度 812`。 */
  readonly masked: string
}

/** 单条凭据的最大长度：超过它基本是粘错了（把整个页面选择复制了）。 */
const MAX_SECRET_CHARS = 16_384

/** 文件名缓存，避免每次调用都重新拼路径。 */
const tableCache = new Map<string, CredentialTable>()

/**
 * 解析凭据文件路径。
 *
 * 优先级：配置里显式写的 `credentialsFile` > `CITELOOP_CREDENTIALS` 环境变量 >
 * `~/.citeloop/credentials.json`。与 `auth.ts` 的读取顺序保持一致，
 * 否则会出现“写进了 A 文件、读的却是 B 文件”的经典问题。
 *
 * @param config - 解析后的配置（可只带 `credentialsFile`）；`undefined` 表示全默认。
 * @returns 绝对路径（相对路径按当前工作目录展开）。
 * @example
 * credentialPath({ credentialsFile: 'D:/secrets/creds.json' }) // 'D:\\secrets\\creds.json'
 * credentialPath() // 'C:\\Users\\link\\.citeloop\\credentials.json'
 */
export function credentialPath(config?: { readonly credentialsFile?: string }): string {
  const configured = config?.credentialsFile?.trim()
  if (configured !== undefined && configured.length > 0) return resolve(configured)
  const fromEnv = process.env['CITELOOP_CREDENTIALS']?.trim()
  if (fromEnv !== undefined && fromEnv.length > 0) return resolve(fromEnv)
  return join(homedir(), '.citeloop', 'credentials.json')
}

/**
 * 读取凭据文件（带缓存）。
 *
 * 文件不存在、JSON 坏掉、根不是对象——一律当作空表：凭据缺失的正确表现是
 * “后面的请求拿到 401”，而不是插件在装配阶段炸掉。
 *
 * @param path - 凭据文件路径，默认 `credentialPath()`。
 * @returns 凭据表（可能为空对象）。
 * @example
 * readTable('C:/Users/link/.citeloop/credentials.json') // { 'nature.com': {...} }
 */
export function readTable(path: string = credentialPath()): CredentialTable {
  const cached = tableCache.get(path)
  if (cached !== undefined) return cached
  if (!existsSync(path)) {
    tableCache.set(path, {})
    return {}
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    const table = isObject(parsed) ? (parsed as CredentialTable) : {}
    tableCache.set(path, table)
    return table
  } catch {
    tableCache.set(path, {})
    return {}
  }
}

/**
 * 清空读缓存。
 *
 * 写入/删除之后必须调用，否则同一进程会一直读到旧内容
 * （`WeakMap` 式的缓存没有失效机制，只能显式清）。
 *
 * @param path - 只清某个文件；省略则清全部。
 * @returns 无返回值。
 * @example
 * resetTableCache('C:/Users/link/.citeloop/credentials.json')
 */
export function resetTableCache(path?: string): void {
  if (path === undefined) tableCache.clear()
  else tableCache.delete(path)
}

/**
 * 原子写入凭据表。
 *
 * 先写同目录的临时文件再 `rename`：`rename` 在同一分区上是原子的，
 * 于是“写到一半进程被杀”最坏结果是临时文件残留，而不会出现半截 JSON。
 * Unix 上顺手把权限收紧到 `0600`（Windows 忽略这一步，靠用户目录 ACL）。
 *
 * @param path - 目标文件路径。
 * @param table - 完整凭据表（调用方负责先读后改）。
 * @returns 无返回值；失败时抛错，由 `saveCredential()` 兜成错误对象。
 * @example
 * writeTable(path, { ...readTable(path), 'nature.com': entry })
 */
function writeTable(path: string, table: CredentialTable): void {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.tmp-${String(process.pid)}`
  writeFileSync(temporary, `${JSON.stringify(table, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  try {
    renameSync(temporary, path)
  } catch (error) {
    // 目标被占用（Windows 上杀毒软件偶发）时退回“直接覆盖”，宁可非原子也不要留下 .tmp 垃圾。
    rmSync(temporary, { force: true })
    writeFileSync(path, `${JSON.stringify(table, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  }
  try {
    chmodSync(path, 0o600)
  } catch {
    // Windows 上 chmod 基本无效，失败不算问题。
  }
  resetTableCache(path)
}

/**
 * 把机密压成掩码，用于日志、报告与命令回显。
 *
 * 规则：长度 ≤ 8 时只显示长度（避免“掩码比密文还长”反而泄露结构）；
 * 更长时保留首尾各 2 个字符，中间省略，并附上长度——既让人能核对“是不是这一串”，
 * 又不至于把整串泄露到终端历史与截图里。
 *
 * @param value - 机密原文（cookie / token）。
 * @returns 掩码字符串。
 * @example
 * maskSecret('session=abcdefghijklmnop') // 'se…op（长度 22）'
 * maskSecret('abc')                     // '••••（长度 3）'
 */
export function maskSecret(value: string): string {
  if (value.length <= 8) return `••••（长度 ${String(value.length)}）`
  return `${value.slice(0, 2)}…${value.slice(-2)}（长度 ${String(value.length)}）`
}

/**
 * 校验并规整一条待保存的凭据。
 *
 * 这里做的是“能提前发现就没有必要写进文件”的检查：空值、超长、非法头名。
 * 不校验凭据**是否真的有效**——那要发一次真实请求，属于 `/citeloop-login` 的验证步骤。
 *
 * @param input - 用户提供的原始凭据。
 * @returns `ok: true` 时带规整后的条目（已 trim、`savedAt` 已补）；`ok: false` 时带中文原因。
 * @example
 * validateEntry({ cookie: '  session=abc  ' })
 * // { ok: true, entry: { cookie: 'session=abc', savedAt: 1733000000000 } }
 * validateEntry({}) // { ok: false, error: '没有提供任何凭据值…' }
 */
export function validateEntry(input: CredentialInput): { ok: true; entry: StoredCredential } | { ok: false; error: string } {
  const cookie = input.cookie?.trim()
  const authorization = input.authorization?.trim()
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(input.headers ?? {})) {
    const key = name.trim().toLowerCase()
    const trimmed = String(value).trim()
    if (key.length === 0 || trimmed.length === 0) continue
    if (!/^[a-z0-9!#$%&'*+.^_`|~-]+$/u.test(key)) {
      return { ok: false, error: `请求头名不合法：${name}` }
    }
    headers[key] = trimmed
  }
  const provided = [cookie, authorization, ...Object.values(headers)].filter(
    (value): value is string => value !== undefined && value.length > 0,
  )
  if (provided.length === 0) {
    return { ok: false, error: '没有提供任何凭据值：请至少给出 cookie=… 或 authorization=…' }
  }
  const tooLong = provided.find((value) => value.length > MAX_SECRET_CHARS)
  if (tooLong !== undefined) {
    return { ok: false, error: `凭据过长（${String(tooLong.length)} 字符），请只粘贴请求头里的值` }
  }
  return {
    ok: true,
    entry: {
      ...(cookie === undefined || cookie.length === 0 ? {} : { cookie }),
      ...(authorization === undefined || authorization.length === 0 ? {} : { authorization }),
      ...(Object.keys(headers).length === 0 ? {} : { headers }),
      savedAt: Date.now(),
      ...(input.note === undefined || input.note.trim().length === 0 ? {} : { note: input.note.trim() }),
    },
  }
}

/**
 * 在凭据表里按“精确 → 逐级去掉前缀子域”的顺序查找站点。
 *
 * 与 `auth.ts` 的 `findEntry()` 同一套后缀规则：配了 `nature.com`，
 * `papers.nature.com` 也命中；但 `notnature.com` 不命中（后缀边界判断）。
 *
 * @param host - 已归一化的域名（小写、无 `www.`）。
 * @param table - 凭据表，默认读默认路径。
 * @returns 命中的条目；未命中返回 `undefined`。
 * @example
 * storedCredentialFor('papers.nature.com', { 'nature.com': { cookie: 'a=1', savedAt: 1 } })
 */
export function storedCredentialFor(host: string, table: CredentialTable = readTable()): StoredCredential | undefined {
  const normalized = host.toLowerCase()
  const direct = table[normalized]
  if (direct !== undefined) return direct
  const segments = normalized.split('.')
  for (let index = 1; index < segments.length - 1; index += 1) {
    const entry = table[segments.slice(index).join('.')]
    if (entry !== undefined) return entry
  }
  return undefined
}

/**
 * 保存（或覆盖）某一站点的凭据。
 *
 * 覆盖是“合并”而不是“替换”：只给 `cookie` 时，之前存的 `authorization` 会保留，
 * 因为用户往往分两次补齐不同凭据。
 *
 * @param host - 已归一化的域名。
 * @param input - 要保存的凭据。
 * @param config - 解析后的配置（用到 `credentialsFile`）。
 * @returns 成功时带写入路径；失败时带中文原因。
 * @example
 * saveCredential('nature.com', { cookie: 'session=abc' }, config)
 * // { ok: true, path: 'C:\\Users\\link\\.citeloop\\credentials.json' }
 */
export function saveCredential(
  host: string,
  input: CredentialInput,
  config?: { readonly credentialsFile?: string },
): { ok: true; path: string } | { ok: false; error: string } {
  const validation = validateEntry(input)
  if (!validation.ok) return validation
  const path = credentialPath(config)
  try {
    const table = { ...readTable(path), [host.toLowerCase()]: validation.entry }
    writeTable(path, table)
    return { ok: true, path }
  } catch (error) {
    return { ok: false, error: `写入凭据文件失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * 删除某一站点的凭据。
 *
 * @param host - 已归一化的域名。
 * @param config - 解析后的配置（用到 `credentialsFile`）。
 * @returns `true` 表示确实删掉了；站点本来就没有凭据时返回 `false`。
 * @example
 * removeCredential('nature.com', config) // true
 */
export function removeCredential(host: string, config?: { readonly credentialsFile?: string }): boolean {
  const path = credentialPath(config)
  const table = { ...readTable(path) }
  const key = host.toLowerCase()
  if (table[key] === undefined) return false
  delete table[key]
  try {
    writeTable(path, table)
    return true
  } catch {
    return false
  }
}

/**
 * 列出已保存的站点（**不含密文**）。
 *
 * 按保存时间倒序：最近用过的排前面，符合“常用站点”的心智模型。
 *
 * @param config - 解析后的配置（用到 `credentialsFile`）。
 * @returns 每个站点一条摘要；没有任何凭据时返回空数组。
 * @example
 * listCredentials(config)
 * // [{ host: 'nature.com', kinds: ['cookie'], savedAt: 1733…, masked: 'cookie 长度 812' }]
 */
export function listCredentials(config?: { readonly credentialsFile?: string }): CredentialSummary[] {
  const table = readTable(credentialPath(config))
  const summaries: CredentialSummary[] = []
  for (const [host, entry] of Object.entries(table)) {
    if (!isObject(entry)) continue
    const kinds: string[] = []
    const masked: string[] = []
    if (typeof entry.cookie === 'string' && entry.cookie.length > 0) {
      kinds.push('cookie')
      masked.push(`cookie ${maskSecret(entry.cookie)}`)
    }
    if (typeof entry.authorization === 'string' && entry.authorization.length > 0) {
      kinds.push('authorization')
      masked.push(`authorization ${maskSecret(entry.authorization)}`)
    }
    for (const [name, value] of Object.entries(entry.headers ?? {})) {
      if (typeof value !== 'string' || value.length === 0) continue
      kinds.push(name)
      masked.push(`${name} ${maskSecret(value)}`)
    }
    summaries.push({
      host,
      kinds,
      savedAt: typeof entry.savedAt === 'number' ? entry.savedAt : 0,
      masked: masked.join('；'),
    })
  }
  return summaries.sort((left, right) => right.savedAt - left.savedAt)
}

/** 判断是不是普通对象（排除数组与 null）。 */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
