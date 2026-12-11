# rail-planner MCP

rail-planner MCP 是为 AI 助手提供国铁出行规划能力的 MCP 服务，支持行程规划、车次时刻与途经线路、余票与票价查询。方案在本地用 rail-planner 网页版的离线搜索器查找；时刻表取自路路通离线数据，余票、票价和开行日历来自 12306，线路与车站资料来自[中国铁路地图](https://cnrail.geogv.org/zhcn/)。

配套 skill 位于 `skill/rail-trip/`，用于指导 AI 理解出行需求、确定候选车站并解读查询结果。同时配置了[高德地图 MCP](https://lbs.amap.com/api/mcp-server/gettingstarted)时，skill 会在出发地或目的地是具体地点时，用它查附近车站，并比较步行、公交地铁和打车的接驳时间；没有配置时，会请用户改说车站名或城市名。

## 让 AI 帮你安装

把下面这句话发给正在使用的 AI 助手，例如 Claude Code、Codex、Cursor：

```text
请按照 https://github.com/XiaoMengXinX/Rail-Planner/blob/master/mcp/llms-install.md 为我安装 rail-planner MCP 和 rail-trip skill。
```

[llms-install.md](llms-install.md) 写明了检查环境、注册 MCP、安装 skill 和验证的步骤，覆盖 Claude Code、Claude Desktop、Cursor、VS Code、Codex、Pi 和 ZCode。手动安装见下文[安装](#安装)一节。

## 使用用例

| 可以这样问 AI | 规划参数 |
| --- | --- |
| 明天从昆明出发，只坐高铁动车，怎么才能尽快到西安。 | `rank: "arrival"`，`trainTypes: "GTKDCS"` |
| 明天14:00从深圳机场出发，只坐城际，怎么才能尽早到珠海机场站。 | `leaveAfter: "14:00"`，`rank: "arrival"`，`lines: ["城际"]` |
| 12月13日17:00后从北京去成都，只要第二天16:00前到就行，帮我找用时最短的方案。 | `leaveAfter: "17:00"`，`rank: "duration"`，`arriveBy: "2026-12-14 16:00"` |
| 明天09:00后从西安东到上海虹桥，经过武西高速和郑渝高速，换乘次数不限，要最早到达的方案。 | `leaveAfter: "09:00"`，`rank: "arrival"`，`via: ["武西高速", "郑渝高速"]`，`maxTransfers: null` |

AI先用 `now` 确定出行日期，再调用 `plan_trip`，最后用 `show_results` 展示选中的方案。

## 工具

| 工具 | 作用 |
| --- | --- |
| `now` | 北京时间的日期、时刻和星期 |
| `find_stations` | 按站名片段、拼音或电报码找车站 |
| `station_info` | 车站所在线路、相邻站、可换乘车站、同城车站 |
| `line_info` | 线路类型、设计速度、站序和里程 |
| `plan_trip` | 从出发地到目的地的行程规划，附余票、票价和每程经过的线路 |
| `train_schedule` | 车次经停时刻、途经线路和指定日期是否开行 |
| `query_tickets` | 两站间某天的余票和票价 |
| `show_results` | 一次展示若干 `plan_trip`、`query_tickets` 结果，支持 MCP Apps 的客户端显示结果卡片 |

`plan_trip` 接受多个候选出发站和到达站，每个站可以带上市内交通分钟数。工具在各站对的出发窗口里搜索，保留出发时刻、到达时刻和换乘次数各有优势的方案，再按最早到达或从出发地到目的地的总用时排序。最早到达、多条必经线路和不限换乘次数的查询直接按指定目标搜索。

`leaveAfter` 和 `leaveBefore` 默认是出发当天的 00:00 和 23:59，`arriveBy` 默认是从出发当天算起第 5 天的 23:59。可用 `leaveBefore` 限定出发时段，用 `arriveBy` 指定最晚到达时间。`arriveBy` 接受当天的 `HH:MM` 或带日期的 `YYYY-MM-DD HH:MM`。结果的 `window` 会返回实际使用的出发时段和最晚到达时间。

`plan_trip` 有三种方式表达可乘范围。`trainTypes` 可以和另外两种同时用，`lines` 和 `via` 不能同时用：

- `trainTypes` 按车次字头过滤。
- `lines` 是优先的线路范围，可写“城际”“高铁”或具体线路名。结果先列范围内的方案，再附上范围外但出发更晚、到达更早或换乘更少的方案，并注明超出范围的区段。确定不了线路的区段标为“未收录线路”。
- `via` 指定必经线路。单条可传字符串，多条传数组，例如 `['武西高速', '郑渝高速']`。每个方案实际乘坐的区段必须确认经过全部指定线路，可以在同一趟车上经过多条线路，经过顺序不限。多线搜索返回包含所有乘车段和换乘的完整方案。

`maxTransfers: null` 表示不限换乘次数。指定次数时支持 0–8，默认 2。

规划先只用离线时刻表选出要展示的方案，再用 12306 核验这些方案。查询余票时，每一程先看余票状态：在售或还没开售算当天开行，12306 标为停运算停运。余票状态无法确认时查开行日历。只开启 `verify` 时仅查开行日历。开行日历只按车次号查，偶尔会查到同号的另一趟车（如 G98 也是一趟港铁车次），所以有明确余票状态时以余票为准。查余票时还确认每一程能买到票或候补。12306 查余票时会把两端扩展到各自城市的全部车站，一次查询的结果按车站对保存，同城其他车站之间直接复用。有方案不通过时，把 12306 的结果记入离线搜索（停运的日期不再开行，无票车次在同一对车站间排除），重新选方案再核验，直到全部通过。所以 12306 只查展示的方案和被它们替换掉的方案里的车次。

`plan_trip`、`query_tickets`、`train_schedule` 的 `format` 参数可选 `json`、`markdown`、`text`，默认 `json`；`show_results` 默认 `markdown`。选后两种时，文本内容是排好版的结果，`structuredContent` 里仍有完整的结构化数据，方便接入聊天机器人。

Desktop客户端可将 `plan_trip`、`query_tickets` 或 `show_results` 的结果传入 `node mcp/render-result.mjs <plan|tickets|results> html`，生成可离线预览的HTML。TUI直接用 `show_results` 默认返回的 Markdown。两端共用表格定义，使用方式见[展示模板](skill/rail-trip/references/presentation.md)。

余票和核验有三个开关：`tickets` 决定是否在结果中附上余票和票价，`requireTickets` 只保留有票的方案，`verify` 决定是否核验开行。`requireTickets`、`seatChange` 打开时也会查询余票并附在结果中。`verify`、`tickets`、`requireTickets`、`seatChange` 都关闭时，规划完全不访问 12306。查询余票时，所乘区间既无余票、也不能候补的车次会被排除；只能候补的车次照常列出，席别标“候补”。车次开通候补、席别已售完且候补未满时可以候补，无座和多功能座不能候补。打开 `requireTickets` 时，只能候补的车次也会被排除。还没开售的车次（最后一个预售日开售前）不论是否打开 `requireTickets` 都照常列出，写明起售时间和各席别票价，`saleOpens` 是 12306 给的起售时间，如“8点15分起售”。

`seatChange` 查车内换座：直达车全程没有余票时，在途经站中从中间往两边最多试 6 个车站，每站分别查前后两段的余票，两段都有余票的作为换座站，写在该程的 `seatChange`。换乘方案不查。

行程详情中的车型来自路路通`jlb.dat`，按车次和列车始发日匹配。查到时，结果的分程含`rollingStock`字段，内容可能包含重联等编组说明。

`show_results` 带有 MCP Apps 视图 `ui://rail-planner/result.html`。客户端每调用一次带视图的工具就显示一张卡片，所以查询工具不带视图：`plan_trip`、`query_tickets` 的结果带 `resultId`，server 在进程内保留最近 50 个，AI 查询完成后用 `show_results` 按顺序传入要展示的 `resultId`，可附总标题和每个结果的小标题。Claude、ChatGPT、VS Code、Cursor、Codex Desktop、ZCode 等支持 MCP Apps 的客户端显示一张结果卡片，其他客户端得到 `format` 指定的文本。视图由 `app-view.mjs` 生成，把 `skill/rail-trip/assets/result.html`、`format.mjs` 和 `web/dates.mjs` 内联成一个页面，和 HTML 文件、Markdown 共用同一套渲染代码。修改 Markdown 表格后运行 `node scripts/build-tui-examples.mjs`，重新生成 skill 里的 TUI 范例。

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

第一次调用工具时，server 从本仓库的 GitHub release 下载时刻表数据包。release 每天从路路通同步一次，server 也每天检查一次：距上次检查满一天后的第一次工具调用会在后台查询新版本，这次调用照常使用当前时刻表；有新版本时下载并在后台建好，之后的调用改用新时刻表，不用重启。设置 `RAIL_PLANNER_DB` 时使用本地文件，不检查更新。12306 余票和票价在进程内缓存 10 分钟。开行日历按车次和始发日期缓存 1 小时，12306 未收录的车次也缓存 1 小时。

`data/` 下的线路和车站数据改编自中国铁路地图，按 CC BY-SA 4.0 发布，署名和改编说明见 [data/README.md](data/README.md)。

MCP 从 `data/geogv.json` 读取线路和站序，从 `data/geogv-connections.json` 读取瓦片中识别出的联络线，从 `data/geogv-tile-lines.json` 读取车站接口未收录、但瓦片上画出的线路及车站关联。规划和查时刻表时直接使用本地数据，按顺序运行：

```sh
node scripts/crawl-geogv.mjs
node scripts/crawl-geogv-connections.mjs
node scripts/crawl-geogv-tile-lines.mjs
```

第一个脚本抓取时刻表车站所在线路、可换乘车站、线路站序和里程。原始响应保存在缓存目录的 `geogv-crawl.jsonl`，中断后直接重跑即可续爬。要重新请求上游数据，运行 `node scripts/crawl-geogv.mjs --refresh`。

第二个脚本默认自动扫描全国。从cnrail当前瓦片源的覆盖范围开始，按线路目录和车站ID筛选含大陆铁路的瓦片，逐级下钻到第9级发现具名联络线。脚本在瓦片内拼接同名轨道、去重边，再选取疑似端点和多线共用节点附近的最高精度瓦片，核对轨道的接轨位置、切线方向和桥隧属性。瓦片按源版本缓存在 `geogv-tiles/`，中断后重跑可继续，瓦片源更新后会使用新的缓存目录。

生成的 `connections` 收录能匹配两端正线和车站锚点的具名联络线，`variants` 保存同名线路的不同接轨方向。`unresolved` 记录已发现但接轨仍待确认的名称。也可传入一对或多对对角车站生成指定区域的数据，例如 `node scripts/crawl-geogv-connections.mjs 白洋淀 徐水东`。

第三个脚本补车站接口的缺口，例如琶莲城际线：车站接口没有把广州莲花山、化龙南、深井、琶洲关联到这条线，瓦片上却画着它的轨道。脚本找出时刻表里相邻停站却没有共同线路的区段，先在覆盖两站的第9级瓦片中拼接同名轨道，找出同时贴近两站（约 140 m 以内）的线路（“广惠城际线 狮子洋隧道”这类分段归入主线）。第9级的线形简化较多，短区段量出的距离会偏长，所以再换到最多 4 个瓦片能覆盖这段区间的最精细级别，沿轨道重新量距离。然后按以下规则判断：

- 沿轨道的距离与时刻表里程相符（相差不超过 1.5 km 或 8%）的线路只有一条时写入。
- 地图按颜色区分线路类型，瓦片的 `type` 依次是 HSR 高速铁路、RR 快速铁路和城际铁路、R 普通铁路（客运）、F 普通铁路（货运）。证据车次全是普速车时，不采用高速铁路。动车组区段有多条并行线路都相符时，取高速铁路或城际铁路，例如白云湖一带并行的广清城际线和京广线。
- 只给车站接口没挂任何线路的车站补线，同一区段的另一端也一起关联，它通常是这条线与其他线路的交汇处，例如琶莲城际线的广州莲花山和琶洲、广清城际线的广州白云。两站都已有线路的区段不写入，因为两站之间可能换了线，例如大同南到应县西在怀仁东从张大客专转入大西高速。
- 线路名对得上目录里的分段线路时（例如“渝厦高速线渝常段”），归入该分段。
- 涉及没挂线路的车站、但不满足以上条件的区段放进 `candidates`，核实后再调整规则。

`lines` 是目录里没有的线路及其沿轨道的站序（`runs`），`links` 是车站与线路的关联及时刻表证据，`coverage` 记录扫描范围。两站跨越超过 9 个瓦片的区段多为跨线快车，由联络线数据处理，不在此核查。MCP 加载时把这些线路以 `tile:线名` 加入线路表，车站资料和线路资料会注明来源是地图瓦片。

`plan_trip` 和 `train_schedule` 的线路区段优先取路路通数据包 `routes.dat` 里的列车径路。路路通按车次记录列车依次走哪几条线路、在哪个车站或线路所转线，联络线也有名字，例如 G5 走京沪高速线到黄渡所，经黄渡联络线到南翔北所，再走沪宁城际线进上海。路路通的线路名最长五个字（“沪宁高速”“京港合安段”），所以先按名称、再按共有车站对应到中国铁路地图的线路目录：共有车站最多的那条线占路路通线路车站的八成以上，且明显多于第二名，或者名称开头相同、只是多于第二名时，改用目录里的整条线名，线路类型也随之确定。对应不上的线路（多为黄南线、虹封线这类短线）保留路路通原名。线路范围判断时，联络线没有自己的类型，跟随它两头连接的线路：前后区段都在范围内时，联络线也算在范围内。联络线指目录里类型为联络线的线路，以及名字以“联络线”“联络”“联线”或“联”结尾的线路，目录给它们标了其他类型时也算（如徐州东联络线在目录里是高速铁路）。“未收录线路”、目录里没有的其他路路通线路和两头都没有其他线路的联络线类型未知，按车次字头判断：C、S 字头车次算城际，G、T 字头车次算高铁，只写线路名时视为在范围内。

没有径路的车次，以及径路里找不到的停站，按中国铁路地图的线路目录确定：两站同在一条或几条线路上时取这些线路，两站不在同一条线路上时按接轨关系推断，推断出的区段用 `inferred` 标记，都不行时标为“未收录线路”。相邻两站同在几条线路上时（如哈尔滨、天津这类普速线和高铁共用的车站），取两站在线路上的里程差与时刻表里程最接近的线路；里程也一样时，动车组取高速铁路，普速列车取普速线路；仍分不开时用“/”列出候选。线路目录里的分段（例如“京港高速线合安段”“京港高速线安九段”）在行程中统一写成整条线“京港高速线”，`lines` 写分段名称时也按整条线匹配。`line_info` 返回联络线的分析锚点及瓦片来源，锚点可能是列车不停靠的车站。

| 环境变量 | 作用 |
| --- | --- |
| `RAIL_PLANNER_DB` | 使用本地 an.db，不再下载 |
| `RAIL_PLANNER_CACHE` | 缓存目录，默认 `~/.cache/rail-planner-mcp` |

12306 只能查询今天起 14 天内的车次、开行日历和余票，各工具的日期都限在这个范围内。时刻表数据里没有的车站（例如尚未开通或不办理客运的站）无法规划，需要改用附近的车站。
