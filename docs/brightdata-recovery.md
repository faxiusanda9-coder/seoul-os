# Bright Data 旧任务恢复与媒体诊断

2026-12-07。独立流水线为 `scripts/brightdata-pipeline.mjs`，零第三方依赖，支持 Node 18+。Seoul 集成仍使用项目要求的 Node 24 和原有 TypeScript 数据校验器。

## 先查已有任务

Actions → Check TikTok profiles via Bright Data → 手动选择 `resume`。此模式只从共享 `automation/brightdata-budget` 分支读取 `ledger.json`，GET 已知 snapshot 的进度与结果。它不 POST、不创建预留、不改远端账本、不发布站点。可在修复分支运行以审查实际返回。

`BRIGHT_DATA_API_KEY` 继续来自现有 Actions Secret。独立脚本兼容同名变量和用户示例中的 `BRIGHTDATA_API_KEY`；不更改仓库密钥，不在日志中打印 token 或供应商原始错误响应。

恢复边界：

- ready 且 snapshot/dataset 身份一致、下载完整并且返回数不超原预留，才有完成证据。
- 明确 failed/canceled 可按供应商终态结清，原 limit、creditLimit、月份及历史预留全部保留。
- 默认情况下，404、过期/未知状态、超时、身份不匹配或缺 snapshot ID 均保留未结清。只有显式的核销指令、精确 snapshot 白名单和真实 HTTP 404 证据齐全，才能记为 `expired_404`；404 不等于供应商成功、失败、取消或已退款。
- 本地 jobs-state.json 不能替代 Seoul 的权威共享账本。`reconcile` 仍是原单条 probe 的账单核对，与此恢复模式分开。

正式同步 `sync` 会先恢复 reserved 旧任务，再通过原来的许可/免费额度/账户/默认分支校验创建新任务。恢复到的合格最小索引与账本完成状态一起保存为 recoveryReceipt；同步重启可以重放索引，避免账本已结清而内容遗失。错误数据不变成可播放内容。GET 完成不是实际账单或浏览器播放的证明。

## 独立脚本

### PR #10 五门禁验收

`acceptance` 是显式手动验收模式，不随 cron 启动，也不部署站点。共享账本保存每关真实 PASS 证据；Gate 3 的传输层在 Gate 1 / Gate 2 未通过时拒绝 POST。每条直接内容任务有稳定 taskId，最多一次 POST、一个返回记录，触发前持久化原额度预留和 triggering 意图，随后原子保存 running / ready / settled 历史。错误记录不冒充内容记录。

旧任务生命周期使用 `status: expired_404`、`rawStatus:404`、原因、时间和证据引用。原会计 `state:reserved`、月份、limit 和 creditLimit 保持不变；新代码通过统一 pending 判断解除阻断，旧线上代码在合并前仍会保守阻断。新验收结清任务的会计状态为 complete、生命周期状态为 settled。

一次性 TikTok / Instagram 验收使用独立 `acceptance-direct-single-record` 授权类型，绑定本次用户指令、平台、内容采集器和单条输入，不冒用既有 scheduled-free-only 批准。每个返回记录保守预留 1 credit，保留 `billingVerified:false` 和未知现金支出。运行前后尝试读取官方 `/trials/free_tier` 额度；403 单独记录为缺少账单读取权限，不充当采集 API 权限失败或免费额度不足，也不扩大已授权的两条上限。额度读数不能替代现金账单核实。

已经实际完成的前两关：

