# Deno Multi-Project Host

一个长期运行的 Deno Runtime，集中承载多个 Deno 服务，并为 Python FastAPI 服务提供反向代理。Deno 服务以动态模块运行，不再为每个项目启动常驻 Deno 子进程。

## 运行架构

- 一个 Deno Host 进程，管理 API 默认监听 `127.0.0.1:8901`。
- 七个 Deno 项目通过动态导入 `handleRequest` 运行；Host 为每个项目保留原有 HTTP 端口，因此现有 Caddy upstream 端口映射无需因合并运行时而改变。
- Python/Uvicorn 仍是独立进程，监听仅本机可访问的 `127.0.0.1:18600`。Host 接收原来的 8600 端口请求并代理给 Python，因此 Caddy 仍只需指向 8600，不必直接配置 Python upstream。
- 项目更新按项目独立切换，不重启整个 Host。
- GitHub Actions push 后调用本仓库的 reusable workflow；不做定时轮询。

## 目录布局

服务器目录固定分离 Git 工作区与运行版本：

```text
/home/container/
├── github/
│   ├── my_host_setup-projects/       # 本管理仓库
│   ├── my_host_pics-grid-tool/       # 各项目 Git 工作区
│   ├── my_host_encrypted-chat/
│   └── ...
├── versions/                        # 不属于 github/，也不放在管理仓库内
│   ├── pics-grid-tool/
│   │   └── <完整 commit SHA>/
│   ├── encrypted-chat/
│   └── ...
├── data/                            # 跨版本持久化数据
├── envs/                            # 项目私有环境文件
└── <project-id>.log
```

`/home/container/github/<repository>` 只负责 Git fetch/pull；运行代码从指定 commit 提取到 `/home/container/versions/<project-id>/<commit>`。构建只在新版本目录进行，绝不在当前运行目录中 pull 或覆盖文件。

## 蓝绿式更新

对一个 Deno 项目执行 `POST /api/update/<id>` 时：

1. 在 `/home/container/github/<repository>` 执行 Git fetch，确定目标 commit。
2. 用 `git archive <commit>` 将该 commit 提取到独立 staging 目录。
3. 在 staging 目录执行该项目的 build steps，成功后将目录原子改名为 commit 目录。
4. 从该版本目录动态 import 入口模块，要求导出 `handleRequest(request)`。
5. 对新 Handler 执行健康检查。
6. 健康检查通过后，原子替换该项目的 Handler 引用；其他项目不受影响。
7. 旧 Handler 不再接收新请求，等待旧请求完成，调用可选的 `dispose()`，再删除旧版本目录。
8. 提取、构建、导入或健康检查失败时，不替换当前 Handler，旧版本继续服务。

Deno 没有可靠的单模块卸载 API。这里的卸载是停止分配新请求、等待在途请求、调用模块资源清理函数、释放引用并删除旧版本文件。长连接（例如 WebSocket）需要模块自身提供连接清理；HTTP 响应流会计入在途请求。

### 模块生命周期约定

项目入口需要导出：

```ts
export async function handleRequest(request: Request): Promise<Response> {
  // 原有请求处理逻辑
}

export async function dispose(): Promise<void> {
  // 清理该模块创建的 interval、后台任务和资源（如有）
}

if (import.meta.main) {
  Deno.serve({ port: 8000 }, handleRequest);
}
```

`dispose` 可选；存在模块级定时器或后台任务的项目应实现它。模块导入期间 Host 会临时应用该项目的环境变量，并串行化导入过程。模块应在导入时捕获所需环境配置，不应在每个请求中依赖被临时设置的全局环境变量。

## 项目清单

| ID | 说明 | Runtime | 端口 | 构建 |
|---|---|---|---:|---|
| `store` | 共享持久化存储 API | Deno | 8400 | 无 |
| `pics-grid-tool` | 图片网格生成与处理 | Deno | 8100 | 无 |
| `encrypted-chat` | 加密聊天网页与消息 API | Deno | 8000 | JS/CSS bundle |
| `map-frontend` | 地图前端与静态资源 | Deno | 8300 | OFM tiles、中文 style、前端构建 |
| `map-cache` | 地图数据与瓦片缓存 | Deno | 8200 | 无 |
| `translate-offload` | 翻译任务 API | Deno | 8800 | deno task build |
| `afst-spell-api` | 拼写相关 API | Python/Uvicorn | 8600 | 独立进程，Host 代理 |
| `affirmation-app` | 肯定语应用 | Deno | 8680 | deno task build |

每个项目都可以在 `projects.json` 中配置可选的 `description` 和 `url` 字段；管理页面会展示说明，并为配置了 `url` 的项目提供外部跳转链接。`url` 必须是 HTTP 或 HTTPS 绝对地址。修改项目清单或描述后，需要重启 Host 使新配置生效。独立的 `dashboard` 项目已从启动清单移除，服务状态由 Host 管理页面提供。

