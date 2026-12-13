# 线路和车站数据

| 文件 | 内容 | 来源 | 生成脚本 |
| --- | --- | --- | --- |
| `fare-lines.json` | 线路、站序和运价里程 | 《铁路客运运价里程表》 | `mcp/scripts/crawl-fare-lines.mjs` |
| `geogv.json` | 时刻表车站所在线路、可换乘车站、线路站序和里程 | 中国铁路地图 | `mcp/scripts/crawl-geogv.mjs` |
| `geogv-connections.json` | 从地图矢量瓦片识别的联络线和接轨位置 | 中国铁路地图 | `mcp/scripts/crawl-geogv-connections.mjs` |
| `geogv-tile-lines.json` | 车站接口未收录、瓦片上画出的线路及车站关联 | 中国铁路地图 | `mcp/scripts/crawl-geogv-tile-lines.mjs` |

`fare-lines.json` 是《铁路客运运价里程表》的线路、站序和运价里程，不属于下面的 CC BY-SA 4.0 改编数据。

`geogv*.json` 改编自[中国铁路地图](https://cnrail.geogv.org/zhcn/)，按[知识共享 署名-相同方式共享 4.0 国际许可协议](https://creativecommons.org/licenses/by-sa/4.0/deed.zh-hans)（CC BY-SA 4.0）发布。仓库代码的 AGPL-3.0 许可不适用于这些数据。改编内容：只保留能和 12306 电报码对应的中国境内车站（另含香港西九龙），按路路通时刻表匹配站名；联络线和补充线路由瓦片几何推算，并用时刻表里程核实。规则见 [mcp/README.md](../README.md)。
