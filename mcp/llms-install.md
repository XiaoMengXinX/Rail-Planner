# rail-planner MCP 安装步骤（供 AI 助手执行）

本文件供 AI 助手按步骤为用户安装 rail-planner MCP 和配套的 rail-trip skill。修改配置文件前先备份，只添加或替换 `rail-planner` 这一项，保留其他配置。用户没说明使用哪个客户端时，先询问。

## 1. 检查 Node.js

运行 `node -v`。版本需要 22 或更高；低于 22 或未安装时，请用户先安装 Node.js，不要继续。

## 2. 预先下载

第一次运行要从 GitHub 下载代码，可能超过客户端的启动等待时间，所以先运行一次：

```sh
npx -y github:XiaoMengXinX/Rail-Planner < /dev/null
```

这一步预下载代码和依赖，首次查询需要时刻表时再下载数据包。命令正常退出即可。Windows 的 PowerShell 用 `$null | npx -y github:XiaoMengXinX/Rail-Planner`。

## 3. 注册 MCP

所有客户端使用同一个启动命令：`npx`，参数 `-y github:XiaoMengXinX/Rail-Planner`。

| 客户端 | 做法 |
| --- | --- |
| Claude Code | 运行 `claude mcp add --scope user rail-planner -- npx -y github:XiaoMengXinX/Rail-Planner` |
| Claude Desktop | 编辑 `claude_desktop_config.json`（macOS 在 `~/Library/Application Support/Claude/`，Windows 在 `%APPDATA%\Claude\`），在 `mcpServers` 下加入下面的 JSON 配置 |
| Cursor | 编辑 `~/.cursor/mcp.json`，在 `mcpServers` 下加入下面的 JSON 配置 |
| VS Code | 运行 `code --add-mcp '{"name":"rail-planner","command":"npx","args":["-y","github:XiaoMengXinX/Rail-Planner"]}'` |
| Codex | 在 `~/.codex/config.toml` 加入下面的 TOML 配置 |
| Pi | 编辑 `~/.pi/agent/mcp.json`，在 `mcpServers` 下加入下面的 JSON 配置 |
| ZCode | 编辑 `~/.zcode/cli/config.json`，在 `mcp.servers` 下加入下面的 JSON 配置，并加上 `"type": "stdio"` |

JSON 配置：

```json
"rail-planner": {
  "command": "npx",
  "args": ["-y", "github:XiaoMengXinX/Rail-Planner"]
}
```

TOML 配置（Codex）：

```toml
[mcp_servers.rail-planner]
command = "npx"
args = ["-y", "github:XiaoMengXinX/Rail-Planner"]
startup_timeout_sec = 60
```

从 Dock 或开始菜单启动的桌面客户端可能找不到 `npx`。启动失败时，用 `which npx`（Windows 用 `where.exe npx`）查到完整路径，填到 `command`。

## 4. 安装 skill

支持 skill 的客户端（Claude Code、Codex、Pi、ZCode）再安装 rail-trip skill，它告诉 AI 如何理解出行需求、选择车站和展示结果：

根据下表确定目标目录，已有 `rail-trip` 时先询问用户是否覆盖。以下示例安装到Claude Code，其他客户端替换目标目录。更新时用新版目录替换原目录。

macOS或Linux

```sh
dest="$HOME/.claude/skills"
src=$(mktemp -d)
git clone --depth 1 https://github.com/XiaoMengXinX/Rail-Planner.git "$src" &&
  mkdir -p "$dest" && cp -R "$src/mcp/skill/rail-trip" "$dest/"
```

Windows PowerShell

```powershell
$dest = Join-Path $HOME '.claude/skills'
$src = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
git clone --depth 1 https://github.com/XiaoMengXinX/Rail-Planner.git $src
if ($LASTEXITCODE -eq 0) {
  New-Item -ItemType Directory -Force -Path $dest | Out-Null
  Copy-Item -Recurse (Join-Path $src 'mcp/skill/rail-trip') $dest
}
```

| 客户端 | skill 目录 |
| --- | --- |
| Claude Code | `~/.claude/skills` |
| Codex | `~/.codex/skills` |
| Pi | `~/.pi/agent/skills` |
| ZCode | `~/.zcode/skills` |

安装完成后可删除本次克隆的临时目录。

## 5. 验证

请用户重启客户端，然后问一句“明天从北京到上海怎么走”。能看到车次方案，说明安装完成。没有出现 rail-planner 的工具时，检查第 3 步的配置和 `npx` 路径。
