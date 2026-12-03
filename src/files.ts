/**
 * 附件读取：把用户在输入框里挂上的文件读成可直接校验的文本。
 *
 * 为什么需要这一层：DSH 命令的 `CommandInvocation.attachments` 里给的是
 * `FileBlock`（内容寻址的引用：`attachmentId` + `name` + `bytes`），不是正文；
 * 正文要通过附件服务（`ctx.get('attachments')` 的 `readFileStream`）读出来。
 *
 * 校验只认文本，所以这里分两步：
 * 1. 读字节（本文件负责）；
 * 2. 抽文本（交给 `extract.ts`：PDF 走文字层、Word/Excel/PPT 走 OOXML 解包、
 *    纯文本走 UTF-8 解码）。抽不出来时**明确拒绝**并给出原因，
 *    而不是悄悄当成空文本。
 *
 * 三条边界（都写进返回值，调用方要展示给用户）：
 * 1. 图片没有内置 OCR 引擎，会被跳过并提示改用文本；
 * 2. 单文件超过 `maxFileChars` 会截断，并在结果里标 `truncated`；
 * 3. 全部附件合计超过 `MAX_TOTAL_CHARS` 时，后续文件按“超出上限”跳过，
 *    避免一个 50MB 的日志把一次校验拖成几分钟。
 */
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock, FileBlock, ImageBlock } from '@deepseek-ai/dsh-llm'
import type { ResolvedConfig } from './config.ts'
import { ExtractionError, extractDocument } from './documents.ts'

/**
 * 一个读成功、可以拿去校验的附件。
 *
 * @example
 * ```ts
 * const doc: AttachedDocument = { name: 'draft.md', text: '# 标题…', chars: 812, truncated: false, via: 'UTF-8 文本' }
 * ```
 */
export interface AttachedDocument {
  /** 用户在输入框里看到的文件名（已由宿主清洗，不含路径）。 */
  readonly name: string
  /** 文件正文（抽取后，必要时已截断）。 */
  readonly text: string
  /** `text` 的字符数，用于输出「共 N 字」。 */
  readonly chars: number
  /** true 表示原文超过 `maxFileChars`，`text` 只是开头一段。 */
  readonly truncated: boolean
  /** 正文是怎么来的（`UTF-8 文本` / `PDF 文字层` / `Word 正文` …），用于向用户交代。 */
  readonly via: string
}

/**
 * 一个被跳过的附件（图片、二进制、超大文件、读失败）。
 *
 * @example
 * ```ts
 * const skipped: SkippedAttachment = { name: 'scan.pdf', reason: '不是 UTF-8 文本（可能是二进制文件）' }
 * ```
 */
export interface SkippedAttachment {
  /** 文件名，用于告诉用户“哪一个没校验”。 */
  readonly name: string
  /** 跳过原因，直接展示给用户，不需要再翻译。 */
  readonly reason: string
}

/**
 * 一次附件读取的完整结果。
 *
 * 调用方必须同时展示 `skipped`：否则用户会以为“校验通过了”，
 * 而实际上那份 PDF 压根没被读进来。
 */
export interface AttachmentBundle {
  /** 读成功、可以参与校验的文本文件。 */
  readonly documents: readonly AttachedDocument[]
  /** 被跳过的附件及原因。 */
  readonly skipped: readonly SkippedAttachment[]
}

/** 全部附件合计的字符上限：远超单次校验有意义的大小，只用于兜底。 */
const MAX_TOTAL_CHARS = 600_000

/**
 * 判断一个内容块是不是文件引用。
 *
 * @param block - 消息或命令里的任意内容块。
 * @returns true 表示这是 `{ type: 'file', attachment }` 块。
 * @example
 * ```ts
 * isFileBlock({ type: 'text', text: 'hi' }) // false
 * ```
 */
function isFileBlock(block: ContentBlock | ImageBlock | FileBlock): block is FileBlock {
  return block.type === 'file'
}

/**
 * 把一个文件引用按块读成完整字节。
 *
 * 用流式接口而不是宿主文件路径：`fileHostPath()` 只在本地附件后端可用，
 * 换成远端存储就失效；`readFileStream()` 是协议里承诺的通用读法。
 *
 * @param store - 附件服务（`ctx.get('attachments')`）。
 * @param ref - 文件引用（内容寻址 id + 文件名 + 字节数）。
 * @param signal - 取消信号；用户在命令执行中点了停止时尽快退出。
 * @returns 文件的完整字节。
 * @throws 当后端不支持读取或校验失败时抛出（由调用方转成“跳过 + 原因”）。
 * @example
 * ```ts
 * // 本文件内可直接调用（未导出）
 * const bytes = await readAll(store, ref, signal)
 * ```
 */
