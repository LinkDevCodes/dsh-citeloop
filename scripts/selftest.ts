/**
 * 离线自测：不联网、不启动 DSH，直接跑一遍 L2 → L3 → L4 的关键路径。
 *
 * 为什么不用测试框架：插件是独立目录、只 link 了 harness 的源码包，
 * 引入 vitest 会让“装依赖 → 跑测试”这条链路和宿主版本耦合。
 * 这里用 `node:assert` 手写一个极小的 runner，`pnpm selftest` 即可跑。
 *
 * 运行：`node ../deepseek-harness/node_modules/tsx/dist/cli.mjs scripts/selftest.ts`
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { DEFAULT_CONFIG, resolveConfig } from '../src/config.ts'
import { decide } from '../src/decide.ts'
import type { AttemptMemory } from '../src/decide.ts'
import { buildUnits, extract } from '../src/extract.ts'
import { extractDocument, sniffFormat } from '../src/documents.ts'
import { verifyText } from '../src/pipeline.ts'
import type { FetchImpl } from '../src/pipeline.ts'
import { isHostAllowed, normalizeHost, parseSourceDirectives } from '../src/policy.ts'
import { extractLiteralQuotes, parseIdentifiers } from '../src/identifiers.ts'
import { describeLookup, lookupMetadata } from '../src/lookup.ts'
import { renderMarkdownReport } from '../src/report.ts'
import { EvidenceRegistry, evidenceFromTool } from '../src/sources.ts'
import { TurnState } from '../src/state.ts'
import { extractEntities, extractNumberTokens, findQuote, splitSentences, tokenize } from '../src/text.ts'
import type { SourceDoc } from '../src/types.ts'
import { failureTokens } from '../src/verify.ts'

const config = resolveConfig(DEFAULT_CONFIG)

/** 构造一份可用的来源。 */
function source(url: string, text: string): SourceDoc {
  return {
    id: url,
    label: url,
    url,
    text,
    origin: 'inline-url',
    retrievedAt: 1_700_000_000_000,
    status: 'available',
  }
}

/** 按 URL 查表的假抓取器：表里没有的 URL 一律当作“打不开”。 */
function fakeFetch(table: ReadonlyMap<string, SourceDoc>): FetchImpl {
  return async (url, _config, origin) => table.get(url) ?? {
    id: url,
    label: url,
    url,
    text: '',
    origin,
    retrievedAt: 1_700_000_000_000,
    status: 'unreachable',
    error: 'not found',
  }
}

const PLUGIN_DOC = source(
  'https://example.com/plugin',
  'DSH 的插件在启动时通过 cordis.yml 注册，cordis 加载器会读取配置文件并解析插件入口。',
)
const PERF_DOC = source(
  'https://example.com/perf',
  '插件启动耗时约 1200 毫秒，测试环境为 Windows 桌面版。',
)

const GOOD_DRAFT = [
  'DSH 的插件在启动时通过 cordis.yml 注册 [1]。启动耗时约 1200 毫秒 [2]。',
  '',
  '## 参考资料',
  '[1] DSH 插件文档. https://example.com/plugin',
  '[2] 启动性能报告. https://example.com/perf',
].join('\n')

const WRONG_NUMBER_DRAFT = GOOD_DRAFT.replace('1200 毫秒', '900 毫秒')

/**
 * 一份「引用了需要登录的站点」的草稿。
 *
 * 用于验证凭据采集表只在 `forbidden` 来源出现时生成：抓取器由用例注入，
 * 把该地址的 `status` 改写成 `forbidden`，所以整个过程不联网。
 */
const FORBIDDEN_DRAFT = [
  '据 [1]，该服务的 P99 延迟为 1200ms。',
  '',
  '[1] 性能报告 https://example.com/private',
].join('\n')

const TABLE = new Map<string, SourceDoc>([
  ['https://example.com/plugin', PLUGIN_DOC],
  ['https://example.com/perf', PERF_DOC],
])
const fetchOk = fakeFetch(TABLE)
const fetchDown = fakeFetch(new Map())

let passed = 0
const failures: string[] = []

async function test(name: string, body: () => void | Promise<void>): Promise<void> {
  try {
    await body()
    passed += 1
    console.log(`  ok  ${name}`)
  } catch (error) {
    failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
    console.log(`  FAIL ${name}`)
  }
}

// ---- L0 文本工具 ---------------------------------------------------------------

await test('splitSentences 按中英文标点断句', () => {
  const sentences = splitSentences('第一句话。第二句话！Third one.')
  assert.equal(sentences.length, 3)
})

await test('splitSentences 不把硬换行当断句', () => {
  const sentences = splitSentences('该服务的 P99 延迟为\n1200 毫秒。\n\n下一段第一句。')
  assert.equal(sentences.length, 2, `硬换行被误当断句：${JSON.stringify(sentences.map((s) => s.text))}`)
  assert.ok(sentences[0]!.text.includes('1200'), '半句被切开了')
})

await test('findQuote 按语义整串比对，忽略空白与全半角', () => {
  const hit = findQuote('该服务 P99 延迟为 1200ms', '压测结论：该服务 P99 延迟为 1200 ms，见附录。')
  assert.ok(hit !== undefined, '空白差异不应导致匹配失败')
  assert.ok(hit!.quote.includes('1200 ms'), `取到的原文片段不对：${hit!.quote}`)
  assert.equal(findQuote('完全无关的一句话内容', '这里讲的是别的事情，没有任何重合。'), undefined)
})

await test('tokenize 为中文生成二元词元', () => {
  const tokens = tokenize('引用校验')
  assert.ok(tokens.includes('引用'))
  assert.ok(tokens.includes('校验'))
})

await test('汉字 + 大写字母的术语整体成词，不被拆开', () => {
  const tokens = tokenize('维生素C在酸性介质中的稳定性')
  assert.ok(tokens.includes('维生素c'), `术语被拆开了：${JSON.stringify(tokens)}`)
  assert.ok(!tokens.includes('维生素'), '术语的前半段不应单独出现')
  // 小写英文的普通词组不算术语：`测试abc` 只应拆成普通词。
  assert.ok(!tokenize('测试abc环节').includes('测试abc'))
})

await test('extractEntities 认得汉字 + 大写字母的专名', () => {
  const entities = extractEntities('《中国药典》用碘量法测定维生素C，并与维生素B1对照')
  assert.ok(entities.includes('维生素C'), `未识别出维生素C：${JSON.stringify(entities)}`)
  assert.ok(entities.includes('维生素B1'), `未识别出维生素B1：${JSON.stringify(entities)}`)
  assert.ok(entities.includes('中国药典'))
})

await test('extractNumberTokens 抽出数字并归一化', () => {
  const numbers = extractNumberTokens('约 1,200 毫秒，占 35%')
  const raws = numbers.map((token) => token.raw)
  const values = numbers.map((token) => token.value)
  assert.ok(values.includes('1200'), `未抽到 1,200：${JSON.stringify(values)}`)
  assert.ok(values.includes('35'))
  assert.ok(raws.some((raw) => raw.includes('1,200')), `raw 丢了千分位：${JSON.stringify(raws)}`)
})

// ---- L2 解析 -------------------------------------------------------------------

await test('extract 识别数字引用与参考资料条目', () => {
  const extraction = extract(GOOD_DRAFT)
  assert.equal(extraction.references.length, 2)
  assert.ok(extraction.citations.length >= 2)
  assert.ok(extraction.citations.every((citation) => citation.kind === 'numeric'))
})

// ---- 引文标识符与原文 -------------------------------------------------------------

