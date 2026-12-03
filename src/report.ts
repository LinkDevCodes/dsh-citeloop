/**
 * Markdown 报告渲染器：把 L3 的 `VerificationReport` 排成一份正式、可存档的校验报告。
 *
 * 四层流水线位置：L4（决策层）的输出侧附属模块。它不改判定、不抓取来源，
 * 只负责“把已经算出来的结论写成可读文档”，因此纯函数、可离线测试。
 *
 * 与 `pipeline.ts` 的 `formatReport()` 的分工：
 * - `formatReport()` 是**屏幕摘要**：单行统计 + 最多 8 个失败单元，给工具输出与终端看；
 * - `renderMarkdownReport()` 是**正式报告**：概要、基本信息、指标、逐条结论、问题明细、
 *   来源清单、判定规则齐全，适合贴进 issue、PR、评审记录或归档。
 *
 * 写作约定（对报告文字的要求）：
 * - 不使用任何表情符号或装饰性图标，结论一律用中文短语表达；
 * - 先给结论、再给细节：读者读完第一节就知道“过没过、要改什么”；
 * - 每个指标都解释含义，读者不需要理解内部实现也能看懂；
 * - 每条失败都给出「问题说明 + 修改建议」，而不只是抛一个内部枚举名。
 *
 * 报告里的每个数字都来自报告对象本身（不重新采样、不重新抓取），
 * 所以同一份 `VerificationReport` 无论渲染多少次，内容都一致。
 */
import type { FailKind, SourceDoc, UnitStatus, UnitVerdict, VerificationReport } from './types.ts'
import { describeFailure } from './feedback.ts'
import { describePolicy } from './policy.ts'
import { collapseWhitespace, truncate } from './text.ts'

/** 报告默认标题。 */
const DEFAULT_TITLE = 'CiteLoop 引用校验报告'

/** 草稿默认最多展示多少字（超出截断，防止报告被长文淹没）。 */
const DEFAULT_DRAFT_CHARS = 4000

/**
 * 渲染选项。
 *
 * 全部可选：不带参数时渲染一份“标准报告”（不含草稿原文）。
 */
export interface MarkdownReportOptions {
  /** 报告标题，默认 `CiteLoop 引用校验报告`。 */
  readonly title?: string
  /** 运行模式（`off` / `mark` / `rewrite`），只影响报告里的模式说明。 */
  readonly mode?: string
  /** 关键词覆盖率阈值（0~1），写进基本信息与判定规则，便于读者判断宽松程度。 */
  readonly coverageThreshold?: number
  /** 是否在末尾附上被校验的草稿原文（默认 `false`，因为草稿可能很长）。 */
  readonly includeDraft?: boolean
  /** 草稿最多保留多少字（默认 4000）。 */
  readonly draftChars?: number
  /** 生成时间；缺省用当前时间（测试可传固定值以获得稳定输出）。 */
  readonly now?: Date
  /**
   * 预渲染好的「登录凭据采集表」Markdown（来自 `loginform.ts`）。
   *
   * 传了就在「五、问题明细」之后插入 `## 六、登录凭据采集表` 一章，
   * 并把它之后的两章顺延为「七、来源清单」「八、判定规则与术语」；
   * 不传（或传空串）时报告结构与此前版本完全一致。
   */
  readonly credentialForms?: string
}

/** 每个失败类型对应的「问题说明」与「修改建议」。 */
interface FailureGuide {
  /** 通俗解释这条失败是什么意思（不出现内部枚举名）。 */
  readonly meaning: string
  /** 面向写作者的修改动作。 */
  readonly fix: string
}

/**
 * 失败类型 → 通俗解释与修改建议。
 *
 * 单独放在报告层而不是 `feedback.ts`：反馈包是给模型读的指令，
 * 报告是给人读的说明，两者语气与信息量都不同。
 */
const FAILURE_GUIDE: Readonly<Record<FailKind, FailureGuide>> = {
  'no-source': {
    meaning: '这句话给出了结论，但没有标注任何引用来源，因此无法核对。',
    fix: '为这句话补充引用来源；若找不到来源，删去没有依据的结论。',
  },
  'source-unreachable': {
    meaning: '引用的来源当前无法访问（网络失败、404 或超时），内容无法核对。',
    fix: '更换为可访问的来源，或稍后重试；内网来源请确认当前网络环境。',
  },
  'source-empty': {
    meaning: '来源可以打开，但正文为空或无法提取文字（例如纯脚本渲染的页面）。',
    fix: '改用可以直接读取全文的来源，或手工补充该来源的关键段落。',
  },
  'numeric-missing': {
    meaning: '草稿中的数字在引用的来源正文里找不到，可能是记错，也可能是来源并没有给出这个数据。',
    fix: '核对来源中的数值并改写这句话；若来源确实没有该数字，删除或更换来源。',
  },
  'entity-missing': {
    meaning: '草稿中的专有名词（英文缩写、驼峰格式名称、引号内的名称）在来源里找不到。',
    fix: '确认名称拼写与来源一致；来源没有该名称时，删去或另找能支撑它的来源。',
  },
  'keyword-overlap-low': {
    meaning: '这句话与引用的来源正文共有的关键词太少，二者讨论的可能不是同一件事。',
    fix: '把引用换成真正讨论该句主题的来源，或改写这句话使其贴合来源内容。',
  },
  'citation-mismatch': {
    meaning: '作者-年份形式的引用与来源对不上，来源中没有出现该作者。',
    fix: '核对作者与年份；引用错位时改指正确的来源。',
  },
  'source-forbidden': {
    meaning: '引用的来源需要登录或权限才能访问，本次没有读到正文，因此内容无法核对。',
    fix: '用 `/citeloop-login <域名> cookie=<整行 Cookie>` 保存该站点的凭据（缺什么见报告里的凭据采集表），'
      + '或改用公开可读的来源；若是用户自己的账号，请先让用户提供访问方式。',
  },
  'source-blocked': {
    meaning: '引用的来源不在本轮允许的站点范围内（用户用 `@站点` 或 `/citeloop-source` 限定了来源）。',
    fix: '改引允许站点上的材料；若允许站点需要登录，先解决访问权限，不要改用其它站点顶替。',
  },
  'source-metadata-only': {
    meaning: '参考条目里只有题录（标题、作者、出版信息），没有正文，因此无法核对具体内容。',
    fix: '把原文贴在该条目下面（`> 原文` 或 `原文：…`），或补上可访问的地址/DOI；只有标题不能作为依据。',
  },
  'phrase-fragmented': {
    meaning: '来源里确实出现过这些词，但它们没有连成一句完整的话，属于把零散词语拼成了陈述。',
    fix: '改写为来源中真实出现的完整说法，或换一条真正包含该结论的来源。',
  },
}

