# rail-planner MCP

rail-planner MCP 是为 AI 助手提供国铁出行规划能力的 MCP 服务，支持行程规划、车次时刻、列车径路、余票与票价查询。路径搜索与开行核验沿用 rail-planner 网页版的实现；时刻表取自路路通离线数据，余票、票价和开行日历来自 12306，线路与车站资料来自[中国铁路地图](https://cnrail.geogv.org/zhcn/)。

配套 skill 位于 `skill/rail-trip/`，用于指导 AI 理解出行需求、确定候选车站并解读查询结果。同时配置了[高德地图 MCP](https://lbs.amap.com/api/mcp-server/gettingstarted)时，skill 会在出发地或目的地是具体地点时，用它查附近车站，并比较步行、公交地铁和打车的接驳时间；没有配置时，会请用户改说车站名或城市名。

## 让 AI 帮你安装

把下面这句话发给正在使用的 AI 助手，例如 Claude Code、Codex、Cursor：

```text
请按照 https://github.com/XiaoMengXinX/Rail-Planner/blob/master/mcp/llms-install.md 为我安装 rail-planner MCP 和 rail-trip skill。
```

[llms-install.md](llms-install.md) 写明了检查环境、注册 MCP、安装 skill 和验证的步骤，覆盖 Claude Code、Claude Desktop、Cursor、VS Code、Codex、Pi 和 ZCode。手动安装见下文[安装](#安装)一节。

## 工具

| 工具 | 作用 |
| --- | --- |
| `now` | 北京时间的日期、时刻和星期 |
| `find_stations` | 按站名片段、拼音或电报码找车站 |
| `station_info` | 车站所在线路、相邻站、可换乘车站、同城车站 |
| `line_info` | 线路类型、设计速度、站序和里程 |
| `plan_trip` | 门到门行程规划，附余票、票价和每程经过的线路 |
| `train_schedule` | 车次经停时刻和指定日期是否开行 |
| `train_route` | 12306车次地图径路、途经节点和cnrail线路候选 |
| `query_tickets` | 两站间某天的余票和票价 |
| `show_results` | 一次展示若干 `plan_trip`、`train_route`、`query_tickets` 结果，支持 MCP Apps 的客户端显示结果卡片 |

`plan_trip` 接受多个候选出发站和到达站，每个站可以带上市内交通分钟数。工具对每一组出发站和到达站，在出发时间窗口内反复调用搜索器：先找出用时最短的方案，再分别在“到达更早”和“出发更晚”两个子窗口里继续搜索，得到一组互不被支配的方案，最后按最早到达或门到门用时排序。每个方案都已用 12306 开行日历核验。

`leaveAfter` 和 `leaveBefore` 默认是出发当天的 00:00 和 23:59，`arriveBy` 默认是从出发当天算起第 5 天的 23:59。可用 `leaveBefore` 限定出发时段，用 `arriveBy` 指定最晚到达时间。`arriveBy` 接受当天的 `HH:MM` 或带日期的 `YYYY-MM-DD HH:MM`。结果的 `window` 会返回实际使用的出发时段和最晚到达时间。

`plan_trip` 有两种方式表达可乘范围：

- `trainTypes` 按车次字头过滤。
- `lines` 是优先的线路范围，可写“城际”“高铁”或具体线路名。结果先列范围内的方案，再附上范围外但出发更晚、到达更早或换乘更少的方案，并注明超出范围的区段。中国铁路地图没收录线路的区段标为“未收录线路”。

`plan_trip`、`query_tickets`、`train_schedule`、`train_route` 的 `format` 参数可选 `json`、`markdown`、`text`，默认 `json`；`show_results` 默认 `markdown`。选后两种时，文本内容是排好版的结果，`structuredContent` 里仍有完整的结构化数据，方便接入聊天机器人。

Desktop客户端可将 `plan_trip`、`train_route`、`query_tickets` 或 `show_results` 的结果传入 `node mcp/render-result.mjs <plan|route|tickets|results> html`，生成可离线预览的HTML。TUI直接用 `show_results` 默认返回的 Markdown。两端共用表格定义，使用方式见[展示模板](skill/rail-trip/references/presentation.md)。

`train_route` 传入车次 `train` 和列车始发日 `date`，可用 `from`、`to` 按12306径路节点名称截取区段。`segments` 按12306的 `index` 排序，端点可以是列车不停靠的车站或线路所。`lineCandidates` 来自cnrail的站序和联络线接轨数据，空数组表示线路待确认。设 `includeGeometry: true` 可取得12306原始坐标折线，供绘图使用。结果按车次和始发日在进程内缓存5分钟，`plan_trip` 的搜索过程独立运行。

`lineChanges` 按行车顺序给出换线的 `fromLine`、`toLine` 及发生换线的径路节点或区段 `from`、`to`。`evidence` 为 `route-node` 时，换线前后的区段各有唯一线路，为 `route-anchors` 时，径路节点匹配具名联络线的两端，为 `route-polyline` 时，12306折线按方向通过cnrail的接轨位置。跨两个径路区段匹配时，`via` 给出其共同节点。`connector` 为名称时表示识别出具名联络线，为 `null` 时表示匹配无名轨道，缺省时表示只识别到正线间的换线。折线匹配使用同名径路节点对齐两套坐标，匹配范围取决于本地拓扑和径路端点覆盖。

Markdown和纯文本按行车顺序展示换线，例如 `达成线→高南线` 或 `霸徐线→霸徐京广高速联络线→京广高速线`。

余票和核验有三个开关：`tickets` 决定是否在结果中附上余票和票价，`requireTickets` 只保留有票的方案，`verify` 决定是否用 12306 开行日历核验。`requireTickets`、`seatChange` 打开时也会查询余票并附在结果中。`verify`、`tickets`、`requireTickets`、`seatChange` 都关闭时，规划完全不访问 12306。查询余票时，所乘区间既无余票、也不能候补的车次会被排除；只能候补的车次照常列出，席别标“候补”。候补信息来自余票接口每行的第 37 项（车次是否开通候补）和第 38 项（不能候补的席别代码），无座不能候补。打开 `requireTickets` 时，只能候补的车次也会被排除。

`seatChange` 查车内换座：直达车全程没有余票时，在途经站中从中间往两边最多试 6 个车站，每站分别查前后两段的余票，两段都有余票的作为换座站，写在该程的 `seatChange`。换乘方案不查。

行程详情中的车型来自路路通`jlb.dat`，按车次和列车始发日匹配。查到时，结果的分程含`rollingStock`字段，内容可能包含重联等编组说明。

`show_results` 带有 MCP Apps 视图 `ui://rail-planner/result.html`。客户端每调用一次带视图的工具就显示一张卡片，所以查询工具不带视图：`plan_trip`、`train_route`、`query_tickets` 的结果带 `resultId`，server 在进程内保留最近 50 个，AI 查询完成后用 `show_results` 按顺序传入要展示的 `resultId`，可附总标题和每个结果的小标题。Claude、ChatGPT、VS Code、Cursor、Codex Desktop、ZCode 等支持 MCP Apps 的客户端显示一张结果卡片，其他客户端得到 `format` 指定的文本。视图由 `app-view.mjs` 生成，把 `skill/rail-trip/assets/result.html`、`format.mjs` 和 `web/dates.mjs` 内联成一个页面，和 HTML 文件、Markdown 共用同一套渲染代码。修改 Markdown 表格后运行 `node scripts/build-tui-examples.mjs`，重新生成 skill 里的 TUI 范例。

换站换乘默认只允许中国铁路地图标明可直接换乘的车站对，例如广州南和番禺。路路通整座城市的同城分组需要显式打开。

车次字头按 2026-11-25 和 2026-12-28 两批车次变更的规则解释，具体写在 server 的说明和 skill 里。

## 安装

需要 Node.js 22 或更高版本。

### 手动安装

Claude Code：

```sh
claude mcp add --scope user rail-planner -- npx -y github:XiaoMengXinX/Rail-Planner
```

其他客户端在 MCP 配置中加入：

```json
{
  "mcpServers": {
    "rail-planner": {
      "command": "npx",
      "args": ["-y", "github:XiaoMengXinX/Rail-Planner"]
    }
  }
}
```

各客户端的配置文件位置和写法见 [llms-install.md](llms-install.md)。第一次启动要从 GitHub 下载代码，耗时较长，可以先运行一次 `npx -y github:XiaoMengXinX/Rail-Planner < /dev/null`。

支持 skill 的客户端再安装 rail-trip skill，以 Claude Code 为例：

```sh
git clone --depth 1 https://github.com/XiaoMengXinX/Rail-Planner.git /tmp/rail-planner
cp -R /tmp/rail-planner/mcp/skill/rail-trip ~/.claude/skills/
```

### 从源码运行

```sh
git clone https://github.com/XiaoMengXinX/Rail-Planner.git
cd Rail-Planner
npm install
node mcp/server.mjs
```

客户端配置中把命令换成 `node`，参数写 `mcp/server.mjs` 的绝对路径。

## 数据与缓存

第一次调用工具时，server 从本仓库的 GitHub release 下载时刻表数据包。release 每天从路路通同步一次，server 也每天检查一次：距上次检查满一天后的第一次工具调用会在后台查询新版本，这次调用照常使用当前时刻表；有新版本时下载并在后台建好，之后的调用改用新时刻表，不用重启。设置 `RAIL_PLANNER_DB` 时使用本地文件，不检查更新。12306 余票在进程内缓存 5 分钟。

`data/` 下的线路和车站数据改编自中国铁路地图，按 CC BY-SA 4.0 发布，署名和改编说明见 [data/README.md](data/README.md)。

MCP 从 `data/geogv.json` 读取线路和站序，从 `data/geogv-connections.json` 读取瓦片中识别出的联络线，从 `data/geogv-tile-lines.json` 读取车站接口未收录、但瓦片上画出的线路及车站关联。规划和查时刻表时直接使用本地数据，按顺序运行：

```sh
node scripts/crawl-geogv.mjs
node scripts/crawl-geogv-connections.mjs
node scripts/crawl-geogv-tile-lines.mjs
```

第一个脚本抓取时刻表车站所在线路、可换乘车站、线路站序和里程。原始响应保存在缓存目录的 `geogv-crawl.jsonl`，中断后直接重跑即可续爬。要重新请求上游数据，运行 `node scripts/crawl-geogv.mjs --refresh`。

第二个脚本默认自动扫描全国。从cnrail当前瓦片源的覆盖范围开始，按线路目录和车站ID筛选含大陆铁路的瓦片，逐级下钻到第9级发现具名联络线。脚本在瓦片内拼接同名轨道、去重边，再选取疑似端点和多线共用节点附近的最高精度瓦片，核对轨道的接轨位置、切线方向和桥隧属性。瓦片按源版本缓存在 `geogv-tiles/`，中断后重跑可继续，瓦片源更新后会使用新的缓存目录。

生成的 `connections` 收录能匹配两端正线和车站锚点的具名联络线，`variants` 保存同名线路的不同接轨方向。只有接轨点的分支供 `train_route` 用折线核对。`anonymous` 保存细节瓦片内两端分别接到不同线路的无名轨道候选。`unresolved` 记录已发现但接轨仍待确认的名称。也可传入一对或多对对角车站生成指定区域的数据，例如 `node scripts/crawl-geogv-connections.mjs 白洋淀 徐水东`。

第三个脚本补车站接口的缺口，例如琶莲城际线：车站接口没有把广州莲花山、化龙南、深井、琶洲关联到这条线，瓦片上却画着它的轨道。脚本找出时刻表里相邻停站却没有共同线路的区段，先在覆盖两站的第9级瓦片中拼接同名轨道，找出同时贴近两站（约 140 m 以内）的线路（“广惠城际线 狮子洋隧道”这类分段归入主线）。第9级的线形简化较多，短区段量出的距离会偏长，所以再换到最多 4 个瓦片能覆盖这段区间的最精细级别，沿轨道重新量距离。然后按以下规则判断：

- 沿轨道的距离与时刻表里程相符（相差不超过 1.5 km 或 8%）的线路只有一条时写入。
- 地图按颜色区分线路类型，瓦片的 `type` 依次是 HSR 高速铁路、RR 快速铁路和城际铁路、R 普通铁路（客运）、F 普通铁路（货运）。证据车次全是普速车时，不采用高速铁路。动车组区段有多条并行线路都相符时，取高速铁路或城际铁路，例如白云湖一带并行的广清城际线和京广线。
- 只给车站接口没挂任何线路的车站补线，同一区段的另一端也一起关联，它通常是这条线与其他线路的交汇处，例如琶莲城际线的广州莲花山和琶洲、广清城际线的广州白云。两站都已有线路的区段不写入，因为两站之间可能换了线，例如大同南到应县西在怀仁东从张大客专转入大西高速。
- 线路名对得上目录里的分段线路时（例如“渝厦高速线渝常段”），归入该分段。
- 涉及没挂线路的车站、但不满足以上条件的区段放进 `candidates`，核实后再调整规则。

`lines` 是目录里没有的线路及其沿轨道的站序（`runs`），`links` 是车站与线路的关联及时刻表证据，`coverage` 记录扫描范围。两站跨越超过 9 个瓦片的区段多为跨线快车，由联络线数据处理，不在此核查。MCP 加载时把这些线路以 `tile:线名` 加入线路表，车站资料和线路资料会注明来源是地图瓦片。

`plan_trip` 和 `train_schedule` 的线路区段用 `inferred` 标记推断结果。相邻两站同在几条线路上时（如哈尔滨、天津这类普速线和高铁共用的车站），取两站在线路上的里程差与时刻表里程最接近的线路；里程也一样时，动车组取高速铁路，普速列车取普速线路；仍分不开时用“/”列出候选。线路目录里的分段（例如“京港高速线合安段”“京港高速线安九段”）在行程中统一写成整条线“京港高速线”，`lines` 写分段名称时也按整条线匹配。`line_info` 返回联络线的分析锚点及瓦片来源，锚点可能是列车不停靠的车站。

| 环境变量 | 作用 |
| --- | --- |
| `RAIL_PLANNER_DB` | 使用本地 an.db，不再下载 |
| `RAIL_PLANNER_CACHE` | 缓存目录，默认 `~/.cache/rail-planner-mcp` |

12306 只能查询今天起 14 天内的车次、开行日历和余票，各工具的日期都限在这个范围内。时刻表数据里没有的车站（例如尚未开通或不办理客运的站）无法规划，需要改用附近的车站。
