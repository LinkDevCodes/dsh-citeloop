/**
 * 登录凭据采集表：当用户限定的站点需要登录/订阅时，**主动告诉用户该提供什么、怎么提供**。
 *
 * 为什么需要这一层：`sources.ts` 只会得出「这个来源要求登录」这个结论，
 * 但用户通常不知道自己要复制的是 Cookie 还是 Token、该粘哪一段。
 * 而这两件事是可以确定性探测出来的：
 *
 * 1. 401/403 响应头里的 `www-authenticate` 会明说认证方式（Bearer / Basic）；
 * 2. 被重定向到 `/login`、`/sso` 时，登录页本身就是一份“字段清单”：
 *    `<input name="username">`、`<input type="password">`、隐藏的 csrf 字段……
 *    把它解析出来，用户就知道这个站点要的是账号口令、还是第三方 SSO、还是有 API 令牌。
 *
 * 于是这里产出的是**一张可照抄的表**：站点 → 认证方式 → 需要的字段 → 三条填写路径
 * （命令保存 / 环境变量 / 手写文件）→ 保存后如何验证。
 *
 * 刻意**不做**的事情：不自动提交账号口令。真实站点的登录表单普遍带 csrf、验证码、
 * 双因子与 JS 加密，自动提交既脆弱又危险；采集表只把“该给什么”列清楚，
 * 由用户把 Cookie 或令牌交给我们（这两样本来就是他登录之后才有的）。
 *
 * 另一个约束：本文件产出的所有文本里**不出现任何机密**——掩码规则在 `store.ts`。
 */
import type { ResolvedConfig } from './config.ts'
import type { SourcePolicy, VerificationReport } from './types.ts'
import { AUTH_GUIDE, credentialFor, describeCredential, hostEnvSuffix } from './auth.ts'
import { logCredentialForm } from './log.ts'
import { hostOf } from './policy.ts'
import { credentialPath, maskSecret } from './store.ts'

/** 标题常量：报告与命令输出共用，避免两处措辞漂移。 */
export const CREDENTIAL_SECTION_TITLE = '登录凭据采集表'

/** 探测登录页时使用的 UA（与 `sources.ts` 一致，避免被 WAF 当成脚本）。 */
const USER_AGENT = 'CiteLoop/0.1 (citation verifier)'

/** 单条来源只取登录页的正文，超过这个长度就截断（登录页通常很短）。 */
const LOGIN_PAGE_MAX_CHARS = 200_000

/** 站点期望的凭据形态。 */
export type AuthScheme =
  /** 浏览器会话 Cookie（最常见：期刊、机构库） */
  | 'cookie'
  /** `Authorization: Basic ...`（HTTP 基本认证，少见于论文站点） */
  | 'basic'
  /** `Authorization: Bearer <token>`（API 与单点登录） */
  | 'bearer'
  /** 未知：只能按 Cookie 试 */
  | 'unknown'

/** 登录表单里的一个字段。 */
export interface LoginField {
  /** 字段的 `name` 属性，提交时必须带这个名字。 */
  readonly name: string
  /** 字段类型（`text` / `password` / `hidden` / `email` …）。 */
  readonly type: string
  /** 人类可读标签（来自 `<label for>` 或 `placeholder`），可能没有。 */
  readonly label?: string
  /** 是否隐藏字段（csrf、redirect_to 之类，提交时必须原样带上）。 */
  readonly hidden: boolean
}

/** 一次登录探测的结果。 */
export interface LoginProbe {
  /** 归一化后的站点域名。 */
  readonly host: string
  /** 触发“需要登录”的那个地址。 */
  readonly url: string
  /** 探测时拿到的 HTTP 状态码。 */
  readonly status?: number
  /** 站点期望的凭据形态。 */
  readonly scheme: AuthScheme
  /** 登录页地址（被重定向时才有）。 */
  readonly loginUrl?: string
  /** 登录表单的提交地址。 */
  readonly action?: string
  /** 登录表单的提交方法。 */
  readonly method?: 'get' | 'post'
  /** 登录表单里的输入字段。 */
  readonly fields: readonly LoginField[]
  /** 探测过程中的观察（“未找到表单，可能由脚本渲染”之类），不含机密。 */
  readonly notes: readonly string[]
  /** 探测时间（毫秒时间戳）。 */
  readonly probedAt: number
}