- [Gate 1](https://github.com/faxiusanda9-coder/seoul-os/actions/runs/47681190931)：供应商 GET 1、POST 0；核销后 resume-only GET 0、POST 0、exit 0；14 条原记录保留。
- [Gate 2](https://github.com/faxiusanda9-coder/seoul-os/actions/runs/47681776436)：官方 schema GET 3、供应商 GET 0 / POST 0；13 项路由测试通过，8 项错配均在本地拒绝。
- [Gate 3](https://github.com/faxiusanda9-coder/seoul-os/actions/runs/47682942234)：GET 104 / POST 2；TikTok `sd_mxc5iiull09z22l6x` 和 Instagram `sd_mxc5oihm2irwl4b3dc` 各 1 条，均 running → ready → settled。二次 resume-only GET 0 / POST 0、exit 0，账本不变。更早的额度权限预检运行因 403 结束，GET 1 / POST 0；该次没有创建采集任务。
- Gate 4 实测总 GET 14 / POST 0（默认环境 6、Instagram 环境诊断 2、临时定域权限对照 6）。TikTok 两个 CDN 直链持续 HTTP 403；Instagram 为 206 / video/mp4，在全新 Edge 临时上下文为测试源授予 local-network-access 后真实播放前进 1.51 秒、readyState 4、无 crossorigin。默认上下文的 CDP 明确记录 LocalNetworkAccessPermissionDenied。没有修改日常浏览器配置、关闭全局 Web 安全或转存媒体。
- Gate 5：项目全量 189/189、Node 18 独立脚本自检 42/42，全部 exit 0、无失败或跳过。构建保留原有 500kB chunk 警告；单独重跑无新增警告，产物仍为 index-CLwTSBKZ.js / index-D20EKsL_.css。并行首次构建的性能耗时提示与单独重跑日志分别保留。

以上是改造前的直链诊断历史。后续用户决定改用官方 Embed，不引入对象存储，并明确 User 级 Key 的账单读取 403 不作为代码阻塞条件。本轮不重跑 Gate 1～3，也不触发新采集；新的播放验收和合并结论见 [PR #10 Embed 验收](pr10-embed-acceptance.md)。账单未知值继续保留，不冒称已核对现金支出。

每关状态文件、命令 stdout、实际 HTTP 计数和共享账本前后快照在该运行的 acceptance artifact。含签名媒体 URL 的原始结果仅保留在临时 runner / 受控 artifact；共享 Git 只保留稳定原帖 URL、内容 ID、状态和核销/入账证据。

在私密工作目录创建 `jobs-state.json`，例如当前已知的 NEXZ 旧任务：

```json
{
  "schemaVersion": 1,
  "jobs": [{
    "id": "seoul-nexz-2026-10-19",
    "snapshotId": "sd_mvfch5uf1yyqezxnve",
    "type": "tiktok_posts",
    "datasetId": "gd_lu702nij2f790tmv9h",
    "urls": ["https://www.tiktok.com/@nexz_official/"],
    "limit": 8,
    "status": "running"
  }]
}
```

从仓库根目录使用 PowerShell：

```powershell
# 在当前进程已有密钥变量的前提下执行，不把密钥写进脚本。
node scripts/brightdata-pipeline.mjs --state=jobs-state.json --output=scraped-results.json
```

CLI 固定 resumeOnly=true，不接受暗中启用 POST 的参数。新任务由模块调用方传 `resumeOnly:false`、`newTasks` 和 `authorizeTrigger`；后者必须接项目现有的持久化预算和许可检查，缺失即拒绝。不能仅改一个布尔值绕过共享账本。Instagram Posts/Reels 的采集器路由已区分，但这不代表已开通或验证 Instagram 生产同步；新平台的费用/用途和输入字段仍须对应采集器核实。

持久化顺序为：旧任务恢复 → 无未结清任务才允许新任务 → 持久化触发意图/预算 → 单次 POST → 立即保存 snapshot ID → GET 进度/结果 → 结果和结清状态一起原子保存。POST 结果不明且无 ID 时保持 triggering，阻止后续触发；不会把损坏的状态文件重置为空。输出文件从整个 journal 重建，不会在下次启动时清空历史结果。

## 播放探活的准确含义

`verifyMediaPlayable` 是可选诊断，必须指定精确的 `allowedHosts` 和待比较的 `siteOrigin`。请求 `Range: bytes=0-1023`，不携带 Bright Data 密钥，不跟随重定向，收到响应后立即取消 body；即使服务器返回 200 并忽略 Range，也不下载完整视频。

- `accessible`：此次 Node 请求是否得到 200/206 和 video/* MIME。
- `corsAllowsFetch`：响应头是否允许给定 Origin 进行无凭据 CORS fetch。
- Node 探活保持 `playable:null`、`browserPlaybackVerified:false`；独立 Edge 验证脚本只有在真实媒体时间前进至少 1 秒后才标记 `playable:true`。
- `needProxyOrOss` 为风险布尔值，仅由 HTTP 错误、非视频 MIME 或签名/到期/session 链接风险触发；缺少 CORS 本身不触发。网络错误本身也不代表必须转存。

不带 crossorigin 的 HTML video 可以使用非 CORS 请求加载资源；CORS fetch、canvas 和普通媒体播放的要求不同。参考 [MDN video crossorigin](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/video#crossorigin)。octet-stream 不当作已确认的视频类型。脚本不自动下载、转存、部署媒体，也不把带签名的 CDN 直链加入 Seoul 的公开索引。

## 验证

`npm run test:pipeline` 验证恢复顺序、零重复 POST、模糊结果保留、状态损坏、严格域名路由、结果重启保留、权威账本预留不退款及媒体探测不误判。`node --test tests/*.test.mjs` 和 `npm run build` 检查原有项目兼容性。离线 fixtures 不冒充实际 API 或播放验证。
