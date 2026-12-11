# 行程和线路展示模板

从会话实际使用的客户端选择输出。用同一份MCP结果填充模板，保留MCP的方案顺序。补充结论可放在表格或文件链接外。

## TUI和聊天

查询完成后调用 `show_results` 并传 `format: "markdown"`，将返回的Markdown作为正文呈现，保留表头和行顺序。输出应和[TUI表格范例](tui-examples.md)一致。已取得JSON或需要补充已核验字段时，用下面的命令生成相同的Markdown。

- 行程先给方案对比表（方案、出发、到达、总时长、换乘、票价余票），再给分程表（车次或换乘、起点、终点、用时、里程、票价余票）。TUI 和纯文本的对比表只列范围内方案，范围外方案在表后各占一行，写明出发到达、换乘次数、好在哪里和超出范围的区段；分程表展开每个范围内方案，范围外方案用户追问时再展开。HTML 对比全部方案，范围外方案默认折叠。HTML 在每程下注明车型和经过的线路，多条线路用“→”连接；TUI 和纯文本不列线路、车型和区间均速，用户追问时再回答。同站换乘、异站换乘和接驳各占一行；只有调用时带了市内交通分钟数才有接驳。票价按“席别 ¥价格 余票”从低到高列出有票的席别，再按“席别 ¥价格 候补”列出可以候补的席别，其余无票的席别合并成一句。车内换座在该程下面加“换座前”“换座后”两行，只列两段各自有票的席别。
- 径路先给区段表，再按结果列出换线位置及线路顺序。里程或时刻缺失时对应单元格显示 `—`。

## 支持 MCP Apps 的客户端

Claude、ChatGPT、VS Code、Cursor、Codex Desktop、ZCode 等支持 MCP Apps 的客户端，在调用 `show_results` 时显示一张结果卡片，样式和下面的HTML模板相同。`plan_trip`、`train_route`、`query_tickets` 本身不显示卡片，查询过程中的结果不会出现在对话里。卡片已经出现时不用再生成HTML文件，回答只补充表格之外的结论和风险。

## Desktop

客户端不支持 MCP Apps、但能预览HTML文件时，使用[HTML模板](../assets/result.html)渲染本次结果。行程列表展示各方案的出发和到达时刻、总时长、换乘与票价余票。点击一行可展开分程时间轴，同时只展开一条方案。范围外方案可从列表下方展开。余票列表每行一趟车，点击可展开这趟车在离线时刻表里的全部经停站和到时、发时、停留，上下车站标为蓝色，乘车区间外的车站显示为灰色；经停站由 `show_results` 补入，渲染文件时使用 `show_results` 的结果。生成HTML文件后给出可打开的文件路径，供客户端预览。

查询完成后调用 `show_results`，把返回的 `structuredContent`（`format: "json"` 时文本内容就是它）存成文件，用 `results` 类型渲染。单个 `plan_trip`、`train_route`、`query_tickets` 结果也可分别用 `plan`、`route`、`tickets` 类型渲染。文件只包含结果对象。渲染命令使用仓库里 `mcp/render-result.mjs`，通过 npx 安装时先克隆仓库并运行 `npm install`。

```sh
node /path/to/rail-planner/mcp/render-result.mjs plan html < result.json > itinerary.html
node /path/to/rail-planner/mcp/render-result.mjs route html < result.json > train-route.html
node /path/to/rail-planner/mcp/render-result.mjs results html < show-results.json > trip.html
node /path/to/rail-planner/mcp/render-result.mjs plan markdown < result.json
```

`plan` 对应 `plan_trip`，`route` 对应 `train_route`。需要补充径路数据时，仅在核对来源后向对应 `segments[]` 填入可用字段。`km` 为里程，`minutes` 为同一车次区段耗时，`designSpeed` 为带单位的线路设计速度。保留原有候选线路和换线数据。无法生成或预览HTML的客户端使用TUI表格。