await test('parseIdentifiers 认出 DOI/arXiv/PMID/ISBN 并换算成数据库地址', () => {
  const ids = parseIdentifiers('见 10.1145/3292500.3330701，另有 arXiv:2401.01234 与 PMID: 25884976，ISBN 978-7-111-54493-7')
  const kinds = ids.map((item) => item.kind)
  assert.deepEqual(kinds, ['doi', 'arxiv', 'pmid', 'isbn'], `识别顺序/种类不对：${JSON.stringify(kinds)}`)
  assert.equal(ids[0]!.url, 'https://doi.org/10.1145/3292500.3330701')
  assert.equal(ids[1]!.url, 'https://arxiv.org/abs/2401.01234')
  assert.equal(ids[2]!.url, 'https://pubmed.ncbi.nlm.nih.gov/25884976/')
  assert.equal(ids[3]!.url, 'https://openlibrary.org/isbn/9787111544937')
  // 普通数字（“10.5 秒”“3 人”）不能被当成 DOI。
  assert.equal(parseIdentifiers('延迟 10.5 秒，共 3 人参与').length, 0)
})

await test('extractLiteralQuotes 取出条目里附带的原文', () => {
  const quotes = extractLiteralQuotes('性能报告（2024）\n> 该服务 P99 延迟为 1200 ms。\n原文：可用性从 99.90% 提升到 99.95%，全年停机 4 分钟。')
  assert.equal(quotes.length, 2, `应取到两段原文：${JSON.stringify(quotes)}`)
  assert.ok(quotes[0]!.includes('1200 ms'))
  assert.ok(quotes[1]!.includes('99.95'))
  // 太短的“原文”不当作依据（“原文：见附录”撑不起一句话）。
  assert.equal(extractLiteralQuotes('原文：见附录').length, 0)
})

await test('参考条目附原文时，不联网也能逐字比对', async () => {
  const draft = [
    '该服务 P99 延迟为 1200 ms [1]。',
    '',
    '## 参考资料',
    '[1] 性能报告（2024）',
    '> 该服务 P99 延迟为 1200 ms。',
  ].join('\n')
  let called = 0
  const fetchImpl: FetchImpl = async (url, _config, origin) => {
    called += 1
    return { ...source(url, ''), origin, status: 'unreachable', error: '不应联网' }
  }
  const result = await verifyText(draft, config, fetchImpl)
  assert.equal(called, 0, '条目里已有原文时不该联网检索')
  assert.ok(result.report.allSupported, '原文逐字一致，应当判为有支撑')
})

await test('只有 DOI 的条目：开启时按 doi.org 取原文，关闭时只换算地址', async () => {
  const draft = [
    '该服务 P99 延迟为 1200 ms [1]。',
    '',
    '## 参考资料',
    '[1] 性能报告，doi:10.1145/3292500.3330701',
  ].join('\n')
  const seen: string[] = []
  const table = new Map([
    ['https://doi.org/10.1145/3292500.3330701', source('https://doi.org/10.1145/3292500.3330701', '压测结论：该服务 P99 延迟为 1200 ms。')],
  ])
  const fetchImpl: FetchImpl = async (url, _config, origin) => {
    seen.push(url)
    return table.get(url) ?? { ...source(url, ''), origin, status: 'unreachable', error: 'not found' }
  }

  const on = await verifyText(draft, resolveConfig({ ...DEFAULT_CONFIG, resolveIdentifiers: true }), fetchImpl)
  assert.deepEqual(seen, ['https://doi.org/10.1145/3292500.3330701'], '应当按 doi.org 地址抓取')
  assert.ok(on.report.allSupported, '抓到原文后应当能核对数字')

  seen.length = 0
  const off = await verifyText(draft, resolveConfig({ ...DEFAULT_CONFIG, resolveIdentifiers: false }), fetchImpl)
  assert.deepEqual(seen, [], '关掉标识符抓取后不应发请求')
  // 仍然换算并展示地址：读者可以自己点开核对。
  const docs = off.report.units.flatMap((verdict) => verdict.unit.sources)
  assert.ok(docs.some((doc) => doc.url === 'https://doi.org/10.1145/3292500.3330701'))
  assert.ok(docs.some((doc) => doc.identifier?.startsWith('DOI')))
})

await test('题录补查：查到摘要就当作可核对正文，并记下来源与风险提示', async () => {
  const draft = [
    '维生素C在酸性介质中的稳定性受温度影响 [1]。',
    '',
    '## 参考资料',
    '[1] 药典委员会. 中华人民共和国药典：四部[S]. 北京：中国医药科技出版社',
  ].join('\n')
  const hits: string[] = []
  const lookup = async (url: string) => {
    hits.push(url)
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        message: {
          items: [{
            title: ['维生素C稳定性研究'],
            abstract: '<jats:p>结果表明，维生素C在酸性介质中的稳定性随温度升高而下降。</jats:p>',
            DOI: '10.1000/vitc',
          }],
        },
      }),
    }
  }
  const result = await verifyText(
    draft,
    resolveConfig({ ...DEFAULT_CONFIG, lookupMetadata: true }),
    async (url, _config, origin) => ({ ...source(url, ''), origin, status: 'unreachable', error: '无直链' }),
    undefined,
    { domains: [] },
    lookup,
  )
  const docs = result.report.units.flatMap((verdict) => verdict.unit.sources)
  const looked = docs.find((doc) => doc.lookup !== undefined)
  assert.ok(looked !== undefined, '题录来源应当触发一次补查')
  assert.equal(looked?.contentKind, 'fulltext', '补查到的摘要应当算可核对正文')
  assert.equal(looked?.lookup?.provider, 'Crossref')
  assert.equal(looked?.lookup?.official, false, '第三方摘要必须标为非官方')
  assert.ok((looked?.lookup?.riskNotice ?? '').includes('核对原文'), '必须附内容风险提示')
  assert.ok(hits.length > 0)
})

await test('补查没有命中时不判不通过，而是记为无效检验', async () => {
  const draft = [
    '维生素C在酸性介质中的稳定性受温度影响 [1]。',
    '',
    '## 参考资料',
    '[1] 药典委员会. 中华人民共和国药典：四部[S]. 北京：中国医药科技出版社',
  ].join('\n')
  const lookup = async () => ({ ok: true, status: 200, text: async () => '{"message":{"items":[]}}' })
  const { report } = await verifyText(
    draft,
    resolveConfig({ ...DEFAULT_CONFIG, lookupMetadata: true }),
    async (url, _config, origin) => ({ ...source(url, ''), origin, status: 'unreachable', error: '无直链' }),
    undefined,
    { domains: [] },
    lookup,
  )
  const unit = report.units[0]
  assert.equal(unit?.status, 'unreachable')
  const kinds = unit?.failures.map((failure) => failure.kind) ?? []
  assert.ok(kinds.includes('source-metadata-only'), `实际失败：${JSON.stringify(kinds)}`)
  // info 级别不阻断：结论是“无效检验”，不是“未通过”。
  assert.equal(report.allSupported, false)
  assert.equal(report.stats.unsupported + report.stats.partial, 0)
})

await test('lookupMetadata 与 describeLookup 的形状符合约定', async () => {
  const attempt = await lookupMetadata('测试题录', { lookupTimeoutMs: 2000 }, undefined, async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ message: { items: [{ title: ['标题'], abstract: '摘要正文' }] } }),
  }))
  assert.equal(attempt.text, '摘要正文')
  const provenance = describeLookup(attempt)
  assert.equal(provenance.official, false)
  assert.equal(provenance.provider, 'Crossref')
  assert.equal(provenance.providerUrl.startsWith('https://api.crossref.org'), true)
})

await test('报告写出标识符与数据库地址，抓不到时提示人工核对', async () => {
  const draft = [
    '该服务 P99 延迟为 1200 ms [1]。',
    '',
    '## 参考资料',
    '[1] 性能报告，doi:10.1145/3292500.3330701',
  ].join('\n')
  const fetchImpl: FetchImpl = async (url, _config, origin) => ({
    ...source(url, ''),
    origin,
    status: 'unreachable',
    error: '连接超时',
  })
  const result = await verifyText(draft, config, fetchImpl)
  const report = renderMarkdownReport(result.report, { now: new Date(2026, 11, 3, 21, 0, 0) })
  assert.ok(report.includes('doi.org/10.1145/3292500.3330701'), '来源清单要给出数据库地址')
  assert.ok(report.includes('标识 DOI 10.1145/3292500.3330701'), '要标出这是哪个引文编码')
  assert.ok(report.includes('可按地址人工核对'), '抓不到原文时要说清楚下一步怎么做')
})