/**
 * 单元结论 → 中文标签（正式用词，不含图标）。
 *
 * @param status - 单元结论。
 * @returns 中文短语，例如 `partial` → `部分支撑`。
 * @example
 * unitStatusLabel('unreachable') // '无法核验'
 */
function unitStatusLabel(status: UnitStatus): string {
  switch (status) {
    case 'supported':
      return '有支撑'
    case 'partial':
      return '部分支撑'
    case 'unsupported':
      return '无支撑'
    case 'unreachable':
      return '无法核验'
    case 'skipped':
      return '已跳过'
  }
}

/**
 * 单元结论 → 一句话解释（供「逐条结果」表与明细段落使用）。
 *
 * @param status - 单元结论。
 * @returns 面向读者的解释，例如 `skipped` → `内容过短，未参与判定`。
 * @example
 * unitStatusDetail('unsupported') // '至少一项检查未通过，且没有可用来源可以支撑'
 */
function unitStatusDetail(status: UnitStatus): string {
  switch (status) {
    case 'supported':
      return '数字、专名与关键词均能在引用来源中找到'
    case 'partial':
      return '来源本身可读，但至少一项检查未通过'
    case 'unsupported':
      return '至少一项检查未通过，需要人工修改'
    case 'unreachable':
      return '来源打不开、需登录，或只有题录，本次无法核对（记为无效检验）'
    case 'skipped':
      return '内容过短，未参与判定'
  }
}

/**
 * 来源可用性 → 中文标签。
 *
 * @param status - `SourceDoc.status`。
 * @returns `可访问` / `无法访问` / `无有效正文`。
 * @example
 * sourceStatusLabel('empty') // '无有效正文'
 */
function sourceStatusLabel(status: SourceDoc['status']): string {
  switch (status) {
    case 'available':
      return '可访问'
    case 'unreachable':
      return '无法访问'
    case 'empty':
      return '无有效正文'
    case 'forbidden':
      return '需要登录或权限'
    case 'blocked':
      return '不在允许的来源范围'
  }
}

/**
 * 来源获取方式 → 中文说明。
 *
 * @param origin - `SourceDoc.origin`。
 * @returns 中文说明，例如 `reference` → `参考资料列表`。
 * @example
 * originLabel('inline-url') // '正文中的链接'
 */
function originLabel(origin: SourceDoc['origin']): string {
  switch (origin) {
    case 'reference':
      return '参考资料列表'
    case 'inline-url':
      return '正文中的链接'
    case 'doi':
      return 'DOI'
    case 'arxiv':
      return 'arXiv'
    case 'retrieval':
      return '检索工具结果'
    case 'lookup':
      return '文献数据库补查'
  }
}

/**
 * 补查出来的来源 → 一行出处说明（含风险提示）。
 *
 * 需求明确要求：补查结果必须写清“到底在哪里查到的”，
 * 且不是官方原文时要给内容风险提示。因此这里不用概括性措辞，
 * 而是把数据库名、接口地址、命中记录地址逐项写出来。
 *
 * @param doc - 来源文档（可能带 `lookup` 溯源信息）。
 * @returns 一句话出处说明；没有补查信息时返回空串。
 * @example
 * lookupNote(doc) // '来自 Crossref 的摘要（第三方，非出版方原文）· 记录：https://doi.org/10.1000/x'
 * lookupNote(doc) // '已尝试 Crossref 查询，但没有取到可用正文'
 */
function lookupNote(doc: SourceDoc): string {
  const lookup = doc.lookup
  if (lookup === undefined) return ''
  const parts: string[] = []
  if (doc.contentKind === 'fulltext') {
    parts.push(`来自 ${lookup.provider} 的摘要${lookup.official ? '' : '（第三方，非出版方原文）'}`)
    if (lookup.recordUrl !== undefined) parts.push(`记录：${lookup.recordUrl}`)
  } else {
    parts.push(`已尝试 ${lookup.provider} 查询，但没有取到可用正文`)
  }
  parts.push(`查询地址：${lookup.providerUrl}`)
  if (lookup.riskNotice !== undefined) parts.push(lookup.riskNotice)
  return parts.join(' · ')
}

/**
 * 把来源排成一行标题：`标签（地址）`。
 *
 * 参考资料条目的标签往往已经包含地址（`[1] 报告. https://…`），
 * 这时不再重复追加，否则会出现 `… https://x（https://x）` 这种重复。
 *
 * @param doc - 来源文档。
 * @returns 可读的来源标题。
 * @example
 * sourceTitle(doc) // '启动性能报告（https://example.com/perf）'
 */