/** 探测用的最小 fetch 形状，便于测试替身。 */
export interface ProbeResponse {
  readonly status: number
  readonly ok: boolean
  readonly url: string
  readonly redirected: boolean
  readonly headers: { get(name: string): string | null }
  text(): Promise<string>
}

/** 可注入的探测实现（返回原始响应，解析留给本文件）。 */
export type ProbeFetch = (
  url: string,
  init: { headers: Record<string, string>; redirect: 'follow'; signal: AbortSignal },
) => Promise<ProbeResponse>

/**
 * 从登录页 HTML 里解析出表单字段。
 *
 * 用正则而不是引入 HTML 解析库：登录页结构简单、样式千变万化，
 * 我们只需要 `name` / `type` / 标签三样东西，正则足够且不增加依赖。
 *
 * @param html - 登录页 HTML 原文。
 * @param baseUrl - 用于把相对 `action` 补成绝对地址。
 * @returns 提交地址、方法与被过滤过的字段列表（去掉 submit/button 类）。
 * @example
 * parseLoginForm('<form method="post" action="/login"><input name="user"><input type="password" name="pwd"></form>', 'https://a.com')
 * // { action: 'https://a.com/login', method: 'post', fields: [{ name: 'user', type: 'text', hidden: false }, ...] }
 */
export function parseLoginForm(
  html: string,
  baseUrl: string,
): { action?: string; method?: 'get' | 'post'; fields: LoginField[] } {
  const form = /<form\b([^>]*)>/iu.exec(html)
  const formAttributes = form?.[1] ?? ''
  const rawAction = readAttribute(formAttributes, 'action')
  const rawMethod = readAttribute(formAttributes, 'method')?.toLowerCase()
  const labels = collectLabels(html)
  const fields: LoginField[] = []
  const seen = new Set<string>()
  for (const match of html.matchAll(/<input\b([^>]*)>/giu)) {
    const attributes = match[1] ?? ''
    const name = readAttribute(attributes, 'name')
    if (name === undefined || name.length === 0 || seen.has(name)) continue
    const type = (readAttribute(attributes, 'type') ?? 'text').toLowerCase()
    // 提交控件不是“用户需要提供的信息”，列出来只会干扰填写。
    if (['submit', 'button', 'image', 'reset', 'file'].includes(type)) continue
    seen.add(name)
    const label = labels.get(name) ?? readAttribute(attributes, 'placeholder') ?? readAttribute(attributes, 'aria-label')
    const hidden = type === 'hidden'
    fields.push({
      name,
      type,
      hidden,
      ...(label === undefined || label.length === 0 ? {} : { label: label.slice(0, 80) }),
    })
  }
  const result: { action?: string; method?: 'get' | 'post'; fields: LoginField[] } = { fields }
  if (rawAction !== undefined && rawAction.length > 0) {
    try {
      result.action = new URL(rawAction, baseUrl).toString()
    } catch {
      // action 写坏了（比如 `#`）就不给地址，让采集表提示用户手动确认。
    }
  }
  if (rawMethod === 'post' || rawMethod === 'get') result.method = rawMethod
  return result
}

/**
 * 从一段 HTML 属性串里读某个属性的值（大小写不敏感，支持单/双引号与裸值）。
 *
 * 只做“够用”的解析：登录页的属性值不会包含嵌套引号之外的怪结构，
 * 引入完整 HTML 解析器对这里没有收益。
 *
 * @param attributes - 标签内部的属性串，如 `name="user" type="text"`。
 * @param name - 属性名，大小写不敏感。
 * @returns 属性值（已做最小实体还原）；不存在时返回 `undefined`。
 * @example
 * readAttribute('name="user" type=text', 'type') // => 'text'
 */
function readAttribute(attributes: string, name: string): string | undefined {
  const pattern = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'iu')
  const match = pattern.exec(attributes)
  if (match === null) return undefined
  const raw = match[1] ?? match[2] ?? match[3] ?? ''
  return raw
    .replace(/&quot;/gu, '"')
    .replace(/&#39;/gu, "'")
    .replace(/&amp;/gu, '&')
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .trim()
}

