/**
 * 来源范围策略（L1 触发层 → L2 取证层的约束）。
 *
 * 要解决的问题：很多论文/报告只允许引用**特定站点**的内容（机构库、期刊网站、
 * 内部知识库），而这些站点常常需要登录或订阅。CiteLoop 用一句 `@站点` 让用户在
 * 输入框里直接声明约束：
 *
 * ```
 * 请只用 @nature.com 上的论文写一段关于 XX 的总结
 * ```
 *
 * 这里的“策略”只是一个域名白名单：
 * - `domains` 为空 → 不限制来源；
 * - `domains` 非空 → **只允许**这些站点（含子域）的内容，且草稿**必须**至少
 *   引用到其中一个站点（对应“一定要用这个网站”）。
 *
 * 为什么这样做（而不是去改 DSH 的 `@` 菜单）：DSH 的 `@` 候选只有文件/目录/会话，
 * 服务端插件无法往里加条目；但 `@路径` 在消息里就是**普通文本**
 * （`@example.com`、`@"example.com"`），所以插件可以在 L1 解析用户消息，
 * 拿到和用户输入完全一致的约束。
 *
 * 本文件是纯函数层：不读配置、不发请求、不打日志，便于单测。
 */
import type { SourcePolicy } from './types.ts'

/**
 * 域名的合法形态：至少两段、只含字母数字与连字符、顶级域至少两个字母。
 *
 * 之所以严格到“必须有顶级域”，是为了把 `@src/index.ts`、`@.gitignore`
 * 这类文件路径引用排除掉——它们同样以 `@` 开头。
 */
const HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/u

/** 用户消息里的 `@词元`：`@example.com`、`@"example.com"`（引号形态带空格时使用）。 */
const DIRECTIVE_PATTERN = /(?:^|\s)@(?:"([^"]+)"|([^\s]+))/gu

/** 句末标点：`@nature.com。` 这种写法要能识别。 */
const TRAILING_PUNCTUATION = /[.,;:!?，。；：！？、）)】」』"'”’]+$/u

/**
 * 把任意写法归一成一个域名。
 *
 * 支持：`Example.COM`、`www.example.com`、`https://example.com/a/b`、
 * `example.com/path`、`example.com:8443`。返回 `undefined` 表示“不像域名”。
 *
 * @param input - 用户写的站点片段（可能带协议、路径、端口、大小写）。
 * @returns 归一化后的域名（小写、去掉 `www.`），或 `undefined`。
 * @example
 * ```ts
 * normalizeHost('https://WWW.Nature.com/articles/x') // 'nature.com'
 * normalizeHost('src/index.ts')                       // undefined
 * ```
 */
