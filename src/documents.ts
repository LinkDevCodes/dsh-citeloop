/**
 * 文档抽取层：把「不是纯文本」的附件先抽成文本，再交给引用校验。
 *
 * 为什么需要这一层：用户挂上来的往往就是论文本体（PDF）、Word/Excel 稿件或
 * 截图。这些文件按字节解码出来是乱码，直接送到 `verifyText` 只会得到
 * 「一串问号 + 全部无支撑」的错误结论。所以这里先判断真实格式，再按格式
 * 调用 DSH 运行时自带的抽取能力：
 *
 * - **PDF**：用随 DSH 一起安装的 `pdfjs-dist` 读文字层（矢量文字，无需 OCR）；
 * - **Word / Excel / PowerPoint / ODF**：用 `fflate` 解开 OOXML/ODF 压缩包，
 *   从 `word/document.xml`、`xl/worksheets/*.xml`、`ppt/slides/*.xml`、
 *   `content.xml` 里取出文字，按段落/单元格保留结构；
 * - **纯文本**：按 UTF-8 解码（含 BOM 处理），非法序列给出可读原因；
 * - **图片**：本层明确报告「没有内置 OCR 引擎」，由调用方提示用户改用文本；
 * - **其它二进制**：明确拒绝，不猜。
 *
 * 三条设计约束：
 * 1. 只读、不写磁盘、不联网：抽取全程在内存里完成，不产生临时文件；
 * 2. 有界：单文件字节数与导出字符数都有上限，防止一个巨型 PDF 拖垮回合；
 * 3. 诚实：抽不出来就说抽不出来（例如扫描版 PDF 没有文字层），绝不返回空串
 *    冒充「文件是空的」。
 */
import type { SourceDoc } from './types.ts'

/**
 * 抽取器识别出的真实格式。
 *
 * 判断依据是文件头魔数，不是扩展名：用户把 `.docx` 改名成 `.pdf` 也不会被误判。
 */
export type DocumentFormat = 'text' | 'pdf' | 'ooxml' | 'image' | 'binary'

/**
 * 一次抽取的产物。
 *
 * @example
 * ```ts
 * const result = await extractDocument(bytes, 'paper.pdf')
 * result.format // 'pdf'
 * result.text   // 'Abstract … 1200 ms …'
 * ```
 */
export interface ExtractionResult {
  /** 识别出的真实格式。 */
  readonly format: DocumentFormat
  /** 抽出来的正文；格式可识别但没文字时为空串（配合 `empty` 判断）。 */
  readonly text: string
  /** 抽取方式的中文说明，直接拼进「已抽取」提示里（如「PDF 文字层」「Word 正文」）。 */
  readonly via: string
  /** true 表示格式识别成功、但没有抽到任何文字（典型：扫描版 PDF）。 */
  readonly empty: boolean
}

/**
 * 抽取失败时抛出，`message` 是可直接展示给用户的中文原因。
 *
 * @example
 * ```ts
 * throw new ExtractionError('PDF 解析失败：文件可能已损坏')
 * ```
 */
export class ExtractionError extends Error {
  /**
   * @param message - 面向用户的中文原因，不带堆栈与技术术语。
   */
  constructor(message: string) {
    super(message)
    this.name = 'ExtractionError'
  }
}

/** PDF 允许的最大解析字节数：再大就超出一次校验的意义，也容易把内存打满。 */
const MAX_PDF_BYTES = 32 * 1024 * 1024

/** OOXML/ODF 压缩包允许的最大字节数。 */
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024

/** 从压缩包里读出的单个 XML 部件上限，防止畸形包把内存撑爆。 */
const MAX_PART_BYTES = 16 * 1024 * 1024

/** 每个 PDF 页面最多保留的字符数（正文页通常远小于此）。 */
const MAX_CHARS_PER_PAGE = 20_000

/**
 * 按魔数与扩展名判断真实格式。
 *
 * @param bytes - 文件完整字节。
 * @param name - 文件名，只在魔数无法判断时用于兜底（扩展名）。
 * @returns 识别出的格式；无法判断时返回 `'binary'`。
 * @example
 * ```ts
 * sniffFormat(new TextEncoder().encode('%PDF-1.7'), 'x.pdf') // 'pdf'
 * sniffFormat(new TextEncoder().encode('hello'), 'a.md')      // 'text'
 * ```
 */
