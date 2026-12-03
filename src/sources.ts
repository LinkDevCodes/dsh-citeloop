/**
 * 来源层：把「引用键」变成可读取的 `SourceDoc`。
 *
 * 两条来源通道：
 * 1. **参考列表**：文末 `[1] ...` 这类条目本身是元数据（标题、作者、年份、链接）。
 *    有链接就去抓正文；没链接就把元数据当正文——它仍足以支撑实体/关键词检查，
 *    只是数字锚定会不确定（`anchors.ts` 会把它降级为 minor）。
 * 2. **检索片段**：本轮对话中 `web_search` / `web_fetch` 等工具的返回，
 *    在 `tools/post-execute` 里被回收。它们不是“被引用的来源”，
 *    而是**重写时的可用证据**——这正是本方案「区分检索不足」的判据基础。
 *
 * 抓取失败本身是要上报的失败信号，不能被静默跳过。
 *
 * 流水线位置：`extract.ts` 产出 `RawUnit` 与参考列表 → **本文件（L2 取证）** →
 * L3 验证层拿 `ClaimUnit[]` 做锚定与覆盖率检查。因此这里不出现任何验证逻辑，
 * 也不决定“通过/不通过”，只负责把来源取到手并如实标注状态。
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ClaimUnit, SourceDoc, SourceOrigin, SourcePolicy } from './types.ts'
import type { CitationKey, RawUnit, ReferenceEntry } from './extract.ts'
import { withSources } from './extract.ts'
import type { ResolvedConfig } from './config.ts'
import { blocksToText, collapseWhitespace, looksLikeHtml, stripHtml, truncate } from './text.ts'
import { credentialFor } from './auth.ts'
import { credentialPath } from './store.ts'
import { describePolicy, hostOf, isHostAllowed } from './policy.ts'
import { describeLookup, lookupMetadata } from './lookup.ts'
import type { LookupFetch } from './lookup.ts'

/** 抓取单条 URL 的默认 UA。有些站点会对无 UA 请求直接返回 403。 */
const USER_AGENT = 'CiteLoop/0.1 (citation verifier)'

/**
 * 登录墙/订阅墙的页面特征。
 *
 * 很多站点不用 401/403，而是返回 200 + 一页“请登录后查看全文”。
 * 如果不识别，这类页面会因为正文过短被判成 `empty`（看起来像“抓取失败”），
 * 用户就不知道真正该做的是提供凭据。
 *
 * 只在正文较短时判定（见 `looksLikeLoginWall`），避免把正文里恰好出现
 * “sign in to continue” 的长文章误判成登录墙。
 */
const LOGIN_WALL_MARKERS = /(?:sign\s*in\s*to\s*(?:continue|view|read)|log\s*in\s*to\s*(?:continue|view|read)|subscribe\s*to\s*(?:continue|read)|create\s+a\s+free\s+account|请先登录|登录后(?:查看|阅读|继续)|订阅后(?:查看|阅读)|需要(?:登录|订阅|权限)|无权限访问|access\s+denied)/iu

/** 登录墙判定只在短页面上生效的字数阈值。 */
const LOGIN_WALL_MAX_CHARS = 3000

/**
 * 一次抓取实现的签名。
 *
 * `policy` 是可选的：注入的测试抓取器可以忽略它；
 * 默认实现据它决定“拦下”还是“带凭据抓取”。
 */
export type SourceFetcher = (
  url: string,
  config: ResolvedConfig,
  origin: SourceOrigin,
  policy?: SourcePolicy,
) => Promise<SourceDoc>

/**
 * 检索证据登记簿。
 *
 * 用 `WeakMap` 而不是 `Map`：会话对象不可枚举、也不该被插件长期持有，
 * 弱引用能在会话被回收时自动清空，避免内存泄漏。
 *
 * 注意：同一会话内证据按登记顺序保存，L3 的「引用指向性」检查依赖这个顺序。
 */
export class EvidenceRegistry {
  /** 会话对象 → 该会话已登记的证据（按登记顺序，最新的在末尾）。 */
  private readonly bySession = new WeakMap<object, SourceDoc[]>()