/**
 * 收集 `<label for="...">文本</label>` 的映射，用来给字段补人类可读标签。
 *
 * @param html - 登录页 HTML。
 * @returns `name → 标签文本`；没有 `<label>` 时为空 Map。
 * @example
 * collectLabels('<label for="user">邮箱</label>').get('user') // => '邮箱'
 */
function collectLabels(html: string): Map<string, string> {
  const labels = new Map<string, string>()
  for (const match of html.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label>/giu)) {
    const target = readAttribute(match[1] ?? '', 'for')
    if (target === undefined || target.length === 0) continue
    // 标签里可能嵌了 `<span>`，去标签后压平空白即可。
    const text = (match[2] ?? '').replace(/<[^>]*>/gu, ' ').replace(/\s+/gu, ' ').trim()
    if (text.length > 0 && !labels.has(target)) labels.set(target, text.slice(0, 80))
  }
  return labels
}

/**
 * 解析 `www-authenticate` 响应头，提取站点声明的认证方式。
 *
 * 头形如 `Basic realm="x", Bearer error="invalid_token"`：按逗号切分后取每段的第一个词。
 *
 * @param headers - 响应的 headers 对象（只要 `get()`）。
 * @returns 小写、去重后的认证方式列表；没有该头时返回空数组。
 * @example
 * authSchemesOf({ get: () => 'Bearer' }) // => ['bearer']
 */
function authSchemesOf(headers: { get(name: string): string | null }): string[] {
  const raw = headers.get('www-authenticate')
  if (raw === null || raw.length === 0) return []
  const schemes: string[] = []
  for (const part of raw.split(',')) {
    const word = part.trim().split(/\s+/u)[0]?.toLowerCase()
    if (word !== undefined && word.length > 0 && !schemes.includes(word)) schemes.push(word)
  }
  return schemes
}

/**
 * 探测一个“需要登录”的地址，产出采集表所需的事实。
 *
 * 探测顺序：请求原地址 → 若重定向到登录页就解析该页 → 否则若返回的是登录墙页面
 * 就直接解析它 → 若两者都没有，只给出认证方式与操作建议（不猜路径、不乱发请求）。
 *
 * @param url - 触发需要登录的地址。
 * @param config - 解析后的配置（用 `fetchTimeoutMs`、`credentialsFile`）。
 * @param policy - 本轮来源范围；范围外不探测（避免把凭据发给未授权站点）。
 * @param fetchImpl - 可注入的 fetch（测试用），默认全局 `fetch`。
 * @returns 探测结果；网络异常也会返回一份带 `notes` 的结果，而不是抛错。
 * @example
 * const probe = await probeLogin('https://www.nature.com/articles/x', config)
 * probe.scheme // 'cookie'
 * probe.fields.map((field) => field.name) // ['username', 'password', 'csrf']
 */