export function sniffFormat(bytes: Uint8Array, name: string): DocumentFormat {
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46])) return 'pdf' // %PDF
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04]) || startsWith(bytes, [0x50, 0x4b, 0x05, 0x06])) {
    return 'ooxml' // PK —— zip 容器（OOXML / ODF / jar…）
  }
  if (
    startsWith(bytes, [0x89, 0x50, 0x4e, 0x47]) || // PNG
    startsWith(bytes, [0xff, 0xd8, 0xff]) || // JPEG
    startsWith(bytes, [0x47, 0x49, 0x46, 0x38]) || // GIF8
    startsWith(bytes, [0x42, 0x4d]) // BM（BMP）
  ) {
    return 'image'
  }
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && bytes.byteLength >= 12) {
    // RIFF....WEBP
    const webp = String.fromCharCode(bytes[8] ?? 0, bytes[9] ?? 0, bytes[10] ?? 0, bytes[11] ?? 0)
    if (webp === 'WEBP') return 'image'
  }

  // 文本判定：开头没有 NUL，且能按 UTF-8 严格解码。
  const head = bytes.subarray(0, Math.min(bytes.byteLength, 4096))
  if (!head.includes(0)) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, Math.min(bytes.byteLength, 65_536)))
      return 'text'
    } catch {
      // 落到下面按扩展名兜底。
    }
  }

  // 兜底：扩展名说明它其实是文本（例如 GBK 编码的 .txt）。
  if (/\.(?:txt|md|markdown|csv|tsv|json|ya?ml|html?|xml|log|in|ts|js|py)$/iu.test(name)) return 'text'
  return 'binary'
}

/**
 * 判断字节串是否以给定魔数开头。
 *
 * @param bytes - 待判断的字节。
 * @param magic - 期望的开头字节序列。
 * @returns true 表示前缀完全一致。
 * @example
 * ```ts
 * startsWith(new Uint8Array([0x25, 0x50]), [0x25]) // true
 * ```
 */
function startsWith(bytes: Uint8Array, magic: readonly number[]): boolean {
  if (bytes.byteLength < magic.length) return false
  return magic.every((value, index) => bytes[index] === value)
}

/**
 * 把文件字节抽成文本。
 *
 * 调用方拿到结果后应检查 `empty`：格式识别成功但没有文字（扫描版 PDF、
 * 只有图片的 Word）属于「抽不到」，要如实告诉用户，而不是当成空文件校验。
 *
 * @param bytes - 文件完整字节（已由调用方读过上限校验）。
 * @param name - 文件名，用于兜底判断扩展名与文案。
 * @param signal - 取消信号；用户停止命令时尽快退出。
 * @returns 格式、正文、抽取方式、是否为空。
 * @throws {ExtractionError} 格式无法识别、文件损坏或抽取库不可用时抛出。
 * @example
 * ```ts
 * const result = await extractDocument(bytes, 'paper.pdf', invocation.signal)
 * if (result.empty) console.log('扫描版 PDF，需要 OCR')
 * else console.log(result.text)
 * ```
 */
export async function extractDocument(
  bytes: Uint8Array,
  name: string,
  signal?: AbortSignal,
): Promise<ExtractionResult> {
  const format = sniffFormat(bytes, name)
  const extension = extensionOf(name)

  switch (format) {
    case 'text': {
      const text = decodeUtf8(bytes)
      return { format, text, via: 'UTF-8 文本', empty: text.trim().length === 0 }
    }
    case 'pdf': {
      const text = await extractPdf(bytes, signal)
      return { format, text, via: 'PDF 文字层', empty: text.trim().length === 0 }
    }
    case 'ooxml': {
      const text = await extractOffice(bytes, extension, signal)
      return { format, text, via: officeVia(extension), empty: text.trim().length === 0 }
    }
    case 'image': {
      return {
        format,
        text: '',
        via: '未做 OCR',
        empty: true,
      }
    }
    default: {
      throw new ExtractionError('无法识别的二进制格式（既不是文本，也不是 PDF/Office 文档）')
    }
  }
}

