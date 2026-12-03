/**
 * 命令结果的“对话投递”层。
 *
 * 为什么需要它：DSH 的斜杠命令只把 `CommandResult.text` 记进会话日志，
 * 客户端把它渲染成**一行命令回执**（多行文本还要手动展开），
 * 用户在实际使用里基本看不到结论——命令就像“什么都没返回”。
 *
 * 于是这里换一条更可靠的路：把结果作为一条 user 消息交给模型（`agent.followup`），
 * 让它把内容原样输出一遍。模型的这一轮回复就是用户在对话里看到的答案，
 * 与本插件其它输出（重写反馈、熔断说明）走的是同一套机制。
 *
 * 代价与取舍：
 * - 多一次模型调用（只在本轮没有任何工具/校验开销时也仍要跑一步）；
 * - 结果文本要进上下文，长报告（几 KB）会占一些 token；
 * - 因此提供 `deliverToChat` 开关，关掉后回到“只给命令回执”的旧行为。
 *
 * 这类投递回合会在 `agent/turn-stopping` 里被识别并跳过校验
 * （见 `messages.ts` 的 `isDeliveryTurn`）：否则报告里的引用标记与 URL
 * 会被当成模型自己的陈述再校验一遍，产生无意义的失败与重写。
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { MessageSource } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { ResolvedConfig } from './config.ts'
import { logDebug } from './log.ts'

/**
 * CiteLoop 注入的消息来源。
 *
 * 与 `index.ts` 里的 `CONTEXT_SOURCE` 是同一种东西（`kind: 'citeloop'`），
 * 抽到这里是为了让“命令投递”和“重写反馈”两条路径共用同一个类型声明位置。
 */
export const DELIVERY_SOURCE: MessageSource = { kind: 'citeloop' }

/** 一条要交给模型呈现的结果。 */
export interface CommandDelivery {
  /** 一句话标题，例如「引用校验结果 · 未通过」。 */
  readonly heading: string
  /** 要原样呈现给用户的正文（Markdown）。 */
  readonly body: string
}

/**
 * 生成交给模型的完整提示词。
 *
 * 只有一句前置要求 + 正文，**不再附「呈现要求」清单**：
 * 用户看到的是对话里的最终回复，长清单会被模型照抄进回答；
 * 而「原样输出、不要增删」这一句足够约束模型，也不会污染输出。
 *
 * @param delivery - 要投递的结果。
 * @returns 一条可直接作为 user 消息正文的提示词。
 * @example
 * deliveryPrompt({ heading: '引用校验结果', body: '引用校验通过' })
 * // '请原样输出下面的内容（保留 Markdown 结构，不要增删或改写）：\n\n引用校验结果\n\n引用校验通过'
 */
export function deliveryPrompt(delivery: CommandDelivery): string {
  return [
    '请原样输出下面的内容（保留 Markdown 结构，不要增删或改写）：',
    '',
    delivery.heading,
    '',
    delivery.body,
  ].join('\n')
}

/**
 * 把结果投递给模型，让它在本轮回复里呈现给用户。
 *
 * 三种情况返回 `undefined`（由调用方退回“只返回文本”的旧行为）：
 * - 配置里关掉了 `deliverToChat`；
 * - 当前 agent 没有 `followup`（例如测试替身）；
 * - `body` 是空串（没有可呈现的内容）。
 *
 * @param agent - 命令调用上下文里的 agent；用它的 `followup` 起一轮新回合。
 * @param config - 解析后的配置；只读取 `deliverToChat`。
 * @param delivery - 要投递的结果。
 * @returns 投递成功时返回一条短回执（给命令回执行用）；否则返回 `undefined`。
 * @example
 * ```ts
 * const delivered = deliverCommandOutput(invocation.agent, config, {
 *   heading: '引用校验结果 · 未通过',
 *   body: parts.join('\n'),
 * })
 * return delivered ?? { kind: 'success', text: parts.join('\n') }
 * ```
 * @example
 * // 关闭投递（cordis.yml）
 * // config: { deliverToChat: false }
 * // 命令只留一行回执，结果不再进对话
 */
export function deliverCommandOutput(
  agent: Pick<Agent, 'followup'> | undefined,
  config: ResolvedConfig,
  delivery: CommandDelivery,
): CommandResult | undefined {
  if (!config.deliverToChat) return undefined
  if (agent === undefined || typeof agent.followup !== 'function') return undefined
  if (delivery.body.trim().length === 0) return undefined

  agent.followup(createUserMessage({
    content: [{ type: 'text', text: deliveryPrompt(delivery) }],
    source: DELIVERY_SOURCE,
  }))
  logDebug(`已把「${delivery.heading}」交给对话呈现（${String(delivery.body.length)} 字）`)
  return {
    kind: 'success',
    text: `已交给对话呈现：${delivery.heading}（${String(delivery.body.length)} 字），完整内容见下一条回复。`,
  }
}
