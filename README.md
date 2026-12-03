# CiteLoop

在模型将生成内容发送给用户之前，**CiteLoop** 校验引用是否有可靠来源支撑。校验未通过时，**CiteLoop** 生成结构化报告，列出缺乏支撑的位置、缺失类型及可能可用的证据，并执行局部修正，避免整篇重新生成。

当前版本 **v1.1.1** · [更新日志](./CHANGELOG.md)

## 它解决什么问题

检索增强问答中最常见的高风险输出：

| 现象 | 例子 | CiteLoop 的处理 |
| --- | --- | --- |
| 数字与来源不一致 | 来源写 1200 毫秒，回答写 900 毫秒 | 判定为 `numeric-missing`，退回该句重写 |
| 专有名词无来源依据 | 来源没有 `BERT`，回答中出现 `BERT` | 判定为 `entity-missing` |
| 引用指向错误 | `[2]` 是讲部署的文档，却在支撑性能结论 | 判定为 `citation-mismatch` |
| 陈述与来源无关 | 整句与所引文献没有共同话题 | 判定为 `keyword-overlap-low` |
| 引用无法访问 | URL 404、超时或需要登录 | 判定为 `source-unreachable` / `source-forbidden`，避免盲目重试 |
| 缺少引用 | 关键结论未标注来源 | 判定为 `no-source`（需开启 `requireCitations`） |

## 工作原理

1. **获取**：Anchor 在回合结束前获取回答草稿与来源上下文，不干扰正常对话。
2. **校验**：CiteLoop 将每条引用绑定到其所支撑的句子，抓取来源正文，并逐句执行确定性比对：数字是否出现在来源中、专有名词是否一致、关键词重合度是否达标、作者-年份是否指向正确文献。比对完全由确定性规则完成，结果可复现，不涉及大模型调用。
3. **决策**：全部通过则放行；部分有误但存在正确来源则就地标记；关键句缺少支撑但已有可用材料则退回重写，并附失败清单与可用证据；大面积缺少支撑或材料不足则停止，并说明问题属于“表述不准确”还是“检索不充分”。

重写设有收敛保护：最多重写 `maxAttempts` 次；同一批句子连续失败两次，或引用密度显著下降（通过删除引用规避校验），CiteLoop 立即停止。

## 快速在本地部署

1. 安装依赖（`link:` 指向本机 DSH 源码，需要已构建的 `lib/`）：

   ```powershell
   cd <插件目录>
   pnpm install
   ```

2. 编写 patch 配置（路径必须为**绝对路径**）：

   ```yaml
   # citeloop.patch.yml
   - insert:
       - id: citeloop
         name: '<插件目录>/src/index.ts'
         config:
           mode: mark        # 先观察，确认误报率后再改为 rewrite
           maxAttempts: 2
   ```

3. 启动：

   ```powershell
   cd <DSH 目录>
   pnpm dsh web --patch <插件目录>/cordis.yml --port 3080
   ```

启动后终端输出 `[citeloop] ✔ plugin-loaded · CiteLoop v1.1.1 …`，表示插件装配成功。

> 更换机器或目录后：`node_modules` 不纳入版本库。克隆后请修改 `package.json` 中的 `link:` 路径与 `cordis.yml` 中的绝对路径，再执行 `pnpm install`。

## 限定来源站点（`@站点`）

某些结论仅可来自特定站点，例如期刊官网、内部知识库或付费数据库。提问时写明 `@域名`，即可将**本轮**引用范围限定于该站点：

```
只根据 @nature.com 上的论文，总结一下这篇的结论：……
```

| 写法 | 含义 |
| --- | --- |
| `@nature.com` | 本轮仅允许引用该站点（含子域 `www.nature.com`） |
| `@"arxiv.org"` | 带引号形式 |
| `@https://www.sciencedirect.com/...` | 从 URL 提取主机名 |
| `@src/index.ts` | 非域名格式，忽略 |