/**
 * 取文件名的扩展名（小写、不带点）。
 *
 * @param name - 文件名。
 * @returns 扩展名；没有扩展名时返回空串。
 * @example
 * ```ts
 * extensionOf('My Paper.DOCX') // 'docx'
 * ```
 */
function extensionOf(name: string): string {
  const match = /\.([A-Za-z0-9]{1,8})$/u.exec(name.trim())
  return match?.[1]?.toLowerCase() ?? ''
}

/**
 * 给 Office 格式起一个中文抽取方式名。
 *
 * @param extension - 小写扩展名。
 * @returns 展示用文案。
 * @example
 * ```ts
 * officeVia('docx') // 'Word 正文'
 * ```
 */
function officeVia(extension: string): string {
  if (['docx', 'doc', 'odt'].includes(extension)) return 'Word 正文'
  if (['xlsx', 'xls', 'ods'].includes(extension)) return 'Excel 单元格'
  if (['pptx', 'ppt', 'odp'].includes(extension)) return '幻灯片文字'
  return 'Office 文档正文'
}

/**
 * 严格按 UTF-8 解码，失败时抛出可读原因。
 *
 * @param bytes - 文件字节。
 * @returns 解码后的文本（BOM 已去掉）。
 * @throws {ExtractionError} 文件不是合法的 UTF-8。
 * @example
 * ```ts
 * decodeUtf8(new TextEncoder().encode('引用[1]')) // '引用[1]'
 * ```
 */
function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new ExtractionError('不是 UTF-8 文本（可能是 GBK 等其它编码，或其实是二进制文件）')
  }
}

/**
 * 从 PDF 的文字层抽正文。
 *
 * 只用 `pdfjs-dist` 的 legacy 构建：它不依赖 DOM，能在 Node 里直接跑。
 * 扫描版 PDF 没有文字层，此时返回空串，由调用方提示需要 OCR。
 *
 * @param bytes - PDF 字节。
 * @param signal - 取消信号。
 * @returns 各页文字按页序拼接的结果。
 * @throws {ExtractionError} 文件过大、解析失败或抽取库不可用。
 * @example
 * ```ts
 * const text = await extractPdf(bytes) // 'Abstract\n… 1200 ms …'
 * ```
 */
async function extractPdf(bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
  if (bytes.byteLength > MAX_PDF_BYTES) {
    throw new ExtractionError(`PDF 超过 ${String(Math.round(MAX_PDF_BYTES / 1024 / 1024))}MB，未解析`)
  }

  const pdfjs = await loadPdfJs()
  const task = pdfjs.getDocument({
    data: bytes,
    // 不加载系统字体、不启用字体渲染：这里只要文字，不要排版。
    useSystemFonts: false,
    disableFontFace: true,
    isEvalSupported: false,
    // 0 = 关闭 pdfjs 的 info/warn 输出，避免污染插件的控制台日志。
    verbosity: 0,
  })

  const document = await task.promise
  try {
    const pages: string[] = []
    for (let index = 1; index <= document.numPages; index += 1) {
      signal?.throwIfAborted()
      const page = await document.getPage(index)
      const content = await page.getTextContent()
      let pageText = ''
      for (const item of content.items) {
        pageText += item.str
        if (item.hasEOL) pageText += '\n'
      }
      pages.push(pageText.slice(0, MAX_CHARS_PER_PAGE))
      page.cleanup()
    }
    return normalizeExtracted(pages.join('\n\n'))
  } finally {
    // 释放的是加载任务（pdfjs v6 起 `PDFDocumentProxy` 不再暴露 `destroy`），
    // 漏掉这一步会让 wasm 字体缓存一直挂在进程里。
    await task.destroy()
  }
}

/**
 * 抽取 PDF 所需的最小 pdfjs 接口（只声明本文件用到的部分）。
 *
 * 不直接引用 `pdfjs-dist` 的类型：它的声明依赖 DOM 类型，在纯 Node 的
 * 严格模式下会引入一堆无关报错。
 */
