/**
 * 引文标识符（DOI / arXiv / PMID / ISBN）的识别与解析。
 *
 * 为什么需要这一层：
 * 1. 论文的引用常常**只有**一个标识符（`[1] Smith 2020, doi:10.1145/…`），
 *    既没有可抓取的 URL，也没有原文。此时不该只说“找不到来源”——
 *    标识符本身就能换算成**论文所在数据库的地址**（doi.org / arXiv / PubMed / Open Library），
 *    写进报告后用户可以自己点开核对。
 * 2. 有时引用里直接带了**原文字符**（引文块、摘要、`原文：` 行）。
 *    这类材料不需要联网，直接当来源正文用，比“按编号去检索”可靠得多。
 *
 * 这套“先看本地原文，再看标识符换算地址，最后才联网”的顺序，
 * 与 Zotero、JabRef 等参考文献管理器的做法一致：它们也是先认标识符
 * （DOI / ISBN / PMID / arXiv），再决定用哪个数据库去取元数据。
 */

/** 标识符类型：决定换算成哪个数据库的地址。 */
export type IdentifierKind = 'doi' | 'arxiv' | 'pmid' | 'isbn'

/** 一个可换算成数据库地址的引文标识符。 */
export interface CitationIdentifier {
  /** 类型。 */
  readonly kind: IdentifierKind
  /** 归一化后的标识符值（DOI 小写、ISBN 去掉连字符）。 */
  readonly value: string
  /** 论文所在数据库的地址（固定规则换算，不发请求）。 */
  readonly url: string
  /** 展示用名称，如 `DOI 10.1145/3292500`。 */
  readonly label: string
}

/** DOI：`10.` + 4~9 位注册号 + `/` + 后缀。排除中文标点与右括号，避免把句末标点吃进来。 */
const DOI_PATTERN = /\b10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+/gu

/** arXiv 新式编号：`2401.01234`（可带版本号 `v2`）。 */
const ARXIV_NEW_PATTERN = /\barXiv\s*:\s*(\d{4}\.\d{4,5})(v\d+)?/giu

/** arXiv 旧式编号：`hep-th/9901001`。 */
const ARXIV_OLD_PATTERN = /\barXiv\s*:\s*([a-z-]+(?:\.[A-Z]{2})?\/\d{7})(v\d+)?/giu

/** PubMed 编号：`PMID: 12345678`。 */
const PMID_PATTERN = /\bPMID\s*[:：]?\s*(\d{6,9})/giu

/** ISBN-10 / ISBN-13，允许中间带连字符。 */
const ISBN_PATTERN = /\bISBN(?:-1[03])?\s*[:：]?\s*((?:97[89][-\s]?)?(?:\d[-\s]?){9}[\dXx])/giu

/** 引文块的起始标记：命中的行，其后的内容都当作原文字符。 */
const LITERAL_MARKERS = /^\s*(?:原文|引文|摘要|摘录|abstract|excerpt|quote)\s*[:：]\s*/iu

/**
 * 把 DOI 换算成解析地址。
 *
 * `doi.org` 是 DOI 基金会的官方解析器，会按注册机构（Crossref / DataCite / mEDRA）
 * 重定向到论文实际所在站点；这也是 Zotero 等工具默认的做法。
 *
 * @param doi - 归一化后的 DOI。
 * @returns 可直接展示、可抓取的地址。
 * @example
 * doiUrl('10.1145/3292500.3330701') // 'https://doi.org/10.1145/3292500.3330701'
 */
function doiUrl(doi: string): string {
  return `https://doi.org/${doi}`
}

/**
 * 把 arXiv 编号换算成摘要页地址。
 *
 * 用 `abs` 页而不是 `pdf` 页：摘要页是 HTML，插件能读出标题与摘要；
 * PDF 需要额外解析，且很多论文的 PDF 有防盗链。
 *
 * @param id - arXiv 编号（不含版本号）。
 * @returns 摘要页地址。
 * @example
 * arxivUrl('2401.01234') // 'https://arxiv.org/abs/2401.01234'
 */
function arxivUrl(id: string): string {
  return `https://arxiv.org/abs/${id}`
}

/**
 * 把 PMID 换算成 PubMed 条目地址。
 *
 * @param pmid - 纯数字的 PubMed 编号。
 * @returns 条目地址。
 * @example
 * pubmedUrl('25884976') // 'https://pubmed.ncbi.nlm.nih.gov/25884976/'
 */
function pubmedUrl(pmid: string): string {
  return `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`
}

