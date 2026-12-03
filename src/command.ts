/**
 * 斜杠命令：`/citeloop`（简版结论）、`/citeloop-report`（Markdown 报告）、
 * `/citeloop-source`（限定来源站点）与 `/citeloop-login`（登录凭据）。
 *
 * 插件对外有六个入口，分工不同：
 * - `agent/turn-stopping` 钩子：回合结束时**自动**校验，会 steer 重写（index.ts）；
 * - `citeloop_check` 工具：**模型主动**预检自己的草稿（tools.ts）；
 * - `/citeloop` 命令：**用户主动**点名校验，结果直接回到输入框所在的对话里；
 *   额外接受 `version` 子参数，只回报版本号与当前配置，不跑校验；
 * - `/citeloop-report` 命令：同上，但输出一份可粘贴、可存档的 Markdown 报告（report.ts）；
 * - `/citeloop-source` 命令：设定“本会话只许引用哪些站点”（跨回合生效）；
 * - `/citeloop-login` 命令：查看/保存站点登录凭据，并在需要时给出**凭据采集表**（loginform.ts）。
 *
 * 为什么做成“斜杠命令”而不是“@ 引用”：DSH 的输入框只有两种触发器——
 * `/` 是命令源（候选来自服务端的 `ctx.commands`，插件可以注册），
 * `@` 是引用菜单（文件 / 目录 / 会话，由浏览器端的 `ui-reference` 插件注册）。
 * `@` 源的注册面是客户端（`ctx.inputTriggers.registerSource`），
 * 服务端 cordis 插件碰不到，所以服务端插件能被用户“叫出来”的唯一入口就是 `/`。
 *
 * 前两条命令共享“取材料”这一段：挂了文件就走附件（`files.ts` 读出文本），
 * 没挂文件就走 `readDraft()`（粘贴的草稿或上一条回答）；取材之后的呈现各不相同：
 * 一条走屏幕摘要（`formatReport`），一条走完整文档（`renderMarkdownReport`）。
 * 校验本身完全一致，所以两份输出永远不会互相矛盾。
 */
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { CommandInvocation, CommandResult, CommandRuntime } from '@deepseek-ai/dsh-commands'
import type { ResolvedConfig } from './config.ts'
import { deliverCommandOutput } from './delivery.ts'
import { collectAttachments, type AttachmentBundle } from './files.ts'
import {
  AUTH_HELP_LINES,
  CREDENTIAL_SECTION_TITLE,
  credentialSection,
  probeLogin,
  renderCredentialForm,
  savedMessage,
} from './loginform.ts'
import { formatMs, logDebug, logReport, logStage, logVerdicts } from './log.ts'
import { lastAssistantText } from './messages.ts'
import { conclusionOf, formatReport, summarizeReport, verifyText } from './pipeline.ts'
import { describePolicy, mergePolicies, normalizeHost } from './policy.ts'
import { renderMarkdownReport } from './report.ts'
import type { TurnState } from './state.ts'
import type { CredentialInput } from './store.ts'
import { credentialPath, listCredentials, removeCredential, saveCredential } from './store.ts'
import type { SourcePolicy } from './types.ts'
import { AUTHOR, VERSION } from './version.ts'

/** 命令名（不带前导斜杠）；用户在输入框里输入 `/citeloop` 触发简版结论。 */
export const COMMAND_NAME = 'citeloop'

/** 命令名（不带前导斜杠）；输入 `/citeloop-report` 触发 Markdown 报告。 */
export const REPORT_COMMAND_NAME = 'citeloop-report'

/** 命令名（不带前导斜杠）；输入 `/citeloop-source` 设定本会话只允许引用哪些站点。 */
export const SOURCE_COMMAND_NAME = 'citeloop-source'

/** 命令名（不带前导斜杠）；输入 `/citeloop-login` 查看或保存站点登录凭据。 */
export const LOGIN_COMMAND_NAME = 'citeloop-login'

/** 不带参数时校验上一条回答的关键字，写成 `last` 更利于发现（也可直接回车）。 */
const LAST_KEYWORD = 'last'

/** `/citeloop-source` 用来“取消限制”的字面量。 */
const CLEAR_KEYWORDS = ['clear', 'reset', 'off', 'none', '取消', '清除']

/** `/citeloop-source` 用来“查看当前限制”的字面量。 */
const SHOW_KEYWORDS = ['show', 'status', '查看', '状态']

/**
 * 把一条成功的命令输出交给用户。
 *
 * 为什么要这一层：DSH 只把 `CommandResult.text` 记进日志、渲染成一行回执，
 * 长结果（报告、采集表）基本看不到。所以多行结果会通过 `delivery.ts`
 * 交给模型原样复述，用户才能在对话里真正读到。
 *
 * 单行确认（如「已取消」「已删除」）不投递：它本身就会显示在命令回执里，
 * 为它再起一轮模型只是浪费一次调用。
 *
 * @param invocation - 命令调用上下文；用其中的 agent 起这一轮呈现。
 * @param config - 解析后的配置；`deliverToChat` 关闭时退回只返回文本。
 * @param heading - 结果标题，用于回执与日志（如「引用校验结果 · 未通过」）。
 * @param text - 完整输出正文。
 * @returns 投递成功时返回一行短回执；否则返回携带完整文本的 `success`。
 * @example
 * // 本文件内可直接调用（未导出）
 * presentSuccess(invocation, config, '当前来源范围', '…多行内容…')
 */