  /**
   * 记录一条工具产出（去重：同 URL 或同正文只保留最新一条）。
   *
   * 去重后重新 push 到末尾，等于把“再次命中的来源”刷新成最新证据，
   * 让 L3 优先采用本轮新抓到的正文，而不是上一轮残留的旧片段。
   *
   * @param session - 会话对象（`WeakMap` 的键，插件不会持有它的强引用）。
   * @param doc - 从工具调用里抽出的来源文档。
   * @returns 无返回值。
   * @example
   * const registry = new EvidenceRegistry()
   * registry.record(session, doc)
   * registry.get(session) // => [doc]
   */
  record(session: object, doc: SourceDoc): void {
    const list = this.bySession.get(session) ?? []
    const duplicate = list.findIndex((item) => item.id === doc.id)
    if (duplicate >= 0) list.splice(duplicate, 1)
    list.push(doc)
    this.bySession.set(session, list)
  }

  /**
   * 取出该会话已收集的证据（按时间升序）。
   *
   * 返回内部数组本身而不是副本：调用方只做只读遍历，每个回合都复制一次没必要。
   *
   * @param session - 会话对象。
   * @returns 该会话的证据列表；从未登记过时返回空数组。
   * @example
   * registry.get(session) // => 该会话已登记的 SourceDoc[]，按登记顺序
   */
  get(session: object): readonly SourceDoc[] {
    return this.bySession.get(session) ?? []
  }

  /**
   * 回合结束时清理，避免把旧证据当成新证据。
   *
   * 不清理的后果很隐蔽：上一轮重写时检索到的片段会被当成本轮的证据，
   * 让“检索不足”这种熔断原因永远判不出来。
   *
   * @param session - 会话对象。
   * @returns 无返回值。
   * @example
   * registry.clear(session)
   * registry.get(session) // => []
   */
  clear(session: object): void {
    this.bySession.delete(session)
  }
}

/**
 * 从工具调用里抽出一条可用的证据；不是检索类工具或没有正文时返回 undefined。
 *
 * 宽进严出：任何工具只要返回了文本就先收下（L3 只在需要时把它当“可用证据”用），
 * 但不带正文的调用一律丢弃，否则会造出一堆空来源。
 *
 * @param name - 工具名，如 `"web_fetch"`；仅用于给无 URL 的结果起标签与 id。
 * @param args - 本次工具调用的参数；含 `url` 时用它做去重键。
 * @param content - 工具返回的内容块，会被压成纯文本。
 * @returns 一张 `origin: 'retrieval'` 的来源文档；正文为空时返回 undefined。
 * @example
 * evidenceFromTool('web_fetch', { url: 'https://example.com/a' }, blocks)
 * // => { id: 'tool:https://example.com/a', origin: 'retrieval', status: 'available', ... }
 */
export function evidenceFromTool(name: string, args: unknown, content: readonly ContentBlock[]): SourceDoc | undefined {
  const text = collapseWhitespace(blocksToText(content))
  if (text.length === 0) return undefined
  const url = typeof args === 'object' && args !== null && 'url' in args
    ? String((args as { url?: unknown }).url ?? '')
    : ''
  const id = url.length > 0 ? `tool:${url}` : `tool:${name}:${text.slice(0, 48)}`
  return {
    id,
    label: url.length > 0 ? url : `${name} 结果`,
    ...(url.length > 0 ? { url } : {}),
    text,
    origin: 'retrieval',
    retrievedAt: Date.now(),
    status: 'available',
    contentKind: 'fulltext',
  }
}

/**
 * 抓取一个 URL 并压成纯文本。
 *
 * 失败分类（对应 `FailKind` 的三种来源失败）：
 * - 网络/HTTP 错误 → `source-unreachable`
 * - 正文为空（付费墙、纯 JS 页）→ `source-empty`
 *
 * 这里刻意不抛异常：抓取失败要作为**数据**流到 L4，而不是中断整条流水线。
 *
 * @param url - 目标地址。
 * @param config - 只用 `fetchTimeoutMs` 与 `maxSourceChars`。
 * @param origin - 该地址来自正文内联链接、DOI 还是 arXiv，决定报告的出处。
 * @param policy - 本轮的来源范围；为空表示不限制。范围外的地址不会被请求。
 * @returns 一定返回 `SourceDoc`；失败时 `status` 为 `blocked`/`forbidden`/`unreachable`/`empty` 并带 `error`。
 * @example
 * const doc = await fetchSource('https://example.com/a', config, 'inline-url', { domains: [] })
 * // doc.status === 'available' | 'unreachable' | 'empty' | 'forbidden' | 'blocked'
 */