## 环境与持久化数据

- 项目环境文件从 `/home/container/envs/<name>.env` 读取，不提交密钥。
- `projects.json` 中的 `env` 覆盖同名环境文件变量。
- 项目构建命令和 Python 子进程使用项目自己的环境变量；管理令牌不会传给子进程。
- 需要跨版本保留的数据必须放在 `/home/container/data/<项目>`，不能写入会被清理的版本目录。
- 当前配置将图片网格、加密聊天图片和 Store 数据放在独立持久化目录。temp-code-read 的 CODE_ROOT 沿用 Git 工作区中的 code 目录。

## 安装与启动

1. 安装 Deno 2.x、Git、Python、tar，以及地图前端构建所需的 Python 依赖。
2. 将仓库放在 `/home/container/github/my_host_setup-projects`。
3. 将 `.env.example` 复制为 `.env`，设置至少 32 字节的随机 `UPDATE_TOKEN`。
4. 确保 `/home/container/envs/` 中配置了各项目所需的环境文件。
5. 确保 Python 项目依赖已经安装到 Host 可访问的 Python 环境。
6. 首次切换时停止旧的项目服务进程，避免原端口被占用。
7. 启动：

```bash
cd /home/container/github/my_host_setup-projects
cp .env.example .env
# 编辑 .env
deno task check
deno task start
```

Host 会依次初始化项目。单个项目失败会记录为该项目的 `failed` 状态，不会阻止管理 API 和其他项目继续运行。

## 管理网页

访问部署域名下的 `/deploy/`，输入 `UPDATE_TOKEN` 后即可查看所有项目的说明、运行状态、端口、当前 commit、最近启动/更新信息和错误摘要。页面会定时刷新，并提供项目更新与重新加载操作。Token 仅保存在当前浏览器标签页的 `sessionStorage` 中，退出时可清除。

网页本身不暴露服务状态或管理数据；`/api/*` 接口仍然逐请求验证 `Authorization: Bearer <UPDATE_TOKEN>`。可通过 Caddy 将 `/deploy/*` 剥离前缀后反向代理到管理端口。

## 管理 API

所有管理接口均需认证：

```http
Authorization: Bearer <UPDATE_TOKEN>
```

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/health` | Host 存活检查 |
| GET | `/api/status` | 查询全部项目状态 |
| GET | `/api/status/<id>` | 查询单个项目状态 |
| POST | `/api/update/<id>` | fetch、构建并切换到最新 commit |
| POST | `/api/reload/<id>` | 不 fetch，重新加载当前 commit |

更新接口等待提取、构建、加载和健康检查完成。项目忙碌时返回 HTTP 409，部署失败时返回 HTTP 500。状态包含当前 commit、运行状态和 Deno Handler 的在途请求数。

```bash
curl --fail-with-body -X POST \
  -H "Authorization: Bearer $UPDATE_TOKEN" \
  http://127.0.0.1:8901/api/update/map-frontend

curl --fail-with-body \
  -H "Authorization: Bearer $UPDATE_TOKEN" \
  http://127.0.0.1:8901/api/status
```

## GitHub Actions 自动更新

在各项目仓库的 Settings → Secrets and variables → Actions → Repository secrets 中设置：

- `DEPLOY_URL`：管理 API 的 HTTPS 地址。
- `DEPLOY_TOKEN`：与服务器 `UPDATE_TOKEN` 相同。

项目仓库添加调用工作流：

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

## Caddy

各服务原有端口保持不变，原有 Caddy upstream 可以继续使用。Python 服务也由 Host 接收 8600 端口并代理至 18600，因此不需要单独将 Caddy 指向 Uvicorn。

管理 API 示例：

```caddy
example.com {
    handle_path /deploy/* {
        reverse_proxy 127.0.0.1:8901
    }
}
```

管理器 `.env` 中保持 `API_PREFIX=`，因为 `handle_path` 会剥离 `/deploy` 前缀。

## 重要限制

- 九个 Deno 服务共享同一个 Runtime 和权限边界；它们不再有独立进程隔离。一个模块的未捕获致命错误或 Runtime 级故障可能影响整个 Host。
- 模块导入时的环境变量应用是临时的、串行的。模块应在顶层捕获配置；不能依赖后续请求期间读取到项目专属的全局环境变量。
- HTTP 响应流会计入 drain；WebSocket 等升级连接必须由对应模块自行跟踪和清理。
- 版本目录只在新版本成功切换、旧请求 drain 后清理。若 drain 超时，旧目录会保留到请求结束后再清理。
- 本次代码提交不代表服务器已经部署或所有项目已完成运行测试；部署前应先运行 `deno task check`，并逐个检查项目健康状态。