function presentSuccess(
  invocation: CommandInvocation,
  config: ResolvedConfig,
  heading: string,
  text: string,
): CommandResult {
  if (!text.includes('\n')) return { kind: 'success', text }
  const delivered = deliverCommandOutput(invocation.agent, config, { heading, body: text })
  return delivered ?? { kind: 'success', text }
}

/** 取文本的结果：草稿正文 + 它是不是“上一条回答”。 */
interface DraftSelection {
  /** 待校验的文本（已 trim；可能为空串，由调用方决定怎么提示）。 */
  readonly text: string
  /** true 表示走的是“上一条回答”；false 表示用户直接粘了文本。 */
  readonly useLast: boolean
}

/**
 * 从命令调用里取出待校验文本。
 *
 * 两种输入形态：
 * - 空输入或 `last`：取会话里最后一条 assistant 消息的纯文本；
 * - 其他：把用户输入原样当草稿（支持多行、支持 Markdown 与末尾参考列表）。
 *
 * 取最后一条 assistant 消息而不是“整个会话”：用户想校验的通常是刚刚那段回答，
 * 把整段历史拼起来会让引用密度与覆盖率都失真。
 *
 * @param invocation - 命令调用上下文；用到 `rawInput` 与 `agent.session`。
 * @param keyword - 表示“校验上一条回答”的关键字，默认 `last`（大小写不敏感）。
 * @returns 草稿文本与来源标记；文本可能为空串（例如新会话里还没回答过）。
 * @example
 * ```ts
 * // 本文件内可直接调用（未导出）
 * readDraft(invocationWithEmptyInput) // { text: '上一条回答…', useLast: true }
 * readDraft(invocationWith('last'))   // { text: '上一条回答…', useLast: true }
 * readDraft(invocationWith('据 [1]，P99 为 1200ms。')) // { text: '据 [1]，…', useLast: false }
 * ```
 */
function readDraft(invocation: CommandInvocation, keyword: string = LAST_KEYWORD): DraftSelection {
  const raw = invocation.rawInput.trim()
  const useLast = raw.length === 0 || raw.toLowerCase() === keyword
  const text = useLast ? lastAssistantText(invocation.agent.session.deriveMessages()) : raw
  return { text, useLast }
}

/**
 * 生成“没有可校验内容”的提示文案。
 *
 * 文案里带上命令名：用户常常忘了自己敲的是哪一条命令，
 * 尤其是 `/citeloop` 与 `/citeloop-report` 只差一个后缀。
 *
 * @param commandName - 当前命令名（不带斜杠），用于拼提示。
 * @param useLast - true 表示用户没给文本、走的是“上一条回答”的路径。
 * @returns 一句可直接展示给用户的中文提示。
 * @example
 * emptyDraftMessage('citeloop-report', true)
 * // '还没有可校验的回答：先让模型回答一段，或把待校验文本跟在 /citeloop-report 后面。'
 */
function emptyDraftMessage(commandName: string, useLast: boolean): string {
  return useLast
    ? `还没有可校验的回答：先让模型回答一段，或把待校验文本跟在 /${commandName} 后面。`
    : '待校验文本为空。'
}

/**
 * 把附件读取结果压成一句「校验对象」，放在输出开头。
 *
 * 只列文件名、字数与是否截断：这三项决定了用户能不能对上号，
 * 又没有把正文再抄一遍进结果。
 *
 * @param bundle - `collectAttachments()` 的结果。
 * @returns 形如 `附件 2 个（draft.md 812 字 · UTF-8 文本；paper.pdf 2048 字 · PDF 文字层（已截断））`。
 * @example
 * describeAttachments({ documents: [{ name: 'draft.md', chars: 812, truncated: false, text: '', via: 'UTF-8 文本' }], skipped: [] })
 * // '附件 1 个（draft.md 812 字 · UTF-8 文本）'
 */
function describeAttachments(bundle: AttachmentBundle): string {
  const parts = bundle.documents.map(
    (doc) => `${doc.name} ${String(doc.chars)} 字 · ${doc.via}${doc.truncated ? '（已截断）' : ''}`,
  )
  return `附件 ${String(bundle.documents.length)} 个（${parts.join('；')}）`
}

/**
 * 把被跳过的附件逐条列成清单。
 *
 * 必须展示：用户挂了 PDF 却只看到「校验通过」，会误以为那份 PDF 也被核对过。
 *
 * @param bundle - `collectAttachments()` 的结果。
 * @returns 每行一条 `- 文件名：原因`；没有跳过项时返回空数组。
 * @example
 * describeSkipped({ documents: [], skipped: [{ name: 'scan.pdf', reason: '不是 UTF-8 文本' }] })
 * // ['- scan.pdf：不是 UTF-8 文本']
 */
function describeSkipped(bundle: AttachmentBundle): string[] {
  return bundle.skipped.map((item) => `- ${item.name}：${item.reason}`)
}

/**
 * 校验「挂上来的文件」：每个文件单独跑一遍校验，结论按文件列出。
 *
 * 为什么不把多个文件拼成一份草稿：每个文件的参考列表、引用编号各自独立，
 * 拼起来会让 `[1]` 指向错误的那篇；分开校验，报告里的单元编号才对得上。
 *
 * @param invocation - 命令调用上下文；用到 agent、signal。
 * @param config - 解析后的配置。
 * @param turns - 会话级状态仓库；用于取来源范围。
 * @param bundle - 已读好的附件文本。
 * @returns `success` 携带逐文件结论；`error` 仅用于“执行中被取消”。
 * @example
 * // /citeloop（挂上 draft.md 后直接回车）
 * await executeAttachedCheck(invocation, config, turns, bundle)
 */