export async function fetchSource(
  url: string,
  config: ResolvedConfig,
  origin: SourceOrigin = 'inline-url',
  policy?: SourcePolicy,
): Promise<SourceDoc> {
  const base = {
    id: url,
    label: url,
    url,
    origin,
    retrievedAt: Date.now(),
  }
  const host = hostOf(url)
  const activePolicy: SourcePolicy = policy ?? { domains: [] }
  // 范围外的地址一律不抓：既省时间，更重要的是不把登录凭据发给未被允许的站点。
  if (!isHostAllowed(host, activePolicy)) {
    return {
      ...base,
      text: '',
      status: 'blocked',
      error: `本轮${describePolicy(activePolicy)}，该地址不在允许范围内`,
    }
  }
  const credential = host === undefined ? undefined : credentialFor(host, credentialPath(config))
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(config.fetchTimeoutMs),
      headers: {
        'user-agent': USER_AGENT,
        accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
        ...(credential?.headers ?? {}),
      },
    })
    // 401/403 是「需要登录/权限」的确定信号，必须与普通网络失败区分开：
    // 前者的处理动作是“提供凭据”，后者才是“换来源或重试”。
    // 顺手记下站点声明的认证方式，后面生成凭据采集表时用它决定推荐哪种凭据。
    if (response.status === 401 || response.status === 403) {
      const schemes = authSchemesOf(response.headers)
      return {
        ...base,
        text: '',
        status: 'forbidden',
        httpStatus: response.status,
        ...(schemes.length === 0 ? {} : { authSchemes: schemes }),
        error: credential === undefined
          ? `HTTP ${String(response.status)}：该来源需要登录或权限不足，请配置凭据`
          : `HTTP ${String(response.status)}：已加载凭据但被拒绝，凭据可能已过期或权限不足`,
      }
    }
    if (!response.ok) {
      return {
        ...base,
        text: '',
        status: 'unreachable',
        httpStatus: response.status,
        error: `HTTP ${String(response.status)}`,
      }
    }
    const raw = await response.text()
    // 先粗截断再清洗：有些页面正文有数 MB，先 strip 会白烧 CPU。
    const cleaned = looksLikeHtml(raw) ? stripHtml(raw.slice(0, config.maxSourceChars * 4)) : collapseWhitespace(raw)
    const text = truncate(cleaned, config.maxSourceChars)
    // 302 到 /login、/sso 这类路径，等于“没凭据只给登录页”，按 forbidden 上报。
    const redirectedToLogin = response.redirected && /login|signin|sign-in|sso|auth/iu.test(pathOf(response.url))
    if (redirectedToLogin || looksLikeLoginWall(text)) {
      return {
        ...base,
        text,
        status: 'forbidden',
        httpStatus: response.status,
        ...(redirectedToLogin ? { loginUrl: response.url } : {}),
        error: '该来源要求登录或订阅，当前没有可用凭据',
      }
    }
    if (text.length < 20) {
      return { ...base, text, status: 'empty', error: '正文过短或为空' }
    }
    return { ...base, text, status: 'available', contentKind: 'fulltext' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ...base, text: '', status: 'unreachable', error: message }
  }
}

/**
 * 取 URL 的路径部分（失败时退回原串），用于判断重定向目标是不是登录页。
 *
 * @param url - 最终地址。
 * @returns 路径与查询串；URL 不合法时返回原串。
 * @example
 * pathOf('https://site.com/sso/login?next=/a') // '/sso/login?next=/a'
 */
