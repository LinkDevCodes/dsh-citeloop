/**
 * 纯文本工具集：句子切分、中英文分词、覆盖率/Jaccard、HTML 清洗、数字与实体抽取。
 *
 * 设计约束：
 * 1. 不依赖任何宿主运行期模块（对 `ContentBlock` 只有 type-only 依赖，编译期擦除），
 *    因此 scripts/selftest.ts 可以脱离 harness 直接加载本文件做单测。
 * 2. 全部函数无副作用、不读全局状态，便于在决策层复用同一套口径。
 *
 * 流水线位置：本文件属于 **L2 解析层** 的基础设施（把消息展平、切句、抓取后清洗正文），
 * 同时被 **L3 验证层** 复用（词元覆盖率、数字/实体锚点、Jaccard 熔断判定）。
 * 它只做机械的文本处理，不包含任何“是否可信”的结论。
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'

/** 英文停用词：算覆盖率时剔除，避免 "the / with / study" 这类词制造虚假重叠。 */
const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'than', 'so', 'of', 'in', 'on', 'at', 'to',
  'for', 'from', 'by', 'with', 'without', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'this', 'that', 'these', 'those', 'it', 'its', 'they', 'them', 'their', 'we', 'our', 'you', 'your',
  'he', 'she', 'his', 'her', 'i', 'me', 'my', 'not', 'no', 'yes', 'can', 'could', 'should', 'would',
  'may', 'might', 'must', 'will', 'shall', 'do', 'does', 'did', 'has', 'have', 'had', 'also', 'such',
  'which', 'who', 'whom', 'whose', 'when', 'where', 'why', 'how', 'all', 'any', 'both', 'each', 'more',
  'most', 'other', 'some', 'such', 'only', 'own', 'same', 'too', 'very', 'just', 'about', 'after',
  'before', 'during', 'over', 'under', 'between', 'into', 'through', 'there', 'here', 'however',
])

/**
 * 中文单字停用词（虚词、量词、常见后缀）。
 *
 * ICU 分词会把不少复合词拆成单字（`耗时` → `耗`+`时`），所以这里只收
 * “单独出现时不承载信息”的字；其余连续单字会在 {@link collectWords} 里合并回词，
 * 避免出现 `在酸` `性介` `质中` 这类不成词的碎片。
 */
const HAN_STOPWORDS = new Set(
  ('的了着过是在和与及或而也有这那其之为对从被把并等中上下个我你他她它不'
    + '于由以就都也很更最可能将已经还但且因此若如则么什怎样些时版约性化者第秒条目页度值种该此每各'
    + '用对把被让给向从按照关于通过进行以及')
    .split(''),
)

/** 一句话连同它在原文里的位置。 */
export interface Sentence {
  /** 句子文本（已 trim，不含尾部的断句符）。 */
  readonly text: string
  /** 句子在原文中的起始偏移（含）。 */
  readonly start: number
  /** 句子在原文中的结束偏移（不含）。 */
  readonly end: number
}

/**
 * 把模型输出的 ContentBlock[] 展平成纯文本。
 * 只拼接 text 块：图片/文件块对“引用-来源”比对没有直接价值，
 * 且它们的占位文本会污染关键词覆盖率。
 *
 * @param content - 助手消息的内容块数组，按原顺序处理；非 text 块会被跳过。
 * @returns 以换行连接的纯文本；没有 text 块时返回空串。
 * @example
 * ```ts
 * import type { ContentBlock } from '@deepseek-ai/dsh-llm'
 * import { blocksToText } from './text'
 * const blocks = [
 *   { type: 'text', text: '甲' },
 *   { type: 'text', text: '乙' },
 * ] as unknown as ContentBlock[]
 * blocksToText(blocks) // => '甲\n乙'
 * ```
 */
export function blocksToText(content: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of content) {
    if (block.type === 'text') parts.push(block.text)
  }
  return parts.join('\n')
}

/**
 * NFKC 规范化 + 小写，作为所有字符串比对的统一入口。
 *
 * 全角/半角、兼容字符先折叠成同一形态（`ＧＰＴ` → `GPT`），再做大小写归一，
 * 避免“看起来一样”的两段文本在覆盖率里被判成不同词元。
 *
 * @param input - 任意原始文本，允许为空串。
 * @returns 规范化后的小写文本，长度可能与原文不同。
 * @example
 * ```ts
 * import { normalizeText } from './text'
 * normalizeText('ＧＰＴ-4') // => 'gpt-4'
 * normalizeText('BERT') // => 'bert'
 * ```
 */
export function normalizeText(input: string): string {
  return input.normalize('NFKC').toLowerCase()
}

