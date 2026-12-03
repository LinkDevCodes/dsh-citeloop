/**
 * 会话消息读取辅助（L1 触发层的输入侧）。
 *
 * 钩子（`agent/turn-stopping`）和斜杠命令（`/citeloop`）都要回答同一个问题：
 * “这一轮模型最后想给用户看的正文是什么”。把它抽成一处，
 * 避免两边各写一遍倒序查找、也避免两处口径不一致。
 */
import type { Message } from '@deepseek-ai/dsh-llm'
import { blocksToText } from './text.ts'
import { parseSourceDirectives } from './policy.ts'

/**
 * 取最后一条 assistant 消息的纯文本。
 *
 * `deriveMessages()` 返回的是按 surface 折叠后的**有效**历史，所以这里拿到的
 * 就是模型本轮真正想问用户的那段话（不含被折叠掉的中间步骤）。
 * 图片、工具调用等非文本块由 `blocksToText` 过滤掉。
 *
 * 注意：这里不做任何“是否像最终答案”的判断——工具调用进行到一半时，
 * 最后一条 assistant 消息可能只有一句引导语；那种情况由调用方用
 * “草稿与上次相同”“草稿为空”等守卫跳过校验，而不是在这里猜。
 *
 * @param messages - 会话的有效历史，通常来自 `agent.session.deriveMessages()`。
 * @returns 最后一条 assistant 消息的文本；没有任何 assistant 消息时返回空字符串。
 * @example
 * // 钩子里取本轮草稿
 * const draft = lastAssistantText(agent.session.deriveMessages())
 * if (draft.trim().length === 0) return // 只有工具调用、没有正文，无需校验
 * @example
 * // 命令里校验“上一条回答”
 * const draft = lastAssistantText(invocation.agent.session.deriveMessages())
 */
export function lastAssistantText(messages: readonly Message[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message !== undefined && message.role === 'assistant') {
      return blocksToText(message.content)
    }
  }
  return ''
}

/**
 * 取最后一条**真实用户消息**里的 `@站点` 声明。
 *
 * 为什么不是“整段会话扫描”：`@站点` 是“这一轮只许用这个网站”的临时约束，
 * 扫全会话会让一次声明永久生效。所以只取用户最后一次发话的那一条。
 *
 * 为什么要跳过 `source.kind === 'citeloop'`：插件自己也会用 `agent.steer()`
 * 注入 user 消息（重写反馈包里有“【来源范围】…”字样），那不是用户说的，
 * 若参与解析就会把约束自我强化成别的站点集合。
 *
 * @param messages - 会话的有效历史，通常来自 `agent.session.deriveMessages()`。
 * @returns 去重后的域名列表（按出现顺序）；用户没写 `@站点` 时返回空数组。
 * @example
 * // 用户输入：“请只用 @nature.com 的论文写一段综述”
 * lastUserDirectives(agent.session.deriveMessages()) // ['nature.com']
 * @example
 * // 用户只发了普通问题
 * lastUserDirectives(agent.session.deriveMessages()) // []
 */
export function lastUserDirectives(messages: readonly Message[]): readonly string[] {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === undefined || message.role !== 'user') continue
    if (message.source.kind === 'citeloop') continue
    return parseSourceDirectives(blocksToText(message.content))
  }
  return []
}

/**
 * 判断最新一条用户消息是不是 CiteLoop 自己注入的。
 *
 * 斜杠命令要让用户**在对话里看到结果**，做法是把结果作为一条 user 消息交给模型，
 * 由模型原样复述（见 `delivery.ts`）。这类回合的正文就是校验报告本身：
 * 里面的引用标记、来源地址与“缺少支撑”字样都不是模型在陈述事实，
 * 再拿去跑一遍校验只会得到无意义的失败与 steered 重写，所以钩子要跳过这类回合。
 *
 * @param messages - 会话的有效历史，通常来自 `agent.session.deriveMessages()`。
 * @returns 最新一条 user 消息来自 CiteLoop 时返回 `true`。
 * @example
 * // 用户刚执行过 /citeloop-report，插件把报告交给了模型
 * isDeliveryTurn(agent.session.deriveMessages()) // true
 * @example
 * // 用户自己在提问
 * isDeliveryTurn(agent.session.deriveMessages()) // false
 */
export function isDeliveryTurn(messages: readonly Message[]): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === undefined || message.role !== 'user') continue
    return message.source.kind === 'citeloop'
  }
  return false
}