function sourceTitle(doc: SourceDoc): string {
  const label = doc.label.trim()
  if (doc.url === undefined || doc.url.length === 0) return label
  return label.includes(doc.url) ? label : `${label}（${doc.url}）`
}

/**
 * 失败严重程度 → 中文标签。
 *
 * @param severity - `Failure.severity`。
 * @returns `严重` / `重要` / `轻微`。
 * @example
 * severityLabel('major') // '重要'
 */
function severityLabel(severity: string): string {
  switch (severity) {
    case 'critical':
      return '严重'
    case 'major':
      return '重要'
    case 'minor':
      return '轻微'
    default:
      return severity
  }
}

/**
 * 运行模式 → 中文说明（写进基本信息表）。
 *
 * @param mode - 运行模式字符串（可能来自配置，也可能是未知值）。
 * @returns 中文说明；未知模式原样返回。
 * @example
 * modeLabel('mark') // '仅标记（不阻断、不重写）'
 */
function modeLabel(mode: string): string {
  switch (mode) {
    case 'off':
      return '已关闭，不做判定'
    case 'mark':
      return '仅标记，不阻断、不触发重写'
    case 'rewrite':
      return '重写闭环，不通过时退回重写'
    default:
      return mode
  }
}

/** 两位补零，供 `formatTimestamp()` 使用。 */
function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/**
 * 把时间排成 `YYYY-MM-DD HH:mm:ss`（本地时区）。
 *
 * 不用 `toISOString()`：报告是给人读的，读的人关心自己的本地时间。
 *
 * @param date - 生成时间。
 * @returns 本地时区的时间串。
 * @example
 * formatTimestamp(new Date(2026, 10, 26, 16, 30, 0)) // '2026-11-26 16:30:00'
 */
function formatTimestamp(date: Date): string {
  return `${String(date.getFullYear())}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} `
    + `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

/**
 * 转义 Markdown 表格单元格里的 `|` 与换行。
 *
 * 原句里出现竖线（例如代码片段 `a || b`）会把表格撑坏，
 * 所以单元格一律先压平、再转义。
 *
 * @param text - 原始单元格文本。
 * @returns 单行、`|` 已转义的文本。
 * @example
 * escapeCell('a || b') // 'a \\|\\| b'
 */
function escapeCell(text: string): string {
  return text.replace(/\r?\n/gu, ' ').replace(/\|/gu, '\\|').trim()
}

/**
 * 收集报告里出现过的全部来源，按 `id` 去重并保持首次出现的顺序。
 *
 * 同一份来源可能被多个单元引用（同一篇文档支撑多句陈述），
 * 来源清单只该出现一次；顺序保持“先出现的先列”，与正文阅读顺序一致。
 *
 * @param units - 报告的逐单元结论。
 * @returns 去重后的来源列表（可能为空）。
 * @example
 * uniqueSources(report.units).map((doc) => doc.label) // ['[1] 文档', '[2] 报告']
 */
function uniqueSources(units: readonly UnitVerdict[]): readonly SourceDoc[] {
  const seen = new Map<string, SourceDoc>()
  for (const verdict of units) {
    for (const doc of verdict.unit.sources) {
      if (!seen.has(doc.id)) seen.set(doc.id, doc)
    }
  }
  return [...seen.values()]
}

/**
 * 把单元里的引用标记排成一段可读文字。
 *
 * @param verdict - 单元结论。
 * @param withSource - 是否在标记后附上来源名称（明细段落里需要）。
 * @returns 引用标记串；没有引用时返回 `无`。
 * @example
 * citationText(verdict, true) // '[1]（来源：[1] DSH 插件文档）'
 */
function citationText(verdict: UnitVerdict, withSource = false): string {
  const citations = verdict.unit.citations
  if (citations.length === 0) return '无'
  return citations
    .map((citation) => {
      if (!withSource) return `\`${citation.raw}\``
      const source = verdict.unit.sources.find((doc) => doc.label.includes(citation.marker)
        || doc.id.endsWith(citation.marker))
      return source === undefined
        ? `\`${citation.raw}\``
        : `\`${citation.raw}\`（来源：${source.label}）`
    })
    .join('、')
}

/**
 * 把失败类型排成一行中文短语（表格里用）。
 *
 * @param verdict - 单元结论。
 * @returns 形如 `数字在来源中找不到、关键词覆盖率不足`；无失败时返回 `无`。
 * @example
 * failureSummary(verdict) // '数字在来源中找不到'
 */
function failureSummary(verdict: UnitVerdict): string {
  if (verdict.failures.length === 0) return '无'
  return verdict.failures.map((failure) => describeFailure(failure)).join('、')
}

/**
 * 渲染第一节「报告概要」：一段话交代对象、结论与下一步动作。
 *
 * 结论先行：多数读者只读这一段，因此这里必须自己就能解释清楚，
 * 不依赖后面的表格。措辞避免内部术语（不放 `unit` / `verdict` / 枚举名）。
 *
 * @param report - 验证报告。
 * @returns Markdown 段落（含 `## 一、报告概要` 标题）。
 * @example
 * renderSummary(report)
 * // ## 一、报告概要
 * // 本次共校验 3 条带引用的陈述……
 */