/**
 * 句子切分。
 *
 * 断句符：中文句号/问号/叹号/分号、空行、列表项起始位置，以及
 * 「英文句点 + 空白 + 大写/数字/引号」。英文句点必须跟空白和大写才断句，
 * 避免把 `v1.2`、`e.g.`、`3.5` 切断。
 *
 * **单个换行不断句**：从 PDF、网页或邮件里粘贴的段落常带硬换行，
 * 若按换行切分，一句完整的话会被拆成两个半句（“……延迟为” + “1200ms。”），
 * 两半各自去比对都找不到依据，于是整句被误判为无支撑。
 * 这里只把空行（段落边界）与列表项开头当作断点，其余换行视为排版换行。
 *
 * @param text - 草稿全文；允许为空串。
 * @returns 非空句子数组，偏移基于原文（断句符本身不计入句子）。
 * @example
 * ```ts
 * import { splitSentences } from './text'
 * splitSentences('第一句。第二句！')
 * // => [{ text: '第一句', start: 0, end: 3 }, { text: '第二句', start: 4, end: 7 }]
 * ```
 */
/**
 * 断句：中英文终止标点、空行、列表项起始位置。
 *
 * **单个换行不断句**：从 PDF、网页或邮件里粘贴的段落常带硬换行，
 * 若按换行切分，一句完整的话会被拆成两个半句（“……延迟为” + “1200ms。”），
 * 两半各自去比对都找不到依据，于是整句被误判为无支撑。
 * 这里只把空行（段落边界）与列表项开头当作断点，其余换行视为排版换行。
 *
 * @param text - 草稿全文；允许为空串。
 * @returns 非空句子数组，偏移基于原文（断句符本身不计入句子）；句内可能保留换行。
 * @example
 * ```ts
 * import { splitSentences } from './text'
 * splitSentences('第一句。第二句！')
 * // => [{ text: '第一句', start: 0, end: 3 }, { text: '第二句', start: 4, end: 7 }]
 * splitSentences('该服务延迟为\n1200ms。') // => 一个句子，而不是两个
 * ```
 */