async function executeAttachedCheck(
  invocation: CommandInvocation,
  config: ResolvedConfig,
  turns: TurnState,
  bundle: AttachmentBundle,
): Promise<CommandResult> {
  const policy = sessionPolicy(invocation, config, turns)
  const started = Date.now()
  const parts: string[] = [`校验对象：${describeAttachments(bundle)}`]
  if (bundle.skipped.length > 0) {
    parts.push('', '**以下附件未参与校验：**', ...describeSkipped(bundle))
  }

  const verdicts: { doc: AttachmentBundle['documents'][number]; report: Awaited<ReturnType<typeof verifyText>>['report'] }[] = []
  for (const doc of bundle.documents) {
    if (invocation.signal.aborted) return { kind: 'error', text: '已取消。' }
    logDebug(`/${COMMAND_NAME} 校验附件 ${doc.name}（${String(doc.chars)} 字${doc.truncated ? '，已截断' : ''}）`)
    const { report } = await verifyText(doc.text, config, undefined, logStage, policy)
    logVerdicts(report)
    verdicts.push({ doc, report })
  }

  const passed = verdicts.filter((item) => item.report.allSupported).length
  parts.push('', `结论：${String(passed)}/${String(verdicts.length)} 个文件通过引用校验`)
  for (const { doc, report } of verdicts) {
    // 逐份结论也要区分“没通过”和“本次核不了”，否则用户会把无效检验当成写错。
    const conclusion = conclusionOf(report)
    const head = conclusion === 'pass'
      ? '引用校验通过'
      : conclusion === 'fail' ? '引用校验未通过' : '无效检验（来源无法核对）'
    parts.push(
      '',
      `### ${doc.name} · ${head}`,
      summarizeReport(report),
      '',
      formatReport(report),
    )
  }

  logDebug(`/${COMMAND_NAME} 附件结论 ${String(passed)}/${String(verdicts.length)} 通过（耗时 ${formatMs(Date.now() - started)}）`)
  return presentSuccess(
    invocation,
    config,
    `引用校验结果 · ${String(passed)}/${String(verdicts.length)} 个文件通过`,
    parts.join('\n'),
  )
}

/**
 * 为「挂上来的文件」逐份生成 Markdown 报告，并在最前面加一张总览表。
 *
 * 每份报告保留独立的标题（带文件名），说明它们可以拆开单独存档；
 * 总览表让人一眼看出哪份没过，不必逐份翻。
 *
 * @param invocation - 命令调用上下文。
 * @param config - 解析后的配置；`reportIncludeDraft` 决定是否附上原文。
 * @param turns - 会话级状态仓库；用于取来源范围。
 * @param bundle - 已读好的附件文本。
 * @returns `success` 携带整份 Markdown；`error` 仅用于“执行中被取消”。
 * @example
 * // /citeloop-report（挂上 draft.md 后直接回车）
 * await executeAttachedReport(invocation, config, turns, bundle)
 */
async function executeAttachedReport(
  invocation: CommandInvocation,
  config: ResolvedConfig,
  turns: TurnState,
  bundle: AttachmentBundle,
): Promise<CommandResult> {
  const policy = sessionPolicy(invocation, config, turns)
  const started = Date.now()
  const verdicts: { doc: AttachmentBundle['documents'][number]; report: Awaited<ReturnType<typeof verifyText>>['report'] }[] = []
  for (const doc of bundle.documents) {
    if (invocation.signal.aborted) return { kind: 'error', text: '已取消。' }
    logDebug(`/${REPORT_COMMAND_NAME} 校验附件 ${doc.name}（${String(doc.chars)} 字${doc.truncated ? '，已截断' : ''}）`)
    const { report } = await verifyText(doc.text, config, undefined, logStage, policy)
    logVerdicts(report)
    verdicts.push({ doc, report })
  }

  const passed = verdicts.filter((item) => item.report.allSupported).length
  const overview: string[] = [
    '# CiteLoop 附件校验总览',
    '',
    `- 校验对象：${describeAttachments(bundle)}`,
    `- 生成时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
    `- 结论：${String(passed)}/${String(verdicts.length)} 个文件通过引用校验`,
  ]
  if (bundle.skipped.length > 0) overview.push('', '**以下附件未参与校验：**', ...describeSkipped(bundle))
  overview.push(
    '',
    '| 文件 | 字数 | 结论 | 统计 |',
    '| --- | --- | --- | --- |',
    ...verdicts.map(({ doc, report }) => `| ${doc.name}${doc.truncated ? '（已截断）' : ''} | ${String(doc.chars)} | ${report.allSupported ? '通过' : '未通过'} | ${summarizeReport(report).replaceAll('|', '\\|')} |`),
  )

  // 采集表按站点去重后汇总在末尾：多份报告各自附一张会让同一张表重复出现。
  const formSections = new Set<string>()
  const sections: string[] = []
  for (const { doc, report } of verdicts) {
    const forms = await credentialSection(report, config)
    if (forms.length > 0) formSections.add(forms)
    sections.push(renderMarkdownReport(report, {
      title: `CiteLoop 引用校验报告 · ${doc.name}`,
      mode: config.mode,
      coverageThreshold: config.coverageThreshold,
      includeDraft: config.reportIncludeDraft,
    }))
  }

  const markdown = [...overview, ...sections.map((section) => ['', '---', '', section]).flat(),
    ...(formSections.size === 0 ? [] : ['', '---', '', `## ${CREDENTIAL_SECTION_TITLE}`, '', [...formSections].join('\n\n')]),
  ].join('\n')

  logReport(markdown.length, Date.now() - started)
  logDebug(`/${REPORT_COMMAND_NAME} 附件结论 ${String(passed)}/${String(verdicts.length)} 通过（总耗时 ${formatMs(Date.now() - started)}）`)
  return presentSuccess(invocation, config, `Markdown 引用校验报告 · ${String(verdicts.length)} 个文件`, markdown)
}