export async function probeLogin(
  url: string,
  config: ResolvedConfig,
  policy: SourcePolicy = { domains: [] },
  fetchImpl: ProbeFetch = fetch as unknown as ProbeFetch,
): Promise<LoginProbe> {
  const host = hostOf(url) ?? url
  const base: LoginProbe = {
    host,
    url,
    scheme: 'cookie',
    fields: [],
    notes: [],
    probedAt: Date.now(),
  }
  // 范围外的地址一律不探测：探测会带凭据，绝不能发给用户没允许的站点。
  if (policy.domains.length > 0 && hostOf(url) !== undefined) {
    const inside = policy.domains.some((domain) => host === domain || host.endsWith(`.${domain}`))
    if (!inside) {
      return { ...base, notes: [`该地址不在本轮的来源范围内（${policy.domains.join('、')}），未进行探测`] }
    }
  }
  const credential = credentialFor(host, credentialPath(config))
  const headers: Record<string, string> = {
    'user-agent': USER_AGENT,
    accept: 'text/html,application/xhtml+xml,*/*;q=0.5',
    ...(credential?.headers ?? {}),
  }
  let page = ''
  let finalUrl = url
  try {
    const response = await fetchImpl(url, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(config.fetchTimeoutMs),
    })
    const schemes = authSchemesOf(response.headers)
    const scheme = schemes.includes('bearer') ? 'bearer' : schemes.includes('basic') ? 'basic' : 'cookie'
    const redirectedToLogin = response.redirected && /login|signin|sign-in|sso|auth/iu.test(response.url)
    page = (await response.text()).slice(0, LOGIN_PAGE_MAX_CHARS)
    finalUrl = response.url
    const notes: string[] = []
    if (credential !== undefined) notes.push(describeCredential(host, credential))
    if (response.status === 401 || response.status === 403) {
      notes.push(`站点返回 HTTP ${String(response.status)}：需要登录态或权限不足`)
    }
    if (schemes.length > 0) notes.push(`响应头声明认证方式：${schemes.join('、')}`)

    if (redirectedToLogin) {
      const form = parseLoginForm(page, finalUrl)
      if (form.fields.length === 0) {
        notes.push('登录页里没有找到表单：可能由脚本渲染，或走的是第三方单点登录')
      }
      return {
        ...base,
        status: response.status,
        scheme,
        loginUrl: finalUrl,
        fields: form.fields,
        notes,
        ...(form.action === undefined ? {} : { action: form.action }),
        ...(form.method === undefined ? {} : { method: form.method }),
      }
    }

    const form = parseLoginForm(page, finalUrl)
    if (form.fields.length > 0) {
      notes.push('返回的是登录/订阅提示页，已从中解析出表单字段')
      return {
        ...base,
        status: response.status,
        scheme,
        loginUrl: finalUrl,
        fields: form.fields,
        notes,
        ...(form.action === undefined ? {} : { action: form.action }),
        ...(form.method === undefined ? {} : { method: form.method }),
      }
    }
    notes.push('页面里没有登录表单：通常意味着需要整段会话 Cookie（或该站点走单点登录）')
    return { ...base, status: response.status, scheme, notes }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      ...base,
      notes: [`探测失败：${message}`, '可以直接提供浏览器里该站点的 Cookie，或在 /citeloop-login 里手动指定'],
    }
  }
}

/**
 * 把一次探测结果渲染成一张「凭据采集表」（Markdown）。
 *
 * 表格分三段：站点事实（状态/认证方式/登录页/表单字段）、需要你提供的信息、
 * 三条填写路径（命令 / 环境变量 / 手写文件）+ 保存后的验证方式。
 * 全文不含机密，只有“要给什么”的说明。
 *
 * @param probe - `probeLogin()` 的结果。
 * @param config - 解析后的配置（用于展示凭据文件路径与环境变量名）。
 * @returns Markdown 片段，以 `### 需要登录：<host>` 开头。
 * @example
 * renderCredentialForm(probe, config)
 * // '### 需要登录：nature.com\n\n| 项目 | 内容 |\n| --- | --- | …'
 */