export function splitSentences(text: string): Sentence[] {
  const pattern = /[。！？；!?;]+|\n[ \t]*\n|\n(?=[ \t]*(?:[-*+•]|\d+[.)])[ \t])|\.[ \t]+(?=[A-Z0-9“"（(])/g
  const sentences: Sentence[] = []
  let cursor = 0
  /**
   * 把 `[start, end)` 切片裁剪后写入结果，偏移跟随 trim 调整。
   *
   * @param start - 切片在原文中的起始偏移（含）。
   * @param end - 切片在原文中的结束偏移（不含）。
   * @returns 无返回值。
   */
  const push = (start: number, end: number): void => {
    const raw = text.slice(start, end)
    const trimmed = raw.trim()
    if (trimmed.length === 0) return
    // 偏移要跟着 trim 调整，否则引用绑定会错位。
    const leading = raw.length - raw.trimStart().length
    sentences.push({ text: trimmed, start: start + leading, end: start + leading + trimmed.length })
  }
  for (const match of text.matchAll(pattern)) {
    const index = match.index
    push(cursor, index)
    cursor = index + match[0].length
  }
  push(cursor, text.length)
  return sentences
}

/** 英文词元：字母开头，允许内部出现数字、加号、井号、点、连字符（如 `gpt-4`、`c++`、`bert-base`）。 */
const LATIN_WORD = /[a-z][a-z0-9+#._-]*/g
/** 连续汉字片段。 */
const HAN_RUN = /\p{Script=Han}+/gu
/** 纯数字词元（数字由锚点专项比对，不走关键词）。 */
const NUMBER_ONLY = /^\d+$/u

/** 分段器缓存：`null` 表示尚未初始化，`undefined` 表示运行环境不支持。 */
let wordSegmenter: Intl.Segmenter | undefined | null = null

/**
 * 取一个按**词**切分的分段器（中文按词、英文按词）。
 *
 * 为什么不再用二元组：bigram 会把「酸性介质中」切成 `在酸/酸性/性介/介质/质中/于`，
 * 报告里就会出现不成词的碎片，用户无法判断到底缺了什么。`Intl.Segmenter`
 * 是 Node 内置的 ICU 分词，中文得到的是「酸性」「介质」这样的整词，且零依赖。
 *
 * @returns 分段器；运行环境缺少 `Intl.Segmenter` 时返回 `undefined`。
 */
function getSegmenter(): Intl.Segmenter | undefined {
  if (wordSegmenter !== null) return wordSegmenter
  try {
    wordSegmenter = typeof Intl.Segmenter === 'function'
      ? new Intl.Segmenter(['zh-Hans', 'en'], { granularity: 'word' })
      : undefined
  } catch {
    wordSegmenter = undefined
  }
  return wordSegmenter
}

/** 单个汉字是否属于“不承载信息”的字（虚词、量词、常见后缀）。 */
function isStopChar(char: string): boolean {
  return HAN_STOPWORDS.has(char)
}

/**
 * 把 ICU 分词结果整理成关键词。
 *
 * ICU 对中文复合词经常拆成单字（`耗时` → `耗`+`时`、`插件` → `插`+`件`），
 * 因此把**连续的非虚词单字**合并回一个词（最多三个字），再丢掉剩下的单字。
 * 这样既不会留下 `性介` `质中` 这类碎片，也不会把 `耗时` 拆成两个无意义的字。
 *
 * @param pieces - 分词器给出的词片段（已小写）。
 * @returns 关键词列表。
 */
function collectWords(pieces: readonly string[]): string[] {
  const tokens: string[] = []
  /** 统一过滤：纯数字、英文停用词、全虚词组成的片段都不进关键词表。 */
  const push = (word: string): void => {
    if (word.length === 0) return
    if (NUMBER_ONLY.test(word)) return
    if (/^[a-z]/u.test(word)) {
      if (!STOPWORDS.has(word)) tokens.push(word)
      return
    }
    // 整词都由虚词字组成（`中的`、`这个`）时没有信息量。
    if ([...word].every((char) => isStopChar(char))) return
    tokens.push(word)
  }
  let index = 0
  while (index < pieces.length) {
    const current = pieces[index] ?? ''
    if (current.length === 1 && /\p{Script=Han}/u.test(current) && !isStopChar(current)) {
      let merged = current
      let next = index + 1
      while (
        merged.length < 3
        && next < pieces.length
        && (pieces[next] ?? '').length === 1
        && /\p{Script=Han}/u.test(pieces[next] ?? '')
        && !isStopChar(pieces[next] ?? '')
      ) {
        merged += pieces[next] ?? ''
        next += 1
      }
      push(merged)
      index = next
      continue
    }
    if (!(current.length === 1 && /\p{Script=Han}/u.test(current))) push(current)
    index += 1
  }
  return tokens
}

/**
 * 分词：中文按词、英文按词（使用内置 ICU 分词器）。
 *
 * 退化为二元组只在没有 `Intl.Segmenter` 的老环境里发生——那时宁可召回高一点，
 * 也不能因为缺少分词能力直接判「来源无支撑」。
 *
 * @param text - 任意文本（草稿句或来源正文）。
 * @returns 词元数组；大小写已归一并含重复，调用方按需用 {@link uniqueTokens} 去重。
 * @example
 * ```ts
 * import { tokenize } from './text'
 * tokenize('the study of BERT') // => ['study', 'bert']
 * tokenize('酸性介质中的稳定性') // => ['酸性', '介质', '稳定性']
 * ```
 */
export function tokenize(text: string): string[] {
  // 汉字 + 大写字母开头的术语（`维生素C`、`布洛芬A`）要先认出来：
  // 分词器会把它们拆成 `维生素` + `c`，拆开后就只是两个普通词，
  // 无法表达“这是一个专有名词，必须整体出现在来源里”。
  const compounds = new Set(compoundTerms(text).map((term) => term.toLowerCase()))
  const normalized = normalizeText(text)
  const segmenter = getSegmenter()
  if (segmenter !== undefined) {
    const pieces: string[] = []
    for (const piece of segmenter.segment(normalized)) {
      if (!piece.isWordLike) continue
      pieces.push(piece.segment.toLowerCase())
    }
    return mergeCompounds(collectWords(pieces), compounds)
  }
  const tokens: string[] = []
  for (const match of normalized.matchAll(LATIN_WORD)) {
    const word = match[0].replace(/[._-]+$/, '')
    if (word.length < 2 || STOPWORDS.has(word)) continue
    tokens.push(word)
  }
  for (const match of normalized.matchAll(HAN_RUN)) {
    const run = match[0]
    if (run.length === 1) {
      if (!HAN_STOPWORDS.has(run)) tokens.push(run)
      continue
    }
    for (let index = 0; index + 1 < run.length; index += 1) {
      const bigram = run.slice(index, index + 2)
      if (HAN_STOPWORDS.has(bigram[0] ?? '') && HAN_STOPWORDS.has(bigram[1] ?? '')) continue
      tokens.push(bigram)
    }
  }
  return mergeCompounds(tokens, compounds)
}

/** 汉字 + 拉丁字母组成的术语：`维生素C`、`布洛芬A`、`白细胞介素G`。 */
const MIXED_TERM = /([\p{Script=Han}]{2,4})([A-Z][A-Za-z0-9]*(?:[-–][A-Za-z0-9]+)*)/gu
/** 术语里的汉字部分：2~8 个字，且都是汉字。 */
const HAN_TERM = /^[\p{Script=Han}]{2,8}$/u
/** 术语里的拉丁字母部分：必须大写字母开头（`C`、`B1`、`IL-6`）。 */
const LATIN_TERM = /^[A-Z][A-Za-z0-9]*(?:[-–][A-Za-z0-9]+)*$/u

/**
 * 找出文本里“汉字 + 大写字母”的复合术语。
 *
 * 只收大写字母开头的（`维生素C` 收，`测试abc` 不收）：小写英文多半是普通词或变量名，
 * 当成专名会把正常句子误判成“来源里缺专名”。
 *
 * 用分词器判断汉字部分在哪里结束：正则做不到——贪婪匹配会把 `测定维生素C`
 * 整个当成汉字前缀（`[\p{Script=Han}]{1,8}` 会一直吃到 `维` 之前），
 * 而实际术语只有 `维生素C`。
 *
 * @param text - 原始文本（不要先转小写，否则认不出大写字母）。
 * @returns 术语串列表（保持原文写法，可能重复）。
 * @example
 * ```ts
 * compoundTerms('维生素C 与维生素B1') // => ['维生素C', '维生素B1']
 * compoundTerms('测定维生素C的含量') // => ['维生素C']
 * ```
 */
function compoundTerms(text: string): string[] {
  const terms: string[] = []
  const segmenter = getSegmenter()
  if (segmenter === undefined) {
    // 没有分词器时退化为“最多 4 个汉字前缀”，宁可少认也不要多认。
    for (const match of text.matchAll(MIXED_TERM)) terms.push(`${match[1] ?? ''}${match[2] ?? ''}`)
    return terms
  }
  let previous: { segment: string; end: number } | undefined
  for (const piece of segmenter.segment(text)) {
    const segment = piece.segment
    if (previous !== undefined) {
      const gap = text.slice(previous.end, piece.index)
      const previousTerm = previous.segment.trim()
      const currentTerm = segment.trim()
      if (HAN_TERM.test(previousTerm) && LATIN_TERM.test(currentTerm) && /^\s*$/u.test(gap)) {
        terms.push(`${previousTerm}${currentTerm}`)
      }
    }
    previous = { segment, end: piece.index + segment.length }
  }
  return terms
}

/**
 * 把被分词器拆开的复合术语合回一个词元。
 *
 * @param tokens - 普通分词结果（已小写）。
 * @param compounds - 小写的复合术语集合。
 * @returns 合并后的词元列表。
 * @example
 * ```ts
 * mergeCompounds(['维生素', 'c', '酸性'], new Set(['维生素c'])) // => ['维生素c', '酸性']
 * ```
 */
function mergeCompounds(tokens: readonly string[], compounds: ReadonlySet<string>): string[] {
  if (compounds.size === 0) return [...tokens]
  const merged: string[] = []
  let index = 0
  while (index < tokens.length) {
    let matched = false
    // 术语最多跨 4 个词元（`维生素` + `c`、`白细胞` + `介素` + `g`）。
    for (let size = 4; size >= 2; size -= 1) {
      if (index + size > tokens.length) continue
      const candidate = tokens.slice(index, index + size).join('')
      if (!compounds.has(candidate)) continue
      merged.push(candidate)
      index += size
      matched = true
      break
    }
    if (!matched) {
      merged.push(tokens[index] ?? '')
      index += 1
    }
  }
  return merged
}

/** 判断运行环境是否提供按词分词（自测与报告里用它说明比对方式）。 */
export function hasWordSegmenter(): boolean {
  return getSegmenter() !== undefined
}

/**
 * 求「陈述的词在来源里连续出现了多长一段」。
 *
 * 关键词覆盖率高只说明**词都在**，不代表它们连成了同一句话：来源可能只是各处出现过
 * 这些词。这里找陈述中被来源**连续**包含的最长词序，用来区分「同义复述」与「拼凑」。
 *
 * @param claimTokens - 陈述的词序列（保留顺序与重复）。
 * @param sourceTokens - 来源的词序列（保留顺序与重复）。
 * @returns 最长连续片段包含的词数（0 表示一个词都没连上）。
 * @example
 * ```ts
 * import { longestTokenSpan } from './text'
 * longestTokenSpan(['酸性', '介质', '中'], ['酸性', '介质', '中']) // => 3
 * longestTokenSpan(['酸性', '介质', '中'], ['酸性', '碱', '介质', '中']) // => 2
 * ```
 */
export function longestTokenSpan(
  claimTokens: readonly string[],
  sourceTokens: readonly string[],
): number {
  if (claimTokens.length === 0 || sourceTokens.length === 0) return 0
  const positions = new Map<string, number[]>()
  sourceTokens.forEach((token, index) => {
    const bucket = positions.get(token)
    if (bucket === undefined) positions.set(token, [index])
    else bucket.push(index)
  })
  let best = 0
  for (let start = 0; start < claimTokens.length; start += 1) {
    const candidates = positions.get(claimTokens[start] ?? '')
    if (candidates === undefined) continue
    for (const position of candidates) {
      let run = 0
      while (
        start + run < claimTokens.length
        && position + run < sourceTokens.length
        && claimTokens[start + run] === sourceTokens[position + run]
      ) {
        run += 1
      }
      if (run > best) best = run
    }
  }
  return best
}

/**
 * 去重（保留首次出现顺序），让覆盖率按“词元种类”而不是“出现次数”计算。
 *
 * @param tokens - 可能含重复的词元列表。
 * @returns 去重后的词元数组，顺序为首次出现顺序。
 * @example
 * ```ts
 * import { uniqueTokens } from './text'
 * uniqueTokens(['b', 'a', 'b']) // => ['b', 'a']
 * ```
 */
export function uniqueTokens(tokens: readonly string[]): string[] {
  return [...new Set(tokens)]
}

/** 覆盖率统计结果。 */
export interface Coverage {
  /** 陈述词元中有多少比例出现在来源里（0~1）。 */
  readonly coverage: number
  /** 命中的词元。 */
  readonly shared: readonly string[]
  /** 未命中的词元（反馈包里点名用）。 */
  readonly missing: readonly string[]
  /** 陈述的有效词元数；过少时不应据此下结论。 */
  readonly claimTokens: number
}

/**
 * 关键词覆盖率：`|陈述词元 ∩ 来源词元| / |陈述词元|`。
 *
 * 用覆盖率而不是 Jaccard：来源通常比陈述长得多，Jaccard 会被来源长度稀释，
 * 导致“高度相关的长文档”反而得分很低。
 *
 * @param claim - 陈述句（通常是单元的 `prose`）。
 * @param source - 来源正文（已清洗、已截断）。
 * @returns 覆盖率（0~1）与命中/缺失词元；陈述无有效词元时覆盖率记为 1。
 * @example
 * ```ts
 * import { coverageOf } from './text'
 * const r = coverageOf('gpt-4 improves retrieval', 'retrieval with gpt-4 works')
 * r.coverage // => 0.6666666666666666（命中 gpt-4 与 retrieval，共 3 个词元）
 * r.missing // => ['improves']
 * ```
 */
export function coverageOf(claim: string, source: string): Coverage {
  const claimTokens = uniqueTokens(tokenize(claim))
  const sourceTokens = new Set(tokenize(source))
  const shared = claimTokens.filter((token) => sourceTokens.has(token))
  const missing = claimTokens.filter((token) => !sourceTokens.has(token))
  return {
    coverage: claimTokens.length === 0 ? 1 : shared.length / claimTokens.length,
    shared,
    missing,
    claimTokens: claimTokens.length,
  }
}

/**
 * 归一化后的对照视图：去掉空白、统一全半角与引号、转小写。
 *
 * 这里的关键是**不切词**：语义完整性要求把“整段话”当作一个字段来比对，
 * 一旦按空格切分，`gpt-4 turbo` 与 `gpt-4turbo`、`1 200` 与 `1200`
 * 就会互相找不到，中文短语更是会被空格和换行撕碎。
 *
 * @param input - 任意文本。
 * @returns `text` 为归一化后的串，`map[i]` 是 `text[i]` 在原文里的下标（UTF-16）。
 * @example
 * ```ts
 * const view = matchView('延迟 1200 ms')
 * view.text // '延迟1200ms'
 * ```
 */
function matchView(input: string): { text: string; map: number[] } {
  let text = ''
  const map: number[] = []
  let index = 0
  for (const char of input) {
    const code = char.codePointAt(0) ?? 0
    // 全角 ASCII 折回半角；中文引号、破折号统一成 ASCII 版本。
    let folded = char
    if (code >= 0xff01 && code <= 0xff5e) folded = String.fromCodePoint(code - 0xfee0)
    else if (char === '\u3000') folded = ' '
    else if ('“”„‟'.includes(char)) folded = '"'
    else if ('‘’'.includes(char)) folded = "'"
    else if ('–—'.includes(char)) folded = '-'
    for (const piece of folded.toLowerCase()) {
      // 空白一律丢弃：这样“1 200 ms”与“1200ms”会被当作同一串。
      if (/\s/u.test(piece)) continue
      text += piece
      // 代理对占两个 UTF-16 单元，两个单元都指回同一个原文下标。
      for (let unit = 0; unit < piece.length; unit += 1) map.push(index)
    }
    index += char.length
  }
  return { text, map }
}

/**
 * 语义片段的原文匹配结果。
 */
export interface QuoteMatch {
  /** 来源原文里的片段（保留原始大小写与换行）。 */
  readonly quote: string
  /** 归一化后命中的字符数（越长说明越“逐字对应”）。 */
  readonly length: number
  /** 片段在来源原文中的起始偏移。 */
  readonly start: number
  /** 片段在来源原文中的结束偏移（不含）。 */
  readonly end: number
}

/**
 * 在来源里寻找与陈述**逐字对应**的片段（不按空格切词）。
 *
 * 做法：把两边都归一化成“去空白、统一宽窄与引号、小写”的长串，
 * 在来源串上建 16 字 n-gram 索引，再看陈述里是否有同样的 n-gram；
 * 命中后向两侧扩展成最长公共片段，再映射回原文取原样文本。
 *
 * @param claim - 陈述正文（通常是单元的 `prose`）。
 * @param source - 来源正文。
 * @param minLength - 认定的最短匹配长度（归一化字符数），默认 8。
 * @returns 命中时返回原文片段；没有足够长的公共片段时返回 `undefined`。
 * @example
 * ```ts
 * findQuote('该服务 P99 延迟为 1200ms', '压测结论：该服务 P99 延迟为 1200 ms，……')
 * // => { quote: '该服务 P99 延迟为 1200 ms', length: 18, start: 5, end: 23 }
 * ```
 */
/** 是否属于“词内字符”（字母、数字、汉字），用来避免把词切成两半。 */
function isWordChar(char: string): boolean {
  return /[\p{L}\p{N}]/u.test(char)
}

export function findQuote(claim: string, source: string, minLength = 8): QuoteMatch | undefined {
  const left = matchView(claim)
  const right = matchView(source)
  if (left.text.length < minLength || right.text.length < minLength) return undefined

  // 由长到短试锚点：先 16 字（长片段最可信），不行再降到 12、8。
  // 不能用固定窗口——陈述里往往夹着“详见附录”这类来源中没有的尾巴，
  // 公共片段可能只有十几字，窗口定得太大就整条漏掉。
  const sizes = [16, 12, 8].filter((size) => size >= minLength)
  if (!sizes.includes(minLength)) sizes.push(minLength)

  let best: { start: number; length: number } | undefined
  for (const windowSize of sizes) {
    if (left.text.length < windowSize || right.text.length < windowSize) continue
    const index = new Map<string, number>()
    for (let start = 0; start + windowSize <= right.text.length; start += 1) {
      const gram = right.text.slice(start, start + windowSize)
      if (!index.has(gram)) index.set(gram, start)
    }
    for (let start = 0; start + windowSize <= left.text.length; start += 1) {
      const found = index.get(left.text.slice(start, start + windowSize))
      if (found === undefined) continue
      // 两侧扩展，得到最长公共片段。
      let offset = 0
      while (start - offset - 1 >= 0 && found - offset - 1 >= 0
        && left.text[start - offset - 1] === right.text[found - offset - 1]) offset += 1
      let tail = 0
      while (start + windowSize + tail < left.text.length
        && found + windowSize + tail < right.text.length
        && left.text[start + windowSize + tail] === right.text[found + windowSize + tail]) tail += 1
      const length = windowSize + offset + tail
      if (length >= minLength && (best === undefined || length > best.length)) {
        best = { start: found - offset, length }
      }
    }
    // 这一档已经找到足够长的片段时不必再降窗口。
    if (best !== undefined && best.length >= 12) break
  }
  if (best === undefined) return undefined

  const first = right.map[best.start]
  const last = right.map[best.start + best.length - 1]
  if (first === undefined || last === undefined) return undefined
  // 归一化会把空白去掉，这里的边界可能落在一个词中间（`延迟为 1` 其实来自 `1500`）。
  // 显示半截数字会让人误以为来源就是这么写的，所以把结尾退到词边界上。
  let end = last + 1
  while (end - 1 > first && isWordChar(source.charAt(end - 1)) && isWordChar(source.charAt(end))) {
    end -= 1
  }
  if (source.slice(first, end).trim().length < minLength) end = last + 1
  return {
    quote: source.slice(first, end).trim(),
    length: best.length,
    start: first,
    end,
  }
}

/**
 * 两个词元集合的 Jaccard 相似度，用于「连续两次失败单元是否几乎没变」的熔断判定。
 *
 * @param left - 上一次失败的单元词元（通常已去重）。
 * @param right - 本次失败的单元词元（通常已去重）。
 * @returns 交集/并集（0~1）；两边都为空时记为 1（视为完全重合）。
 * @example
 * ```ts
 * import { jaccard } from './text'
 * jaccard(['a', 'b'], ['b', 'c']) // => 0.3333333333333333
 * jaccard([], []) // => 1
 * ```
 */
export function jaccard(left: readonly string[], right: readonly string[]): number {
  if (left.length === 0 && right.length === 0) return 1
  const a = new Set(left)
  const b = new Set(right)
  let intersection = 0
  for (const token of a) {
    if (b.has(token)) intersection += 1
  }
  const union = a.size + b.size - intersection
  return union === 0 ? 0 : intersection / union
}

/**
 * 取出现频率最高的 k 个词元（同频按字典序，保证结果确定、可复现）。
 *
 * @param tokens - 词元列表，允许含重复（频率即出现次数）。
 * @param k - 最多返回的个数，非负整数；超过去重后总数时返回全部。
 * @returns 按频率降序、同频按字典序升序排列的前 k 个词元。
 * @example
 * ```ts
 * import { topTokens } from './text'
 * topTokens(['b', 'a', 'b', 'c', 'a', 'b'], 2) // => ['b', 'a']
 * ```
 */
export function topTokens(tokens: readonly string[], k: number): string[] {
  const counts = new Map<string, number>()
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1)
  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, k)
    .map(([token]) => token)
}