/**
 * 取命令执行时的来源范围。
 *
 * 命令没有“用户消息里的 `@站点`”这一层（用户是在敲命令，不是在提问），
 * 所以只取会话级设定与配置基线，规则与钩子里的 `resolvePolicy()` 对齐。
 *
 * @param invocation - 命令调用上下文；用它的 `agent.session` 作会话键。
 * @param config - 解析后的配置；`allowedSources` 是基线。
 * @param turns - 会话级状态仓库。
 * @returns 生效的来源范围；两者都为空时返回 `{ domains: [] }`。
 * @example
 * // /citeloop-source nature.com 之后
 * sessionPolicy(invocation, config, turns) // { domains: ['nature.com'] }
 */
function sessionPolicy(invocation: CommandInvocation, config: ResolvedConfig, turns: TurnState): SourcePolicy {
  return mergePolicies(
    { domains: turns.policyOf(invocation.agent.session) },
    { domains: config.allowedSources },
  )
}

/**
 * 解析 `/citeloop-login <域名> cookie=… authorization=… header:名=值` 里的赋值部分。
 *
 * 为什么不用空格切分：Cookie 与令牌里普遍带空格（`a=1; b=2`、`Bearer eyJ…`），
 * 按空格切会把一个值切成碎片。这里改为“找下一个 `key=` 的位置”来界定值，
 * 因此值里可以有任意空白（但不能出现 `cookie=` 这类字面量，实际也不会）。
 *
 * @param text - 域名之后的原始输入。
 * @returns 成功时给出可直接交给 `saveCredential()` 的输入；失败时给出人话原因。
 * @example
 * // 本文件内可直接调用（未导出）
 * parseCredentialAssignments('cookie=a=1; b=2')
 * // { ok: true, input: { headers: {}, cookie: 'a=1; b=2' } }
 * parseCredentialAssignments('blah') // { ok: false, error: '…' }
 */
function parseCredentialAssignments(
  text: string,
): { ok: true; input: CredentialInput } | { ok: false; error: string } {
  const pattern = /(cookie|authorization|header:[^\s=]+)\s*=/giu
  const matches = [...text.matchAll(pattern)]
  if (matches.length === 0) {
    return {
      ok: false,
      error: '看不懂要保存什么。用法：/citeloop-login <域名> cookie=<整行 Cookie>，'
        + '或 authorization=Bearer <token>，或 header:x-api-key=<值>。',
    }
  }
  const headers: Record<string, string> = {}
  let cookie: string | undefined
  let authorization: string | undefined
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index]!
    const key = (match[1] ?? '').toLowerCase()
    const valueStart = (match.index ?? 0) + match[0].length
    // 值一直延伸到下一个 `key=` 之前；末尾的空白由 trim 收掉。
    const valueEnd = index + 1 < matches.length ? (matches[index + 1]?.index ?? text.length) : text.length
    const value = text.slice(valueStart, valueEnd).trim()
    if (value.length === 0) return { ok: false, error: `${match[1] ?? '字段'} 的值是空的。` }
    if (key === 'cookie') cookie = value
    else if (key === 'authorization') authorization = value
    else headers[key.slice('header:'.length)] = value
  }
  return {
    ok: true,
    input: {
      headers,
      ...(cookie === undefined ? {} : { cookie }),
      ...(authorization === undefined ? {} : { authorization }),
    },
  }
}

/**
 * 把一次保存涉及的凭据类型列出来（只列名字，不列值），用于回执文案。
 *
 * @param input - 已解析的凭据输入。
 * @returns 形如 `['cookie', 'x-api-key']` 的类型名列表。
 * @example
 * // 本文件内可直接调用（未导出）
 * kindsOf({ headers: {}, cookie: 'a=1' }) // ['cookie']
 */
function kindsOf(input: CredentialInput): string[] {
  const kinds: string[] = []
  if (input.cookie !== undefined) kinds.push('cookie')
  if (input.authorization !== undefined) kinds.push('authorization')
  for (const name of Object.keys(input.headers ?? {})) kinds.push(name)
  return kinds
}

/**
 * `/citeloop-login` 的执行体：查看已保存凭据、探测站点需要什么、保存或删除凭据。
 *
 * 四种用法：
 * - 空输入：列出已保存的站点（只显示掩码）+ 完整用法；
 * - `<域名>`：探测该站点，输出一张「凭据采集表」；
 * - `<域名> clear`：删除该站点的凭据；
 * - `<域名> cookie=… | authorization=… | header:名=值`：写入凭据文件。
 *
 * 写入受 `credentialStore` 开关约束：共享机器上可以关掉落盘，
 * 此时仍然可以用环境变量（`CITELOOP_COOKIE_<HOST>`）提供凭据。
 *
 * @param invocation - 命令调用上下文；用到 `rawInput` 与取消信号。
 * @param config - 解析后的配置；`credentialsFile` / `credentialStore` 都在这里。
 * @returns `success` 携带回执或采集表；输入问题、未开启持久化用 `error`。
 * @example
 * // /citeloop-login                          → 已保存站点清单 + 用法
 * // /citeloop-login nature.com               → 采集表（要什么、怎么给）
 * // /citeloop-login nature.com cookie=a=1;b=2 → 保存 cookie
 * // /citeloop-login nature.com clear         → 删除
 */