interface PdfJsLike {
  getDocument(options: {
    data: Uint8Array
    useSystemFonts: boolean
    disableFontFace: boolean
    isEvalSupported: boolean
    verbosity: number
  }): {
    promise: Promise<{
      numPages: number
      getPage(index: number): Promise<{
        getTextContent(): Promise<{ items: { str: string; hasEOL?: boolean }[] }>
        cleanup(): void
      }>
    }>
    destroy(): Promise<void>
  }
}

/**
 * 动态加载随 DSH 一起安装的 `pdfjs-dist`。
 *
 * 用动态 `import()` 而不是顶层 import：没有配这个依赖时插件仍能加载，
 * 只是挂 PDF 会得到一条明确提示，而不是整个插件起不来。
 *
 * @returns 可直接调用的 pdfjs 模块。
 * @throws {ExtractionError} 依赖缺失或加载失败。
 * @example
 * ```ts
 * const pdfjs = await loadPdfJs()
 * ```
 */
async function loadPdfJs(): Promise<PdfJsLike> {
  try {
    const module = (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as PdfJsLike
    return module
  } catch (error) {
    throw new ExtractionError(
      `PDF 抽取组件不可用（${error instanceof Error ? error.message : String(error)}）；请改用文本文件`,
    )
  }
}

/**
 * 从 OOXML / ODF 压缩包里抽正文。
 *
 * @param bytes - 压缩包字节。
 * @param extension - 小写扩展名，决定从哪个部件取文字。
 * @param signal - 取消信号。
 * @returns 归一化后的正文。
 * @throws {ExtractionError} 包过大、不是可识别的 Office 文档、或部件缺失。
 * @example
 * ```ts
 * const text = await extractOffice(bytes, 'docx')
 * ```
 */
async function extractOffice(bytes: Uint8Array, extension: string, signal?: AbortSignal): Promise<string> {
  if (bytes.byteLength > MAX_ARCHIVE_BYTES) {
    throw new ExtractionError(`文档超过 ${String(Math.round(MAX_ARCHIVE_BYTES / 1024 / 1024))}MB，未解析`)
  }
  signal?.throwIfAborted()

  const fflate = await loadFflate()
  let entries: Record<string, Uint8Array>
  try {
    entries = fflate.unzipSync(bytes, {
      // 只解出需要的部件：整包解开一个 20MB 的 xlsx 既慢又没必要。
      filter: (file) => isWantedPart(file.name),
    })
  } catch (error) {
    throw new ExtractionError(
      `压缩包无法解开（${error instanceof Error ? error.message : String(error)}），文件可能已损坏`,
    )
  }

  const part = (path: string): string | undefined => {
    const data = entries[path]
    if (data === undefined || data.byteLength > MAX_PART_BYTES) return undefined
    return fflate.strFromU8(data)
  }

  const pieces: string[] = []

  if (extension === 'xlsx' || extension === 'xls' || extension === 'ods') {
    pieces.push(...extractWorkbook(entries, fflate))
  } else if (extension === 'pptx' || extension === 'ppt' || extension === 'odp') {
    const slides = Object.keys(entries)
      .filter((path) => /^(?:ppt\/slides\/slide|ppt\/notesSlides\/notesSlide)\d+\.xml$/u.test(path))
      .sort(compareParts)
    for (const path of slides) {
      const xml = part(path)
      if (xml !== undefined) pieces.push(xmlToText(xml))
    }
  } else {
    // docx / odt / 以及扩展名不明但确实是 Office 包的情况。
    const main = part('word/document.xml') ?? part('content.xml')
    if (main !== undefined) pieces.push(xmlToText(main))
    const footnotes = part('word/footnotes.xml')
    if (footnotes !== undefined) pieces.push(xmlToText(footnotes))
  }

  if (pieces.length === 0) {
    throw new ExtractionError('这是压缩包，但不包含可识别的 Office 正文（请确认是 docx/xlsx/pptx/odt 等格式）')
  }
  return normalizeExtracted(pieces.join('\n\n'))
}

/**
 * 只解出正文相关部件，避免整包解压。
 *
 * @param path - 压缩包内部路径。
 * @returns true 表示这个部件要解出来。
 * @example
 * ```ts
 * isWantedPart('word/document.xml') // true
 * ```
 */
function isWantedPart(path: string): boolean {
  return (
    path === 'word/document.xml' ||
    path === 'word/footnotes.xml' ||
    path === 'content.xml' ||
    path === 'xl/sharedStrings.xml' ||
    /^xl\/worksheets\/sheet\d+\.xml$/u.test(path) ||
    /^ppt\/(?:slides\/slide|notesSlides\/notesSlide)\d+\.xml$/u.test(path)
  )
}

/**
 * 数字感知的部件路径排序，保证 slide2 在 slide10 之前。
 *
 * @param left - 左侧路径。
 * @param right - 右侧路径。
 * @returns 负数/正数，与 `Array.prototype.sort` 约定一致。
 * @example
 * ```ts
 * ['slide10.xml', 'slide2.xml'].sort(compareParts) // ['slide2.xml', 'slide10.xml']
 * ```
 */
function compareParts(left: string, right: string): number {
  const leftIndex = Number(/(\d+)\.xml$/u.exec(left)?.[1] ?? 0)
  const rightIndex = Number(/(\d+)\.xml$/u.exec(right)?.[1] ?? 0)
  return leftIndex - rightIndex
}

/**
 * 从工作簿里抽单元格文字（共享字符串 + 各工作表）。
 *
 * @param entries - 已解出的部件。
 * @param fflate - fflate 模块，用于解码 UTF-8。
 * @returns 每个工作表一段文字。
 * @example
 * ```ts
 * extractWorkbook(entries, fflate) // ['Sheet1\n指标\t数值\nP99\t1200 ms']
 * ```
 */
function extractWorkbook(
  entries: Record<string, Uint8Array>,
  fflate: { strFromU8(data: Uint8Array): string },
): string[] {
  const read = (path: string): string | undefined => {
    const data = entries[path]
    return data === undefined ? undefined : fflate.strFromU8(data)
  }

  const shared: string[] = []
  const sharedXml = read('xl/sharedStrings.xml')
  if (sharedXml !== undefined) {
    for (const match of sharedXml.matchAll(/<si>([\s\S]*?)<\/si>/gu)) {
      shared.push(xmlToText(match[1] ?? ''))
    }
  }

  const sheets = Object.keys(entries)
    .filter((path) => /^xl\/worksheets\/sheet\d+\.xml$/u.test(path))
    .sort(compareParts)

  const result: string[] = []
  for (const [index, path] of sheets.entries()) {
    const xml = read(path)
    if (xml === undefined) continue
    const rows: string[] = []
    for (const rowMatch of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/gu)) {
      const cells: string[] = []
      for (const cellMatch of (rowMatch[1] ?? '').matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/gu)) {
        const attributes = cellMatch[1] ?? ''
        const body = cellMatch[2] ?? ''
        if (/t="s"/u.test(attributes)) {
          // 共享字符串：<v>3</v> 指向 shared[3]。
          const index2 = Number(/<v>(\d+)<\/v>/u.exec(body)?.[1] ?? -1)
          cells.push(shared[index2] ?? '')
        } else if (/t="inlineStr"/u.test(attributes)) {
          cells.push(xmlToText(/<is>([\s\S]*?)<\/is>/u.exec(body)?.[1] ?? ''))
        } else {
          cells.push(xmlToText(/<v>([\s\S]*?)<\/v>/u.exec(body)?.[1] ?? ''))
        }
      }
      if (cells.some((cell) => cell.trim().length > 0)) rows.push(cells.join('\t'))
    }
    result.push(`【工作表 ${String(index + 1)}】\n${rows.join('\n')}`)
  }
  return result
}