function renderSummary(report: VerificationReport): string {
  const { stats } = report
  const scope = `本次校验对象为一段 ${String(report.draft.length)} 字的草稿，`
  const lines: string[] = ['## 一、报告概要', '']

  if (stats.units === 0) {
    lines.push(`${scope}其中没有检测到带引用的陈述，因此本次未产生判定。`)
    lines.push('')
    lines.push('如果希望连“没有标注来源的结论”也一并检查，可以开启配置项 `requireCitations` 后重新校验。')
    return lines.join('\n')
  }

  const parts: string[] = []
  parts.push(`共检测到 ${String(stats.citations)} 条引用`)
  parts.push(`其中 ${String(stats.resolvedCitations)} 条找到了来源条目`)
  lines.push(`${scope}${parts.join('，')}；参与判定的陈述共 ${String(stats.units)} 条。`)
  lines.push('')

  if (report.allSupported) {
    lines.push(`校验结果为**通过**：${String(stats.units)} 条陈述的引用、数字与专有名词均可在来源中找到，无需修改。`)
  } else if (stats.unsupported + stats.partial === 0) {
    // 只有“没法核对”的单元：这不是“写错了”，而是“这次核不了”。
    // 需求明确要求判为无效检验，避免白白触发一次重写。
    const detail: string[] = []
    if (stats.supported > 0) detail.push(`${String(stats.supported)} 条有来源支撑`)
    if (stats.unreachable > 0) detail.push(`${String(stats.unreachable)} 条无法核验`)
    if (stats.skipped > 0) detail.push(`${String(stats.skipped)} 条因内容过短被跳过`)
    lines.push(`校验结果为**无效检验**：${detail.join('，')}。`)
    lines.push('')
    lines.push('无法核验的部分**不判为不通过**：来源打不开、需要登录，或只有题录没有正文，'
      + '这属于“缺少可核对的材料”，不是“陈述与来源不符”，因此不会触发重写。')
    lines.push('')
    lines.push(`下一步建议：${nextStep(report)}`)
  } else {
    const detail: string[] = []
    if (stats.supported > 0) detail.push(`${String(stats.supported)} 条有来源支撑`)
    if (stats.partial > 0) detail.push(`${String(stats.partial)} 条部分支撑`)
    if (stats.unsupported > 0) detail.push(`${String(stats.unsupported)} 条缺少支撑`)
    if (stats.unreachable > 0) detail.push(`${String(stats.unreachable)} 条的来源无法核验`)
    if (stats.skipped > 0) detail.push(`${String(stats.skipped)} 条因内容过短被跳过`)
    lines.push(`校验结果为**未通过**：${detail.join('，')}。`)
    lines.push('')
    lines.push(`下一步建议：${nextStep(report)}`)
  }

  lines.push('')
  lines.push('校验关注四件事：引用的来源能否打开、来源是否支持句中的数字与专有名词、'
    + '用词是否吻合、引用是否指向了相关材料。')

  if (report.citationDensity < 0.5 && stats.units > 0) {
    lines.push('')
    lines.push(`另外，这段草稿的引用密度为每千词 ${report.citationDensity.toFixed(2)} 条，偏低。`
      + '如果正文仍有较多结论没有标注来源，建议补充引用后再校验。')
  }
  return lines.join('\n')
}

/**
 * 根据失败分布给出一句“下一步做什么”。
 *
 * 分三种情况：全部是来源不可访问（问题在取证，不在写作）、
 * 同时存在内容问题与不可访问来源、只有内容问题。
 *
 * @param report - 验证报告。
 * @returns 一句可直接执行的中文建议。
 * @example
 * nextStep(report) // '问题集中在来源可访问性：请更换或补齐可访问的来源后重新校验。'
 */
function nextStep(report: VerificationReport): string {
  const { stats } = report
  const contentProblems = stats.unsupported + stats.partial
  if (contentProblems === 0 && stats.unreachable > 0) {
    return '问题不在文字本身，而在“没有可核对的正文”：可以给来源补上原文块、为需要登录的站点配置凭据，'
      + '或把题录换成可访问的在线版本，然后重新校验。'
  }
  if (contentProblems > 0 && stats.unreachable > 0) {
    return '请先按第五节逐条修改与来源不符的内容，再补齐或更换无法访问的来源，然后重新校验。'
  }
  return '请按第五节「问题明细」逐条修改：先校正与来源不符的数字与专有名词，再补齐缺失的来源。'
}

/**
 * 渲染第二节「基本信息」：时间、模式、阈值与规模。
 *
 * @param report - 验证报告。
 * @param options - 渲染选项（读取 `mode` / `coverageThreshold` / `now`）。
 * @returns Markdown 表格（含 `## 二、基本信息` 标题）。
 * @example
 * renderBasics(report, { mode: 'mark', coverageThreshold: 0.35 })
 * // | 项目 | 内容 |
 * // | --- | --- |
 * // | 报告生成时间 | 2026-11-26 16:30:00 |
 */
function renderBasics(report: VerificationReport, options: MarkdownReportOptions): string {
  const now = options.now ?? new Date()
  const mode = options.mode === undefined ? '未指定' : `${options.mode}（${modeLabel(options.mode)}）`
  const threshold = options.coverageThreshold === undefined
    ? '未指定'
    : options.coverageThreshold.toFixed(2)
  const lines: string[] = [
    '## 二、基本信息',
    '',
    '| 项目 | 内容 |',
    '| --- | --- |',
    `| 报告生成时间 | ${formatTimestamp(now)} |`,
    `| 运行模式 | ${escapeCell(mode)} |`,
    `| 来源范围 | ${escapeCell(describePolicy(report.policy))} |`,
    `| 关键词覆盖率阈值 | ${threshold} |`,
    `| 草稿规模 | ${String(report.draft.length)} 字，${String(report.stats.sentences)} 句 |`,
    `| 参与判定的陈述 | ${String(report.stats.units)} 条 |`,
    `| 引用条数 | ${String(report.stats.citations)} 条（其中 ${String(report.stats.resolvedCitations)} 条找到了来源条目） |`,
    `| 校验方式 | 本地确定性比对（数字、专有名词、关键词覆盖率、引用指向性），不调用外部模型 |`,
  ]
  return lines.join('\n')
}