async function executeLoginCommand(invocation: CommandInvocation, config: ResolvedConfig): Promise<CommandResult> {
  const raw = invocation.rawInput.trim()
  const path = credentialPath(config)
  const saved = listCredentials(config)

  if (raw.length === 0) {
    const lines = [`凭据文件：${path}`, `已保存 ${String(saved.length)} 个站点。`]
    for (const item of saved) {
      lines.push(`- ${item.host} · ${item.kinds.join('、')} · ${item.masked}`)
    }
    lines.push('', ...AUTH_HELP_LINES)
    return presentSuccess(invocation, config, '登录凭据', lines.join('\n'))
  }

  const [hostToken] = raw.split(/\s+/u)
  const host = hostToken === undefined ? undefined : normalizeHost(hostToken)
  if (host === undefined) {
    return {
      kind: 'error',
      text: `不是合法域名：${hostToken ?? ''}。示例：/citeloop-login nature.com 或 /citeloop-login nature.com cookie=…`,
    }
  }
  // 域名之后的部分原样保留（值里可能含空格），所以按原文切片而不是用 split 结果拼回。
  const rest = raw.slice((hostToken ?? '').length).trim()

  if (informationRequest(rest)) {
    logDebug(`/${LOGIN_COMMAND_NAME} 探测 ${host}`)
    const probe = await probeLogin(`https://${host}/`, config)
    return presentSuccess(invocation, config, `登录凭据采集表 · ${host}`, renderCredentialForm(probe, config))
  }

  if (!config.credentialStore) {
    return {
      kind: 'error',
      text: '配置里关闭了 credentialStore，不会把凭据写进文件。'
        + `改用环境变量：CITELOOP_COOKIE_${host.replace(/[^a-z0-9]+/giu, '_').toUpperCase()}=<整行 Cookie>。`,
    }
  }

  if (rest.toLowerCase() === 'clear') {
    const removed = removeCredential(host, config)
    return {
      kind: 'success',
      text: removed ? `${host}：已删除保存的凭据。` : `${host}：没有保存过的凭据。`,
    }
  }

  const parsed = parseCredentialAssignments(rest)
  if (!parsed.ok) return { kind: 'error', text: parsed.error }

  const stored = saveCredential(host, parsed.input, config)
  if (!stored.ok) return { kind: 'error', text: stored.error }
  const kinds = kindsOf(parsed.input)
  logDebug(`/${LOGIN_COMMAND_NAME} 已保存 ${host}：${kinds.join('、')}`)
  return presentSuccess(invocation, config, `${host} 的凭据已保存`, [
    savedMessage(host, kinds, parsed.input.cookie ?? parsed.input.authorization ?? '', stored.path),
    '下一轮校验就会带上它。若站点仍然拒绝，通常是凭据过期、或还需要额外请求头（用 header:名=值 补）。',
  ].join('\n'))
}

/**
 * 判断 `/citeloop-login` 的剩余输入是不是“只想问问要什么”。
 *
 * @param rest - 域名之后的原始输入（已 trim）。
 * @returns 为空或为 `?` / `info` / `probe` / `采集` / `查看` 时返回 `true`。
 * @example
 * // 本文件内可直接调用（未导出）
 * informationRequest('') // true
 * informationRequest('cookie=a=1') // false
 */
function informationRequest(rest: string): boolean {
  const lower = rest.toLowerCase()
  return rest.length === 0 || ['?', 'info', 'probe', 'what', '采集', '采集表', '查看'].includes(lower)
}

/** 各运行模式的中文解释，用于 `/citeloop version` 的回执。 */
const MODE_TEXT: Readonly<Record<string, string>> = {
  off: 'off（关闭校验）',
  mark: 'mark（只记日志，不阻断）',
  rewrite: 'rewrite（不通过时退回重写）',
}

/**
 * 判断 `/citeloop` 的输入是「查版本」而不是「待校验的文本」。
 *
 * 只认完全匹配的关键词，避免把正文里出现 version 的草稿误当成命令；
 * 用户真要校验含这些词的一段话，请改用 `/citeloop-report` 或带上其它内容。
 *
 * @param raw - 命令的原始输入（已 trim）。
 * @returns 命中 `version` / `-v` / `--version` / `版本` 时为 `true`。
 * @example
 * ```ts
 * isVersionRequest('version') // true
 * isVersionRequest('Version') // true（大小写不敏感）
 * isVersionRequest('版本')     // true
 * isVersionRequest('据 [1]…')  // false
 * ```
 */
function isVersionRequest(raw: string): boolean {
  return ['version', '-v', '--version', '版本'].includes(raw.toLowerCase())
}

/**
 * 组装 `/citeloop version` 的回执文本：只保留最核心的三行。
 *
 * 刻意不输出阈值、重写上限、日志开关与命令清单——查版本时这些信息用不上，
 * 多行输出反而要靠对话呈现才能看全。这里返回的是单行以外的最短摘要，
 * 直接作为命令回执显示（不走投递，因此也不会出现任何“呈现要求”）。
 *
 * @param config - 解析后的配置，提供运行模式。
 * @param policy - 本轮生效的来源范围（当回合 `@站点`、会话级设定与配置基线合并后的结果）。
 * @returns 三行纯文本，第一行为 `CiteLoop vX.Y.Z · 作者 Link`。
 * @example
 * ```ts
 * versionReport(config, { domains: [] })
 * // 'CiteLoop v1.3.1 · 作者 Link\n运行模式：mark（只记日志，不阻断）\n来源范围：未限定来源'
 * ```
 */
