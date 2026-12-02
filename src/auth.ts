/**
 * 站点凭据（登录态）解析。
 *
 * 为什么需要这一层：DSH 自带的 `web_fetch` 实现明确「Requests carry no browser
 * cookies」（`packages/web/web-fetch-http/src/provider.ts`），因此凡是需要登录或订阅
 * 才能查看的页面（期刊全文、机构知识库、内部文档站），靠默认抓取只会拿到
 * 401/403 或一页登录提示。CiteLoop 既然要校验这些站点的引用，就必须自己带上凭据。
 *
 * 凭据来源按优先级：
 * 1. `CITELOOP_AUTH_<HOST>`：整体作为 `authorization` 请求头（例如 `Bearer xxx`）；
 * 2. `CITELOOP_COOKIE_<HOST>`：作为 `cookie` 请求头；
 * 3. 凭据文件：`CITELOOP_CREDENTIALS` 指定的路径，缺省为 `~/.citeloop/credentials.json`，
 *    形状 `{ "nature.com": { "cookie": "…", "headers": { "X-API-Key": "…" } } }`。
 *
 * 两条硬性约束：
 * - **凭据只发给策略允许的站点**（由 `sources.ts` 保证），避免把 cookie 泄露给第三方；
 * - **任何日志、报告、反馈包都不输出凭据内容**，只输出“某站点已加载凭据（类型、长度）”。
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 单个站点的凭据。 */
export interface Credential {
  /** 要附加到请求上的头部（已展开成 `cookie` / `authorization` / 自定义头）。 */
  readonly headers: Readonly<Record<string, string>>
  /** 凭据来源，仅用于日志与报告（不含机密）。 */
  readonly source: 'env' | 'file'
}

/** 凭据文件里单个站点的原始形状。 */
interface CredentialEntry {
  readonly cookie?: string
  readonly authorization?: string
  readonly headers?: Readonly<Record<string, string>>
}

/** 凭据文件内容：站点 → 凭据。 */
type CredentialFile = Readonly<Record<string, CredentialEntry>>

/** 缓存：凭据文件只读一次，避免每次抓取都碰磁盘。 */
let fileCache: CredentialFile | undefined

/**
 * 把域名编码成环境变量后缀：`nature.com` → `NATURE_COM`。
 *
 * 之所以要编码：环境变量名不允许 `.` 与 `-`，而域名里两者都很常见。
 *
 * @param host - 归一化域名。
 * @returns 全大写、非字母数字替换为 `_` 的后缀。
 * @example
 * hostEnvSuffix('papers.nature.com') // 'PAPERS_NATURE_COM'
 */
export function hostEnvSuffix(host: string): string {
  return host.toUpperCase().replace(/[^A-Z0-9]+/gu, '_').replace(/^_+|_+$/gu, '')
}

/**
 * 读取凭据文件（带缓存）。文件不存在、格式错误一律当作“没有凭据”，不抛错。
 *
 * @param path - 凭据文件路径；缺省取 `CITELOOP_CREDENTIALS` 或 `~/.citeloop/credentials.json`。
 * @returns 凭据表（可能为空对象）。
 * @example
 * loadCredentialFile('C:/Users/link/.citeloop/credentials.json')
 * // { 'nature.com': { cookie: 'session=…' } }
 */
export function loadCredentialFile(path?: string): CredentialFile {
  if (fileCache !== undefined) return fileCache
  const target = path ?? process.env['CITELOOP_CREDENTIALS'] ?? join(homedir(), '.citeloop', 'credentials.json')
  if (!existsSync(target)) {
    fileCache = {}
    return fileCache
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(target, 'utf8'))
    fileCache = typeof parsed === 'object' && parsed !== null ? (parsed as CredentialFile) : {}
  } catch {
    // 文件坏了不该让整轮校验失败：当作没有凭据，后面会以 401/403 的形式暴露出来。
    fileCache = {}
  }
  return fileCache
}

/**
 * 清空凭据文件缓存（测试用；长期运行的进程一般不需要调用）。
 *
 * @example
 * resetCredentialCache()
 */
export function resetCredentialCache(): void {
  fileCache = undefined
}

/**
 * 在凭据文件里按“精确 → 上级域”的顺序查找某个站点的凭据。
 *
 * 例：文件里配了 `nature.com`，请求 `papers.nature.com` 时也会命中，
 * 但请求 `notnature.com` 不会命中（后缀边界判断）。
 *
 * @param host - 归一化域名。
 * @param table - 凭据表（默认读文件）。
 * @returns 命中的凭据条目，未命中返回 `undefined`。
 * @example
 * findEntry('papers.nature.com', { 'nature.com': { cookie: 'a=1' } })
 */