/**
 * 渲染第三节「统计指标」：每个数字后面都写出它的含义。
 *
 * 表格加“说明”列是有意为之：读者不该为了看懂一个数字去读源码。
 *
 * @param report - 验证报告。
 * @returns Markdown 表格（含 `## 三、统计指标` 标题）。
 * @example
 * renderMetrics(report)
 * // | 指标 | 数值 | 说明 |
 * // | --- | --- | --- |
 * // | 有支撑 | 1 | 引用、数字与专有名词均核对通过 |
 */
function renderMetrics(report: VerificationReport): string {
  const { stats } = report
  const kinds = Object.entries(stats.byKind)
    .map(([kind, count]) => `${describeFailure({ kind: kind as FailKind, severity: 'major', detail: '' })} ×${String(count)}`)
    .join('；')
  const lines: string[] = [
    '## 三、统计指标',
    '',
    '| 指标 | 数值 | 说明 |',
    '| --- | --- | --- |',
    `| 句子 | ${String(stats.sentences)} | 按句末标点切分得到的句子数 |`,
    `| 参与判定的陈述 | ${String(stats.units)} | 带引用、且词元数达到下限的句子数 |`,
    `| 有支撑 | ${String(stats.supported)} | 引用、数字与专有名词均核对通过 |`,
    `| 部分支撑 | ${String(stats.partial)} | 存在未通过的检查项，但来源本身可读 |`,
    `| 缺少支撑 | ${String(stats.unsupported)} | 存在未通过的检查项，需要人工修改 |`,
    `| 来源不可达 | ${String(stats.unreachable)} | 来源打不开、需登录，或只有题录没有正文：本次无法核对，记为无效检验 |`,
    `| 已跳过 | ${String(stats.skipped)} | 词元数过少，不参与判定 |`,
    `| 引用条数 | ${String(stats.citations)} | 正文中识别到的引用标记总数 |`,
    `| 已解析来源的引用 | ${String(stats.resolvedCitations)} | 找到来源条目（可抓取，或来自参考资料列表）的引用数 |`,
    `| 引用密度 | ${report.citationDensity.toFixed(2)} | 每千词对应的引用条数；草稿较短时该值偏大属正常 |`,
    `| 失败类型分布 | ${kinds.length === 0 ? '无' : escapeCell(kinds)} | 各检查项未通过的次数 |`,
  ]
  return lines.join('\n')
}

/**
 * 渲染第四节「逐条陈述校验结果」：全量索引表。
 *
 * 表格一屏可览；具体哪句话出了什么问题、怎么改，放在第五节展开。
 *
 * @param report - 验证报告。
 * @returns Markdown 表格（含 `## 四、逐条陈述校验结果` 标题）。
 * @example
 * renderUnits(report)
 * // | 序号 | 结论 | 关键词覆盖率 | 引用 | 来源原文 | 主要问题 |
 * // | --- | --- | --- | --- | --- | --- |
 * // | 1（u1） | 有支撑 | 100% | `[1]` | 该服务 P99 为 1200 ms | 无 |
 */
function renderUnits(report: VerificationReport): string {
  const lines: string[] = [
    '## 四、逐条陈述校验结果',
    '',
  ]
  if (report.units.length === 0) {
    lines.push('没有参与判定的陈述。')
    return lines.join('\n')
  }
  lines.push('| 序号 | 结论 | 关键词覆盖率 | 引用 | 来源原文 | 主要问题 |')
  lines.push('| --- | --- | --- | --- | --- | --- |')
  report.units.forEach((verdict, index) => {
    // 来源不可达 / 已跳过时，覆盖率没有意义（前者没抓到正文，后者没参与判定），用破折号占位。
    const coverage = verdict.status === 'unreachable' || verdict.status === 'skipped'
      ? '—'
      : `${(verdict.coverage * 100).toFixed(0)}%`
    lines.push(
      `| ${String(index + 1)}（${verdict.unit.id}） | ${unitStatusLabel(verdict.status)} `
      + `| ${coverage} | ${citationText(verdict)} | ${escapeCell(quoteCell(verdict))} `
      + `| ${escapeCell(failureSummary(verdict))} |`,
    )
  })
  return lines.join('\n')
}

/**
 * 把“来源原文”压缩成一个表格单元格。
 *
 * 逐字命中的片段直接引用；没命中时展示来源开头一段并标注“未匹配”，
 * 让读者一眼能分清“来源确实这么写”和“来源里找不到这句”。
 *
 * @param verdict - 单元结论。
 * @returns 单元格文本（已做 `|` 与换行转义前的原文），没有可读来源时返回 `—`。
 * @example
 * quoteCell(verdict) // '该服务 P99 为 1200 ms'
 * quoteCell(verdict) // '来源开头：压测报告……（未匹配）'
 */
function quoteCell(verdict: UnitVerdict): string {
  const quote = verdict.quotes[0]
  if (quote === undefined) return '—'
  const text = truncate(quote.quote, 120)
  return quote.matched ? text : `未匹配 · ${text}`
}