function versionReport(config: ResolvedConfig, policy: SourcePolicy): string {
  return [
    `CiteLoop v${VERSION} · 作者 ${AUTHOR}`,
    `运行模式：${MODE_TEXT[config.mode] ?? config.mode}`,
    `来源范围：${describePolicy(policy)}`,
  ].join('\n')
}

/**
 * `/citeloop` 的执行体：取文本 → 跑 `verifyText` → 把屏幕摘要回填给输入框。
 *
 * 失败一律以 `kind: 'error'` 返回而不是抛异常：`error` 会作为一条提示显示给用户，
 * 抛异常则会在会话里留下一段无人解释的报错。
 *
 * 输入 `version`（也接受 `-v` / `--version`）时不做校验，直接回报当前版本与运行参数，
 * 用于确认「装上的到底是哪一版、现在跑的是什么配置」。
 *
 * @param invocation - 命令调用上下文，提供 agent、原始输入与取消信号。
 * @param config - 解析后的配置；阈值、抓取预算、超时都取自它。
 * @param turns - 会话级状态仓库；用于取 `/citeloop-source` 设定的来源范围。
 * @returns `success` 携带单行摘要 + 逐单元明细；`error` 携带一句可读的原因。
 * @example
 * // 直接回车：校验上一条回答
 * // /citeloop
 * @example
 * // 粘贴草稿：只校验这段文本
 * // /citeloop 据 [1]，该服务 P99 为 1200ms。\n\n[1] ... https://example.com/report
 * @example
 * // 查版本：不跑校验，只回报版本与当前配置
 * // /citeloop version
 */
async function executeCheckCommand(
  invocation: CommandInvocation,
  config: ResolvedConfig,
  turns: TurnState,
  store: AttachmentStore | undefined,
): Promise<CommandResult> {
  const raw = invocation.rawInput.trim()
  if (isVersionRequest(raw)) {
    logDebug(`/citeloop ${raw} 被调用（回报版本 ${VERSION}）`)
    // 直接作为回执返回：三行摘要本身看得清，不投递也就不会带任何呈现要求。
    return { kind: 'success', text: versionReport(config, sessionPolicy(invocation, config, turns)) }
  }

  // 挂了文件的场合优先校验文件：用户显然是想让 CiteLoop 看那份材料，
  // 而不是让他再粘一遍正文。文件全是二进制时仍然给出“未参与校验”的说明。
  const bundle = await collectAttachments(invocation.attachments, store, config, invocation.signal)
  if (bundle.documents.length > 0) return executeAttachedCheck(invocation, config, turns, bundle)
  const attachmentNotice = bundle.skipped.length === 0
    ? []
    : ['', '**以下附件未参与校验：**', ...describeSkipped(bundle)]

  const draft = readDraft(invocation)
  if (draft.text.trim().length === 0) {
    return {
      kind: 'error',
      text: [emptyDraftMessage(COMMAND_NAME, draft.useLast), ...attachmentNotice].join('\n'),
    }
  }

  // 用户在命令执行期间可能点了停止；命令本身不产生副作用，直接结束即可。
  if (invocation.signal.aborted) {
    return { kind: 'error', text: '已取消。' }
  }

  const started = Date.now()
  logDebug(`/citeloop 被调用（${draft.useLast ? '校验上一条回答' : '校验给定文本'}，${String(draft.text.length)} 字）`)
  const policy = sessionPolicy(invocation, config, turns)
  const { report } = await verifyText(draft.text, config, undefined, logStage, policy)
  logVerdicts(report)

  const conclusion = conclusionOf(report)
  const head = conclusion === 'pass'
    ? '引用校验通过'
    : conclusion === 'fail' ? '引用校验未通过' : '无效检验（来源无法核对）'
  const elapsed = formatMs(Date.now() - started)
  logDebug(`/citeloop 结论 ${conclusion}（耗时 ${elapsed}）`)

  // 有来源要求登录时，把「该给什么凭据」的采集表直接附在结论后面，
  // 这样用户不必再去翻 README 猜自己要复制的到底是 Cookie 还是令牌。
  const forms = await credentialSection(report, config)
  const parts = [head, summarizeReport(report), '', formatReport(report)]
  if (forms.length > 0) parts.push('', `## ${CREDENTIAL_SECTION_TITLE}`, '', forms)
  // 附件与文本同时存在时，文本优先；被跳过的附件必须交代一句，否则用户会以为它也被核过。
  if (bundle.skipped.length > 0) parts.push('', '**以下附件未参与校验：**', ...describeSkipped(bundle))

  return presentSuccess(invocation, config, `引用校验结果 · ${head}`, parts.join('\n'))
}

/**
 * `/citeloop-report` 的执行体：取文本 → 跑 `verifyText` → 输出完整 Markdown 报告。
 *
 * 与 `/citeloop` 共用同一次校验逻辑，只是把结果交给 `renderMarkdownReport()` 排版：
 * 结论、统计表、单元明细表、失败明细、来源清单齐全，附录可选。
 * 报告是纯文本，用户可以直接复制到 issue / PR / 文档里存档。
 *
 * 报告内容不受 `verbose` 影响：它就是命令的返回值本身，不是旁路日志。
 *
 * @param invocation - 命令调用上下文，提供 agent、原始输入与取消信号。
 * @param config - 解析后的配置；`reportIncludeDraft` 决定是否附上草稿原文。
 * @param turns - 会话级状态仓库；用于取 `/citeloop-source` 设定的来源范围。
 * @returns `success` 携带整份 Markdown（以 `# CiteLoop 引用校验报告` 开头）；
 * `error` 携带一句可读的原因（无文本 / 已取消 / 校验异常）。
 * @example
 * // 直接回车：为上一条回答生成报告
 * // /citeloop-report
 * @example
 * // 指定文本：为这段草稿生成报告
 * // /citeloop-report 据 [1]，2024 年该指标为 37%。\n\n[1] ... https://example.com/a
 */
