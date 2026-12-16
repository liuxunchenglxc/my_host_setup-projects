# Deno Multi-Project Host

一个 Deno 管理进程，负责管理多个独立服务的 Git 更新、构建、启动、停止、重载与状态查询。

## 设计

- 管理 API 由一个 Deno Host 进程提供。
- 每个应用仍由独立子进程运行，因此一个项目崩溃、更新失败或构建失败，不会终止 Host 或其他项目。Host 使用环境变量白名单启动子进程，不会把管理 API 的 `UPDATE_TOKEN` 传给应用。
- Deno、Python/Uvicorn 均可作为项目运行时。
- 不使用定时轮询；项目仓库的 GitHub Actions 在 push 后调用更新接口。
- 每个项目的构建命令、启动命令、端口、环境文件均由 `projects.json` 单独配置。
- 管理 API 不接受命令或仓库地址作为请求参数，只允许操作清单中的项目 ID。

## 项目清单

当前包含：

| ID | 仓库 | 端口 | 环境文件 | 构建 |
|---|---|---:|---|---|
| `pics-grid-tool` | my_host_pics-grid-tool | 8100 | pics-grid-tool.env | 无 |
| `encrypted-chat` | my_host_encrypted-chat | 8000 | encrypted-chat.env | JS/CSS 压缩 |
| `temp-code-read` | my_host_temp-code-read | 8500 | temp-code-read.env | 无 |
| `dashboard` | my_host_dashboard | 8700 | 无 | 无 |
| `map-frontend` | my_host_map-frontend | 8300 | map-frontend.env | OFM tiles、中文 style、前端构建 |
| `map-cache` | my_host_map-cache | 8200 | map-cache.env | 无 |
| `translate-offload` | my_host_translate-offload | 8800 | translate-offload.env | deno task build |
| `afst-spell-api` | my_host_afst-spell-api | 8600 | afst-spell-api.env | Python/Uvicorn |
| `affirmation-app` | my_host_affirmation-app | 8680 | 无 | 清理 dist、deno task build |
| `store` | my_host_store | 8400 | store.env | 无 |

地图前端和地图缓存 API 的实际入口文件均为 `server.ts`，不是旧启动脚本中的 `server.js`。

## 部署目录

默认沿用现有服务器目录：

```text
/home/container/
├── github/
│   ├── my_host_setup-projects/
│   ├── my_host_pics-grid-tool/
│   ├── my_host_encrypted-chat/
│   └── ...
├── envs/
│   ├── pics-grid-tool.env
│   ├── encrypted-chat.env
│   └── ...
├── pics-grid-tool.log
├── encrypted-chat.log
└── ...
```

项目环境文件会在启动、更新或重载时从 `/home/container/envs/<name>.env` 复制到项目目录的 `.env`，权限设为 0600。请继续把真实密钥放在服务器的 envs 目录，不要提交到 Git。

## 安装与启动

1. 确保系统已安装 Deno 2.x、Git、Python，以及地图前端构建所需的 Python 依赖。
2. 将本仓库放到 `/home/container/github/my_host_setup-projects`。
3. 将 `.env.example` 复制为 `.env`，设置强随机 `UPDATE_TOKEN`。
4. 确保上表所列环境文件已经存在于 `/home/container/envs/`。
5. 停止旧脚本启动的服务进程，避免新旧进程争用相同端口。首次切换时不要同时保留旧服务和新 Host。
6. 生成至少 32 字节的随机 `UPDATE_TOKEN` 并写入 `.env`，然后启动管理器：

```bash
cd /home/container/github/my_host_setup-projects
cp .env.example .env
# 编辑 .env，设置 UPDATE_TOKEN
deno task start
```

建议由 systemd、容器入口或现有进程管理器保持 Host 常驻。Host 启动后会依次初始化项目；单个项目初始化失败只会进入该项目的 failed 状态，管理 API 和其他项目仍会继续启动。

后台运行示例：

```bash
cd /home/container/github/my_host_setup-projects
nohup deno task start > /home/container/deno-project-host.log 2>&1 < /dev/null &
```