await test('buildUnits 把引用绑定到句子并去掉标记', () => {
  const units = buildUnits(GOOD_DRAFT, extract(GOOD_DRAFT))
  assert.ok(units.length > 0)
  for (const unit of units) {
    assert.ok(!unit.prose.includes('[1]'), `正文里残留引用标记：${unit.prose}`)
    assert.ok(unit.citations.length > 0)
  }
})

// ---- L3 验证 -------------------------------------------------------------------

await test('来源能支撑的草稿整体通过', async () => {
  const { report } = await verifyText(GOOD_DRAFT, config, fetchOk)
  assert.equal(report.units.length, 2)
  assert.ok(report.allSupported, `未通过：${JSON.stringify(report.units.map((unit) => unit.failures))}`)
  assert.equal(report.stats.unsupported, 0)
})

await test('陈述与来源逐字对应时，不再用覆盖率挑刺', async () => {
  // 阈值拉到 0.95：这句里“压测报告显示”“详见附录 B”等词不在来源里，
  // 覆盖率必然不达标；但核心那条事实在来源里逐字出现，应当放行。
  const strict = resolveConfig({ coverageThreshold: 0.95 })
  const literal = source('https://example.com/literal', '验收结论：该服务 P99 延迟为 1200 ms。')
  const draft = [
    '压测报告显示，该服务 P99 延迟为 1200 ms，详见附录 B [1]。',
    '',
    '## 参考资料',
    '[1] 性能报告 https://example.com/literal',
  ].join('\n')
  const { report } = await verifyText(draft, strict, fakeFetch(new Map([[literal.url!, literal]])))
  assert.ok(report.allSupported, `逐字命中仍被判失败：${JSON.stringify(report.units[0]?.failures)}`)
  assert.ok(report.units[0]!.quotes.some((quote) => quote.matched), '没有记录逐字命中的原文片段')
})

await test('buildUnits 把没有收尾的前半句并入同一单元', () => {
  const draft = [
    '- 该服务的 P99 延迟为',
    '- 1200ms，压测环境为 Windows 桌面版 [1]。',
    '',
    '## 参考资料',
    '[1] 性能报告 https://example.com/perf',
  ].join('\n')
  const units = buildUnits(draft, extract(draft))
  assert.equal(units.length, 1, `单元数不对：${JSON.stringify(units.map((unit) => unit.prose))}`)
  assert.ok(units[0]!.prose.includes('P99'), '前半句被丢掉了')
})

await test('报告第四节输出查询到的来源原文', async () => {
  const literal = source('https://example.com/literal', '验收结论：该服务 P99 延迟为 1200 ms。')
  const draft = [
    '该服务 P99 延迟为 1200 ms [1]。',
    '',
    '## 参考资料',
    '[1] 性能报告 https://example.com/literal',
  ].join('\n')
  const { report } = await verifyText(draft, config, fakeFetch(new Map([[literal.url!, literal]])))
  const { renderMarkdownReport } = await import('../src/report.ts')
  const markdown = renderMarkdownReport(report)
  assert.ok(markdown.includes('来源原文'), '报告缺少「来源原文」一栏')
  assert.ok(markdown.includes('该服务 P99 延迟为 1200 ms'), '报告里没有输出命中的原文')
})

await test('数字与来源不符时判 numeric-missing', async () => {  const { report } = await verifyText(WRONG_NUMBER_DRAFT, config, fetchOk)
  assert.equal(report.allSupported, false)
  const kinds = report.units.flatMap((unit) => unit.failures.map((failure) => failure.kind))
  assert.ok(kinds.includes('numeric-missing'), `实际失败：${JSON.stringify(kinds)}`)
})

await test('专名不符时判 entity-missing（维生素C ≠ 维生素B）', async () => {
  const draft = [
    '《中国药典》规定用碘量法测定维生素C的含量 [1]。',
    '',
    '## 参考资料',
    '[1] 中国药典分析方法',
    '> 原文：《中国药典》规定用碘量法测定维生素B的含量。',
  ].join('\n')
  const { report } = await verifyText(draft, config)
  const kinds = report.units.flatMap((unit) => unit.failures.map((failure) => failure.kind))
  assert.ok(kinds.includes('entity-missing'), `实际失败：${JSON.stringify(kinds)}`)
  const missing = report.units.flatMap((unit) => unit.failures).flatMap((failure) => failure.missing ?? [])
  assert.ok(missing.includes('维生素C'), `未点出缺失的专名：${JSON.stringify(missing)}`)
})

await test('来源打不开时单元落到 unreachable', async () => {
  const { report } = await verifyText(GOOD_DRAFT, config, fetchDown)
  assert.ok(report.units.every((unit) => unit.status === 'unreachable'))
  assert.equal(report.allSupported, false)
})

// ---- L4 决策 -------------------------------------------------------------------

await test('全部通过 → pass', async () => {
  const { report } = await verifyText(GOOD_DRAFT, config, fetchOk)
  const decision = decide({ report, config, evidence: [] })
  assert.equal(decision.kind, 'pass')
})

await test('mark 模式：有材料可修 → annotate（不阻断）', async () => {
  const { report } = await verifyText(WRONG_NUMBER_DRAFT, config, fetchOk)
  const decision = decide({ report, config, evidence: [PERF_DOC] })
  assert.equal(decision.kind, 'annotate')
})

await test('rewrite 模式：有材料可修 → rewrite，反馈带单元编号', async () => {
  const { report } = await verifyText(WRONG_NUMBER_DRAFT, config, fetchOk)
  const rewriteConfig = resolveConfig({ ...config, mode: 'rewrite' })
  const decision = decide({ report, config: rewriteConfig, evidence: [PERF_DOC] })
  assert.equal(decision.kind, 'rewrite')
  if (decision.kind === 'rewrite') {
    assert.ok(/u\d/.test(decision.feedback), `反馈包里没有单元编号：${decision.feedback.slice(0, 120)}`)
    assert.ok(decision.feedback.includes('900'), '反馈包里没有原句')
  }
})

await test('来源全打不开 → annotate（无效检验，不触发重写）', async () => {
  const { report } = await verifyText(GOOD_DRAFT, config, fetchDown)
  const rewriteConfig = resolveConfig({ ...config, mode: 'rewrite' })
  const decision = decide({ report, config: rewriteConfig, evidence: [] })
  // 打不开 ≠ 写错了：判无效检验，避免让模型在没有正文的情况下瞎改一遍。
  assert.equal(decision.kind, 'annotate')
  if (decision.kind === 'annotate') assert.ok(decision.reason.includes('无效检验'), decision.reason)
})

await test('失败单元原地打转 → abort unstable-iteration', async () => {
  const { report } = await verifyText(WRONG_NUMBER_DRAFT, config, fetchOk)
  const rewriteConfig = resolveConfig({ ...config, mode: 'rewrite' })
  const previous: AttemptMemory = { tokens: failureTokens(report), density: report.citationDensity, rewrites: 1 }
  const decision = decide({ report, config: rewriteConfig, evidence: [PERF_DOC], previous })
  assert.equal(decision.kind, 'abort')
  if (decision.kind === 'abort') assert.equal(decision.cause, 'unstable-iteration')
})

await test('重写次数用尽 → abort attempts-exhausted', async () => {
  const { report } = await verifyText(WRONG_NUMBER_DRAFT, config, fetchOk)
  const rewriteConfig = resolveConfig({ ...config, mode: 'rewrite', maxAttempts: 1 })
  const previous: AttemptMemory = { tokens: ['完全不同', '的词元'], density: report.citationDensity, rewrites: 1 }
  const decision = decide({ report, config: rewriteConfig, evidence: [PERF_DOC], previous })
  assert.equal(decision.kind, 'abort')
  if (decision.kind === 'abort') assert.equal(decision.cause, 'attempts-exhausted')
})