export function renderCredentialForm(probe: LoginProbe, config: ResolvedConfig): string {
  const path = credentialPath(config)
  const envSuffix = hostEnvSuffix(probe.host)
  const schemeLabel =
    probe.scheme === 'bearer'
      ? 'Bearer 令牌（Authorization 头）'
      : probe.scheme === 'basic'
        ? 'HTTP 基本认证（用户名 + 口令）'
        : 'Cookie 会话（浏览器登录态）'
  const editableFields = probe.fields.filter((field) => !field.hidden)
  const hiddenFields = probe.fields.filter((field) => field.hidden)
  const lines: string[] = [
    `### 需要登录：${probe.host}`,
    '',
    '| 项目 | 内容 |',
    '| --- | --- |',
    `| 站点 | ${probe.host} |`,
    `| 触发地址 | ${probe.url} |`,
    `| HTTP 状态 | ${probe.status === undefined ? '未取到（网络失败）' : String(probe.status)} |`,
    `| 认证方式 | ${schemeLabel} |`,
    `| 登录页 | ${probe.loginUrl ?? '未识别到（可能直接返回 401/403）'} |`,
    `| 表单提交 | ${probe.method === undefined ? '未识别' : `${probe.method.toUpperCase()} ${probe.action ?? probe.loginUrl ?? ''}`.trim()} |`,
    '',
  ]
  if (probe.fields.length > 0) {
    lines.push('**站点登录页要求的字段**', '', '| 字段 | 类型 | 标签 | 说明 |', '| --- | --- | --- | --- |')
    for (const field of probe.fields) {
      lines.push(
        `| \`${field.name}\` | ${field.type} | ${field.label ?? '—'} | ${field.hidden ? '隐藏字段（提交时原样带上）' : '需要你填写或由浏览器自动带出'} |`,
      )
    }
    lines.push('')
  }
  if (probe.notes.length > 0) {
    lines.push('**探测记录**', '')
    for (const note of probe.notes) lines.push(`- ${note}`)
    lines.push('')
  }
  lines.push(
    '**需要你提供的信息**',
    '',
    '| 信息 | 说明 | 是否必需 | 从哪里拿 |',
    '| --- | --- | --- | --- |',
    '| Cookie | 浏览器里登录后的会话串，通常以 `session=` 之类开头 | 推荐（最通用） | 浏览器 F12 → Network → 任意一个本站请求 → 请求头 `Cookie` 整行复制 |',
    '| Authorization | 站点签发的令牌，形如 `Bearer eyJ…` | 认证方式为令牌时必需 | 站点 API 文档或开发者设置页 |',
    '',
    '**填在哪里（三选一）**',
    '',
    `1. 存进凭据文件（推荐，下次自动用）：\`/citeloop-login ${probe.host} cookie=<粘贴整行 Cookie>\``,
    `2. 只在本机进程里生效（不落盘）：\`CITELOOP_COOKIE_${envSuffix}=<整行 Cookie>\``,
    `   令牌写法：\`CITELOOP_AUTH_${envSuffix}=Bearer <token>\``,
    `3. 手动编辑 \`${path}\`：`,
    '',
    '```json',
    `{ "${probe.host}": { ${probe.scheme === 'bearer' ? '"authorization": "Bearer …"' : '"cookie": "…"'} } }`,
    '```',
    '',
    '**保存后如何验证**：再跑一次 `/citeloop-report`（或 `/citeloop`）；',
    '来源状态从「需要登录或权限」变成「可用」即成功。`/citeloop-login` 可查看已保存的站点（只显示掩码）。',
    '',
    '> 安全提示：Cookie 与令牌等同于密码。凭据文件请只放在自己账号下（Unix 会写成 0600）；',
    '> 在聊天框里直接粘会留在会话记录中，能写文件时优先用文件或环境变量。',
  )
  if (editableFields.some((field) => field.type === 'password')) {
    lines.push(
      '',
      '> 该站点是账号口令表单。本插件**不会**替你自动登录（表单普遍带验证码、双因子与 JS 加密），',
      '> 请登录后复制 Cookie 或令牌，而不是把账号密码贴进来。',
    )
  }
  if (hiddenFields.length > 0) {
    lines.push('', `> 表单里有 ${String(hiddenFields.length)} 个隐藏字段（如 ${hiddenFields.map((field) => `\`${field.name}\``).join('、')}），自动提交需要原样保留它们。`)
  }
  return lines.join('\n')
}

/**
 * 把多张采集表拼成一段（报告章节与命令输出共用）。
 *
 * @param probes - 探测结果列表；为空时返回空串，方便调用方直接 `if (text.length > 0)`。
 * @param config - 解析后的配置。
 * @returns 每张表之间空两行的 Markdown；没有探测结果时返回 `''`。
 * @example
 * renderCredentialForms(probes, config).startsWith('### 需要登录：') // true
 */
export function renderCredentialForms(probes: readonly LoginProbe[], config: ResolvedConfig): string {
  if (probes.length === 0) return ''
  return probes.map((probe) => renderCredentialForm(probe, config)).join('\n\n')
}

/**
 * 从验证报告里挑出“需要登录”的来源，逐个探测并去重。
 *
 * 去重按站点：一篇文章的三个 URL 都 401 时，用户只需要填一次 Cookie。
 * 上限受 `maxLoginProbes` 约束，避免一回合探测十几个站点把命令拖慢。
 *
 * @param report - L3 的验证报告。
 * @param config - 解析后的配置（`autoCredentialForm` / `maxLoginProbes` / 超时）。
 * @param probeImpl - 可注入的探测实现（测试用）。
 * @returns 探测结果列表（最多 `maxLoginProbes` 条）；`autoCredentialForm` 关闭时返回空数组。
 * @example
 * const probes = await credentialRequestsFrom(report, config)
 * // [{ host: 'nature.com', scheme: 'cookie', notes: [...] }]
 */
export async function credentialRequestsFrom(
  report: VerificationReport,
  config: ResolvedConfig,
  probeImpl: (url: string, config: ResolvedConfig, policy: SourcePolicy) => Promise<LoginProbe> = probeLogin,
): Promise<LoginProbe[]> {
  if (!config.autoCredentialForm) return []
  const seen = new Set<string>()
  const targets: { url: string; host: string }[] = []
  for (const verdict of report.units) {
    for (const source of verdict.unit.sources) {
      if (source.status !== 'forbidden') continue
      const url = source.loginUrl ?? source.url
      if (url === undefined) continue
      const host = hostOf(url)
      if (host === undefined || seen.has(host)) continue
      seen.add(host)
      targets.push({ url, host })
      if (targets.length >= config.maxLoginProbes) break
    }
    if (targets.length >= config.maxLoginProbes) break
  }
  const probes: LoginProbe[] = []
  for (const target of targets) {
    probes.push(await probeImpl(target.url, config, report.policy))
  }
  return probes
}

/**
 * 校验完成后，若报告里有「需要登录/权限」的来源，生成凭据采集表。
 *
 * 三个入口（`/citeloop`、`/citeloop-report`、`citeloop_check`）共用这一段，
 * 保证“同一份报告在不同入口里给出的补救指引完全一致”。
 * 正常通过的草稿不会多出一段无关表格（没有 `forbidden` 来源就直接返回空串）。
 *
 * @param report - L3 的验证报告。
 * @param config - 解析后的配置（`autoCredentialForm` 关闭时直接返回空串）。
 * @param probeImpl - 可注入的探测实现（测试用）。
 * @returns Markdown 片段（空串表示没有需要登录的来源）。
 * @example
 * // 报告里 nature.com 的来源状态为 forbidden
 * await credentialSection(report, config) // '### 需要登录：nature.com …'
 */
export async function credentialSection(
  report: VerificationReport,
  config: ResolvedConfig,
  probeImpl?: (url: string, config: ResolvedConfig, policy: SourcePolicy) => Promise<LoginProbe>,
): Promise<string> {
  const needsLogin = report.units.some((verdict) =>
    verdict.unit.sources.some((source) => source.status === 'forbidden'))
  if (!needsLogin) return ''
  const probes = await (probeImpl === undefined
    ? credentialRequestsFrom(report, config)
    : credentialRequestsFrom(report, config, probeImpl))
  if (probes.length > 0) logCredentialForm(probes.map((probe) => probe.host))
  return renderCredentialForms(probes, config)
}

/**
 * 一行“凭据已保存”的确认文案（掩码，不含机密）。
 *
 * @param host - 站点域名。
 * @param kinds - 保存的类型（`cookie` / `authorization` / 头名）。
 * @param value - 用户提供的原文，仅用于生成掩码长度。
 * @param path - 写入的文件路径。
 * @returns 例如 `nature.com：已保存 cookie（se…op（长度 812））→ C:\Users\link\.citeloop\credentials.json`。
 * @example
 * savedMessage('nature.com', ['cookie'], 'session=abcdefgh', 'C:/c.json')
 */
export function savedMessage(host: string, kinds: readonly string[], value: string, path: string): string {
  return `${host}：已保存 ${kinds.join('、')}（${maskSecret(value)}）→ ${path}`
}

/**
 * 面向用户的凭据配置总说明（命令 `/citeloop-login` 无参数时展示）。
 *
 * @returns 多行中文说明，包含已保存站点数、文件路径与三种写法。
 * @example
 * AUTH_HELP_LINES.join('\n')
 */
export const AUTH_HELP_LINES: readonly string[] = [
  `配置站点登录凭据（${CREDENTIAL_SECTION_TITLE}）：`,
  '  /citeloop-login <域名> cookie=<整行 Cookie>          保存 Cookie',
  '  /citeloop-login <域名> authorization=Bearer <token>  保存令牌',
  '  /citeloop-login <域名> header:x-api-key=<值>         保存自定义请求头',
  '  /citeloop-login <域名>            只探测该站点需要什么凭据，给出采集表',
  '  /citeloop-login                   查看已保存的站点（只显示掩码）',
  '  /citeloop-login <域名> clear      删除该站点的凭据',
  '',
  AUTH_GUIDE,
]
