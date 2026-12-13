# 行间 - 列车路径规划

在两站之间找用时最短或里程最短的列车方案，可以限制换乘次数、最少换乘时间、最早出发时间和最晚到达时间。时刻表来自路路通的离线数据库，开行状态和票价向 12306 查询。

仓库同时提供 rail-planner MCP：为 AI 助手提供国铁出行规划能力的 MCP 服务，支持行程规划、车次时刻与途经线路、余票与票价查询。安装和使用见 [mcp/README.md](mcp/README.md)。

把下面这句话发给正在使用的 AI 助手，例如 Claude Code、Codex、Cursor，即可安装 MCP 和配套 skill：

```text
请按照 https://github.com/XiaoMengXinX/Rail-Planner/blob/master/mcp/llms-install.md 为我安装 rail-planner MCP 和 rail-trip skill。
```

装好后，可以直接把这句话发给 Agent。

> 明天下午五点后从北京去成都，帮我找用时最短的方案。

更多问法见 [MCP 使用用例](mcp/README.md#使用用例)。

推荐同时安装[高德地图 MCP](https://lbs.amap.com/api/mcp-server/gettingstarted)，这样从地址、景点等具体地点出发时，也能找到附近车站并算出接驳时间，规划更精细。

## 功能

- 站名、拼音、首字母和电报码都能用来找车站。
- 出发日期可选今天到 14 天后，与 12306 可查询的范围一致，最晚到达日期最多晚 4 天，可设最早出发和最晚到达时刻。
- 最多换乘 0–8 次，最少换乘时间 0–720 分钟。
- 按G、T、K、D、C、S、Z、N、V、Y等车次类型筛选，另有“仅普速”预设，包含Z、N、V。2026年12月28日起T、K为动车组。
- 可开启同城换乘，默认 60 分钟，可按站对调整或移除。
- 可切换用时最短或里程最短，支持严格校验。结果自动显示各段最低票价，各段都有票价时显示总价。
- 查询条件存在 URL 片段里，复制链接即可分享。

## 工作方式

```text
浏览器
├─ app.mjs      页面、表单、IndexedDB；网络请求在主线程发出
└─ worker.mjs   解析时刻表，调用 WASM 搜索器，逐段核验开行

Vercel Functions
├─ /api/version             当前时刻表版本
├─ /api/database            时刻表数据包
├─ /api/service-calendar    12306 开行日历
├─ /api/tickets             12306 余票和票价
└─ /api/warm                Cron 预热
```

浏览器不能直接请求路路通和 12306，所以由 Vercel 函数取回或转发。搜索和核验都在浏览器里完成，服务端只负责取数据和转发。

## 搜索口径

- 用时 = 最终到达时刻 − 第一程实际上车时刻，含换乘等待，不含上车前等待。
- 里程最短只用里程完整的车次；里程相同时比用时。
- 默认同站换乘。开启同城换乘后，每次换乘最多跨一次站，时间是固定值。
- 时刻表只有时分，跨日按时间回绕和区间速度上限推算。
- 离线数据里的有效期不等于实际开行，每段都要核验：先看这一段的 12306 余票，在售或未开售算开行，标为停运的算停运；余票里没有这趟车或超出预售期时，再按始发日期查开行日历。停运的剔除后重搜，核验失败不输出方案。
- 12306 查余票时会把两端扩展到各自城市的全部车站，浏览器把一次结果用于它实际返回的全部站对；同城两站的结果可能互不覆盖（珠海和珠海北），所以不按城市代码直接复用。
- 12306 未收录的车次默认按离线规则判断并标注，严格校验时排除。
- 票价是最低席位价格，不是实时余票。

## 部署

1. 推到 GitHub，在 Vercel 导入。`vercel.json` 已配好构建、输出、区域和 Cron。仓库里的 Actions 负责更新时刻表数据。
2. 添加环境变量 `CRON_SECRET`，供 `/api/warm` 校验。
3. 可选：12306 拒绝 Vercel 出口地址时，部署 `worker/` 里的 Cloudflare Worker 中转，并配置 `RELAY_URL`、`RELAY_SECRET`。

## 本地开发

```sh
npm install
npm run dev     # http://127.0.0.1:5173/
npm test
```

需要 Node 22 或更高版本。本地构建不带 BotID，首次打开会下载时刻表数据包。改搜索器后用 `npm run build:wasm` 重新编译 WASM。

## 目录

| 路径 | 作用 |
| --- | --- |
| `web/` | 页面、Worker、搜索器、核验、缓存 |
| `lib/` | 时刻表下载与解析、12306 接口、BotID |
| `api/` | Vercel Functions |
| `router-wasm/` | Rust 搜索器 |
| `scripts/` | 打包、本地服务器、数据同步 |
| `worker/` | Cloudflare Worker 中转 |
| `mcp/` | 面向 AI 助手的铁路出行规划 MCP 服务及配套 skill，见 [mcp/README.md](mcp/README.md) |
| `tests/` | Node 测试 |