function pathOf(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.pathname}${parsed.search}`
  } catch {
    return url
  }
}

/**
 * 从响应头里读出站点声明的认证方式（`www-authenticate`）。
 *
 * 例如 `WWW-Authenticate: Bearer realm="api"` → `['bearer']`；
 * 有些站点同时列多种（`Basic ..., Bearer ...`），全部返回，让采集表把选项都摆出来。
 *
 * @param headers - 响应头。
 * @returns 小写的认证方式列表；没有该头时返回空数组。
 * @example
 * authSchemesOf(new Headers({ 'www-authenticate': 'Bearer realm="x"' })) // ['bearer']
 */
function authSchemesOf(headers: Headers): string[] {
  const raw = headers.get('www-authenticate')
  if (raw === null || raw.trim().length === 0) return []
  const schemes = raw
    .split(',')
    .map((part) => part.trim().split(/\s+/u)[0]?.toLowerCase() ?? '')
    .filter((name) => name.length > 0)
  return [...new Set(schemes)]
}

/**
 * 判断抓到的正文是不是一页“请登录”。
 *
 * 两条条件同时成立才算：正文较短（登录页通常很空）+ 出现登录墙文案。
 * 只看文案会误伤长文章（论文里讨论 “sign in to continue” 是常事）。
 *
 * @param text - 清洗后的正文。
 * @returns `true` 表示这更像是登录/订阅提示页。
 * @example
 * looksLikeLoginWall('Please sign in to continue reading this article.') // true
 */
function looksLikeLoginWall(text: string): boolean {
  return text.length <= LOGIN_WALL_MAX_CHARS && LOGIN_WALL_MARKERS.test(text)
}

/**
 * 由参考条目生成“离线可用”的来源：原文块优先，其次条目元数据。
 *
 * 不算失败：L3 会把它当 `available` 用，只是数字锚定会降级为 minor——
 * 因为条目本身的作者年份往往就写在正文里，能支撑一部分判定。
 *
 * @param entry - 参考列表里的一条。
 * @returns 以 `ref:<marker>` 为 id 的来源文档；带 URL 与标识符，方便报告里给出地址。
 * @example
 * metadataSource({ marker: '1', label: 'Smith 2020. Attention.', literals: [], identifiers: [], … })
 * // => { id: 'ref:1', text: 'Smith 2020. Attention.', status: 'available' }
 * @example
 * // 条目里附了原文块时，直接用原文当正文（不需要联网）：
 * metadataSource({ marker: '1', label: 'Smith 2020', literals: ['该服务 P99 延迟为 1200 ms。'], … })
 * // => { text: '该服务 P99 延迟为 1200 ms。' }
 */
function metadataSource(entry: ReferenceEntry): SourceDoc {
  const identifier = entry.identifiers[0]
  const literal = entry.literals.join('\n\n')
  // 原文块 > 条目文本：前者是用户/导出工具给出的原文字符，能逐字比对。
  const hasLiteral = literal !== ''
  const text = hasLiteral ? literal : entry.label
  const url = entry.url ?? identifier?.url
  return {
    id: `ref:${entry.marker}`,
    label: entry.label,
    ...(url === undefined ? {} : { url }),
    ...(identifier === undefined ? {} : { identifier: identifier.label }),
    text,
    origin: 'reference',
    retrievedAt: Date.now(),
    status: 'available',
    // 没有原文块时这里只有题录：报告里必须写成“仅有题录”，不能冒充原文。
    contentKind: hasLiteral ? 'fulltext' : 'metadata',
  }
}

/**
 * 把待验证单元解析成带来源的单元。
 *
 * 关键决定：**同一个 URL 在一个回合内只抓一次**（`cache`），
 * 一篇文章被引用五次不应该发五次请求。
 *
 * 另一个关键决定：抓取预算（`maxFetchPerTurn`）耗尽时返回 `unreachable` 而不是空来源，
 * 让 L4 能把“本轮没来得及验证”与“来源不存在”区分开。
 *
 * @param units - `buildUnits()` 的输出。
 * @param references - 参考列表。
 * @param config - 解析后的配置，读取 `maxFetchPerTurn` 与抓取超时/截断参数。
 * @param fetchImpl - 可注入的抓取实现（selftest 用它替换网络）。
 * @param policy - 本轮的来源范围；传下去后范围外的引用会以 `blocked` 出现在来源里。
 * @returns 与入参等长、同序的 `ClaimUnit[]`；`sources` 已按引用逐个解析并去重。
 * @example
 * const units = await resolveUnits(buildUnits(draft, extract(draft)), extract(draft).references, config)
 * // units[0].sources.length === 该句引用能解析出的来源数
 */
export async function resolveUnits(
  units: readonly RawUnit[],
  references: readonly ReferenceEntry[],
  config: ResolvedConfig,
  fetchImpl: SourceFetcher = fetchSource,
  policy: SourcePolicy = { domains: [] },
  lookupImpl?: LookupFetch,
): Promise<ClaimUnit[]> {
  const byMarker = new Map(references.map((entry) => [entry.marker, entry]))
  const cache = new Map<string, Promise<SourceDoc>>()
  const budget = { remaining: config.maxFetchPerTurn }
  // 补查预算与抓取预算分开：一次补查可能换来一整段摘要，比抓一个网页便宜得多。
  const lookups = { remaining: config.maxLookupsPerTurn }
  // 同一 URL 复用同一个 Promise：并发单元同时引用一篇来源时也只会发一次请求。
  const get = (url: string, origin: SourceOrigin): Promise<SourceDoc> => {
    const cached = cache.get(url)
    if (cached !== undefined) return cached
    if (budget.remaining <= 0) {
      // 预算耗尽时明确标记为不可达，而不是假装通过。
      const doc: SourceDoc = {
        id: url,
        label: url,
        url,
        text: '',
        origin,
        retrievedAt: Date.now(),
        status: 'unreachable',
        error: '本轮抓取预算已用尽',
      }
      return Promise.resolve(doc)
    }
    budget.remaining -= 1
    const promise = fetchImpl(url, config, origin, policy)
    cache.set(url, promise)
    return promise
  }
  /**
   * 只有题录时，联网补查一次文献数据库，尽力拿到摘要。
   *
   * 三条自我约束：
   * 1. **限定来源范围时不做补查**——那会把题录发给第三方数据库，违背用户“只用某站点”的意图；
   * 2. 预算独立且有限（`maxLookupsPerTurn`），不会因为一堆题录把回合拖成串行等待；
   * 3. 查到的内容一律标 `origin: 'lookup'` 并挂上 `lookup` 溯源信息，
   *    报告里因此能写明“查的是哪个库、哪个地址”，也才能附风险提示。
   */
  const tryLookup = async (entry: ReferenceEntry, base: SourceDoc): Promise<SourceDoc> => {
    if (!config.lookupMetadata || policy.domains.length > 0) return base
    if (lookups.remaining <= 0) return base
    lookups.remaining -= 1
    const attempt = await lookupMetadata(entry.label, config, entry.identifiers[0], lookupImpl)
    const provenance = describeLookup(attempt)
    const text = attempt.text.trim()
    if (text === '') {
      // 没查到正文也要留下痕迹：报告里写“已尝试查询但没有可用正文”，而不是装作没查过。
      return { ...base, lookup: provenance }
    }
    return {
      ...base,
      text,
      origin: 'lookup',
      contentKind: 'fulltext',
      // 命中记录的地址优先（DOI 链接），比接口地址更适合人工核对。
      ...(attempt.recordUrl === undefined ? {} : { url: attempt.recordUrl }),
      lookup: provenance,
    }
  }
  // 单个键 → 来源：参考条目按「原文字符 → 标识符地址 → 元数据」三级取正文。
  const resolveKey = async (key: CitationKey): Promise<SourceDoc | undefined> => {
    if (key.origin === 'reference') {
      const entry = byMarker.get(key.marker)
      if (entry === undefined) return undefined
      // 1) 条目里附了原文字符（`>` 引用块、`原文：`、`摘要：`）：直接用它，不联网。
      //    这是最可靠的一级——不依赖数据库是否可访问，也不受登录墙影响。
      if (entry.literals.length > 0) return metadataSource(entry)
      // 2) 有链接就用链接；只有标识符时按配置换算出数据库地址。
      const identifier = entry.identifiers[0]
      const target = entry.url ?? (config.resolveIdentifiers ? identifier?.url : undefined)
      // 3) 连地址都没有：只有题录。先把题录当正文（实体/关键词仍能比），
      //    再尽力补查一次数据库——查不到就如实记成“无效检验”，不判不通过。
      if (target === undefined) return tryLookup(entry, metadataSource(entry))
      const fetched = await get(target, 'reference')
      const usable = fetched.status === 'available' && fetched.text.trim().length > 0
      // 抓取失败仍然返回该条目：正文退化为题录，label 仍可用于关键词/实体比对；
      // 标识符与地址保留下来，报告里会写清“原文没抓到，请按这个地址人工核对”。
      // 注意 contentKind 必须标成 metadata：否则报告会把一行标题当成“来源原文”展示。
      const degraded: SourceDoc = {
        ...fetched,
        label: entry.label,
        ...(identifier === undefined ? {} : { identifier: identifier.label }),
        text: usable ? fetched.text : entry.label,
        contentKind: usable ? 'fulltext' : 'metadata',
      }
      // 抓不到正文时同样补查一次：很多出版方站点挡爬虫，但数据库里有摘要。
      return usable ? degraded : tryLookup(entry, degraded)
    }
    if (key.url === undefined) return undefined
    return get(key.url, key.origin)
  }
  const resolved: ClaimUnit[] = []
  for (const unit of units) {
    const sources: SourceDoc[] = []
    const seen = new Set<string>()
    for (const key of unit.keys) {
      const doc = await resolveKey(key)
      if (doc === undefined) continue
      if (seen.has(doc.id)) continue
      seen.add(doc.id)
      sources.push(doc)
    }
    resolved.push(withSources(unit, sources))
  }
  return resolved
}