/**
 * 判断一段响应体是否像 HTML。
 *
 * 只嗅探前 2000 个字符：既够快，也避免被一篇长文正文里的 `<div` 字样误判；
 * 用它决定要不要走 {@link stripHtml}。
 *
 * @param input - 抓取回来的响应体（可能是 HTML，也可能是纯文本）。
 * @returns 像 HTML 返回 `true`，否则 `false`。
 * @example
 * ```ts
 * import { looksLikeHtml } from './text'
 * looksLikeHtml('<!doctype html><html><body>hi</body></html>') // => true
 * looksLikeHtml('纯文本正文') // => false
 * ```
 */
export function looksLikeHtml(input: string): boolean {
  return /<\/?(?:html|body|div|p|span|article|main|head|meta|title)[\s>/]|<!doctype/i.test(input.slice(0, 2000))
}

/** 常见 HTML 实体 → 字符。 */
const HTML_ENTITIES: Record<string, string> = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&#x27;': "'",
  '&mdash;': '—',
  '&ndash;': '–',
  '&hellip;': '…',
  '&ldquo;': '“',
  '&rdquo;': '”',
  '&lsquo;': '‘',
  '&rsquo;': '’',
  '&times;': '×',
}

/**
 * 把 HTML 压成可比对的纯文本。
 *
 * 去掉 script/style/noscript/注释（它们会带入与正文无关的关键词，直接污染覆盖率），
 * 反转义常见实体，标签替换成空格，最后折叠空白。
 *
 * @param input - 原始 HTML 字符串。
 * @returns 去除标签与实体、空白已折叠的纯文本。
 * @example
 * ```ts
 * import { stripHtml } from './text'
 * stripHtml('<p>Hello&nbsp;<b>World</b></p>') // => 'Hello World'
 * ```
 */