/**
 * 渲染第五节「问题明细」：逐条展开未通过的陈述。
 *
 * 每条给出四块信息：原文、引用、结论与理由、问题逐项说明（含修改建议）。
 * 只展开未通过的单元——通过的单元在第四节已经一目了然。
 *
 * @param report - 验证报告。
 * @param threshold - 关键词覆盖率阈值（0~1），用于把“覆盖率 X%”放进上下文中解释。
 * @returns Markdown 段落；没有未通过项时给一句说明。
 * @example
 * renderProblems(report, 0.35)
 * // ### 2（u2）：无支撑
 * //
 * // **原文**
 * // > 启动耗时约 1500 毫秒 [2]
 */
function renderProblems(report: VerificationReport, threshold: number): string {
  const failing = report.units.filter((verdict) => verdict.status === 'unsupported'
    || verdict.status === 'partial'
    || verdict.status === 'unreachable')
  const lines: string[] = ['## 五、问题明细', '']
  if (failing.length === 0) {
    lines.push('没有需要修改的陈述。')
    return lines.join('\n')
  }

  for (const verdict of failing) {
    const index = report.units.indexOf(verdict) + 1
    lines.push(`### ${String(index)}（${verdict.unit.id}）：${unitStatusLabel(verdict.status)}`)
    lines.push('')
    lines.push('**原文**')
    lines.push('')
    lines.push(`> ${truncate(verdict.unit.sentence, 400)}`)
    lines.push('')
    lines.push(`**引用**：${citationText(verdict, true)}`)
    lines.push('')
    if (verdict.status === 'unreachable') {
      // 没有正文可比对，任何“覆盖率”结论都会误导读者，这里只说事实。
      lines.push(`**结论**：${unitStatusLabel(verdict.status)}。${unitStatusDetail(verdict.status)}。`
        + '由于来源无法访问，本次没有进行内容比对。')
    } else {
      lines.push(`**结论**：${unitStatusLabel(verdict.status)}。${unitStatusDetail(verdict.status)}。`
        + `关键词覆盖率为 ${(verdict.coverage * 100).toFixed(0)}%（判定阈值 ${threshold.toFixed(2)}），`
        + `${coverageComment(verdict, threshold)}。`)
    }
    lines.push('')
    if (verdict.failures.length > 0) {
      lines.push('**问题与修改建议**')
      lines.push('')
      verdict.failures.forEach((failure, failureIndex) => {
        const guide = FAILURE_GUIDE[failure.kind]
        lines.push(`${String(failureIndex + 1)}. ${describeFailure(failure)}（影响程度：${severityLabel(failure.severity)}）`)
        lines.push(`   - 问题说明：${guide.meaning}`)
        lines.push(`   - 具体表现：${failure.detail}`)
        if (failure.missing !== undefined && failure.missing.length > 0) {
          const missing = failure.missing.slice(0, 8).map((item) => `\`${item}\``).join('、')
          lines.push(`   - 未找到的内容：${missing}`)
        }
        lines.push(`   - 修改建议：${guide.fix}`)
      })
      lines.push('')
    }
    if (verdict.quotes.length > 0) {
      lines.push('**来源原文（查询到的内容）**')
      lines.push('')
      for (const quote of verdict.quotes) {
        const tag = quote.matched
          ? '与陈述逐字对应'
          : '未找到与陈述逐字对应的片段，以下为来源开头部分'
        lines.push(`- ${quote.label}（${tag}）`)
        lines.push('')
        lines.push(`  > ${truncate(quote.quote, 500).replace(/\n/gu, '\n  > ')}`)
        lines.push('')
      }
    } else {
      // 没有正文时不要拿标题冒充原文——这正是“来源原文只有书名”的根因。
      const metadata = verdict.unit.sources.filter(
        (doc) => doc.status === 'available' && doc.contentKind === 'metadata',
      )
      if (metadata.length > 0) {
        lines.push('**来源原文（查询到的内容）**')
        lines.push('')
        for (const doc of metadata) {
          const link = doc.url === undefined ? '' : `，可访问地址：${doc.url}`
          lines.push(`- ${doc.label}：**仅有题录，没有正文**，本次无法核对具体内容${link}`)
          const lookup = lookupNote(doc)
          if (lookup !== '') lines.push(`  - ${lookup}`)
        }
        lines.push('')
      }
    }
    if (verdict.unit.sources.length > 0) {
      lines.push('**引用来源**')
      lines.push('')
      for (const doc of verdict.unit.sources) {
        const error = doc.error === undefined ? '' : `，原因：${doc.error}`
        const ident = doc.identifier === undefined ? '' : `，标识：${doc.identifier}`
        const nature = doc.contentKind === 'metadata' ? '，仅有题录' : ''
        lines.push(`- ${sourceTitle(doc)}：${sourceStatusLabel(doc.status)}`
          + `，获取方式为${originLabel(doc.origin)}${nature}${ident}${error}`)
        // 补查来源必须写清出处：读者要能自己点开核对，并知道它不是出版方原文。
        const lookup = lookupNote(doc)
        if (lookup !== '') lines.push(`  - ${lookup}`)
      }
      lines.push('')
    }
    if (verdict.evidence.length > 0) {
      lines.push('**检索期间可用的材料（可用于改写该句）**')
      lines.push('')
      for (const doc of verdict.evidence) {
        const snippet = truncate(collapseWhitespace(doc.text), 200)
        lines.push(`- ${sourceTitle(doc)}`)
        lines.push('')
        lines.push(`  > ${snippet.replace(/\n/gu, '\n  > ')}`)
        lines.push('')
      }
    } else {
      lines.push('**检索期间可用的材料（可用于改写该句）**')
      lines.push('')
      lines.push('本轮没有拿到可用的正文——只有题录或抓取失败，因此无法据此改写。')
      lines.push('')
    }
  }
  return lines.join('\n').trimEnd()
}