## 管理 API

所有管理接口均需认证，支持：

```http
Authorization: Bearer <UPDATE_TOKEN>
```

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/health` | Host 存活检查，不返回项目详情 |
| GET | `/api/status` | 查询全部项目状态 |
| GET | `/api/status/<id>` | 查询单个项目状态 |
| POST | `/api/update/<id>` | fetch 对应仓库分支、构建并重载 |
| POST | `/api/reload/<id>` | 不执行 Git 更新，仅重载项目 |

示例：

```bash
curl --fail-with-body -X POST \
  -H "Authorization: Bearer $UPDATE_TOKEN" \
  http://127.0.0.1:8901/api/update/map-frontend

curl --fail-with-body \
  -H "Authorization: Bearer $UPDATE_TOKEN" \
  http://127.0.0.1:8901/api/status
```

更新接口会等待构建、重载及健康检查完成；项目忙碌时返回 HTTP 409，部署或健康检查失败时返回 HTTP 500。

## 通过 GitHub Actions 自动更新

推荐让每个项目调用本仓库提供的 reusable workflow。其他仓库只需添加很薄的调用工作流，不需要重复维护 curl 逻辑。

在每个项目仓库的 **Settings → Secrets and variables → Actions → Repository secrets** 中添加：

- `DEPLOY_URL`：管理 API 的 HTTPS 地址，例如 `https://example.com/deploy`。
- `DEPLOY_TOKEN`：与服务器 `.env` 中 `UPDATE_TOKEN` 完全相同的值。

在对应仓库添加 `.github/workflows/deploy.yml`：

```yaml
name: Deploy

on:
  push:
    branches: [main]
  workflow_dispatch:

jobs:
  deploy:
    uses: liuxunchenglxc/my_host_setup-projects/.github/workflows/deploy.yml@main
    with:
      project_id: pics-grid-tool
    secrets:
      deploy_url: ${{ secrets.DEPLOY_URL }}
      deploy_token: ${{ secrets.DEPLOY_TOKEN }}
```

将 `project_id` 替换为上表对应 ID。调用工作流模板位于本仓库 `.github/workflows/deploy.yml`。它会等待服务器部署结果，服务器返回失败时 Actions 也会失败。

### Caddy 反向代理示例

管理 API 默认只监听 `127.0.0.1:8901`。建议通过 HTTPS 反向代理暴露，不要直接把管理端口开放到公网：

```caddy
example.com {
    handle_path /deploy/* {
        reverse_proxy 127.0.0.1:8901
    }
}
```

由于 `handle_path` 会移除 `/deploy` 前缀，服务器 `.env` 中保持 `API_PREFIX=`。GitHub Actions 中的 `DEPLOY_URL` 设置为 `https://example.com/deploy`。

## 故障隔离与回滚

- 每个项目都有独立的子进程和日志文件。
- 先完成 Git fetch，再停止对应项目并切换工作树，避免旧服务在构建期间读取到半更新的文件；构建或健康检查失败时恢复旧 commit、重建并重新启动旧版本。该项目在构建/重载期间会短暂不可用，其他项目和 Host 不受影响。
- 新进程启动后会进行 HTTP 健康检查。
- 新版本启动失败时，Host 会恢复上一个 Git commit、重新构建并尝试恢复旧服务。
- 项目运行时异常退出只更新该项目状态，不会终止 Host。
- 收到 SIGINT/SIGTERM 时，Host 会先停止接收新管理请求，再逐个停止受管服务。
- 同一项目不允许并发更新；不同项目可独立更新。
- 项目日志位于 `/home/container/<project-id>.log`，可直接使用原有的 `tail -f /home/container/*.log` 查看。

查询状态：

```bash
curl -H "Authorization: Bearer $UPDATE_TOKEN" \
  http://127.0.0.1:8901/api/status
```

## deno.json 是否需要统一

不需要。Deno 项目可以各自保留 `deno.json`、任务、依赖与锁文件；本仓库的 `projects.json` 才是宿主层面的统一服务清单。Python 项目也可以纳入管理，不必伪装成 Deno 项目。