export function stripHtml(input: string): string {
  let text = input
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
  for (const [entity, replacement] of Object.entries(HTML_ENTITIES)) {
    text = text.split(entity).join(replacement)
  }
  text = text.replace(/&#(\d+);/g, (_match, code: string) => String.fromCharCode(Number(code)))
  return collapseWhitespace(text)
}

/**
 * 折叠连续空白为单个空格并 trim。
 *
 * 换行被保留为单个换行（不压成空格），因为段落边界对切句仍有用。
 *
 * @param input - 任意文本。
 * @returns 空格已折叠、首尾已 trim 的文本。
 * @example
 * ```ts
 * import { collapseWhitespace } from './text'
 * collapseWhitespace('a   b\n\n\nc') // => 'a b\nc'
 * ```
 */
export function collapseWhitespace(input: string): string {
  return input.replace(/[\t\f\v ]+/g, ' ').replace(/ *\n+ */g, '\n').replace(/\n{2,}/g, '\n').trim()
}

/**
 * 按字符数截断，尾部加省略号。来源正文必须截断，否则超长页面会拖垮验证耗时。
 *
 * @param input - 原始文本。
 * @param max - 允许的最大字符数（含省略号），非负整数。
 * @returns 长度不超过 `max` 的文本；未超长时原样返回。
 * @example
 * ```ts
 * import { truncate } from './text'
 * truncate('abcdef', 4) // => 'abc…'
 * truncate('abc', 4) // => 'abc'
 * ```
 */
export function truncate(input: string, max: number): string {
  if (input.length <= max) return input
  return `${input.slice(0, Math.max(0, max - 1))}…`
}

/** 一个数字锚点。 */
export interface NumberToken {
  /** 原文片段，如 `1,234.5%`。 */
  readonly raw: string
  /** 归一化数字串（去掉千分位），如 `1234.5`。 */
  readonly value: string
  /** 单位（`%`、`年`、`页`、`亿`…），没有则为 undefined。 */
  readonly unit?: string
}

/**
 * 数字锚点正则。
 *
 * 前面用 `(?<![\w.])` 保证不会从 `v1.2`、`iso9001` 这类标识符中间截出数字；
 * 后面接一个「可选单位」，年份（2021年）、百分比（37.5%）、样本量（1,200 例）、
 * 页码（第 12 页）都会落在同一套规则里。
 */
const NUMBER_PATTERN = /(?<![\w.])(\d+(?:[.,]\d+)*)\s*(%|％|‰|亿|万|千|百|余|多|人|例|名|项|次|倍|年|月|日|页|章|节|条|种|家|所|篇|GB|MB|TB|ms|分钟|小时|元|美元|欧元)?/g

/**
 * 归一化数字：NFKC、去掉千分位与空白。
 *
 * @param raw - 从原文截出的数字片段，如 `1,234.5`。
 * @returns 可直接做相等比较的数字串，如 `1234.5`。
 * @example
 * ```ts
 * import { normalizeNumber } from './text'
 * normalizeNumber('1,234.5') // => '1234.5'
 * ```
 */
export function normalizeNumber(raw: string): string {
  return raw.normalize('NFKC').replace(/[,\s_]/g, '')
}

/**
 * 抽取文本中的全部数字锚点。
 *
 * 只抽“值 + 单位”，不做语义解释；严格与否由 `strictNumbers` 在 L3 决定。
 *
 * @param text - 任意文本（草稿或来源）。
 * @returns 数字锚点数组；顺序与原文一致。
 * @example
 * ```ts
 * import { extractNumberTokens } from './text'
 * extractNumberTokens('2021 年增长了 37.5%')
 * // => [{ raw: '2021 年', value: '2021', unit: '年' }, { raw: '37.5%', value: '37.5', unit: '%' }]
 * ```
 */
export function extractNumberTokens(text: string): NumberToken[] {
  const tokens: NumberToken[] = []
  for (const match of text.matchAll(NUMBER_PATTERN)) {
    const rawDigits = match[1] ?? ''
    if (rawDigits.length === 0) continue
    const value = normalizeNumber(rawDigits)
    const unit = match[2]
    tokens.push(unit === undefined ? { raw: match[0].trim(), value } : { raw: match[0].trim(), value, unit })
  }
  return tokens
}

/** 全大写缩写（≥2 字符），如 `BERT`、`GPT-4`、`ISO`。 */
const ACRONYM = /(?<![A-Za-z0-9])[A-Z][A-Z0-9]{1,}(?:[-–][A-Z0-9]+)*(?![A-Za-z0-9])/g
/** 驼峰专名，如 `CiteLoop`、`ProofRAG`。 */
const CAMEL_CASE = /(?<![A-Za-z])[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*(?![A-Za-z])/g
/** 中文书名/引号专名。 */
const QUOTED_NAME = /[“"《]([^”"》]{2,40})[”"》]/g

/**
 * 抽取需要“必须在来源中出现”的实体锚点。
 *
 * 只收四类高置信锚点（参考 sentinel-proof-mcp 的做法）：
 * 全大写缩写、驼峰专名、引号/书名号内的专名、汉字 + 大写字母组成的术语（`维生素C`、`白细胞介素G`）。
 * 不收普通词组——那属于关键词重叠度的职责。
 *
 * @param text - 陈述句。
 * @returns 去重后的实体串（保留首次出现的大小写）。
 * @example
 * ```ts
 * import { extractEntities } from './text'
 * extractEntities('BERT 与 CiteLoop 都引用《Attention》，还用到了维生素C')
 * // => ['BERT', 'CiteLoop', 'Attention', '维生素C']
 * ```
 */
export function extractEntities(text: string): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  /**
   * 记住一个候选实体：先 trim、丢弃长度 < 2 的，再按小写去重（保留首次出现写法）。
   *
   * @param value - 正则命中的原始片段，可能带空白。
   * @returns 无返回值。
   */
  const remember = (value: string): void => {
    const trimmed = value.trim()
    if (trimmed.length < 2) return
    const key = trimmed.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    found.push(trimmed)
  }
  for (const match of text.matchAll(ACRONYM)) remember(match[0])
  for (const match of text.matchAll(CAMEL_CASE)) remember(match[0])
  for (const match of text.matchAll(QUOTED_NAME)) remember(match[1] ?? '')
  for (const term of compoundTerms(text)) remember(term)
  return found
}
