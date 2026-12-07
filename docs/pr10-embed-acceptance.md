# PR #10 官方 Embed 验收

2026-12-07：复用已经结清的 TikTok `sd_mxc5iiull09z22l6x`、Instagram `sd_mxc5oihm2irwl4b3dc`，本轮 Bright Data GET / POST / trigger POST 均为 0。Gate 1～3 的既有证据仍在 [恢复说明](brightdata-recovery.md)，没有重新执行付费采集、预留或入账。

## 实现

- 从原始帖子链接校验平台、HTTPS、域名、路径和内容 ID，生成官方 iframe；不信任存储的 embedUrl，不把 MP4 CDN 直链交给前端。TikTok 使用官方 [Embed Player](https://developers.tiktok.com/doc/embed-player) `/player/v1/<id>`，Instagram 保持 `/reel/<shortcode>/embed/` 与 `/p/<shortcode>/embed/`。
- iframe 只在用户主动点击后挂载，同一时间仅一个播放器。Instagram 不再依赖 embed.js 替换 DOM。
- 元数据和 `rel="noopener noreferrer"` 外链在 iframe 外始终保留；超时、禁止嵌入或访问失败不会清空卡片。两条验收记录的文案从既有快照提取到独立展示文件，原始历史条目不改写。没有稳定封面时展示明确占位，不发布短时效封面或视频签名 URL。
- iframe load 事件不证明 HTTP 成功或实际播放。TikTok 仅接收匹配 origin、iframe window 及标志位的官方消息；分别显示准备、播放和错误。Instagram 只标记窗口打开，保留未确认播放的提示。浏览器验收以真实点击后视频时间前进且 readyState ≥ 2 为播放依据。

## Gate 4：FAIL（挂载与兜底通过，稳定播放未通过）

验收使用当前 dist，在生产域名下截取第一方静态资源请求并返回本地构建；第三方 iframe 真实联网。没有部署生产站点，没有授予 local-network-access 或更改浏览器安全设置。

| 环境 / 记录 | iframe HTTP / 播放结果 | 页面兜底 |
| --- | --- | --- |
| 首次带窗口 Edge：TikTok | HTTP 200，currentTime 0.502132s、readyState 4、paused false、errorCode null | 元数据与安全原帖链接保留 |
| 同次 Instagram | HTTP 200；点击期间 frame detached，不能判定已播放 | 该次验收中断，保留失败记录 |
| 最终全新带窗口 Edge：两条记录 | iframe 正确挂载；两次导航均未取得 HTTP 响应，超时，未验证播放 | 两条卡片均保留标题、作者、封面占位和安全外链；页面异常 0 |
| 无窗口 Edge：两条记录 | ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS；无 HTTP 响应 | 卡片及外链保留；不将 load 事件宣称为播放成功 |

最终带窗口验收每个平台官方 embed 导航 GET 尝试 1 / POST 0；所有运行 providerTriggerPOST = 0。平台组件自身的媒体和统计请求与采集 API 触发分开计数，不能把统计 POST 称为采集 POST。父页面 video 元素 0、旧 MP4 请求 0；未发现 HTML_MEDIA_ERROR_4，但这不能证明没有成功加载的播放器已消除全部网络问题。无窗口环境仍有本地网络检查拦截，带窗口最终复测仍超时，因此不能保证 Embed 在当前网络稳定可播。

共享账本 SHA-256 前后均为 `9eecd58daa6a8997529771792c01910b2e9ac090edfe1f6ff992bf025de3f6c6`；两条任务维持 settled / complete，各 1 条结果，历史预留与 expired_404 审计均保留。

## Gate 5：PASS

- `node --test tests/*.test.mjs`：194 / 194，失败 0、跳过 0、取消 0。
- `npm run test:social:ui`：11 项受控工程场景，包括真实清单、单播放器、来源伪造消息拒绝、官方消息错误、Instagram 403、重试、手机宽度和收藏回归；这些 fixtures 不冒充真实播放。
- `npm run build`：exit 0；保留既有 >500kB chunk 警告，无新增警告类别。
- Node 18 独立流水线自检：42 / 42，exit 0，失败 / 跳过 0。采集器、预算与恢复实现没有在本轮修改。

可复验命令：

```powershell
node --test tests/*.test.mjs
npm run build
# 先启动本地 preview，供受控 UI 回归访问
npm run preview -- --port 5174 --host 127.0.0.1
# 另一个终端
$env:BASE_URL='http://127.0.0.1:5174/seoul-os/'
npm run test:social:ui
# 真实 Edge 窗口；第一方读取 dist，第三方真实联网；不可播时 exit 1
npm run verify:social:embeds
```

## 合并建议

保持草稿，暂不合并上线。代码改造和离线回归通过，但两平台官方嵌入在当前浏览器 / 网络中的稳定实际播放尚未通过 Gate 4。Billing 403 仅作已知权限限制记录，不作为阻塞；本轮没有账单读取请求，也没有重复触发或入账。不能把单次 TikTok 播放成功或 iframe HTTP 200 等同于两平台生产播放完全恢复。