export function findEntry(
  host: string,
  table: CredentialFile = loadCredentialFile(),
): CredentialEntry | undefined {
  const normalized = host.toLowerCase()
  const direct = table[normalized]
  if (direct !== undefined) return direct
  // 逐级去掉前缀子域，找上层配置（`a.b.c` → `b.c` → `c`）。
  const segments = normalized.split('.')
  for (let index = 1; index < segments.length - 1; index += 1) {
    const candidate = segments.slice(index).join('.')
    const entry = table[candidate]
    if (entry !== undefined) return entry
  }
  return undefined
}

/**
 * 解析某个站点可用的凭据。
 *
 * 环境变量优先于文件：临时排查时设一个变量就能覆盖文件里的旧 cookie。
 *
 * @param host - 归一化域名。
 * @returns 可直接并入请求头的凭据；没有配置时返回 `undefined`。
 * @example
 * ```ts
 * process.env.CITELOOP_COOKIE_NATURE_COM = 'session=abc'
 * credentialFor('nature.com') // { headers: { cookie: 'session=abc' }, source: 'env' }
 * ```
 */
export function credentialFor(host: string): Credential | undefined {
  // 环境变量按“从具体到宽泛”逐级尝试：配了 `NATURE_COM` 就能覆盖
  // `papers.nature.com` 的请求，不必为每个子域单独设一遍。
  const envHeaders: Record<string, string> = {}
  const segments = host.toLowerCase().split('.')
  for (let index = 0; index <= segments.length - 2; index += 1) {
    const suffix = hostEnvSuffix(segments.slice(index).join('.'))
    if (envHeaders['authorization'] === undefined) {
      const envAuth = process.env[`CITELOOP_AUTH_${suffix}`]
      if (envAuth !== undefined && envAuth.trim().length > 0) envHeaders['authorization'] = envAuth.trim()
    }
    if (envHeaders['cookie'] === undefined) {
      const envCookie = process.env[`CITELOOP_COOKIE_${suffix}`]
      if (envCookie !== undefined && envCookie.trim().length > 0) envHeaders['cookie'] = envCookie.trim()
    }
  }
  if (Object.keys(envHeaders).length > 0) return { headers: envHeaders, source: 'env' }

  const entry = findEntry(host)
  if (entry === undefined) return undefined
  const headers: Record<string, string> = {}
  if (entry.cookie !== undefined && entry.cookie.trim().length > 0) headers['cookie'] = entry.cookie.trim()
  if (entry.authorization !== undefined && entry.authorization.trim().length > 0) {
    headers['authorization'] = entry.authorization.trim()
  }
  for (const [name, value] of Object.entries(entry.headers ?? {})) {
    if (value.trim().length > 0) headers[name.toLowerCase()] = value.trim()
  }
  return Object.keys(headers).length === 0 ? undefined : { headers, source: 'file' }
}

/**
 * 生成一句**不含机密**的凭据描述，供日志与报告使用。
 *
 * 只说明“用了哪种凭据、多长”，绝不输出 cookie / token 的内容——
 * 这些日志会进终端历史、issue 与截图。
 *
 * @param host - 归一化域名。
 * @param credential - `credentialFor()` 的返回值。
 * @returns 例如 `nature.com：已加载登录凭据（cookie，长度 812，来源 env）`。
 * @example
 * describeCredential('nature.com', { headers: { cookie: 'session=abc' }, source: 'env' })
 * // 'nature.com：已加载登录凭据（cookie，长度 11，来源 env）'
 */
export function describeCredential(host: string, credential: Credential | undefined): string {
  if (credential === undefined) return `${host}：未配置登录凭据`
  const kinds = Object.keys(credential.headers)
  const lengths = kinds
    .map((name) => `${name} 长度 ${String(credential.headers[name]?.length ?? 0)}`)
    .join('，')
  return `${host}：已加载登录凭据（${lengths}，来源 ${credential.source}）`
}

/**
 * 面向用户的凭据配置说明（出现在报告与反馈包里）。
 *
 * 之所以把命令写全：用户遇到“需要登录”时，最需要的是一条能直接照抄的操作。
 */
export const AUTH_GUIDE = [
  '需要登录/订阅的站点请先配置凭据：',
  '1) 临时：设置环境变量 CITELOOP_COOKIE_<域名大写>（如 CITELOOP_COOKIE_NATURE_COM）或 CITELOOP_AUTH_<域名大写>；',
  '2) 长期：在 ~/.citeloop/credentials.json 里按 { "站点": { "cookie": "…" } } 配置，或用 CITELOOP_CREDENTIALS 指定文件路径。',
].join('')