// ---- 跨轮次状态 ----------------------------------------------------------------

await test('TurnState 按回合发放重试额度', () => {
  const turns = new TurnState()
  const session = {}
  const first = turns.beginTurn(session, 1)
  turns.countRewrite(session)
  turns.countRewrite(session)
  assert.equal(first.rewrites, 2)
  const second = turns.beginTurn(session, 2)
  assert.equal(second.rewrites, 0, '新回合应当重置重试次数')
  turns.markAborted(session, '测试')
  assert.equal(turns.beginTurn(session, 2).aborted, true)
})

await test('EvidenceRegistry 去重并可按会话取回', () => {
  const registry = new EvidenceRegistry()
  const session = {}
  registry.record(session, PLUGIN_DOC)
  registry.record(session, PLUGIN_DOC)
  assert.equal(registry.get(session).length, 1)
  registry.clear(session)
  assert.equal(registry.get(session).length, 0)
})

await test('evidenceFromTool 能把工具输出压成来源', () => {
  const doc = evidenceFromTool('web_fetch', { url: 'https://example.com/plugin' }, [
    { type: 'text', text: 'DSH 的插件通过 cordis.yml 注册。' },
  ])
  assert.ok(doc !== undefined)
  assert.equal(doc?.status, 'available')
  assert.equal(doc?.origin, 'retrieval')
})

// ---- 输入框入口（/citeloop、/citeloop-report）-----------------------------------

/** 参考条目不带 URL：走“元数据来源”分支，自测因此完全不联网。 */
const OFFLINE_DRAFT = [
  'DSH 的插件通过 cordis.yml 注册 [1]。',
  '',
  '## 参考资料',
  '[1] DSH 插件文档（cordis.yml 注册）',
  '> DSH 的插件通过 cordis.yml 注册。',
].join('\n')

/**
 * 假附件后端：按 `attachmentId` 返回预置的字节。
 *
 * 只实现 `readFileStream()` —— 这正是插件读取附件时唯一用到的协议方法；
 * 其余 `AttachmentStore` 成员在测试里不会走到，所以用 `as never` 传给命令。
 *
 * @param files - `attachmentId` → 文件内容（字符串按 UTF-8 编码，`Uint8Array` 原样返回）。
 * @returns 一个形状兼容 `AttachmentStore.readFileStream` 的对象。
 */
function makeStore(files: Record<string, string | Uint8Array>): unknown {
  return {
    readFileStream: async function* (ref: { attachmentId: string }): AsyncIterable<Uint8Array> {
      const value = files[ref.attachmentId]
      if (value === undefined) throw new Error(`no such attachment: ${ref.attachmentId}`)
      yield typeof value === 'string' ? new TextEncoder().encode(value) : value
    },
  }
}

/** 默认假后端：一个能离线通过校验的 Markdown 草稿。 */
const fakeStore = makeStore({ draft: OFFLINE_DRAFT })

/**
 * 造一个文件内容块，模拟用户把文件挂到命令上。
 *
 * @param attachmentId - 内容地址（这里用固定字符串，便于假后端查找）。
 * @param name - 用户在输入框里看到的文件名。
 * @param text - 文件正文，仅用于计算 `bytes`。
 * @returns 形状兼容 `FileBlock` 的对象。
 */
function fileBlock(attachmentId: string, name: string, text: string): unknown {
  return { type: 'file', attachment: { attachmentId, name, bytes: new TextEncoder().encode(text).byteLength } }
}

/**
 * 造一个**二进制**文件内容块（字节与文件名由调用方给定）。
 *
 * 与 `fileBlock()` 的区别：这个函数不假设内容是 UTF-8 文本，
 * 用来模拟用户挂上来的 PDF / Word / 图片。
 *
 * @param attachmentId - 内容地址（假后端用它取字节）。
 * @param name - 用户在输入框里看到的文件名。
 * @param bytes - 文件字节。
 * @returns 形状兼容 `FileBlock` 的对象。
 * @example
 * bytesBlock('paper', 'paper.pdf', makePdf('P99 latency is 1200 ms.'))
 */
function bytesBlock(attachmentId: string, name: string, bytes: Uint8Array): unknown {
  return { type: 'file', attachment: { attachmentId, name, bytes: bytes.byteLength } }
}

/**
 * 造一个最小的 .docx（Word）文件。
 *
 * 真正的 docx 是一堆 XML 打成的 zip；这里只放抽取层真正需要的
 * `word/document.xml`，用来证明“解包 + 取文字”这条路径是通的，
 * 而不是去验证 Word 的全部结构。
 *
 * @param paragraphs - 段落文本，每个元素一段。
 * @returns docx 字节。
 * @example
 * makeDocx(['准确率提升 12%[1]。', '[1] Smith 2020'])
 */
function makeDocx(paragraphs: readonly string[]): Uint8Array {
  const escape = (value: string): string =>
    value.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;')
  const body = paragraphs
    .map((line) => `<w:p><w:r><w:t xml:space="preserve">${escape(line)}</w:t></w:r></w:p>`)
    .join('')
  const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + `<w:body>${body}</w:body></w:document>`
  return zipSync({ 'word/document.xml': strToU8(xml) })
}

/**
 * 造一个带文字层的最小 PDF。
 *
 * 抽取层读的是 PDF 的文字层（内容流里的 `Tj`），所以要真的写出
 * 对象表、内容流与 xref 偏移，否则 pdfjs 会直接判文件损坏。
 * 偏移按 ASCII 字节数计算——这里的内容全部是 ASCII，字符串长度即字节数。
 *
 * @param line - 页面上的那行文字（不要含括号与反斜杠）。
 * @returns PDF 字节。
 * @example
 * makePdf('P99 latency is 1200 ms.')
 */
function makePdf(line: string): Uint8Array {
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  const stream = `BT /F1 12 Tf 72 720 Td (${line}) Tj ET`
  let text = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((body, index) => {
    offsets.push(text.length)
    text += `${index + 1} 0 obj\n${body}\nendobj\n`
  })
  offsets.push(text.length)
  text += `5 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`
  const xrefStart = text.length
  let xref = 'xref\n0 6\n0000000000 65535 f \n'
  for (const offset of offsets) xref += `${String(offset).padStart(10, '0')} 00000 n \n`
  text += `${xref}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`
  return new TextEncoder().encode(text)
}

/**
 * 造一个最小的假命令注册表，并注册 CiteLoop 的四条命令。
 *
 * 只关心 definition 的形状与 handler 的行为，所以不需要真的 CommandRuntime。
 * 会话级来源范围由真实的 `TurnState` 承载，这样 `/citeloop-source` 的写入
 * 与 `/citeloop` 的读取走的是同一条链路。
 *
 * @param configOverride - 可选的配置覆盖；`/citeloop-login` 的用例需要把
 *   `credentialsFile` 指到临时目录，避免写进真实的 `~/.citeloop`。
 * @param store - 可选的假附件后端；默认提供一份能离线通过校验的草稿。
 */
async function registerCommands(configOverride: typeof config = config, store: unknown = fakeStore): Promise<{
  registered: { name: string; description: string; input: { hint: string; attachments?: boolean }; handler: (i: unknown) => Promise<unknown> }[]
  invoke: (rawInput: string, messages?: unknown[], attachments?: readonly unknown[]) => unknown
  turns: TurnState
  config: typeof config
  deliveries: string[]
}> {
  const { registerCiteLoopCommand } = await import('../src/command.ts')
  const registered: { name: string; description: string; input: { hint: string; attachments?: boolean }; handler: (i: unknown) => Promise<unknown> }[] = []
  const runtime = { register: (definition: (typeof registered)[number]) => { registered.push(definition); return () => {} } }
  const turns = new TurnState()
  registerCiteLoopCommand(runtime as never, configOverride, turns, store as never)
  // 命令会把多行结果交给模型呈现（`agent.followup`），这里用数组收集投递内容，
  // 断言的也就是“用户最终会在对话里看到什么”。
  const deliveries: string[] = []
  // 同一个 `session` 对象要贯穿所有调用：`/citeloop-source` 的效果按会话键存放，
  // 每次调用都换一个新对象的话，写入与读取就对不上了。
  let history: unknown[] = []
  const session = { deriveMessages: (): unknown[] => history }
  const invoke = (rawInput: string, messages: unknown[] = [], attachments: readonly unknown[] = []): unknown => {
    history = messages
    return {
      commandId: 'test',
      agent: {
        session,
        followup: (message: { content: readonly { type: string; text?: string }[] }): void => {
          deliveries.push(message.content.map((block) => block.text ?? '').join(''))
        },
      },
      rawInput,
      attachments,
      signal: new AbortController().signal,
    }
  }
  return { registered, invoke, turns, config: configOverride, deliveries }
}