- 仅作用于**当回合**；跨回合固定请使用 `/citeloop-source nature.com`。
- 优先级：当回合 `@站点` > `/citeloop-source` 设定的会话范围 > 配置 `allowedSources`。
- CiteLoop 仅请求范围内的地址，范围外地址一律不请求，以避免将凭据发送至未授权站点。引用范围外地址将判定为 `source-blocked`。当全篇无法获取范围内可读来源时，CiteLoop 直接停止并说明原因，禁止模型改引其他站点。

### 需要登录或订阅的站点

付费或需要登录的页面在抓取时会返回 401/403 或登录提示页面。为 CiteLoop 配置凭据后，CiteLoop 将携带请求头重新抓取：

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

环境变量名由域名转为大写并将 `.` 替换为 `_` 得到；凭据文件按域名后缀匹配：配置 `nature.com` 后，`papers.nature.com` 亦匹配，`notnature.com` 不匹配。凭据仅用于范围内的站点。日志与报告仅记录“已加载某站点凭据（cookie，长度 N）”，**不输出凭据内容**。仍无法获取正文时判定为 `source-forbidden`，并与“来源不存在”区分。

### 无法确定所需凭据时：凭据采集表

实际使用中常见问题是站点要求何种凭据：需要完整 Cookie 行，还是特定令牌；登录表单除账号与密码外，是否存在隐藏 csrf 字段。CiteLoop 将探测站点，并将结果整理为表格：

```
[citeloop]   ⚑ 需要登录 1 个站点 · 已生成凭据采集表（nature.com）
```

采集表包含五部分：

1. **站点事实**：触发地址、HTTP 状态（401/403）、认证方式（Cookie 或 Bearer 令牌）、登录页地址、表单 action 与 method。
2. **表单字段**：站点登录页中的 `input`，包括用户名、密码及 csrf 等隐藏字段。隐藏字段标注“提交时必须原样携带”。
3. **需要用户提供的信息**：Cookie 与 Authorization 二选一，并说明从浏览器开发者工具何处复制。
4. **配置位置**：命令、环境变量、凭据文件三种方式任选。
5. **验证方式**：保存后再次运行 `/citeloop`，来源状态显示为“可读”即表示配置生效。

采集表由页面解析生成，不调用大模型，也不代用户提交账号与密码。真实站点登录通常涉及 csrf、验证码、双因子认证与 JS 加密，代管登录既脆弱也不安全，因此 CiteLoop 仅说明所需凭据类型、获取位置与配置方式。由于探测请求会携带凭据，范围外站点不执行探测。

## 在输入框中使用

| 输入 | 行为 |
| --- | --- |
| `/citeloop` | 校验上一条回答，输出屏幕摘要 |
| `/citeloop <文本>` | 校验用户粘贴的文本（末尾可附参考资料列表） |
| `/citeloop-report` | 校验上一条回答，生成 Markdown 报告 |
| `/citeloop-report <文本>` | 为指定文本生成报告 |
| `/citeloop-source nature.com` | 本会话仅允许引用该站点（可写多个） |
| `/citeloop-source` / `show` | 查看当前来源范围 |
| `/citeloop-source clear` | 取消会话级来源范围 |
| `/citeloop-login` | 查看已保存凭据的站点与保存位置 |
| `/citeloop-login nature.com` | 探测该站点，输出其所需凭据采集表 |
| `/citeloop-login nature.com cookie=session=…` | 保存凭据（也可 `authorization=…`、`header:x-api-key=…`） |
| `/citeloop-login nature.com clear` | 删除该站点的凭据 |

这些命令仅执行校验：对话保持不变，重写流程不启动。若需自动重写闭环，请将 `mode` 设为 `rewrite`，由 Anchor 在回合结束时接管。

插件还注册了工具 `citeloop_check`，模型可在撰写长文档前先行自检。
