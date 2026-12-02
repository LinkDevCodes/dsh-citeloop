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
import { DEFAULT_CONFIG, resolveConfig } from '../src/config.ts'
import { decide } from '../src/decide.ts'
import type { AttemptMemory } from '../src/decide.ts'
import { buildUnits, extract } from '../src/extract.ts'
import { verifyText } from '../src/pipeline.ts'
import type { FetchImpl } from '../src/pipeline.ts'
import { isHostAllowed, normalizeHost, parseSourceDirectives } from '../src/policy.ts'
import { EvidenceRegistry, evidenceFromTool } from '../src/sources.ts'
import { TurnState } from '../src/state.ts'
import { extractNumberTokens, splitSentences, tokenize } from '../src/text.ts'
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

await test('tokenize 为中文生成二元词元', () => {
  const tokens = tokenize('引用校验')
  assert.ok(tokens.includes('引用'))
  assert.ok(tokens.includes('校验'))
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

await test('数字与来源不符时判 numeric-missing', async () => {
  const { report } = await verifyText(WRONG_NUMBER_DRAFT, config, fetchOk)
  assert.equal(report.allSupported, false)
  const kinds = report.units.flatMap((unit) => unit.failures.map((failure) => failure.kind))
  assert.ok(kinds.includes('numeric-missing'), `实际失败：${JSON.stringify(kinds)}`)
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

await test('检索不足 → abort insufficient-retrieval（且不重试）', async () => {
  const { report } = await verifyText(GOOD_DRAFT, config, fetchDown)
  const rewriteConfig = resolveConfig({ ...config, mode: 'rewrite' })
  const decision = decide({ report, config: rewriteConfig, evidence: [] })
  assert.equal(decision.kind, 'abort')
  if (decision.kind === 'abort') assert.equal(decision.cause, 'insufficient-retrieval')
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
].join('\n')

/**
 * 造一个最小的假命令注册表，并注册 CiteLoop 的四条命令。
 *
 * 只关心 definition 的形状与 handler 的行为，所以不需要真的 CommandRuntime。
 * 会话级来源范围由真实的 `TurnState` 承载，这样 `/citeloop-source` 的写入
 * 与 `/citeloop` 的读取走的是同一条链路。
 *
 * @param configOverride - 可选的配置覆盖；`/citeloop-login` 的用例需要把
 *   `credentialsFile` 指到临时目录，避免写进真实的 `~/.citeloop`。
 */
async function registerCommands(configOverride: typeof config = config): Promise<{
  registered: { name: string; description: string; input: { hint: string }; handler: (i: unknown) => Promise<unknown> }[]
  invoke: (rawInput: string, messages?: unknown[]) => unknown
  turns: TurnState
  config: typeof config
}> {
  const { registerCiteLoopCommand } = await import('../src/command.ts')
  const registered: { name: string; description: string; input: { hint: string }; handler: (i: unknown) => Promise<unknown> }[] = []
  const runtime = { register: (definition: (typeof registered)[number]) => { registered.push(definition); return () => {} } }
  const turns = new TurnState()
  registerCiteLoopCommand(runtime as never, configOverride, turns)
  // 同一个 `session` 对象要贯穿所有调用：`/citeloop-source` 的效果按会话键存放，
  // 每次调用都换一个新对象的话，写入与读取就对不上了。
  let history: unknown[] = []
  const session = { deriveMessages: (): unknown[] => history }
  const invoke = (rawInput: string, messages: unknown[] = []): unknown => {
    history = messages
    return {
      commandId: 'test',
      agent: { session },
      rawInput,
      attachments: [],
      signal: new AbortController().signal,
    }
  }
  return { registered, invoke, turns, config: configOverride }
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
  assert.ok(registered[1]!.input.hint.includes('last'), '报告命令同样支持校验上一条回答')
  assert.ok(registered[2]!.input.hint.includes('clear'), '来源命令的提示语里要说明可以清除')
  assert.ok(registered[3]!.input.hint.includes('cookie'), '凭据命令的提示语里要说明能保存 cookie')
  for (const definition of registered) {
    assert.ok(definition.description.length > 0)
  }
})

await test('/citeloop 能校验给定文本，空历史以可读错误结束', async () => {
  const { registered, invoke } = await registerCommands()
  const check = registered[0]!

  const given = await check.handler(invoke('这段文本没有任何引用。')) as { kind: string; text: string }
  assert.equal(given.kind, 'success')
  assert.ok(given.text.includes('引用校验'), '结果里应当有结论行')

  // 历史为空时校验上一条回答 → 应当以可读的错误结束，而不是抛异常。
  const empty = await check.handler(invoke('')) as { kind: string; text: string }
  assert.equal(empty.kind, 'error')
  assert.ok(empty.text.includes('/citeloop'))
})

await test('/citeloop-report 输出 Markdown 报告', async () => {
  const { registered, invoke } = await registerCommands()
  const reportCommand = registered[1]!

  const result = await reportCommand.handler(invoke(OFFLINE_DRAFT)) as { kind: string; text: string }
  assert.equal(result.kind, 'success')
  assert.ok(result.text.startsWith('# CiteLoop 引用校验报告'), `报告抬头不对：${result.text.slice(0, 60)}`)
  for (const section of ['## 一、报告概要', '## 二、基本信息', '## 三、统计指标', '## 四、逐条陈述校验结果', '## 六、来源清单', '## 七、判定规则与术语']) {
    assert.ok(result.text.includes(section), `报告缺少小节 ${section}`)
  }
  assert.ok(result.text.includes('u1'), '单元明细里应当出现单元编号')
  assert.ok(!result.text.includes('## 附：被校验的草稿'), '默认不附草稿原文')
  // 报告是正式文档：不允许出现任何表情符号（含 ✅ ❌ 🔌 ⚠️ 这类徽标）。
  assert.ok(!/\p{Extended_Pictographic}/u.test(result.text), '报告里不应出现表情符号')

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
  const { registered, invoke, turns } = await registerCommands()
  const sourceCommand = registered[2]!
  const checkCommand = registered[0]!

  const set = await sourceCommand.handler(invoke('nature.com, arxiv.org')) as { kind: string; text: string }
  assert.equal(set.kind, 'success')
  assert.ok(set.text.includes('nature.com'), '结果要回显生效的范围')
  assert.deepEqual(turns.policyOf((invoke('') as { agent: { session: object } }).agent.session), ['nature.com', 'arxiv.org'])

  const show = await sourceCommand.handler(invoke('show')) as { kind: string; text: string }
  assert.ok(show.text.includes('nature.com'))

  const invalid = await sourceCommand.handler(invoke('src/index.ts')) as { kind: string; text: string }
  assert.equal(invalid.kind, 'error')
  assert.ok(invalid.text.includes('src/index.ts'), '要指出哪一项不合法')

  // 设定之后，校验命令按该范围跑：没有 URL 的参考条目会被判 source-blocked。
  const checked = await checkCommand.handler(invoke(OFFLINE_DRAFT)) as { kind: string; text: string }
  assert.equal(checked.kind, 'success')
  assert.ok(checked.text.includes('不在允许范围内'), '结果里应当提到来源范围')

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
    const { registered, invoke } = await registerCommands(scoped)
    const login = registered[3]!

    const saved = await login.handler(invoke('nature.com cookie=session=abc; theme=dark')) as { kind: string; text: string }
    assert.equal(saved.kind, 'success')
    assert.ok(!saved.text.includes('session=abc'), '回执里只能是掩码')
    assert.equal(store.listCredentials(scoped).length, 1)

    const listed = await login.handler(invoke('')) as { kind: string; text: string }
    assert.ok(listed.text.includes('nature.com'), '不带参数时列出已保存站点')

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

// ---- 插件装配面 ----------------------------------------------------------------

await test('版本号符合严格 SemVer，且与 package.json 一致', async () => {
  const { STRICT_SEMVER, VERSION } = await import('../src/version.ts')
  assert.match(VERSION, STRICT_SEMVER, `版本号 ${VERSION} 不是合法 SemVer`)
  assert.ok(!VERSION.startsWith('v'), '版本号不带 v 前缀')
  const manifest = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version: string }
  assert.equal(VERSION, manifest.version, 'src/version.ts 与 package.json 的版本必须同步')
})

await test('插件导出 name / inject / apply', async () => {
  const plugin = await import('../src/index.ts')
  assert.equal(plugin.name, 'citeloop')
  assert.ok(plugin.inject.includes('tools'))
  assert.equal(typeof plugin.apply, 'function')
  assert.equal(typeof plugin.Config, 'function')
  assert.equal(typeof plugin.VERSION, 'string')
})

// ---- 汇总 ----------------------------------------------------------------------

console.log(`\n${passed} 项通过，${failures.length} 项失败`)
for (const failure of failures) console.log(`- ${failure}`)
if (failures.length > 0) process.exitCode = 1