/**
 * 给关键词覆盖率补一句人话解释。
 *
 * 覆盖率只衡量“用词重合”，不衡量事实是否正确：数字与专名由独立检查负责。
 * 报告必须把这一点说清楚，否则读者会误以为“覆盖率 100% 就等于没问题”。
 *
 * @param verdict - 单元结论。
 * @param threshold - 判定阈值（0~1），由调用方从配置透传，避免报告层写死数值。
 * @returns 一句解释。
 * @example
 * coverageComment(verdict, 0.35) // '用词重合度达标，但数字与来源不一致，仍判定为未通过'
 */
function coverageComment(verdict: UnitVerdict, threshold: number): string {
  const high = verdict.coverage >= threshold
  const numberFailed = verdict.failures.some((failure) => failure.kind === 'numeric-missing')
  if (high && numberFailed) {
    return '用词重合度达标，但数字与来源不一致，仍判定为未通过'
  }
  if (high) {
    return '用词重合度达标'
  }
  return '用词重合度偏低，引用来源可能与该句主题无关'
}

/**
 * 渲染第六节「来源清单」：报告里出现过的每份来源一行。
 *
 * @param report - 验证报告。
 * @param ordinal - 章节序号（有凭据采集表时为「七」，否则为「六」）。
 * @returns Markdown 表格（含 `## 六、来源清单` 标题）；没有来源时给一句说明。
 * @example
 * renderSources(report, '六')
 * // | 来源 | 状态 | 获取方式 | 地址 | 备注 |
 */
function renderSources(report: VerificationReport, ordinal: string): string {
  const sources = uniqueSources(report.units)
  const lines: string[] = [`## ${ordinal}、来源清单`, '']
  if (sources.length === 0) {
    lines.push('没有解析出任何来源。')
    return lines.join('\n')
  }
  lines.push('| 来源 | 状态 | 获取方式 | 地址 | 备注 |')
  lines.push('| --- | --- | --- | --- | --- |')
  for (const doc of sources) {
    const url = doc.url === undefined ? '无' : escapeCell(doc.url)
    // 标识符（DOI / arXiv / PMID / ISBN）单独写出来：即使抓取失败，
    // 读者也能按地址自己去数据库里核对原文——这正是“按引文编码检索”之外的那条路。
    const ident = doc.identifier === undefined ? '' : `标识 ${doc.identifier}；`
    // 题录来源的 text 其实是标题（metadataSource 用标签兜底），
    // 写成“正文 44 字”会让人以为读到了内容，这里单独标出来。
    const metadataOnly = doc.contentKind === 'metadata'
    const lookup = doc.lookup === undefined
      ? ''
      : doc.contentKind === 'fulltext'
        ? `；补查自 ${doc.lookup.provider}（第三方摘要，记录 ${doc.lookup.recordUrl ?? doc.lookup.providerUrl}）`
        : `；已尝试 ${doc.lookup.provider} 补查，未取到摘要`
    const note = doc.status !== 'available'
      ? `${ident}${doc.error ?? '无'}${doc.url === undefined ? '' : '；原文未取到，可按地址人工核对'}`
      : metadataOnly
        ? `${ident}仅有题录，没有正文${lookup}`
        : `${ident}正文 ${String(doc.text.length)} 字${lookup}`
    lines.push(`| ${escapeCell(doc.label)} | ${sourceStatusLabel(doc.status)} `
      + `| ${originLabel(doc.origin)} | ${url} | ${escapeCell(note)} |`)
  }
  return lines.join('\n')
}

/**
 * 渲染第七节「判定规则与术语」：把内部检查项翻译成人话。
 *
 * 报告要“通俗易懂”，最有效的一段就是这里——读者能自己判断
 * 某条失败是否合理，而不是只能相信结论。
 *
 * @param ordinal - 章节序号（有凭据采集表时为「八」，否则为「七」）。
 * @returns Markdown 段落（含 `## 七、判定规则与术语` 标题）。
 * @example
 * renderRules('七')
 * // ## 七、判定规则与术语
 * // | 检查项 | 判定方式 | 说明 |
 */