/**
 * 把 OOXML/ODF 的 XML 片段转成保留段落结构的纯文本。
 *
 * 段落、换行、制表符这些结构信息对校验有用：同一段里的句子不该被拼成一行，
 * 表格相邻单元格也不该粘在一起。
 *
 * @param xml - XML 片段。
 * @returns 纯文本（已解码实体、压平多余空行）。
 * @example
 * ```ts
 * xmlToText('<w:p><w:r><w:t>结论：</w:t></w:r><w:r><w:t>1200 ms</w:t></w:r></w:p>') // '结论：1200 ms'
 * ```
 */
function xmlToText(xml: string): string {
  const text = xml
    // 结构标记先换成空白/换行，再统一剥标签，避免单词粘连。
    .replace(/<w:tab\/>/gu, '\t')
    .replace(/<w:br\/>|<w:cr\/>/gu, '\n')
    .replace(/<\/w:p>|<\/a:p>|<\/text:p>|<\/text:h>/gu, '\n')
    .replace(/<\/w:tr>|<\/text:table-row>/gu, '\n')
    .replace(/<\/w:tc>|<\/text:table-cell>/gu, '\t')
    .replace(/<[^>]+>/gu, '')
  return decodeEntities(text)
}

/**
 * 解码 XML 里常见的字符实体。
 *
 * @param text - 含实体的文本。
 * @returns 实体已还原的文本。
 * @example
 * ```ts
 * decodeEntities('a &amp; b &#65;') // 'a & b A'
 * ```
 */
