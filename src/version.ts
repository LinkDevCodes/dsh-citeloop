/**
 * CiteLoop 的版本号（严格 SemVer 2.0.0）。
 *
 * 本项目的版本号规则（`scripts/selftest.ts` 会校验格式，并校验它与
 * `package.json` 的 `version` 字段完全一致）：
 *
 * - **什么时候递增**：只在**向 GitHub 提交（发布）时**递增一次。
 *   中间的开发改动一律不改版本号，统一累积到下一次提交。
 *   当前版本 `1.1.2` 会一直保持不变，直到用户要求提交。
 * - `MAJOR`：不兼容的用户侧变更 —— 命令改名/删除、配置项删除或语义反转、
 *   报告章节结构破坏性调整、默认行为从“不阻断”变为“阻断”。
 * - `MINOR`：向后兼容的新能力 —— 新增命令、新增配置项（带默认值）、
 *   新增失败类型或熔断原因、报告新增章节。
 * - `PATCH`：向后兼容的修正 —— 判定阈值调优、文案与报告措辞、性能与稳定性修复。
 *
 * 严格 SemVer 意味着：版本号必须是 `MAJOR.MINOR.PATCH` 三段纯数字（不带 `v` 前缀，
 * 不带前导零），预发布只用 `-alpha.1` 这类合法后缀，构建元数据放在 `+` 之后，
 * 且两者都不参与比较。发布顺序只能递增，不允许回退。
 *
 * @example
 * ```ts
 * import { VERSION } from './version.ts'
 * VERSION // '1.1.2'
 * ```
 */
export const VERSION = '1.1.2'

/**
 * 插件作者。
 *
 * 显示在 `/citeloop version` 的回执与 README 里；`package.json` 的 `author`
 * 字段必须与此保持一致（自测会校验）。
 *
 * @example
 * ```ts
 * import { AUTHOR } from './version.ts'
 * AUTHOR // 'Link'
 * ```
 */
export const AUTHOR = 'Link'

/**
 * 版本号的严格 SemVer 校验正则（供自测与发布脚本复用）。
 *
 * 只接受 `MAJOR.MINOR.PATCH`，可带 `-pre.release` 与 `+build.meta`。
 *
 * @example
 * ```ts
 * STRICT_SEMVER.test('1.0.0')        // true
 * STRICT_SEMVER.test('v1.0.0')       // false（不带 v 前缀）
 * STRICT_SEMVER.test('1.0')          // false（必须三段）
 * STRICT_SEMVER.test('01.0.0')       // false（不允许前导零）
 * ```
 */
export const STRICT_SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u