export function normalizeHost(input: string): string | undefined {
  let raw = input.trim()
  if (raw.length === 0) return undefined
  // 带协议的写法直接交给 URL 解析，能顺带处理端口、查询串与国际化域名。
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(raw)) {
    try {
      raw = new URL(raw).hostname
    } catch {
      return undefined
    }
  } else {
    // 无协议：取路径之前的部分；`@src/index.ts` 会剩下 `src`，随后被 HOST_PATTERN 否掉。
    raw = raw.split(/[/?#]/u)[0] ?? ''
    raw = raw.split(':')[0] ?? ''
  }
  raw = raw.replace(TRAILING_PUNCTUATION, '').toLowerCase()
  if (raw.startsWith('www.')) raw = raw.slice(4)
  return HOST_PATTERN.test(raw) ? raw : undefined
}

/**
 * 从 URL 里取域名。
 *
 * @param url - 绝对 URL。
 * @returns 归一化域名；URL 不合法或没有主机名时返回 `undefined`。
 * @example
 * hostOf('https://www.nature.com/articles/x') // 'nature.com'
 */
export function hostOf(url: string): string | undefined {
  try {
    return normalizeHost(new URL(url).hostname)
  } catch {
    return undefined
  }
}

/**
 * 解析用户消息里的 `@站点` 声明。
 *
 * 只接受“看起来像域名”的词元，因此同一段话里既有的文件引用 `@src/index.ts`
 * 不会被误当成站点限制。多个站点可以并列写，去重后按出现顺序返回。
 *
 * @param text - 一条用户消息的纯文本。
 * @returns 去重后的域名列表；没有任何声明时返回空数组。
 * @example
 * ```ts
 * parseSourceDirectives('只用 @nature.com 与 @"science.org" 的内容')
 * // ['nature.com', 'science.org']
 * parseSourceDirectives('看看 @src/index.ts 这个文件') // []
 * ```
 */
export function parseSourceDirectives(text: string): readonly string[] {
  if (!text.includes('@')) return []
  const domains: string[] = []
  for (const match of text.matchAll(DIRECTIVE_PATTERN)) {
    const raw = match[1] ?? match[2] ?? ''
    const host = normalizeHost(raw)
    if (host !== undefined && !domains.includes(host)) domains.push(host)
  }
  return domains
}

/**
 * 判断某个域名是否落在策略内。
 *
 * 允许子域：限制 `nature.com` 时 `www.nature.com`、`papers.nature.com` 都算命中，
 * 但 `notnature.com`、`nature.com.evil.io` 不算——用的是“后缀 = 域名”的边界判断，
 * 而不是字符串 `endsWith`。
 *
 * @param host - 待判断的域名（可为 `undefined`，例如来源没有 URL）。
 * @param policy - 生效的来源策略。
 * @returns `true` 表示允许；策略为空时恒为 `true`。
 * @example
 * ```ts
 * isHostAllowed('papers.nature.com', { domains: ['nature.com'] }) // true
 * isHostAllowed('nature.com.evil.io', { domains: ['nature.com'] }) // false
 * isHostAllowed('example.com', { domains: [] })                    // true
 * ```
 */
export function isHostAllowed(host: string | undefined, policy: SourcePolicy): boolean {
  if (policy.domains.length === 0) return true
  if (host === undefined) return false
  const normalized = host.toLowerCase()
  return policy.domains.some((domain) => normalized === domain || normalized.endsWith(`.${domain}`))
}

/**
 * 合并多份策略：取"并集"会让限制越来越松，所以这里取**最严格**的那一份
 * （第一个非空策略）。`@站点` 声明的当回合策略优先于会话级策略。
 *
 * @param policies - 按优先级从高到低排列的策略。
 * @returns 第一个域名非空的策略；全为空时返回 `{ domains: [] }`。
 * @example
 * mergePolicies({ domains: ['nature.com'] }, { domains: ['science.org'] }) // { domains: ['nature.com'] }
 */
export function mergePolicies(...policies: readonly SourcePolicy[]): SourcePolicy {
  for (const policy of policies) {
    if (policy.domains.length > 0) return policy
  }
  return { domains: [] }
}

/**
 * 把策略写成人话，用于日志、反馈包与报告。
 *
 * @param policy - 来源策略。
 * @returns `未限定来源` 或 `仅允许：nature.com、science.org`。
 * @example
 * describePolicy({ domains: ['nature.com'] }) // '仅允许：nature.com'
 */
export function describePolicy(policy: SourcePolicy): string {
  return policy.domains.length === 0
    ? '未限定来源'
    : `仅允许：${policy.domains.join('、')}`
}

/**
 * 策略生效时追加到反馈包里的约束说明。
 *
 * 为什么单独写一段：模型在重写时最容易“找不到就换一个能打开的站点”，
 * 而这恰好违反用户的约束。这段话说清楚“换站点不是允许的动作”。
 */
export const SOURCE_POLICY_HINT = [
  '【来源范围】本轮只允许使用上面列出的站点内容。',
  '不得引用其它站点的材料；如果允许的站点需要登录或订阅，请在回答中说明需要用户提供访问方式，',
  '不要为了凑引用而改用其它站点。',
].join('')
