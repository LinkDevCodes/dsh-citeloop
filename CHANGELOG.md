# 更新日志

本项目的版本号遵循[严格 SemVer 2.0.0](https://semver.org/lang/zh-CN/)：
`MAJOR.MINOR.PATCH`，不带 `v` 前缀、不带前导零；预发布用 `-alpha.1`，构建元数据放 `+` 之后。
`MAJOR` 变更不兼容、`MINOR` 新增向前兼容的能力、`PATCH` 只做向后兼容的修正。
源码里的版本常量在 `src/version.ts`，自测会校验它与 `package.json` 一致且格式合法。

## [1.0.0] - 2026-12-02

首个正式版本。CiteLoop 在模型输出到达用户前校验引用与来源的一致性，
并按结构化失败信号驱动针对性重写。

### 新增

- 钩子校验：`agent/turn-stopping` 截获草稿，L2 解析 → L3 验证 → L4 决策四层流水线。
- 引用识别：数字引用 `[1]`、作者-年份 `(Smith, 2020)`、内联 URL、DOI、arXiv。
- 确定性校验：数字锚定、专有名词锚定、关键词覆盖率、引用指向性；来源抓取失败本身即失败信号。
- 四级决策：放行 / 标记 / 退回重写（带结构化反馈包）/ 熔断（区分“生成不忠实”与“检索不足”）。
- 收敛保护：重试次数上限、失败单元 Jaccard 相似度熔断、引用密度坍缩检测。
- 来源范围：用户消息里的 `@站点` 限定本轮来源，`/citeloop-source` 设定会话级范围，
  配置 `allowedSources` 作为基线；范围外地址不请求，引用它判 `source-blocked`。
- 登录凭据：`CITELOOP_COOKIE_<HOST>` / `CITELOOP_AUTH_<HOST>` / `~/.citeloop/credentials.json`，
  需要登录或权限的站点判 `source-forbidden` 并给出处理建议，日志与报告不输出凭据内容。
- 命令：`/citeloop`（屏幕摘要）、`/citeloop-report`（Markdown 报告）、`/citeloop-source`（来源范围）。
- 工具：`citeloop_check`，可在写出长文档前主动预检。
- 报告：正式版式、零表情符号，七节结构（概要 / 基本信息 / 统计指标 / 逐条结果 / 问题明细 /
  来源清单 / 判定规则），每个指标附含义说明，每条失败附修改建议。
- 可观测性：彩色控制台日志（直接写 stdout），逐层耗时与计数、失败单元、决策与熔断原因。

### 说明

- 本版本判定为确定性比对，不做语义蕴含判定；阈值边缘存在假阳性，默认 `mark` 模式只标记不阻断。
- 需要浏览器登录态的站点请自行导出 cookie，CiteLoop 不代管登录流程。
