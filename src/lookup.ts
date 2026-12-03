/**
 * L2 补查层：只有题录时，联网到文献数据库补查正文（摘要）。
 *
 * 为什么需要这一层：
 * 参考条目常常只有 `[1] 中华人民共和国药典委员会. 中华人民共和国药典：四部[S]. …` 这样的题录，
 * 没有正文就什么都核对不了。与其判“不通过”，不如**先去公开的文献数据库查一查**：
 * 查到了摘要就能做确定性比对；查不到就如实记为“无效检验”（信息不足），不判不通过。
 *
 * 只用无需密钥的公开接口（Crossref、arXiv），不抓搜索引擎结果页：
 * - Crossref：`/works/{doi}` 或 `?query.bibliographic=` 检索，返回标题/摘要/DOI；
 * - arXiv：`?id_list=` 返回 Atom XML，取 `<summary>`。
 *
 * 关键约束：**查到的内容必须能在报告里溯源**。
 * 因此每次补查都带回 `LookupProvenance`（数据库名、实际请求地址、命中记录地址），
 * 并且这些都不是出版方原文，`official` 恒为 `false`，报告要附风险提示。
 */
import type { CitationIdentifier } from './identifiers.ts'
import type { LookupProvenance } from './types.ts'
import { collapseWhitespace, stripHtml, truncate } from './text.ts'

/** Crossref 检索接口（无需密钥，要求带一个可识别的 User-Agent）。 */
const CROSSREF_API = 'https://api.crossref.org/works'
/** arXiv 查询接口（Atom XML）。 */
const ARXIV_API = 'https://export.arxiv.org/api/query'
/** User-Agent 里带上项目地址，符合 Crossref 的“礼貌使用”要求。 */
const USER_AGENT = 'CiteLoop/1.1 (https://github.com/LinkDevCodes/dsh-citeloop)'
/** 摘要最多取这么多字：摘要通常几百字，过长说明抓到了别的东西。 */
const MAX_ABSTRACT_CHARS = 4000

/** 一次补查的结果。`text` 为空表示查到了记录但没有可用正文。 */
export interface LookupAttempt {
  /** 实际查询的数据库名，如 `Crossref`。 */
  readonly provider: string
  /** 实际请求的接口地址（报告里原样展示，读者可点开核对）。 */
  readonly providerUrl: string
  /** 命中的文献记录地址（通常是指向 DOI 的链接）。 */
  readonly recordUrl?: string
  /** 命中记录的标题。 */
  readonly title?: string
  /** 可用的正文（摘要）；空串表示只有记录没有摘要。 */
  readonly text: string
  /** 查询失败/无结果时的原因，用于报告里的“已尝试但未取到”。 */
  readonly error?: string
}

/** 最小 fetch 形状，便于自测注入。 */
export type LookupFetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{
  ok: boolean
  status: number
  text: () => Promise<string>
}>

/** 把 Crossref 返回的 JATS 摘要转成纯文本。 */
function cleanAbstract(raw: string): string {
  return truncate(collapseWhitespace(stripHtml(raw)), MAX_ABSTRACT_CHARS)
}

/** 从 Crossref 的 JSON 里取第一条记录。 */
function firstItem(payload: unknown): Record<string, unknown> | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const message = (payload as { message?: unknown }).message
  if (typeof message !== 'object' || message === null) return undefined
  const record = message as { items?: unknown[] }
  // `/works/{doi}` 直接返回记录本身；检索接口返回带 items 的列表。
  if (Array.isArray(record.items)) {
    const first = record.items[0]
    return typeof first === 'object' && first !== null ? first as Record<string, unknown> : undefined
  }
  return message as Record<string, unknown>
}

/** 从 arXiv 的 Atom XML 里取标题与摘要。 */
function parseArxiv(xml: string): { title?: string; summary?: string } | undefined {
  const entry = /<entry>([\s\S]*?)<\/entry>/u.exec(xml)?.[1]
  if (entry === undefined) return undefined
  const title = /<title>([\s\S]*?)<\/title>/u.exec(entry)?.[1]
  const summary = /<summary>([\s\S]*?)<\/summary>/u.exec(entry)?.[1]
  return {
    ...(title === undefined ? {} : { title: collapseWhitespace(title) }),
    ...(summary === undefined ? {} : { summary: truncate(collapseWhitespace(summary), MAX_ABSTRACT_CHARS) }),
  }
}

/**
 * 按题录补查文献数据库。
 *
 * 调用顺序：标识符（DOI / arXiv）优先——直接命中记录，命中率最高；
 * 没有标识符时才用题录文字做 `query.bibliographic` 检索。
 *
 * @param label - 参考条目的文本（`[1] 作者. 标题[S]. 出版社` 这样的完整题录）。
 * @param config - 配置，读取 `lookupTimeoutMs`。
 * @param identifier - 条目里的引文标识符（有 DOI / arXiv 时直接查对应记录）。
 * @param impl - 可注入的 fetch（自测用）。
 * @returns 补查结果；接口不可用或无命中时返回带 `error` 的结果（不抛异常）。
 * @example
 * ```ts
 * const hit = await lookupMetadata('Smith. Attention is all you need. 2017', config)
 * hit?.text        // 摘要正文（可能为空串）
 * hit?.provider    // 'Crossref'
 * ```
 */