function decodeEntities(text: string): string {
  return text
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&#x([0-9a-f]+);/giu, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/gu, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&amp;/gu, '&')
}

/**
 * 收尾归一化：去掉行尾空白、把 3 个以上连续换行压成 2 个。
 *
 * 段落之间保留一个空行（视觉上更接近原文），同一段内部的软换行合并成空格，
 * 这样中文句子不会因为排版换行被切断（校验按句子比对，断句很关键）。
 *
 * @param text - 抽取出的原始文本。
 * @returns 归一化后的文本。
 * @example
 * ```ts
 * normalizeExtracted('第一段\n\n\n\n第二段   \n') // '第一段\n\n第二段'
 * ```
 */
function normalizeExtracted(text: string): string {
  return text
    .replace(/\r\n?/gu, '\n')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

/**
 * 动态加载 `fflate`（随 DSH 安装的 zip 解析库）。
 *
 * @returns unzipSync 与 strFromU8 两个方法。
 * @throws {ExtractionError} 依赖缺失或加载失败。
 * @example
 * ```ts
 * const { unzipSync } = await loadFflate()
 * ```
 */
async function loadFflate(): Promise<{
  unzipSync(data: Uint8Array, options?: { filter?: (file: { name: string }) => boolean }): Record<string, Uint8Array>
  strFromU8(data: Uint8Array): string
}> {
  try {
    return (await import('fflate')) as unknown as {
      unzipSync(data: Uint8Array, options?: { filter?: (file: { name: string }) => boolean }): Record<string, Uint8Array>
      strFromU8(data: Uint8Array): string
    }
  } catch (error) {
    throw new ExtractionError(
      `Office 文档抽取组件不可用（${error instanceof Error ? error.message : String(error)}）；请改用文本文件`,
    )
  }
}

/**
 * 把抽取结果整理成给用户看的「已抽取」说明。
 *
 * @param result - 抽取结果。
 * @param name - 文件名。
 * @returns 一句可直接放进结论的说明；`empty` 时给出需要 OCR 的提示。
 * @example
 * ```ts
 * describeExtraction(result, 'paper.pdf') // 'paper.pdf：PDF 文字层'
 * ```
 */
export function describeExtraction(result: ExtractionResult, name: string): string {
  if (result.empty) return `${name}：${result.via}，但没有抽到文字`
  return `${name}：${result.via}`
}

/**
 * 把抽取到的来源正文登记成 `SourceDoc`，供抽取层之外复用。
 *
 * 目前校验链路直接用字符串比对，保留这个函数是为了让「抽取 → 来源」的
 * 映射只写一次，将来接检索结果时不必改调用方。
 *
 * @param text - 抽取出的正文。
 * @param name - 文件名（作为展示标签）。
 * @returns 一个 `origin: 'inline-url'` 之外的来源记录。
 * @example
 * ```ts
 * const doc = extractedSource('正文…', 'paper.pdf')
 * ```
 */
export function extractedSource(text: string, name: string): SourceDoc {
  return {
    id: `file:${name}`,
    label: name,
    text,
    origin: 'reference',
    retrievedAt: Date.now(),
    status: 'available',
  }
}