await test('/citeloop、/citeloop-report、/citeloop-source 与 /citeloop-login 均已注册', async () => {
  const { COMMAND_NAME, LOGIN_COMMAND_NAME, REPORT_COMMAND_NAME, SOURCE_COMMAND_NAME } = await import('../src/command.ts')
  const { registered } = await registerCommands()
  assert.equal(registered.length, 4)
  assert.deepEqual(
    registered.map((definition) => definition.name),
    [COMMAND_NAME, REPORT_COMMAND_NAME, SOURCE_COMMAND_NAME, LOGIN_COMMAND_NAME],
  )
  assert.ok(registered[0]!.input.hint.includes('last'), '校验命令的提示语里要告诉用户可以校验上一条回答')
  assert.ok(registered[0]!.input.hint.includes('version'), '校验命令的提示语里要给出查版本的关键词')
  assert.ok(registered[0]!.input.attachments === true, '校验命令必须声明可挂附件，否则输入框不会把文件交给它')
  assert.ok(registered[1]!.input.hint.includes('last'), '报告命令同样支持校验上一条回答')
  assert.ok(registered[1]!.input.attachments === true, '报告命令同样要声明可挂附件')
  assert.ok(registered[2]!.input.hint.includes('clear'), '来源命令的提示语里要说明可以清除')
  assert.ok(registered[3]!.input.hint.includes('cookie'), '凭据命令的提示语里要说明能保存 cookie')
  for (const definition of registered) {
    assert.ok(definition.description.length > 0)
  }
})

await test('/citeloop 能校验给定文本，空历史以可读错误结束', async () => {
  const { registered, invoke, deliveries } = await registerCommands()
  const check = registered[0]!

  const given = await check.handler(invoke('这段文本没有任何引用。')) as { kind: string; text: string }
  assert.equal(given.kind, 'success')
  assert.ok(given.text.includes('已交给对话呈现'), '命令回执要说明结果去了对话')
  assert.ok(deliveries.at(-1)!.includes('引用校验'), '投递内容里应当有结论行')

  // 历史为空时校验上一条回答 → 应当以可读的错误结束，而不是抛异常。
  const empty = await check.handler(invoke('')) as { kind: string; text: string }
  assert.equal(empty.kind, 'error')
  assert.ok(empty.text.includes('/citeloop'))
})

await test('/citeloop version 只回报核心信息，且不投递、不触发校验', async () => {
  const { AUTHOR, VERSION } = await import('../src/version.ts')
  const { registered, invoke, deliveries } = await registerCommands()
  const check = registered[0]!

  for (const keyword of ['version', 'Version', '--version', '-v', '版本']) {
    const before = deliveries.length
    const result = await check.handler(invoke(keyword)) as { kind: string; text: string }
    assert.equal(result.kind, 'success')
    assert.ok(result.text.startsWith(`CiteLoop v${VERSION} · 作者 ${AUTHOR}`), `${keyword} 应当回报版本与作者`)
    assert.ok(result.text.includes('运行模式'))
    assert.ok(result.text.includes('来源范围'))
    // 只留三行核心信息：阈值、重写上限、命令清单都不再出现。
    assert.ok(!result.text.includes('覆盖率阈值'), '不再输出阈值')
    assert.ok(!result.text.includes('命令：'), '不再输出命令清单')
    // 查版本不走投递，因此对话里不会冒出任何“呈现要求”之类的说明。
    assert.equal(deliveries.length, before, '查版本不应投递')
    assert.ok(!result.text.includes('呈现要求'))
    // 查版本不应该顺带走一轮校验（否则会抓网络、也会误报“无引用”）。
    assert.ok(!result.text.includes('引用校验通过'))
    assert.ok(!result.text.includes('引用校验未通过'))
  }

  // 正文里只是出现 version 一词时，仍然当作文本去校验，不能误判成命令。
  await check.handler(invoke('这段文本提到了 version 这个词。'))
  assert.ok(!deliveries.at(-1)!.includes(`CiteLoop v${VERSION}`), '只有完全匹配关键词时才回报版本')
})

await test('/citeloop 能校验挂上来的文本文件', async () => {
  const { registered, invoke, deliveries } = await registerCommands()
  const check = registered[0]!

  // 不做任何输入，只挂一个文件：应当直接校验文件内容，而不是提示“没有待校验文本”。
  const result = await check.handler(invoke('', [], [fileBlock('draft', 'draft.md', OFFLINE_DRAFT)])) as { kind: string; text: string }
  assert.equal(result.kind, 'success')
  const shown = deliveries.at(-1)!
  assert.ok(shown.includes('校验对象：附件 1 个'), '要先交代这次校验的是哪份材料')
  assert.ok(shown.includes('draft.md'), '结论里要带文件名，用户才能对上号')
  assert.ok(shown.includes('引用校验通过') || shown.includes('引用校验未通过'), '要给出明确的校验结论')
})

await test('sniffFormat 按魔数识别文本、PDF、Office 与图片', () => {
  assert.equal(sniffFormat(new TextEncoder().encode('# 标题\n正文'), 'note.md'), 'text')
  assert.equal(sniffFormat(makePdf('hello'), 'paper.pdf'), 'pdf')
  assert.equal(sniffFormat(makeDocx(['hi']), 'paper.docx'), 'ooxml')
  // PNG 魔数：即使扩展名写成 .txt 也应当按图片处理，不能拿二进制去解码。
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])
  assert.equal(sniffFormat(png, 'picture.txt'), 'image')
})

await test('extractDocument 能从 docx 里抽出正文', async () => {
  const bytes = makeDocx(['准确率提升 12%[1]。', '[1] Smith 2020'])
  const result = await extractDocument(bytes, 'paper.docx', new AbortController().signal)
  assert.equal(result.format, 'ooxml')
  assert.ok(result.text.includes('准确率提升 12%'), '段落文字要原样保留')
  assert.ok(result.text.includes('Smith 2020'), '参考文献段落也要抽到')
  assert.ok(result.via.includes('Word'), `要说明用了哪条抽取路径，实际：${result.via}`)
})

await test('extractDocument 能从 PDF 文字层抽出正文', async () => {
  const bytes = makePdf('P99 latency is 1200 ms.')
  const result = await extractDocument(bytes, 'paper.pdf', new AbortController().signal)
  assert.equal(result.format, 'pdf')
  assert.ok(result.text.includes('1200'), '文字层里的数字必须能读到，否则数字锚定全失效')
  assert.ok(result.via.includes('文字层'), `要说明读的是文字层，实际：${result.via}`)
})

await test('/citeloop 能校验挂上来的 Word 文件', async () => {
  const bytes = makeDocx(OFFLINE_DRAFT.split(/\n{2,}/u))
  const store = makeStore({ paper: bytes })
  const { registered, invoke, deliveries } = await registerCommands(config, store)
  const check = registered[0]!

  const result = await check.handler(invoke('', [], [bytesBlock('paper', 'paper.docx', bytes)])) as { kind: string; text: string }
  assert.equal(result.kind, 'success')
  const shown = deliveries.at(-1)!
  assert.ok(shown.includes('paper.docx'), '结论里要带文件名')
  assert.ok(shown.includes('Word 正文'), '要交代这份文件是怎么读出来的，而不是假装它是纯文本')
  assert.ok(shown.includes('引用校验通过') || shown.includes('引用校验未通过'))
})