export async function lookupMetadata(
  label: string,
  config: { readonly lookupTimeoutMs: number },
  identifier?: CitationIdentifier,
  impl: LookupFetch = fetch,
): Promise<LookupAttempt> {
  const timeout = AbortSignal.timeout(Math.max(1000, config.lookupTimeoutMs))
  const headers = { 'user-agent': USER_AGENT, accept: 'application/json, application/atom+xml' }
  // arXiv：直接从 Atom XML 取摘要，避免再绕一层。
  if (identifier?.kind === 'arxiv') {
    const url = `${ARXIV_API}?id_list=${encodeURIComponent(identifier.value)}`
    try {
      const response = await impl(url, { headers, signal: timeout })
      const body = await response.text()
      const parsed = response.ok ? parseArxiv(body) : undefined
      if (parsed?.summary !== undefined && parsed.summary.length > 0) {
        return {
          provider: 'arXiv',
          providerUrl: url,
          recordUrl: identifier.url,
          ...(parsed.title === undefined ? {} : { title: parsed.title }),
          text: parsed.summary,
        }
      }
      return {
        provider: 'arXiv',
        providerUrl: url,
        recordUrl: identifier.url,
        text: '',
        error: response.ok ? 'arXiv 没有返回摘要' : `arXiv 返回 HTTP ${String(response.status)}`,
      }
    } catch (error) {
      return {
        provider: 'arXiv',
        providerUrl: url,
        recordUrl: identifier.url,
        text: '',
        error: `查询 arXiv 失败：${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }
  // Crossref：有 DOI 直接查记录，否则用题录文字检索。
  const url = identifier?.kind === 'doi'
    ? `${CROSSREF_API}/${encodeURIComponent(identifier.value)}`
    : `${CROSSREF_API}?query.bibliographic=${encodeURIComponent(label)}&rows=1`
  try {
    const response = await impl(url, { headers, signal: timeout })
    if (!response.ok) {
      return {
        provider: 'Crossref',
        providerUrl: url,
        text: '',
        error: `Crossref 返回 HTTP ${String(response.status)}`,
      }
    }
    const payload: unknown = JSON.parse(await response.text())
    const item = firstItem(payload)
    if (item === undefined) {
      return { provider: 'Crossref', providerUrl: url, text: '', error: 'Crossref 没有命中记录' }
    }
    const title = Array.isArray(item.title) ? String(item.title[0] ?? '') : undefined
    const abstract = typeof item.abstract === 'string' ? cleanAbstract(item.abstract) : ''
    const doi = typeof item.DOI === 'string' ? item.DOI : identifier?.kind === 'doi' ? identifier.value : undefined
    const recordUrl = doi === undefined ? undefined : `https://doi.org/${doi}`
    return {
      provider: 'Crossref',
      providerUrl: url,
      ...(recordUrl === undefined ? {} : { recordUrl }),
      ...(title === undefined || title === '' ? {} : { title }),
      text: abstract,
      ...(abstract === '' ? { error: '该记录没有摘要' } : {}),
    }
  } catch (error) {
    return {
      provider: 'Crossref',
      providerUrl: url,
      text: '',
      error: `查询 Crossref 失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/**
 * 把补查结果转成报告用的溯源信息。
 *
 * `official` 恒为 `false`：Crossref / arXiv 是**第三方索引**，摘要可能与出版方原文有出入，
 * 用户据此核对时必须知道这一点（这正是需求里要求的“内容风险提示”）。
 *
 * @param attempt - `lookupMetadata()` 的返回值。
 * @returns 可挂到 `SourceDoc.lookup` 上的溯源信息。
 * @example
 * ```ts
 * describeLookup(hit)
 * // => { provider: 'Crossref', providerUrl: 'https://api.crossref.org/…', official: false,
 * //      riskNotice: '内容来自第三方文献数据库（Crossref）的摘要，可能与出版方原文有出入…' }
 * ```
 */
export function describeLookup(attempt: LookupAttempt): LookupProvenance {
  return {
    provider: attempt.provider,
    providerUrl: attempt.providerUrl,
    ...(attempt.recordUrl === undefined ? {} : { recordUrl: attempt.recordUrl }),
    official: false,
    riskNotice: `内容来自第三方文献数据库（${attempt.provider}）的${attempt.text === '' ? '记录' : '摘要'}，`
      + '不是出版方原文，可能与原文有出入；引用前请按记录地址核对原文。',
  }
}