/**
 * 把 ISBN 换算成 Open Library 条目地址。
 *
 * 选 Open Library 的理由：不需要 API key，且对中文书也有条目；
 * 出版社官网与电商页会变，不适合写进报告。
 *
 * @param isbn - 去掉连字符后的 ISBN。
 * @returns 条目地址。
 * @example
 * openLibraryUrl('9787111544937') // 'https://openlibrary.org/isbn/9787111544937'
 */
function openLibraryUrl(isbn: string): string {
  return `https://openlibrary.org/isbn/${isbn}`
}

/**
 * 从任意文本里抽出所有可识别的引文标识符。
 *
 * 只做**语法识别与地址换算**，不发任何网络请求，因此在 `mode: 'off'`
 * 或离线环境下也能给出可点开的地址。
 *
 * @param text - 参考条目、引用片段或整段正文。
 * @returns 按出现顺序去重后的标识符列表；没有则返回空数组。
 * @example
 * parseIdentifiers('[1] Smith J. doi:10.1145/3292500.3330701')
 * // => [{ kind: 'doi', value: '10.1145/3292500.3330701', url: 'https://doi.org/…' }]
 * @example
 * parseIdentifiers('arXiv:2401.01234，PMID: 25884976') // 两个标识符
 */
export function parseIdentifiers(text: string): CitationIdentifier[] {
  const found: CitationIdentifier[] = []
  const seen = new Set<string>()

  /**
   * 登记一个标识符：同值只保留第一次出现，避免一条引用里重复写两次时输出两条。
   *
   * @param identifier - 待登记项。
   */
  const push = (identifier: CitationIdentifier): void => {
    const key = `${identifier.kind}:${identifier.value}`
    if (seen.has(key)) return
    seen.add(key)
    found.push(identifier)
  }

  for (const match of text.matchAll(DOI_PATTERN)) {
    const raw = match[0].replace(/[.,;:]+$/u, '')
    const value = raw.toLowerCase()
    push({ kind: 'doi', value, url: doiUrl(value), label: `DOI ${value}` })
  }
  for (const match of text.matchAll(ARXIV_NEW_PATTERN)) {
    const id = match[1] ?? ''
    if (id === '') continue
    push({ kind: 'arxiv', value: id, url: arxivUrl(id), label: `arXiv ${id}` })
  }
  for (const match of text.matchAll(ARXIV_OLD_PATTERN)) {
    const id = match[1] ?? ''
    if (id === '') continue
    push({ kind: 'arxiv', value: id, url: arxivUrl(id), label: `arXiv ${id}` })
  }
  for (const match of text.matchAll(PMID_PATTERN)) {
    const id = match[1] ?? ''
    if (id === '') continue
    push({ kind: 'pmid', value: id, url: pubmedUrl(id), label: `PMID ${id}` })
  }
  for (const match of text.matchAll(ISBN_PATTERN)) {
    const compact = (match[1] ?? '').replace(/[-\s]/gu, '').toUpperCase()
    if (compact.length !== 10 && compact.length !== 13) continue
    push({ kind: 'isbn', value: compact, url: openLibraryUrl(compact), label: `ISBN ${compact}` })
  }
  return found
}

/**
 * 从参考条目里抽出**原文字符**（引文块、摘要、`原文：` 行）。
 *
 * 这是“不需要联网也能核对”的关键：用户（或导出工具）把原文附在条目里时，
 * 直接用这段文字构建来源，比按编号去数据库检索更可靠，也不会受登录墙影响。
 *
 * @param text - 参考条目正文（可多行）。
 * @param minLength - 低于该长度不当作原文（避免把“原文：见附录”当依据），默认 20。
 * @returns 原文片段列表（已压掉多余空白）；没有则返回空数组。
 * @example
 * extractLiteralQuotes('> 该服务 P99 延迟为 1200 ms。') // ['该服务 P99 延迟为 1200 ms。']
 * @example
 * extractLiteralQuotes('原文：准确率提升 12%\n[2] …') // ['准确率提升 12%']（太短，被丢弃）
 */
export function extractLiteralQuotes(text: string, minLength = 20): string[] {
  const quotes: string[] = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    // 1) Markdown 引用块：`> …`，最常见，Zotero / Obsidian 导出都这么写。
    if (trimmed.startsWith('>')) {
      const body = trimmed.replace(/^>+\s*/u, '').replace(/\s*$/u, '')
      if (body !== '') quotes.push(body)
      continue
    }
    // 2) 显式标记之后的内容：`原文：…`、`摘要：…`、`Abstract: …`。
    const marker = trimmed.match(LITERAL_MARKERS)
    if (marker === null) continue
    const body = trimmed.slice(marker[0].length).trim()
    if (body !== '') quotes.push(body)
  }
  const usable = quotes.filter((quote) => quote.length >= minLength)
  return usable
}
