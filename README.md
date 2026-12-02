# CiteLoop

在**模型生成内容向用户输出前**，校验其引用是否有合理来源支撑。未通过情形下，为模型生成结构化报告，整理含有缺乏支撑内容的位置、缺乏类型和可能可用证据，进行局部修正，避免整体重新生成。

当前版本 **v1.1.1** · [更新日志](./CHANGELOG.md)

## 它解决什么问题

检索增强问答里最常见的坏输出不是“找不到资料”，而是**资料找到了、回答却写歪了**：

| 症状 | 例子 | CiteLoop 的处理 |
| --- | --- | --- |
| 数字对不上 | 来源写 1200 毫秒，回答写 900 毫秒 | 判 `numeric-missing`，退回该句重写 |
| 专名凭空出现 | 来源没有 `BERT`，回答里却有 | 判 `entity-missing` |
| 引用指向错误 | `[2]` 是讲部署的文档，却在支撑性能结论 | 判 `citation-mismatch` |
| 陈述与来源无关 | 整句和引用的文献没有共同话题 | 判 `keyword-overlap-low` |
| 引用打不开 | URL 404 / 超时 / 需要登录 | 判 `source-unreachable` / `source-forbidden`，不盲目重试 |
| 没有引用 | 关键结论压根没标来源 | 判 `no-source`（需开启 `requireCitations`） |

## 工作原理

1. **截获**：Anchor 在回合即将结束时拿到这段回答（草稿）与来源上下文，不影响正常对话。
2. **校验**：把每条引用绑定到它所支撑的句子，抓取来源正文，逐句做确定性比对 ——
   数字是否出现在来源里、专有名词是否一致、关键词重合度是否达标、作者-年份是否指向正确文献。
   比对不调用任何大模型，结果可复现。
3. **决策**：全部通过就放行；部分有误但有正确来源就就地标记；关键句无支撑但材料在手就退回重写
   （附失败清单与可用证据）；大面积无支撑或材料不足则停止，并说明问题出在“写得不对”还是“查得不够”。

重写有收敛保护：最多重写 `maxAttempts` 次；连续两次失败的是同一批句子，或引用密度骤降
（靠删引用蒙混过关），都会立刻停止。

## 快速开始

1. 安装依赖（`link:` 指向本机 DSH 源码，需要已构建的 `lib/`）：

   ```powershell
   cd <插件目录>
   pnpm install
   ```

2. 写一份 patch（路径必须是**绝对路径**）：

   ```yaml
   # citeloop.patch.yml
   - insert:
       - id: citeloop
         name: '<插件目录>/src/index.ts'
         config:
           mode: mark        # 先观察，确认误报率后再改 rewrite
           maxAttempts: 2
   ```

3. 启动：

   ```powershell
   cd <DSH 目录>
   pnpm dsh web --patch <插件目录>/cordis.yml --port 3080
   ```

启动后终端会打印一行 `[citeloop] ✔ plugin-loaded · CiteLoop v1.1.1 …`，说明插件已装配。

> 换了机器或换了目录：`node_modules` 不入库，克隆后要改 `package.json` 里的 `link:` 路径与
> `cordis.yml` 里的绝对路径，再 `pnpm install`。

## 限定来源站点（`@站点`）

有些结论只能来自特定站点（期刊官网、内部知识库、付费数据库）。提问时直接写 `@域名`，
就能把**本轮**的引用范围限定在这个站点上：

```
只根据 @nature.com 上的论文，总结一下这篇的结论：……
```

| 写法 | 含义 |
| --- | --- |
| `@nature.com` | 本轮只允许引用该站点（含子域 `www.nature.com`） |
| `@"arxiv.org"` | 带引号形式 |
| `@https://www.sciencedirect.com/...` | 从 URL 取主机名 |
| `@src/index.ts` | 不是域名，忽略 |

- 只作用于**当回合**；要跨回合固定，用 `/citeloop-source nature.com`。
- 优先级：当回合 `@站点` > `/citeloop-source` 设定的会话范围 > 配置 `allowedSources`。
- 范围外的地址**不会被请求**（避免把凭据发给未授权站点），引用它判 `source-blocked`；
  全篇拿不到范围内可读来源时直接停止，并说明原因，而不是让模型改引别的站点。

### 需要登录或订阅的站点