await test('没有文字层的 PDF 会被跳过，并提示需要 OCR', async () => {
  // 内容流里没有任何 Tj 文字：典型的扫描件，抽出来必然是空的。
  const bytes = makePdf('')
  const store = makeStore({ scan: bytes })
  const { registered, invoke } = await registerCommands(config, store)
  const check = registered[0]!

  const result = await check.handler(invoke('', [], [bytesBlock('scan', 'scan.pdf', bytes)])) as { kind: string; text: string }
  assert.ok(result.text.includes('未参与校验'), '读不出文字时必须显式说明，不能悄悄当成通过')
  assert.ok(result.text.includes('scan.pdf'))
  assert.ok(result.text.includes('OCR'), '要告诉用户这种文件需要 OCR，而不是换个名字再试')
})

await test('/citeloop-report 为多个附件逐份出报告', async () => {
  const store = makeStore({ a: OFFLINE_DRAFT, b: OFFLINE_DRAFT })
  const { registered, invoke, deliveries } = await registerCommands(config, store)
  const reportCommand = registered[1]!

  const result = await reportCommand.handler(invoke('', [], [
    fileBlock('a', 'a.md', OFFLINE_DRAFT),
    fileBlock('b', 'b.md', OFFLINE_DRAFT),
  ])) as { kind: string; text: string }
  assert.equal(result.kind, 'success')

  const shown = deliveries.at(-1)!
  assert.ok(shown.includes('# CiteLoop 附件校验总览'), '多文件时先用总览表交代每份的结论')
  assert.ok(shown.includes('a.md') && shown.includes('b.md'), '总览表里要有每个文件名')
  assert.equal(
    (shown.match(/# CiteLoop 引用校验报告/g) ?? []).length,
    2,
    '每份文件各出一份完整报告，编号与来源互不串台',
  )
})

await test('/citeloop-report 输出 Markdown 报告', async () => {
  const { registered, invoke, deliveries } = await registerCommands()
  const reportCommand = registered[1]!

  const result = await reportCommand.handler(invoke(OFFLINE_DRAFT)) as { kind: string; text: string }
  assert.equal(result.kind, 'success')
  const markdown = deliveries.at(-1)!
  assert.ok(markdown.includes('# CiteLoop 引用校验报告'), '投递内容里应当有报告抬头')
  for (const section of ['## 一、报告概要', '## 二、基本信息', '## 三、统计指标', '## 四、逐条陈述校验结果', '## 六、来源清单', '## 七、判定规则与术语']) {
    assert.ok(markdown.includes(section), `报告缺少小节 ${section}`)
  }
  assert.ok(markdown.includes('u1'), '单元明细里应当出现单元编号')
  assert.ok(!markdown.includes('## 附：被校验的草稿'), '默认不附草稿原文')
  // 报告是正式文档：不允许出现任何表情符号（含 ✅ ❌ 🔌 ⚠️ 这类徽标）。
  assert.ok(!/\p{Extended_Pictographic}/u.test(markdown), '报告里不应出现表情符号')

  // 没有历史、也没有给文本 → 可读错误，且提示里点名的是报告命令。
  const empty = await reportCommand.handler(invoke('')) as { kind: string; text: string }
  assert.equal(empty.kind, 'error')
  assert.ok(empty.text.includes('/citeloop-report'))
})

await test('renderMarkdownReport 可附上草稿，且时间可注入', async () => {
  const { renderMarkdownReport } = await import('../src/report.ts')
  const { report } = await verifyText(GOOD_DRAFT, config, fetchOk)

  const withDraft = renderMarkdownReport(report, {
    mode: 'mark',
    coverageThreshold: 0.35,
    includeDraft: true,
    now: new Date(2026, 10, 26, 16, 30, 0),
  })
  assert.ok(withDraft.includes('## 附：被校验的草稿'))
  assert.ok(withDraft.includes(GOOD_DRAFT.split('\n')[0]!), '附录里应当有草稿正文')
  assert.ok(withDraft.includes('2026-11-26 16:30:00'), '生成时间应当来自入参')
  assert.ok(!/\p{Extended_Pictographic}/u.test(withDraft), '附草稿的报告里也不应有表情符号')

  const withoutDraft = renderMarkdownReport(report, { now: new Date(2026, 10, 26, 16, 30, 0) })
  assert.ok(!withoutDraft.includes('## 附：被校验的草稿'))
  // 阈值透传：报告里出现的判定阈值应当来自入参，而不是写死的默认值。
  const custom = renderMarkdownReport(report, { coverageThreshold: 0.5, now: new Date(2026, 10, 26, 16, 30, 0) })
  assert.ok(custom.includes('0.50'), '自定义阈值应当写进报告')
})

// ---- 来源范围（@站点 / /citeloop-source）与登录凭据 ------------------------------

await test('parseSourceDirectives 只认域名，不误判文件路径', () => {
  const text = [
    '只允许 @nature.com 与 @"arxiv.org" 的内容。',
    '也支持 @https://www.sciencedirect.com/article/123 这种写法。',
    '顺带一提 @src/index.ts 不是域名。',
    '重复的 @NATURE.com 应当被归一化并去重。',
  ].join('\n')
  const hosts = parseSourceDirectives(text)
  assert.deepEqual(hosts, ['nature.com', 'arxiv.org', 'sciencedirect.com'])
})

await test('isHostAllowed 允许子域，但拦住同名后缀', () => {
  const policy = { domains: ['nature.com'] }
  assert.equal(isHostAllowed('nature.com', policy), true)
  assert.equal(isHostAllowed('www.nature.com', policy), true)
  assert.equal(isHostAllowed('notnature.com', policy), false)
  assert.equal(isHostAllowed('nature.com.evil.io', policy), false)
  // 空范围 = 不限制。
  assert.equal(isHostAllowed('example.com', { domains: [] }), true)
})

await test('normalizeHost 处理协议、端口与路径', () => {
  assert.equal(normalizeHost('https://www.Nature.com:443/article/1'), 'nature.com')
  assert.equal(normalizeHost('arxiv.org'), 'arxiv.org')
  assert.equal(normalizeHost('src/index.ts'), undefined)
})

await test('范围外的地址不抓取，直接判 blocked', async () => {
  const { fetchSource } = await import('../src/sources.ts')
  // 不给网络机会：一旦真的去抓，这个用例会因为超时而失败。
  const doc = await fetchSource('https://example.com/a', config, 'inline-url', { domains: ['nature.com'] })
  assert.equal(doc.status, 'blocked')
  assert.ok(doc.error?.includes('nature.com'), '错误信息里要说明允许的范围')
})

await test('只有题录、没有正文的参考条目不算有支撑', async () => {
  const metadataDraft = [
    '该服务 P99 延迟为 1200 ms [1]。',
    '',
    '## 参考资料',
    '[1] 中华人民共和国药典委员会. 中华人民共和国药典：四部[S]. 北京: 中国医药科技出版社',
  ].join('\n')
  const { report } = await verifyText(metadataDraft, config)
  const kinds = report.units.flatMap((verdict) => verdict.failures.map((failure) => failure.kind))
  assert.ok(kinds.includes('source-metadata-only'), `应当判「只有题录」，实际为 ${kinds.join(',')}`)
  assert.equal(report.allSupported, false)
  const markdown = renderMarkdownReport(report)
  assert.ok(markdown.includes('仅有题录，没有正文'), '报告要说清只有题录，不能把标题当原文')
  assert.ok(markdown.includes('本轮没有拿到可用的正文'), '不能把题录列成“可用的材料”')
})

await test('限定来源时，没有 URL 的参考条目也判 source-blocked', async () => {
  const { report } = await verifyText(OFFLINE_DRAFT, config, undefined, undefined, { domains: ['nature.com'] })
  const { report: free } = await verifyText(OFFLINE_DRAFT, config)
  // 对照：不限定来源时这份草稿是通过的。
  assert.equal(free.allSupported, true)
  assert.equal(report.allSupported, false)
  const kinds = report.units.flatMap((verdict) => verdict.failures.map((failure) => failure.kind))
  assert.ok(kinds.includes('source-blocked'), `应当出现 source-blocked，实际为 ${kinds.join(',')}`)
})

await test('/citeloop-source 设定、查看与清除会话级来源范围', async () => {
  const { registered, invoke, turns, deliveries } = await registerCommands()
  const sourceCommand = registered[2]!
  const checkCommand = registered[0]!

  const set = await sourceCommand.handler(invoke('nature.com, arxiv.org')) as { kind: string; text: string }
  assert.equal(set.kind, 'success')
  assert.ok(deliveries.at(-1)!.includes('nature.com'), '投递内容要回显生效的范围')
  assert.deepEqual(turns.policyOf((invoke('') as { agent: { session: object } }).agent.session), ['nature.com', 'arxiv.org'])

  await sourceCommand.handler(invoke('show'))
  assert.ok(deliveries.at(-1)!.includes('nature.com'))

  const invalid = await sourceCommand.handler(invoke('src/index.ts')) as { kind: string; text: string }
  assert.equal(invalid.kind, 'error')
  assert.ok(invalid.text.includes('src/index.ts'), '要指出哪一项不合法')

  // 设定之后，校验命令按该范围跑：没有 URL 的参考条目会被判 source-blocked。
  const checked = await checkCommand.handler(invoke(OFFLINE_DRAFT)) as { kind: string; text: string }
  assert.equal(checked.kind, 'success')
  assert.ok(deliveries.at(-1)!.includes('不在允许范围内'), '结果里应当提到来源范围')

  const cleared = await sourceCommand.handler(invoke('clear')) as { kind: string; text: string }
  assert.equal(cleared.kind, 'success')
  assert.deepEqual(turns.policyOf((invoke('') as { agent: { session: object } }).agent.session), [])
})

await test('报告的「基本信息」里写出来源范围', async () => {
  const { renderMarkdownReport } = await import('../src/report.ts')
  const { report } = await verifyText(OFFLINE_DRAFT, config, undefined, undefined, { domains: ['nature.com'] })
  const text = renderMarkdownReport(report, { now: new Date(2026, 11, 2, 19, 30, 0) })
  assert.ok(text.includes('| 来源范围 |'), '基本信息表里要有来源范围一行')
  assert.ok(text.includes('nature.com'), '来源范围要写出具体域名')
  assert.ok(text.includes('需要登录或权限') || text.includes('不在允许范围内'),
    '判定规则里要解释新的失败类型')
})

await test('凭据只从环境变量与凭据文件读取，且不会把机密写进描述', async () => {
  const { credentialFor, describeCredential, resetCredentialCache } = await import('../src/auth.ts')
  const previousCookie = process.env.CITELOOP_COOKIE_NATURE_COM
  const previousAuth = process.env.CITELOOP_AUTH_NATURE_COM
  try {
    process.env.CITELOOP_COOKIE_NATURE_COM = 'session=secret-value'
    resetCredentialCache()
    const cookie = credentialFor('www.nature.com')
    assert.equal(cookie?.headers.cookie, 'session=secret-value')
    const described = describeCredential('www.nature.com', cookie)
    assert.ok(described !== undefined)
    assert.ok(!described.includes('secret-value'), '描述里不能出现凭据内容')

    process.env.CITELOOP_AUTH_NATURE_COM = 'Bearer token-value'
    resetCredentialCache()
    const auth = credentialFor('nature.com')
    assert.equal(auth?.headers.authorization, 'Bearer token-value')
    assert.ok(!(describeCredential('nature.com', auth) ?? '').includes('token-value'))
  } finally {
    // 环境变量是全局状态，用例结束必须还原，否则会影响别的用例与真实运行。
    if (previousCookie === undefined) delete process.env.CITELOOP_COOKIE_NATURE_COM
    else process.env.CITELOOP_COOKIE_NATURE_COM = previousCookie
    if (previousAuth === undefined) delete process.env.CITELOOP_AUTH_NATURE_COM
    else process.env.CITELOOP_AUTH_NATURE_COM = previousAuth
    resetCredentialCache()
  }
})

// ---- 登录凭据采集表与持久化 ----------------------------------------------------

await test('parseLoginForm 解析出登录页要的字段，并跳过提交控件', async () => {
  const { parseLoginForm } = await import('../src/loginform.ts')
  const html = [
    '<form method="post" action="/login">',
    '<label for="username">邮箱</label><input name="username" type="text">',
    '<input name="password" type="password" placeholder="密码">',
    '<input type="hidden" name="csrf" value="t">',
    '<input type="submit" value="go">',
    '</form>',
  ].join('\n')
  const form = parseLoginForm(html, 'https://www.nature.com/articles/x')
  assert.equal(form.method, 'post')
  assert.equal(form.action, 'https://www.nature.com/login')
  assert.deepEqual(form.fields.map((field) => field.name), ['username', 'password', 'csrf'])
  assert.equal(form.fields.find((field) => field.name === 'csrf')?.hidden, true)
  assert.equal(form.fields.find((field) => field.name === 'username')?.label, '邮箱')
})

await test('maskSecret 与 validateEntry 只放行像样的凭据', async () => {
  const { maskSecret, validateEntry } = await import('../src/store.ts')
  const masked = maskSecret('session=abcdefghijk')
  assert.ok(!masked.includes('abcdefghijk'), '掩码里不能出现完整凭据')
  assert.ok(maskSecret('short').includes('长度'), '短值只报长度')
  assert.equal(validateEntry({ cookie: '   ' }).ok, false, '空白值应当被拒绝')
  assert.equal(validateEntry({ headers: { 'bad name': 'x' } }).ok, false, '非法头名应当被拒绝')
  assert.equal(validateEntry({ cookie: 'a=1' }).ok, true)
})

await test('凭据可写入临时文件、被读取并删除', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'citeloop-'))
  const file = join(dir, 'credentials.json')
  const scoped = resolveConfig({ ...DEFAULT_CONFIG, credentialsFile: file })
  const store = await import('../src/store.ts')
  const { credentialFor, resetCredentialCache } = await import('../src/auth.ts')
  try {
    assert.equal(store.saveCredential('nature.com', { cookie: 'session=abc' }, scoped).ok, true)
    const listed = store.listCredentials(scoped)
    assert.equal(listed.length, 1)
    assert.equal(listed[0]?.host, 'nature.com')
    assert.ok(!(listed[0]?.masked ?? '').includes('abc'), '列表里只显示掩码')
    resetCredentialCache()
    // 子域名要能命中父域保存的凭据。
    assert.equal(credentialFor('www.nature.com', file)?.headers.cookie, 'session=abc')
    assert.equal(store.removeCredential('nature.com', scoped), true)
    assert.equal(store.listCredentials(scoped).length, 0)
  } finally {
    store.resetTableCache()
    resetCredentialCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('probeLogin 从 401 与登录页识别认证方式与字段', async () => {
  const { probeLogin, renderCredentialForm } = await import('../src/loginform.ts')
  type ProbeFetch = import('../src/loginform.ts').ProbeFetch

  const unauthorized: ProbeFetch = async () => ({
    status: 401,
    ok: false,
    url: 'https://www.nature.com/articles/x',
    redirected: false,
    headers: { get: (name: string) => (name.toLowerCase() === 'www-authenticate' ? 'Bearer realm="api"' : null) },
    text: async () => '',
  })
  const bearer = await probeLogin('https://www.nature.com/articles/x', config, { domains: [] }, unauthorized)
  assert.equal(bearer.scheme, 'bearer', 'www-authenticate 声明 Bearer 时应当识别为令牌')

  const redirected: ProbeFetch = async () => ({
    status: 200,
    ok: true,
    url: 'https://www.nature.com/login',
    redirected: true,
    headers: { get: () => null },
    text: async () => '<form method="post" action="/login"><input name="username"><input type="password" name="password"></form>',
  })
  const cookie = await probeLogin('https://www.nature.com/articles/x', config, { domains: [] }, redirected)
  assert.equal(cookie.scheme, 'cookie')
  assert.equal(cookie.loginUrl, 'https://www.nature.com/login')
  assert.deepEqual(cookie.fields.map((field) => field.name), ['username', 'password'])

  const rendered = renderCredentialForm(cookie, config)
  assert.ok(rendered.includes('### 需要登录：nature.com'))
  assert.ok(rendered.includes('/citeloop-login'), '采集表要给出保存命令')
  assert.ok(rendered.includes('CITELOOP_COOKIE_NATURE_COM'), '采集表要给出环境变量名')
})

await test('credentialSection 只对需要登录的来源生成采集表', async () => {
  const { credentialSection } = await import('../src/loginform.ts')
  const forbidden = source('https://example.com/private', '正文内容')
  const table = new Map([[forbidden.url ?? '', { ...forbidden, status: 'forbidden' as const }]])
  const { report } = await verifyText(FORBIDDEN_DRAFT, config, fakeFetch(table))
  const fakeProbe = async (url: string) => ({
    host: 'example.com',
    url,
    scheme: 'cookie' as const,
    fields: [],
    notes: [],
    probedAt: 0,
  })
  const text = await credentialSection(report, config, fakeProbe)
  assert.ok(text.includes('### 需要登录：example.com'), '需要登录时应当产出采集表')

  const { report: passing } = await verifyText(GOOD_DRAFT, config, fetchOk)
  assert.equal(await credentialSection(passing, config, fakeProbe), '', '全部通过时不应多出表格')
})

await test('/citeloop-login 保存、列出与删除凭据', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'citeloop-'))
  const file = join(dir, 'credentials.json')
  const scoped = resolveConfig({ ...DEFAULT_CONFIG, credentialsFile: file })
  const store = await import('../src/store.ts')
  try {
    const { registered, invoke, deliveries } = await registerCommands(scoped)
    const login = registered[3]!

    const saved = await login.handler(invoke('nature.com cookie=session=abc; theme=dark')) as { kind: string; text: string }
    assert.equal(saved.kind, 'success')
    assert.ok(!saved.text.includes('session=abc'), '回执里只能是掩码')
    assert.ok(deliveries.at(-1)!.includes('nature.com'), '投递内容里要有保存结果')
    assert.ok(!deliveries.at(-1)!.includes('session=abc'), '投递内容里也只能是掩码')
    assert.equal(store.listCredentials(scoped).length, 1)

    await login.handler(invoke(''))
    assert.ok(deliveries.at(-1)!.includes('nature.com'), '不带参数时列出已保存站点')

    const cleared = await login.handler(invoke('nature.com clear')) as { kind: string; text: string }
    assert.equal(cleared.kind, 'success')
    assert.equal(store.listCredentials(scoped).length, 0)

    const invalid = await login.handler(invoke('nonsense')) as { kind: string; text: string }
    assert.equal(invalid.kind, 'error', '域名不合法时用 error 返回')
  } finally {
    store.resetTableCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('报告有采集表时插入「六」并把来源清单与规则顺延', async () => {
  const { renderMarkdownReport } = await import('../src/report.ts')
  const { report } = await verifyText(GOOD_DRAFT, config, fetchOk)
  const withForms = renderMarkdownReport(report, { credentialForms: '### 需要登录：nature.com' })
  assert.ok(withForms.includes('## 六、登录凭据采集表'))
  assert.ok(withForms.includes('## 七、来源清单'))
  assert.ok(withForms.includes('## 八、判定规则与术语'))

  const withoutForms = renderMarkdownReport(report)
  assert.ok(withoutForms.includes('## 六、来源清单'))
  assert.ok(withoutForms.includes('## 七、判定规则与术语'))
  // 「判定规则」里会提到采集表这件事，但没有章节标题本身。
  assert.ok(!withoutForms.includes('## 六、登录凭据采集表'))
})

// ---- 命令结果的对话投递 --------------------------------------------------------

await test('命令结果投递给模型，关掉投递时退回一行回执', async () => {
  const { deliveryPrompt } = await import('../src/delivery.ts')
  const prompt = deliveryPrompt({ heading: '标题', body: '正文' })
  assert.ok(prompt.includes('标题') && prompt.includes('正文'))
  assert.ok(prompt.includes('原样输出'), '提示词要要求原样输出')
  // 投递提示词里不能再出现「呈现要求」清单：它会被模型照抄进回复正文。
  assert.ok(!prompt.includes('呈现要求'), '提示词里不应有呈现要求清单')

  const { registered, invoke, deliveries } = await registerCommands()
  const shown = await registered[2]!.handler(invoke('show')) as { kind: string; text: string }
  assert.equal(shown.kind, 'success')
  assert.equal(deliveries.length, 1, '多行结果应当投递一次')
  assert.ok(deliveries[0]!.includes('当前来源范围'), '投递内容里要有结果标题')
  assert.ok(!deliveries[0]!.includes('呈现要求'), '投递内容里不应带呈现要求清单')
  assert.ok(shown.text.includes('已交给对话呈现'), '命令回执要说明结果在哪')

  // 关掉 deliverToChat：不投递，整段结果作为命令返回值（用户展开回执仍能看到）。
  const offline = resolveConfig({ ...DEFAULT_CONFIG, deliverToChat: false })
  const { registered: plain, invoke: plainInvoke, deliveries: plainDeliveries } = await registerCommands(offline)
  const kept = await plain[2]!.handler(plainInvoke('show')) as { kind: string; text: string }
  assert.equal(kept.kind, 'success')
  assert.equal(plainDeliveries.length, 0, '关掉投递后不应再打扰模型')
  assert.ok(kept.text.includes('本会话来源范围'), '未投递时结果仍在返回值里')
})

await test('投递回合会被识别出来，钩子据此跳过校验', async () => {
  const { isDeliveryTurn } = await import('../src/messages.ts')
  const message = (role: string, kind: string) => ({
    role,
    source: { kind },
    content: [{ type: 'text', text: '内容' }],
  }) as never

  assert.equal(isDeliveryTurn([message('user', 'user'), message('assistant', 'model')]), false)
  assert.equal(isDeliveryTurn([message('user', 'user'), message('assistant', 'model'), message('user', 'citeloop')]), true)
  // 中间夹着 assistant 时，仍然以最新一条 user 消息为准。
  assert.equal(
    isDeliveryTurn([message('user', 'citeloop'), message('assistant', 'model'), message('user', 'user')]),
    false,
  )
})

// ---- 插件装配面 ----------------------------------------------------------------

await test('版本号符合严格 SemVer，且与 package.json 一致', async () => {
  const { AUTHOR, STRICT_SEMVER, VERSION } = await import('../src/version.ts')
  assert.match(VERSION, STRICT_SEMVER, `版本号 ${VERSION} 不是合法 SemVer`)
  assert.ok(!VERSION.startsWith('v'), '版本号不带 v 前缀')
  const manifest = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version: string; author: string }
  assert.equal(VERSION, manifest.version, 'src/version.ts 与 package.json 的版本必须同步')
  // 作者信息在两处都写死，改一处忘了另一处会让「作者是谁」出现两个答案。
  assert.equal(AUTHOR, manifest.author, 'src/version.ts 与 package.json 的作者必须同步')
})

await test('插件导出 name / inject / apply', async () => {
  const plugin = await import('../src/index.ts')
  assert.equal(plugin.name, 'citeloop')
  assert.ok(plugin.inject.includes('tools'))
  assert.equal(typeof plugin.apply, 'function')
  assert.equal(typeof plugin.Config, 'function')
  assert.equal(typeof plugin.VERSION, 'string')
  assert.equal(typeof plugin.AUTHOR, 'string')
})

// ---- 汇总 ----------------------------------------------------------------------

console.log(`\n${passed} 项通过，${failures.length} 项失败`)
for (const failure of failures) console.log(`- ${failure}`)
if (failures.length > 0) process.exitCode = 1