async function readAll(
  store: AttachmentStore,
  ref: FileBlock['attachment'],
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of store.readFileStream(ref, signal)) {
    chunks.push(chunk)
    total += chunk.byteLength
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

/**
 * 抽取失败时给用户的解释：按格式给出可操作的建议。
 *
 * 「抽不出来」比「格式不支持」更难办，所以要区分开：扫描版 PDF 需要 OCR，
 * 损坏的文件需要重做，图片需要转文本。
 *
 * @param name - 文件名。
 * @param error - 抽取层抛出的错误。
 * @returns 一句可直接展示的跳过原因。
 * @example
 * ```ts
 * // 本文件内可直接调用（未导出）
 * describeFailure('scan.pdf', new ExtractionError('…')) // 'scan.pdf：…；请…'
 * ```
 */
function describeFailure(name: string, error: unknown): string {
  if (error instanceof ExtractionError) return `${name}：${error.message}`
  return `${name}：抽取失败（${error instanceof Error ? error.message : String(error)}）`
}

/**
 * 读取命令携带的全部附件，得到「可校验的文本文档 + 被跳过的附件」。
 *
 * 顺序保持用户在输入框里的挂载顺序，输出因此可对照。
 * 附件服务缺失（部署里没组合附件能力）时，不抛错：所有附件记一条跳过原因，
 * 让用户明白“不是文件有问题，是这个部署不支持附件”。
 *
 * @param attachments - 命令调用里的 `invocation.attachments`。
 * @param store - 附件服务；`undefined` 表示当前组合没有该服务。
 * @param config - 解析后的配置，用到 `maxFileChars`。
 * @param signal - 取消信号。
 * @returns 文本文档与被跳过附件两个列表。
 * @example
 * ```ts
 * const { documents, skipped } = await collectAttachments(invocation.attachments, store, config, invocation.signal)
 * // documents: [{ name: 'draft.md', text: '…', chars: 812, truncated: false }]
 * ```
 */
export async function collectAttachments(
  attachments: readonly (ImageBlock | FileBlock)[],
  store: AttachmentStore | undefined,
  config: ResolvedConfig,
  signal?: AbortSignal,
): Promise<AttachmentBundle> {
  const documents: AttachedDocument[] = []
  const skipped: SkippedAttachment[] = []
  let totalChars = 0

  for (const block of attachments) {
    if (!isFileBlock(block)) {
      skipped.push({
        name: '图片',
        reason: '图片不参与引用校验：没有内置 OCR 引擎，请把图里的文字复制成文本，或改挂文本/PDF',
      })
      continue
    }
    const ref = block.attachment
    if (store === undefined) {
      skipped.push({ name: ref.name, reason: '当前部署没有组合附件服务，无法读取文件内容' })
      continue
    }
    // 先按字节数粗筛：4 字节/字符是 UTF-8 的上限，超过这个量级一定会被截断。
    if (ref.bytes > config.maxFileChars * 4) {
      skipped.push({ name: ref.name, reason: `文件超过 ${String(config.maxFileChars)} 字的上限，未读取` })
      continue
    }
    if (totalChars >= MAX_TOTAL_CHARS) {
      skipped.push({ name: ref.name, reason: '本轮附件总字数已达上限，未读取' })
      continue
    }

    let bytes: Uint8Array
    try {
      bytes = await readAll(store, ref, signal)
    } catch (error) {
      skipped.push({ name: ref.name, reason: `读取失败：${error instanceof Error ? error.message : String(error)}` })
      continue
    }

    // 抽取层按真实格式（魔数）分派：文本 / PDF 文字层 / Office 解包。
    let extracted: Awaited<ReturnType<typeof extractDocument>>
    try {
      extracted = await extractDocument(bytes, ref.name, signal)
    } catch (error) {
      skipped.push({ name: ref.name, reason: describeFailure(ref.name, error) })
      continue
    }

    if (extracted.format === 'image') {
      skipped.push({
        name: ref.name,
        reason: '图片不参与引用校验：没有内置 OCR 引擎，请把图里的文字复制成文本后重试',
      })
      continue
    }
    if (extracted.empty) {
      skipped.push({
        name: ref.name,
        reason:
          extracted.format === 'pdf'
            ? 'PDF 没有文字层（很可能是扫描件），需要 OCR；请改用可复制文字的 PDF 或直接贴正文'
            : `${ref.name}：${extracted.via}，但没有抽到文字`,
      })
      continue
    }

    const truncated = extracted.text.length > config.maxFileChars
    const text = truncated ? extracted.text.slice(0, config.maxFileChars) : extracted.text
    documents.push({ name: ref.name, text, chars: text.length, truncated, via: extracted.via })
    totalChars += text.length
  }

  return { documents, skipped }
}