async function executeReportCommand(
  invocation: CommandInvocation,
  config: ResolvedConfig,
  turns: TurnState,
  store: AttachmentStore | undefined,
): Promise<CommandResult> {
  // 与 /citeloop 一致：有可读文件时优先为文件出报告。
  const bundle = await collectAttachments(invocation.attachments, store, config, invocation.signal)
  if (bundle.documents.length > 0) return executeAttachedReport(invocation, config, turns, bundle)

  const draft = readDraft(invocation)
  if (draft.text.trim().length === 0) {
    const notice = bundle.skipped.length === 0 ? [] : ['', '**以下附件未参与校验：**', ...describeSkipped(bundle)]
    return { kind: 'error', text: [emptyDraftMessage(REPORT_COMMAND_NAME, draft.useLast), ...notice].join('\n') }
  }

  if (invocation.signal.aborted) {
    return { kind: 'error', text: '已取消。' }
  }

  const started = Date.now()
  logDebug(`/${REPORT_COMMAND_NAME} 被调用（${draft.useLast ? '校验上一条回答' : '校验给定文本'}，${String(draft.text.length)} 字）`)

  let report: Awaited<ReturnType<typeof verifyText>>['report']
  try {
    const result = await verifyText(draft.text, config, undefined, logStage, sessionPolicy(invocation, config, turns))
    report = result.report
  } catch (error) {
    // 抓取超时之类的异常不应把命令变成一段无人解释的报错，转成 error 结果展示。
    logDebug(`/${REPORT_COMMAND_NAME} 校验异常：${error instanceof Error ? error.message : String(error)}`)
    return { kind: 'error', text: `校验失败：${error instanceof Error ? error.message : String(error)}` }
  }
  logVerdicts(report)

  // 报告里也放一份采集表：报告常被存档/转发，缺了「怎么补凭据」就无法复现。
  const forms = await credentialSection(report, config)

  const renderStarted = Date.now()
  const markdown = renderMarkdownReport(report, {
    mode: config.mode,
    coverageThreshold: config.coverageThreshold,
    includeDraft: config.reportIncludeDraft,
    ...(forms.length === 0 ? {} : { credentialForms: forms }),
  })
  logReport(markdown.length, Date.now() - renderStarted)
  logDebug(`/${REPORT_COMMAND_NAME} 结论 ${conclusionOf(report)}（总耗时 ${formatMs(Date.now() - started)}）`)

  const skippedNote = bundle.skipped.length === 0
    ? ''
    : `\n\n> **以下附件未参与校验：**\n${bundle.skipped.map((item) => `> - ${item.name}：${item.reason}`).join('\n')}`
  return presentSuccess(invocation, config, 'Markdown 引用校验报告', markdown + skippedNote)
}

/**
 * `/citeloop-source` 的执行体：设定 / 查看 / 取消“本会话只允许引用哪些站点”。
 *
 * 三种用法：
 * - 空输入或 `show`：显示当前生效的来源范围（会话级设定 + 配置基线）；
 * - `clear`：取消会话级限制；
 * - 一串域名：归一化后写入会话级策略（跨回合生效，`@站点` 可在单回合内临时覆盖）。
 *
 * 为什么需要这条命令：`@站点` 只作用于当前这一轮，而“这个项目只许引用内部知识库”
 * 这种约束是长期的；两条路径共用同一套匹配逻辑（`isHostAllowed`），行为一致。
 *
 * @param invocation - 命令调用上下文；用到 `rawInput`、`agent.session` 与取消信号。
 * @param config - 解析后的配置；`allowedSources` 是配置级基线，用于展示与提示。
 * @param turns - 会话级状态仓库，保存这次设定的域名。
 * @returns `success` 携带一行确认/展示文本；域名非法等输入问题用 `error` 返回。
 * @example
 * // /citeloop-source nature.com science.org  → 之后所有回合只允许这两个站点
 * // /citeloop-source clear                    → 取消限制
 * // /citeloop-source                          → 显示当前限制
 */
function executeSourceCommand(
  invocation: CommandInvocation,
  config: ResolvedConfig,
  turns: TurnState,
): CommandResult {
  const raw = invocation.rawInput.trim()
  const lower = raw.toLowerCase()
  const session = invocation.agent.session
  const configured = describePolicy({ domains: config.allowedSources })

  if (raw.length === 0 || SHOW_KEYWORDS.includes(lower)) {
    const current = turns.policyOf(session)
    return presentSuccess(invocation, config, '当前来源范围', [
      `本会话来源范围：${describePolicy({ domains: current })}`,
      `配置基线：${configured}`,
      '',
      '设定方式：/citeloop-source nature.com science.org',
      '取消方式：/citeloop-source clear',
      '单回合限定：在输入框里写 @nature.com（只影响这一轮）',
    ].join('\n'))
  }

  if (CLEAR_KEYWORDS.includes(lower)) {
    turns.setPolicy(session, [])
    logDebug('/citeloop-source 已取消会话级来源范围')
    return { kind: 'success', text: `已取消会话级来源范围；当前生效：${configured}` }
  }

  const domains: string[] = []
  const invalid: string[] = []
  for (const token of raw.split(/[\s,，、]+/u)) {
    if (token.length === 0) continue
    const host = normalizeHost(token)
    if (host === undefined) {
      invalid.push(token)
      continue
    }
    if (!domains.includes(host)) domains.push(host)
  }
  if (invalid.length > 0) {
    return {
      kind: 'error',
      text: `这些不是合法域名：${invalid.join('、')}。示例：/citeloop-source nature.com`,
    }
  }
  if (domains.length === 0) {
    return { kind: 'error', text: '没有解析出域名。示例：/citeloop-source nature.com' }
  }

  turns.setPolicy(session, domains)
  logDebug(`/citeloop-source 已设定会话级来源范围：${domains.join(', ')}`)
  return presentSuccess(invocation, config, '来源范围已更新', [
    `本会话来源范围已设为：${describePolicy({ domains })}。`,
    '此后每轮校验都会拒绝其它站点的引用；需要登录的站点请按 README 配置凭据。',
    '单回合想临时改，直接在消息里写 @站点。',
  ].join('\n'))
}