付费或需要登录的页面，抓取会得到 401/403 或登录墙文案。给 CiteLoop 配好凭据，它会带上请求头再抓：

| 方式 | 写法 |
| --- | --- |
| 环境变量（cookie） | `CITELOOP_COOKIE_NATURE_COM=session=...` |
| 环境变量（令牌） | `CITELOOP_AUTH_NATURE_COM=Bearer ...` |
| 凭据文件 | `~/.citeloop/credentials.json`（也可用 `CITELOOP_CREDENTIALS` 或 `credentialsFile` 指定） |

```json
{
  "nature.com": { "cookie": "session=..." },
  "papers.example.org": { "authorization": "Bearer ...", "headers": { "x-api-key": "..." } }
}
```

环境变量名由域名转大写、`.` 换成 `_` 得到；文件按域名后缀匹配（配了 `nature.com`，
`papers.nature.com` 也命中，`notnature.com` 不命中）。凭据只用于范围内的站点，
日志与报告里只写“已加载某站点凭据（cookie，长度 N）”，**不输出内容**。
仍然拿不到正文时判 `source-forbidden`，不会误报成“来源不存在”。

### 不知道要提供什么：凭据采集表

很多时候真正的问题是「这个站点到底要什么」——是要一整行 Cookie、还是要某个令牌？登录表单里
除了账号密码，是不是还有个隐藏的 csrf 字段？CiteLoop 会自己去问站点，然后把答案整理成一张表：

```
[citeloop]   ⚑ 需要登录 1 个站点 · 已生成凭据采集表（nature.com）
```

采集表包含五部分：

1. **站点事实**：触发地址、HTTP 状态（401/403）、认证方式（Cookie 还是 Bearer 令牌）、
   登录页地址、表单的 action 与 method。
2. **表单字段**：站点登录页里的 `input`（用户名、密码、以及 csrf 之类的隐藏字段），
   隐藏字段会标注「提交时必须原样带上」。
3. **需要你提供的信息**：Cookie 与 Authorization 二选一，并写清从浏览器 F12 的哪里复制。
4. **填到哪里**：命令、环境变量、凭据文件三种方式任选。
5. **怎么验证**：保存后再跑一次 `/citeloop`，看到来源变「可读」就通了。

采集表由页面解析得出，**不调用大模型**，也不会替你提交账号密码。真实站点的登录普遍带
csrf、验证码、双因子与 JS 加密，代管登录既脆弱也不安全，所以 CiteLoop 只负责把
「该给什么、去哪拿、填哪里」说清楚。超出允许范围的站点**不会被探测**（探测会带凭据）。

## 在输入框里使用

| 输入 | 行为 |
| --- | --- |
| `/citeloop` | 校验上一条回答，给出屏幕摘要 |
| `/citeloop <文本>` | 校验你粘进去的文本（末尾可带参考资料列表） |
| `/citeloop-report` | 校验上一条回答，生成一份 Markdown 报告 |
| `/citeloop-report <文本>` | 为这段文本生成报告 |
| `/citeloop-source nature.com` | 本会话只允许引用该站点（可写多个） |
| `/citeloop-source` / `show` | 查看当前来源范围 |
| `/citeloop-source clear` | 取消会话级来源范围 |
| `/citeloop-login` | 查看已保存凭据的站点与保存位置 |
| `/citeloop-login nature.com` | 探测该站点，给出它需要的凭据采集表 |
| `/citeloop-login nature.com cookie=session=…` | 保存凭据（也可 `authorization=…`、`header:x-api-key=…`） |
| `/citeloop-login nature.com clear` | 删除该站点的凭据 |

这些命令只做校验，**不修改对话、不触发重写**；想走自动重写闭环，请把 `mode` 设为 `rewrite`，
让 Anchor 在回合结束时接管。

插件还注册了工具 `citeloop_check`，模型可以在写长文档前先自己验一遍：
参数只有 `text`，返回 `summary`（一行统计）、`details`（逐失败单元明细）与
`verdict`（`pass` / `needs-rewrite`）。

## Markdown 报告

`/citeloop-report` 输出纯文本 Markdown，可直接粘进 issue、PR 或周报。章节固定为：