function renderRules(ordinal: string): string {
  const lines: string[] = [
    `## ${ordinal}、判定规则与术语`,
    '',
    '### 检查项',
    '',
    '| 检查项 | 判定方式 | 说明 |',
    '| --- | --- | --- |',
    '| 来源可用性 | 抓取引用地址并读取正文 | 打不开或没有正文的来源不会被当作“已核实” |',
    '| 数字校验 | 草稿中的数字必须能在来源正文中找到 | 记错数字、或来源没有该数据，都会判定为未通过 |',
    '| 专有名词校验 | 英文缩写、驼峰名称、引号内名称、汉字+字母的术语（`维生素C`）必须出现在来源中 | 防止出现来源里根本没有的产品名、模型名、数据集名 |',
    '| 关键词覆盖率 | 草稿句与来源正文的关键词重合比例（按词切分，不是按字） | 比例过低说明引用来源可能与该句主题无关；阈值默认 0.35，可在配置中调整 |',
    '| 语句完整性 | 陈述里的词要在来源中**连续**出现（或找到逐字对应的原文片段） | 只靠“这些词都出现过”会放过拼凑：来源讲 A，陈述把词拆开重组 |',
    '| 原文可得性 | 只有题录（标题、出版信息）的来源不能作为依据 | 需要在条目里贴原文，或给出可访问的地址 / DOI |',
    '| 联网补查 | 只有题录时，向 Crossref / arXiv 查询摘要 | 查到的内容会注明数据库与查询地址；第三方摘要非出版方原文，报告中附风险提示 |',
    '| 引用指向性 | 作者-年份引用要求来源中出现该作者 | 防止引用错位到无关文献 |',
    '| 来源范围 | 引用地址的主机必须落在允许的站点内 | 用户用 `@站点`、`/citeloop-source` 或配置 `allowedSources` 限定来源时生效；范围外的来源不会被当作依据 |',
    '',
    '### 结论用词',
    '',
    '- **有支撑**：引用、数字与专有名词均在来源中找到。',
    '- **部分支撑**：来源可读，但至少一项检查未通过。',
    '- **缺少支撑**：至少一项检查未通过，需要人工修改。',
    '- **来源不可达**：引用的来源打不开、需要登录，或只有题录没有正文——这属于「无效检验」，需要补充可核对的材料后重来。',
    '- **已跳过**：句子过短，不足以判定，不计入失败。',
    '- **无效检验**：没有任何「与来源不符」的问题，只是这次缺少可核对的正文；报告会判为无效检验，**不触发重写**。',
    '- 来源需要登录或权限、或不在允许范围内时，不再判「缺少支撑」，而是记为无效检验并单独标出原因。',
    '- 需要登录的来源会在报告里附一张「登录凭据采集表」，按其中的三种方式之一提供凭据即可。',
    '',
    '### 失败类型',
    '',
  ]
  const kinds: readonly FailKind[] = [
    'no-source',
    'source-unreachable',
    'source-empty',
    'source-forbidden',
    'source-blocked',
    'numeric-missing',
    'entity-missing',
    'keyword-overlap-low',
    'citation-mismatch',
  ]
  for (const kind of kinds) {
    lines.push(`- **${describeFailure({ kind, severity: 'major', detail: '' })}**：${FAILURE_GUIDE[kind].meaning}`)
  }
  return lines.join('\n')
}

/**
 * 渲染草稿附录（折叠块）。
 *
 * 用 `<details>` 折叠：报告的主线是“结论与问题”，原文只作为复核材料，
 * 展开与否交给读者；四反引号围栏避免正文自身的三反引号提前闭合代码块。
 *
 * @param report - 验证报告。
 * @param chars - 最多保留多少字（超出截断并注明）。
 * @returns Markdown 折叠块（含 `## 附：被校验的草稿` 标题）。
 * @example
 * renderDraft(report, 2000)
 * // <details><summary>展开原文（412 字）</summary>
 */
function renderDraft(report: VerificationReport, chars: number): string {
  const draft = report.draft
  const body = draft.length > chars ? `${truncate(draft, chars)}\n\n…（已截断，原文 ${String(draft.length)} 字）` : draft
  return [
    '## 附：被校验的草稿',
    '',
    `<details><summary>展开原文（${String(draft.length)} 字）</summary>`,
    '',
    '````markdown',
    body,
    '````',
    '',
    '</details>',
  ].join('\n')
}

/**
 * 渲染一份完整的 Markdown 报告。
 *
 * 章节顺序固定：一、报告概要 → 二、基本信息 → 三、统计指标 → 四、逐条陈述校验结果
 * → 五、问题明细 → 六、来源清单 → 七、判定规则与术语 →（可选）附：被校验的草稿。
 *
 * @param report - L3 的验证报告（`verifyText()` 的返回值里的 `report`）。
 * @param options - 渲染选项；全部可选，缺省渲染标准报告（不含草稿）。
 * @returns 一整份 Markdown 文本（含标题行），可直接作为消息正文或写入 `.md` 文件。
 * @example
 * ```ts
 * const { report } = await verifyText(draft, config)
 * const markdown = renderMarkdownReport(report, {
 *   mode: config.mode,
 *   coverageThreshold: config.coverageThreshold,
 *   includeDraft: config.reportIncludeDraft,
 * })
 * // markdown 以 '# CiteLoop 引用校验报告' 开头，第二节是基本信息表
 * ```
 */
export function renderMarkdownReport(report: VerificationReport, options: MarkdownReportOptions = {}): string {
  const title = options.title ?? DEFAULT_TITLE
  const draftChars = options.draftChars ?? DEFAULT_DRAFT_CHARS
  // 阈值只在报告里做解释用；缺省按 0.35 展示（与插件默认配置一致）。
  const threshold = options.coverageThreshold ?? 0.35
  const forms = options.credentialForms ?? ''
  // 有采集表时它占掉「六」，后面两章顺延；报告章节号与实际顺序必须始终一致。
  const sourcesOrdinal = forms.length > 0 ? '七' : '六'
  const rulesOrdinal = forms.length > 0 ? '八' : '七'
  const lines: string[] = [
    `# ${title}`,
    '',
    renderSummary(report),
    '',
    renderBasics(report, options),
    '',
    renderMetrics(report),
    '',
    renderUnits(report),
    '',
    renderProblems(report, threshold),
    '',
  ]
  if (forms.length > 0) {
    lines.push('## 六、登录凭据采集表', '', forms, '')
  }
  lines.push(renderSources(report, sourcesOrdinal), '', renderRules(rulesOrdinal))
  if (options.includeDraft === true) {
    lines.push('', renderDraft(report, draftChars))
  }
  lines.push(
    '',
    '---',
    '',
    '本报告由 CiteLoop 生成：校验全部在本地完成，采用确定性的文本比对，不调用任何大语言模型。'
      + '报告内容仅反映校验时点可获取的来源，来源内容后续变更不在本次校验范围内。',
  )
  return lines.join('\n')
}