/**
 * 注册 `/citeloop`、`/citeloop-report`、`/citeloop-source` 与 `/citeloop-login` 四条命令。
 *
 * 只做“校验 + 呈现”，**不**修改回合状态、**不** steer 模型：
 * 用户明确点了名，就应当立刻看到一份确定性的检查结果，而不是被悄悄卷进重写循环。
 * 想走自动重写闭环，用钩子（`mode: rewrite`）或工具 `citeloop_check`。
 *
 * 前两条命令声明了 `input.attachments: true`，因此可以从输入框直接挂文本文件：
 * 挂了文件就校验文件，没挂就校验文本（粘贴的草稿或上一条回答）。
 *
 * 注册本身是 effect：插件卸载时 cordis 会自动注销这些命令，
 * 因此调用方不需要（也无法）手动反注册。
 *
 * @param commands - 命令注册表（`ctx.inject(['commands'], (scope) => scope.commands)` 拿到的实例）。
 * @param config - 解析后的配置；四条命令共用同一份。
 * @param turns - 会话级状态仓库；`/citeloop-source` 写它，另两条读它。
 * @param store - 附件服务（`ctx.get('attachments')`）；`undefined` 表示该部署没有附件能力，
 * 此时挂上的文件会被逐条标为“未参与校验”，命令仍然可用。
 * @returns 无返回值。
 * @example
 * ```ts
 * // 在插件的 apply() 里，等 commands 服务就绪后注册
 * ctx.inject(['commands'], (scope) => {
 *   registerCiteLoopCommand(scope.commands, options, turns, ctx.get('attachments'))
 * })
 * ```
 * @example
 * // 用户输入（四条命令，四种用途）
 * // /citeloop            → 屏幕摘要
 * // /citeloop-report     → Markdown 报告
 * // /citeloop-source nature.com → 之后只允许引用该站点
 */
export function registerCiteLoopCommand(
  commands: CommandRuntime,
  config: ResolvedConfig,
  turns: TurnState,
  store: AttachmentStore | undefined,
): void {
  commands.register({
    name: COMMAND_NAME,
    description: '校验草稿中的引用是否被来源支撑（CiteLoop）；可挂文本文件，不带参数时校验上一条回答，version 查看版本',
    input: {
      // 提示语会显示在输入框里，告诉用户这里既能粘一段文本，也能敲 last 或 version。
      hint: '[<待校验文本>|last|version]',
      // 只有声明 accepts attachments，输入框才允许把文件挂到这条命令上。
      attachments: true,
    },
    handler: (invocation: CommandInvocation): Promise<CommandResult> => executeCheckCommand(invocation, config, turns, store),
  })
  commands.register({
    name: REPORT_COMMAND_NAME,
    description: '校验引用并输出一份 Markdown 格式的报告（CiteLoop）；可挂文本文件，不带参数时校验上一条回答',
    input: {
      hint: '[<待校验文本>|last]',
      attachments: true,
    },
    handler: (invocation: CommandInvocation): Promise<CommandResult> => executeReportCommand(invocation, config, turns, store),
  })
  commands.register({
    name: SOURCE_COMMAND_NAME,
    description: '设定本会话只允许引用哪些站点（CiteLoop）；不带参数显示当前设置',
    input: {
      hint: '[<域名…>|clear|show]',
    },
    handler: (invocation: CommandInvocation): CommandResult => executeSourceCommand(invocation, config, turns),
  })
  commands.register({
    name: LOGIN_COMMAND_NAME,
    description: '查看或保存站点登录凭据，并在需要时给出采集表（CiteLoop）；不带参数显示已保存的站点',
    input: {
      hint: '[<域名> [cookie=…|authorization=…|header:名=值|clear]]',
    },
    handler: (invocation: CommandInvocation): Promise<CommandResult> => executeLoginCommand(invocation, config),
  })
  logDebug(`已注册命令 /${COMMAND_NAME}、/${REPORT_COMMAND_NAME}、/${SOURCE_COMMAND_NAME} 与 /${LOGIN_COMMAND_NAME}`
    + `（/${COMMAND_NAME} 校验上一条回答或挂上的文本文件，/${COMMAND_NAME} <文本> 校验给定文本，`
    + `/${REPORT_COMMAND_NAME} 输出 Markdown 报告（同样支持附件），`
    + `/${SOURCE_COMMAND_NAME} <域名…> 限定来源范围，`
    + `/${LOGIN_COMMAND_NAME} 查看或保存站点凭据）`)
}
