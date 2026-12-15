# dsh-qqbot-hot

DeepSeek Harness（DSH）插件：给官方 QQ 机器人插件 `@tencent-connect/dsh-qqbot` 加**单聊 / 群聊热搜**能力。

用户发「热搜」「热榜」「热点」，或点名平台（抖音、B站、微博、头条、谷歌、百度），插件通过 **[okdata](https://okdata.online) 的 MCP 服务**取对应热榜，以 **Markdown** 发回排名和带超链接的标题。

> 本插件不是腾讯、百度或 okdata 官方项目，只是运行在 DSH 上的扩展层。仓库内不含任何 API Key。

---

## 工作方式

插件**自己就是 MCP 客户端**，直接和 okdata 的 MCP 端点对话（Streamable HTTP + JSON-RPC 2.0）：

```
POST https://api.okdata.online/mcp        initialize            → 拿 Mcp-Session-Id
POST https://api.okdata.online/mcp        notifications/initialized
POST https://api.okdata.online/mcp        tools/call
     name=call, arguments={capability:"douyin.list.trends", view:"brief"}
```

- 会话会复用（同一 Key + 端点 30 分钟内），出错或过期时自动重建一次；
- 不经过百度千帆官方接口，也不再读写本地缓存文件 `hot-cache.json`（该文件已无插件使用，可自行删除）；
- 每次请求都是一次真实计费调用。

## 支持的热搜

| 平台 | 关键词 | 能力 ID | 价格 |
| --- | --- | --- | --- |
| 百度 | `热搜` `热榜` `热点` `百度热搜` | `baidu.trends.list` | $0.0025 |
| 抖音 | `抖音热搜` `抖音热榜` | `douyin.list.trends` | $0.0025 |
| B站 | `B站热搜` `bilibili` `哔哩哔哩` | `bilibili.list.trends` | $0.0025 |
| 微博 | `微博热搜` `微博热榜` | `weibo.list.trends` | $0.0025 |
| 头条 | `头条热搜` `今日头条` | `toutiao.trends.list` | $0.0025 |
| 谷歌 | `谷歌热搜` `google` | `google.trends.trending.list` | $0.012 |

## 触发规则

单聊和群聊都支持，分别由「启用单聊热搜」「启用群聊热搜」控制。群聊会先过官方插件的 @ 规则：默认需要 @ 机器人。

| 用户发送 | 结果 |
| --- | --- |
| `热搜` / `热榜` / `热点` | 默认**百度**热搜 |
| `抖音热搜`、`B站热榜`、`微博热搜`、`头条热搜`、`谷歌热搜` | 对应平台 |
| `B站热搜榜` 这类「平台名 + 榜」 | 对应平台 |
| `民生榜`、`电影榜` 等分类榜 | **不触发**，交给 AI（okdata 无分类榜） |
| `抖音是什么`、`金榜题名` | 不触发，交给 AI |

谷歌热搜需要地区码，用设置里的「谷歌热搜地区」（默认 `US`），取最近 24 小时。

## 回复长什么样

```markdown
# 🔥 抖音热搜
> 12-14 16:58 · 共 10 条

**1. [习近平抵达美国迈阿密](https://www.douyin.com/hot/2163450)**

**2. [另一个词条](https://www.douyin.com/hot/2163451)**
```

- 只有排名和标题超链接：okdata 的 Trend 对象没有简介和配图；
- 百度链接会去掉 `sa` / `rsv_dl` 统计参数，让消息更短；
- 超过 3500 字符会按条切分，最多 4 条（QQ 被动回复对同一个 `msg_id` 有次数上限），后续带「续」。

## 设置

打开 **设置 → QQ 热搜榜**：

- **热搜开关**：`启用单聊热搜`、`启用群聊热搜`；
- **okdata API Key**：`okd_` 开头的 Key，只保存在本机；
- **发送条数**：1~50，默认 10；
- **谷歌热搜地区**：两字母国家码（`US`、`GB`、`JP`…）或地区码（`US-CA`）。

保存后立即生效。设置写入 `~/.dsh-qqbot/hot-search.json`：

```json
{
  "enabled": true,
  "groupEnabled": true,
  "okdataApiKey": "okd_...",
  "count": 10,
  "googleCountry": "US"
}
```

## 安装

1. **插件** → **添加插件** → 选本地目录 `dsh-qqbot-hot`；
2. 确认插件行启用；
3. **设置 → QQ 热搜榜** 填 okdata API Key（仓库里不预置 Key；也可以设环境变量 `OKDATA_API_KEY`）；
4. 在 QQ 单聊或群聊里发「热搜」验证。

前提：`@tencent-connect/dsh-qqbot` 已安装、已绑定并运行。

## 和 profile 里的 okdata MCP 行的关系

profile 的 `cordis.patch.yml` 里有一行 `mcp-okdata`（`@deepseek-ai/dsh-mcp-client`），那是给 **agent 用的** MCP 工具。本插件**不依赖**它：插件自己直连 `https://api.okdata.online/mcp`，Key 取自自身设置。

如果也想让 agent 侧能用，把那一行的 `Authorization: 'Bearer okd_xxx'` 换成真实 Key（占位符会导致 agent 侧 MCP 调用 401）。

## 限制

- okdata 按次计费，每次请求都会实际调用，不缓存结果；余额不足时插件提示充值；
- okdata 的 Trend 没有简介、没有配图，所以消息里只有标题；
- 没有分类榜（民生榜、电影榜等），这类关键词交给 AI；
- 谷歌热搜依赖 Google Trends 的地区覆盖，部分地区可能返回空；
- QQ 自定义 Markdown 对单条长度和被动回复次数有限制，条数很大时会分成多条。

## 排查

- `~/.dsh-qqbot/hot-search-state.json`：`mode: okdata-mcp`、挂载的 `appId`、`lastCall`（平台、条数、本次花费、余额）、`lastHit`、设置路由与准入结果。只记录「有没有配 Key」，不记录 Key 本身。
- `~/.dsh-qqbot/hot-search.json`：设置页保存的覆盖值。
- 设置接口 `/qqbot-hot/settings` 需要宿主认证：优先 `connection.requestRejection` / `connection.admit`；宿主明确返回「缺凭据（401）」且请求来自回环时兜底放行；`403` 一律拒绝。

## License

MIT