1. **报告概要** —— 结论先行的白话总结与下一步建议
2. **基本信息** —— 时间、模式、来源范围、阈值、草稿规模、校验方式
3. **统计指标** —— 每个数字都附含义说明
4. **逐条陈述校验结果** —— 全量索引表（结论 / 覆盖率 / 引用 / 主要问题）
5. **问题明细** —— 未通过句子的原文、引用、结论、问题说明与修改建议
6. **来源清单** —— 状态、获取方式、地址
7. **判定规则与术语** —— 检查项与结论用词的人话解释

有来源需要登录时，会在第五节之后插入「六、登录凭据采集表」，来源清单与判定规则顺延为
第七、八节；没有这种来源时编号保持原样。

报告不含任何表情符号；`reportIncludeDraft: true` 时末尾附一个折叠块，放出被校验的草稿原文。

## 配置项

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `mode` | `mark` | `off` 关闭 / `mark` 只记日志 / `rewrite` 退回重写 |
| `verbose` | `true` | 是否输出逐层日志（false 只留每回合一行结论） |
| `maxAttempts` | `2` | `rewrite` 模式下最多重写几次（0 表示只校验不重写） |
| `coverageThreshold` | `0.35` | 关键词覆盖率阈值，越低越宽松 |
| `strictNumbers` | `false` | true 时无单位数字也要逐位一致 |
| `requireCitations` | `false` | true 时“有结论的句子必须带引用” |
| `minUnitTokens` | `4` | 词元数少于此的短句不判定，避免假阳性 |
| `maxSourceChars` | `60000` | 单份来源正文的最大字符数 |
| `fetchTimeoutMs` | `12000` | 抓取单份来源的超时 |
| `maxFetchPerTurn` | `12` | 每回合最多抓多少份来源 |
| `retrievalTools` | `web_search, web_fetch, search, fetch, browse` | 哪些工具的输出可回收为证据 |
| `unitJaccardStop` | `0.85` | 失败单元相似度熔断阈值 |
| `citationCollapseRatio` | `0.5` | 引用密度坍缩熔断阈值 |
| `reportIncludeDraft` | `false` | 报告是否附上草稿原文 |
| `allowedSources` | `[]` | 只允许引用哪些站点（配置级基线） |
| `credentialsFile` | `''` | 登录凭据文件路径，留空则用默认位置 |
| `credentialStore` | `true` | 是否允许 `/citeloop-login` 把凭据写入磁盘（false 时只能用环境变量） |
| `autoCredentialForm` | `true` | 遇到需要登录的来源时，是否自动探测登录页并生成采集表 |
| `maxLoginProbes` | `3` | 单次校验最多探测几个站点（0–10） |

## 常见问题

1. **怎么确认插件装上了？**
   启动日志里出现 `[citeloop] ✔ plugin-loaded` 就说明已装配；`verbose: false` 只会隐藏逐层细节，
   不影响这一行。

2. **为什么这句话被判“无支撑”，但数字明明是对的？**
   判定看四件事：来源能否打开、数字与专名是否出现在来源中、用词是否吻合、引用是否指向正确文献。
   报告第五节会逐条说明是哪一项没过，并给出修改建议；`coverageThreshold` 可以调松。

3. **会不会把对的判错？**
   目前实现是确定性比对，阈值边缘确实可能出现假阳性，所以默认 `mark` 模式只标记、不阻断。
   确认误报率可以接受后，再切到 `rewrite`。

4. **需要登录的论文怎么引用？**
   见「需要登录或订阅的站点」。配好 cookie 后可以正常抓取与校验；不知道要配什么，就运行
   `/citeloop-login nature.com`，按生成的采集表填写。

5. **支持哪些引用写法？**
   数字引用 `[1]`、作者-年份 `(Smith, 2020)` 与 `Smith (2020)`、内联 URL、DOI、arXiv 编号，
   以及文末的参考资料列表。

## 已知限制

- **只校验带引用的句子**：没有引用标记的普通陈述默认不进入校验（可用 `requireCitations` 收紧）。
- **不做语义蕴含判定**：目前是确定性锚定 + 词元覆盖率，不理解同义改写；三期计划引入独立的
  语义复核模型（与生成模型分离）。
- **抓取不执行 JS**：纯前端渲染的页面取不到正文，会判 `source-empty`；需要登录态请自备凭据。
- **不代管登录**：CiteLoop 不会提交账号密码，也不会处理验证码与双因子；它只生成采集表，
  实际登录与你复制凭据仍由你完成。

## 许可

MIT
