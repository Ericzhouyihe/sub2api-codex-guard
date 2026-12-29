# Sub2API 升级运行手册（保留 Model Guard）

本手册用于把本仓库的 `feat/model-guard` 分支升级到 `ranxi2001/sub2api` 的任意新版本，并在不影响现有用户、账户、巡检设置和历史记录的前提下完成生产切换。

第一次执行对象：**2.21.4 → 2.21.5**。从 2.21.6 起，日常发布优先使用内置更新通道（见 1.1）；本手册的备份、canary 和服务器手动切换步骤保留给首次大版本、数据库迁移或需要固定版本的场景。

## 0. 本地环境变量

本文档不记录真实服务器地址、域名、账号或密码。复制仓库根目录的 `.env.example` 为 `.env`（该文件已被 `.gitignore` 忽略），填写 `SERVER`、`DOMAIN`、`SSH_HOST`、`SSH_USER`、`SSH_PASS` 等变量。所有命令中的 `$SERVER`、`$DOMAIN` 等均从本地 `.env` 读取；生产数据库密码、JWT、TOTP 密钥只保存在服务器或本机 `.env`，不得写入仓库。

PowerShell 可临时载入：

```powershell
Get-Content .env | Where-Object { $_ -match '^[^#].*=' } | ForEach-Object {
  $k, $v = $_ -split '=', 2
  Set-Item -Path "Env:$($k.Trim())" -Value $v.Trim()
}
```

## 1. 输入值

| 变量 | 含义 | 2.21.5 示例 |
|---|---|---|
| `OLD_VERSION` | 当前生产版本 | `2.21.4` |
| `NEW_VERSION` | 目标官方版本 | `2.21.5` |
| `NEW_TAG` | 官方 Git tag | `v2.21.5` |
| `NEW_COMMIT` | tag 指向的 commit | `b9feadf7dd6228a4117e360821d9994b7cc54897` |
| `IMAGE_TAG` | 新镜像 tag | `ghcr.io/ericzhouyihe/sub2api-codex-guard:2.21.5` |
| `SERVER` | 生产服务器 | 从根目录 `.env` 读取 |
| `DOMAIN` | 公网域名 | 从根目录 `.env` 读取 |
| `DEPLOY_DIR` | 生产 compose 目录 | `/root/sub2api-deploy` |
| `NETWORK` | 生产 compose 的 Docker 网络 | `sub2api-deploy_sub2api-network` |
| `SOURCE_DIR` | 服务器源码目录 | `/root/sub2api-mg-src-2.21.5` |
| `BACKUP_DIR` | 本次备份目录 | `/root/backups/model-guard-2.21.5-<时间戳>` |
| `CANARY_DB` | canary 数据库 | `sub2api_canary_215` |
| `CANARY_SUFFIX` | canary 容器/目录后缀 | `215` |
| `CANARY_PORT` | canary 宿主端口 | `18082` |

> 不要把 SSH 密码、JWT、数据库密码写入仓库。命令中的 `$JWT`、`$POSTGRES_PASSWORD` 等由当前 shell 环境提供。

### 1.1 更新通道（2.21.6 起）

日常升级只发布源码，不向服务器上传任何文件：

1. 本地合并上游 tag，跑通第 5–6 节门禁。
2. 只推送 `feat/model-guard`。`docker-image.yml` 在 `VERSION` 对应 tag 不存在时自动创建 `vX.Y.Z` Release，构建并推送 `:X.Y.Z`、`:latest`。
3. 服务器后台通过内置检查读取本 fork 的 Release，显示「有新版本可用」。
4. 启用桥接后，管理员点击「立即更新镜像」，Watchtower 拉取 `:latest` 并重建 `sub2api`；`WATCHTOWER_CLEANUP=true` 删除旧镜像。

约束：

- 开发机不执行 `ssh`/`scp`/远程 `docker` 命令，不保存或传递服务器凭据。
- 桥接默认关闭。未启用时 Watchtower 按 `WATCHTOWER_POLL_INTERVAL`（默认 5 分钟）自动拉取并更新，页面只有手动命令。
- 启用桥接需在服务器 `.env` 设置 `WATCHTOWER_HTTP_API_TOKEN` 并把 `WATCHTOWER_HTTP_API_UPDATE` 设为 `true`，再重建 `sub2api` 和 `watchtower`。启用后默认停止定时轮询（`WATCHTOWER_HTTP_API_PERIODIC_POLLS=false`），只有点击按钮才更新。
- Docker 更新不创建本地数据快照或二进制备份；回退只使用 GHCR 中已发布的旧 tag（见 10.3）。
- 内置通道不做备份，也不会拦截不可逆迁移。上游发布说明要求升级前备份，或新增迁移含 `DROP`、`TRUNCATE`、`DELETE FROM`，或用 `UPDATE` 清除既有数据时（如 2.25.0 的 `398_drop_user_traffic.sql`、2.25.2 的 `399_remove_oauth_429_model_blocks.sql`、2.25.4 的 `400_drop_request_diagnostics.sql`），必须先确认这些数据是否需要保留；需要时先在服务器导出，再点击「立即更新镜像」（检查步骤见 5.3）。
- 6.2–9 节的服务器手动构建、canary、compose 切换仅用于例外场景。

## 2. 前置条件

- 本地仓库在 `feat/model-guard`，工作区干净（只允许 `.local-run/`、`data/` 未跟踪）。
- 能 SSH 登录生产服务器，且能执行 `docker`、`docker compose`、`pg_dump`。
- 生产 compose 使用持久化目录：`./data`、`./postgres_data`、`./redis_data`。
- 已确认新版本来自官方仓库 `https://github.com/ranxi2001/sub2api.git`，不是供应商仓库。
- 生产当前健康，且已记录当前版本、用户数、账户数、Model Guard 历史条数。

## 3. 基线记录（只读）

```bash
ssh root@$SERVER
cd $DEPLOY_DIR

curl -fsS http://127.0.0.1:8080/health
docker inspect -f '{{.Config.Image}} {{.State.Health.Status}}' sub2api
docker exec sub2api /app/sub2api -version

docker exec -i sub2api-postgres psql -U sub2api -d sub2api -Atc \
  "select 'users='||count(*) from users; select 'accounts='||count(*) from accounts;"
python3 - <<'PY'
import json
p='/root/sub2api-deploy/data/codex-eval/history.json'
try:
    d=json.load(open(p))
    results=d.get('results',{}) if isinstance(d,dict) else {}
    fingerprints=d.get('fingerprints',{}) if isinstance(d,dict) else {}
    candy_accounts=len(results) if isinstance(results,dict) else 0
    candy_records=sum(len(v) for v in results.values() if isinstance(v,list)) if isinstance(results,dict) else 0
    fingerprint_records=sum(len(v) for v in fingerprints.values() if isinstance(v,list)) if isinstance(fingerprints,dict) else 0
    print('candy_accounts=',candy_accounts)
    print('candy_records=',candy_records)
    print('fingerprint_records=',fingerprint_records)
except FileNotFoundError:
    print('candy_accounts=0')
    print('candy_records=0')
    print('fingerprint_records=0')
PY
```

保存输出到 `$BACKUP_DIR/baseline.txt`。

## 4. 备份（生产变更前必须完成）

```bash
STAMP=$(date +%Y%m%d-%H%M%S)
BACKUP_DIR=/root/backups/model-guard-$NEW_VERSION-$STAMP
mkdir -p "$BACKUP_DIR"

tar -C "$DEPLOY_DIR" -czf "$BACKUP_DIR/data.tar.gz" data
docker exec sub2api-postgres pg_dump -U sub2api -d sub2api -Fc > "$BACKUP_DIR/db-sub2api.dump"
cp "$DEPLOY_DIR/docker-compose.yml" "$BACKUP_DIR/"
cp "$DEPLOY_DIR/.env" "$BACKUP_DIR/"
docker inspect sub2api > "$BACKUP_DIR/container-inspect.json"
docker image inspect "$(docker inspect -f '{{.Config.Image}}' sub2api)" > "$BACKUP_DIR/image-inspect.json"
sha256sum "$BACKUP_DIR"/* > "$BACKUP_DIR/SHA256SUMS"
echo "$BACKUP_DIR" > /root/backups/model-guard-$NEW_VERSION-latest.txt
```

验收：`data.tar.gz`、`db-sub2api.dump` 非空，`SHA256SUMS` 可校验，`docker-compose.yml` 和 `.env` 均已复制。失败则停止，不得继续。

## 5. 合并官方 tag

### 5.1 本地合并

```powershell
git switch feat/model-guard
git status --short
git fetch --no-tags https://github.com/ranxi2001/sub2api.git tag $NEW_TAG
git rev-parse "$NEW_TAG^{commit}"          # 必须等于 NEW_COMMIT
git branch "backup/model-guard-$OLD_VERSION" HEAD
git merge --no-ff --no-commit $NEW_TAG
git diff --name-only --diff-filter=U       # 必须为空
```

### 5.2 冲突处理规则

如有冲突，按以下顺序处理，不得直接选择 `ours` 或 `theirs`：

1. 先保留上游新逻辑。
2. 再把 Model Guard 注册代码重新插入：
   - `backend/internal/server/routes/admin.go`：`/codex-eval` 路由组、账户 codex-eval 路由、巡检设置路由。
   - `frontend/src/components/layout/AppSidebar.vue`：模型哨兵菜单项。
   - `frontend/src/router/index.ts`：`/admin/codex-eval` 路由。
3. 若上游改了同一函数签名，以新签名为准，调整 Model Guard 调用点。
4. 工作流冲突保持 fork 的精简集合：只保留 `ci.yml`、`docker-image.yml`、`security-scan.yml`、`upstream-sync.yml`；上游恢复或新增的其他 workflow 一律删除。
5. i18n 冲突保留 `nav.accountEvaluation`；上游已删除的功能键（例如 `nav.harvestFlow`）不再恢复，上游已删除的页面/API 也不要从 fork 侧补回。
6. 上游删除的功能紧挨 Model Guard 接线时会出现内容冲突（2.25.2 移除 OAuth-429 模型屏蔽，冲突在 `account_repo.go` 的 `BulkUpdate` 和 `scheduler_cache.go` 的 `filterSchedulerExtra`）：跟上游删掉废弃键那一行，保留紧邻的 Model Guard 键，合并后 `git grep` 确认被删常量已无引用。
7. 上游自 2.27.3 起用 `backend/internal/server/routes/testdata/admin-route-policy.tsv` 显式登记每条管理路由的权限分类，`TestAdminRoutePolicy*` 会逐条比对真实注册树。合并后确认 13 行 `codex-eval` 分类仍在（按路径、方法字节序）；该文件冲突时保留双方。Model Guard 新增路由时按同目录的 `admin-route-policy.md` 人工补行，不要改测试放行。
8. 上游的 `TestAdminRoutePolicyFullRouterParity` 用不带服务的 handler 注册完整路由树，`InitializeCodexEval` 和 `InitializeCodexInspection` 在服务为 nil 时必须直接返回，否则路由注册阶段就会 panic（2.27.5 首次发现）。
9. `README.md` 出现内容冲突时取 fork 侧：fork 首页已整体重写，与上游 README 解耦，历次合并都不改动它。上游紧挨着 fork 改写的区域新增章节时才会冲突（2.28.4 首次发现），对应的功能文档在 `docs/` 里随合并进入。
10. 合并前可以用 `git merge-tree --write-tree --name-only HEAD "$NEW_TAG^{commit}"` 在内存里预演：只列出冲突文件，不改工作区，退出码 1 表示有冲突（2.28.4 首次使用）。
11. 重新执行 5.3 和 6.1，直到无冲突且测试通过。
12. 更新状态组（`backend/internal/service/update_service.go`、`frontend/src/components/common/VersionBadge.vue`、`frontend/src/api/admin/system.ts`）冲突时以上游的新结构为底，再把 fork 的 Docker 镜像更新流程挂回去，不要选边（2.29.1 首次发现）。上游 2.28.5 把安装状态重构成了 Pinia store（`frontend/src/stores/systemUpdate.ts`）：后端三个入口先过 `beginOperation`（待重启返回 `SYSTEM_RESTART_REQUIRED`，进行中返回 `SYSTEM_OPERATION_BUSY`），fork 的 Docker 分支紧随其后，二进制分支照旧 `defer finishOperation()`；前端「立即更新镜像」改走 `updateStore.run('update')`，fork 的「镜像更新已触发」面板和 `/health` 轮询保留为组件本地状态，面板排在只读状态面板之后、「结果未知」告警之前——等待容器重建期间显示等待提示，3 分钟没动静才交给上游的保守告警。上游的 `VersionBadge.lifecycle.spec.ts` 必须原样通过；fork 这条流程由 `VersionBadge.docker.spec.ts` 把守，两者都在 `vitest run` 里。
13. 上游升 Go 小版本时（2.29.1：1.27.4 → 1.27.5），`backend/go.mod`、三个 Dockerfile 的 `golang:` 镜像和 `security-scan.yml` 的版本断言会随合并进入，合并后用 5.3 的工具链核对命令确认一致；同一提交里把 fork 文档中写明 Go 版本的地方一起改掉。`CONTRIBUTING.md`、`DEV_GUIDE.md` 因此冲突时保 fork 措辞、接受新版本号。
14. `deploy/docker-compose.local.yml`、`deploy/.env.example` 内容冲突时**双方都留**，不要选边：上游加的是部署参数（2.30.5：`stop_grace_period`、`SERVER_GRACEFUL_SHUTDOWN_TIMEOUT`/`SERVER_SHUTDOWN_DRAIN_DELAY` 透传），fork 加的是 Watchtower 镜像更新接线（镜像源、`pull_policy`、label、`SUB2API_DEPLOYMENT`、`WATCHTOWER_HTTP_API_*`、整个 `watchtower` 服务）。两边都紧挨 `restart:`/`SERVER_MODE=` 插入才会冲突；把上游新增行放在前面、fork 行紧随其后，合完跑 `docker compose -f deploy/docker-compose.local.yml config --quiet`（占位密码），并核对没有重复键（2.30.5 首次发现）。
15. `backend/cmd/server/main.go` 冲突时（2.31.0 首次出现：上游引入 blue-green supervisor、把启动/关停整体重写，`app.Lifecycle` 改名 `app.ServerLifecycle`）：fork 在该文件的增量只有 `codexeval` 的 import 和 `BeginDrain()` 之后的 `codexeval.StopInspection()` 两行。`git checkout --theirs -- backend/cmd/server/main.go` 取上游整文件，再把这 2 行加回 `app.ServerLifecycle.BeginDrain()` 之后；合完 `git diff --cached 'MERGE_HEAD^{commit}' -- backend/cmd/server/main.go` 必须恰好 +2/-0。supervisor 模式在 Unix（含容器）默认开启、`SUB2API_NO_SUPERVISOR=1` 可关；inspection 只在 worker 进程里由 `registerRoutes` 启动，supervisor 进程不会到达那里，`StopInspection` 留在 worker 的 drain 路径即可。另：`README.md` 被自动合并带入上游增量（不冲突）时 `git checkout --ours` 无效，要用 `git checkout HEAD -- README.md`。

### 5.3 合并后检查

```powershell
Get-Content backend\cmd\server\VERSION                    # 应为 NEW_VERSION
Select-String -Path Dockerfile -Pattern 'max-old-space-size' # 必须保留 4096 设置
git diff --cached --name-only | Select-String 'codexeval|model-guard|CodexEval' # 不应有删除
Select-String -Path backend\internal\server\routes\admin.go -Pattern 'codex-eval|codex_eval'
Select-String -Path frontend\src\components\layout\AppSidebar.vue -Pattern '模型哨兵|codex-eval'
Select-String -Path frontend\src\router\index.ts -Pattern 'codex-eval|CodexEval'
(Get-ChildItem .github\workflows).Count                  # 应为 4
# 工具链核对：go.mod 的 go 指令、三个 Dockerfile 的 golang: 镜像、保留 workflow 里的版本断言必须是同一个版本
git grep -n -E '^go |go1\.[0-9]+\.[0-9]+|golang:1\.[0-9]+' -- backend/go.mod .github/workflows Dockerfile deploy/Dockerfile backend/Dockerfile
Select-String -Path frontend\src\i18n\locales\en\common.ts -Pattern 'accountEvaluation'
(Select-String -Path backend\internal\server\routes\testdata\admin-route-policy.tsv -Pattern 'codex-eval').Count  # 应为 13

# 迁移检查：OLD_UPSTREAM_COMMIT 是上一次升级 merge 提交的第二父提交（git rev-parse "<上一个 merge 提交>^2"）
git diff --name-only "$OLD_UPSTREAM_COMMIT" $NEW_TAG -- backend/migrations
git diff "$OLD_UPSTREAM_COMMIT" $NEW_TAG -- backend/migrations | Select-String -Pattern 'DROP |TRUNCATE|DELETE FROM'
git cat-file -p $NEW_TAG | Select-Object -First 14           # 发布说明里的升级前提醒
```

迁移检查只发现增量变更（加列、建表、建视图）时可以继续；出现 `DROP`、`TRUNCATE`、`DELETE FROM`，或发布说明要求升级前备份时，先按 1.1 的约束在服务器导出受影响的数据，再点击「立即更新镜像」，并把结论写进证据文档。2.25.0 的 `398_drop_user_traffic.sql` 是第一次遇到这种情形。

`DROP` 扫描抓不到改写数据的迁移。2.25.2 的 `399_remove_oauth_429_model_blocks.sql` 用 `UPDATE ... SET extra = extra - '键'` 清除账号里的旧屏蔽记录，是通读迁移正文和发布说明才发现的。每条新增迁移都要通读，并在证据文档里逐条写明「增量」还是「清除数据」。

`DROP` 扫描也会命中只删约束或触发器的迁移。2.27.4 的 `239_add_qq_provider_type.sql` 重建四张表的来源 CHECK 约束（只放宽），`406_oauth_initial_proxy_fence.sql` 在 `accounts`、`proxies` 上装新触发器。要看被删的是表和数据，还是被同一条迁移重建的约束、触发器。

提交合并：

```powershell
git commit -m "merge: upgrade to Sub2API $NEW_VERSION"
git push origin feat/model-guard
```

## 6. 测试与构建

### 6.1 后端测试与本地 embed 构建

```powershell
cd backend
go test -p 1 -tags unit ./internal/codexeval ./internal/service ./internal/repository ./internal/handler/admin ./internal/server ./internal/server/routes -run 'Test(Codex|ModelGuard|Fingerprint|HasStandalone|AdminRoutePolicy)' -count=1
go build -p 1 -tags embed -trimpath -o ..\.local-run\model-guard-$NEW_VERSION.exe ./cmd/server
```

两项均通过才可进入镜像构建。失败时停止，不得用旧二进制替代。

### 6.2 服务器镜像构建（仅例外场景）

> 日常发布由 `docker-image.yml` 构建并推送 GHCR，不需要登录服务器。只有 CI 不可用或需要固定本地镜像时才执行本节。

```bash
ssh root@$SERVER
git clone --depth 1 --branch feat/model-guard https://github.com/Ericzhouyihe/sub2api-codex-guard.git "$SOURCE_DIR"
cd "$SOURCE_DIR"
git rev-parse HEAD                         # 应为本地刚推送的 merge commit

docker build \
  --build-arg VERSION="$NEW_VERSION" \
  --build-arg COMMIT="$(git rev-parse HEAD)" \
  --build-arg NPM_CONFIG_REGISTRY=https://registry.npmmirror.com \
  -t "$IMAGE_TAG" .
```

前端阶段必须使用 `Dockerfile` 第 44 行的 `NODE_OPTIONS=--max-old-space-size=4096`。构建完成后验证：

```bash
docker run --rm --entrypoint /app/sub2api "$IMAGE_TAG" -version
```

输出必须包含 `Sub2API $NEW_VERSION` 和本次 merge commit。镜像版本号不带 `-modelguard`，后缀只放在镜像 tag 上，避免内置更新检查继续提示同一版本。

## 7. Canary 验证（生产切换前必须通过）

### 7.1 创建隔离数据库与数据目录

```bash
docker exec -i sub2api-postgres dropdb -U sub2api --if-exists "$CANARY_DB"
docker exec -i sub2api-postgres createdb -U sub2api "$CANARY_DB"
docker exec -i sub2api-postgres pg_restore -U sub2api -d "$CANARY_DB" --no-owner --no-privileges < "$BACKUP_DIR/db-sub2api.dump"

rm -rf /root/sub2api-canary-$CANARY_SUFFIX
mkdir -p /root/sub2api-canary-$CANARY_SUFFIX
cp -a "$DEPLOY_DIR/data" /root/sub2api-canary-$CANARY_SUFFIX/data

# 禁止 canary 自动巡检，避免重复消耗上游额度
docker exec -i sub2api-postgres psql -U sub2api -d "$CANARY_DB" -c \
  "UPDATE settings SET value='false' WHERE key='codex_eval_inspection_enabled';"
```

### 7.2 启动 full 角色 canary

> `RUNTIME_ROLE=gateway` 不会注册 admin/Model Guard 路由（`backend/internal/server/router.go:128-144` 提前 return）。Canary 必须用 `full`，并保持巡检关闭。

```bash
# 先启动 canary Redis，避免应用启动时连接失败
docker run -d --name sub2api-canary-redis-$CANARY_SUFFIX \
  --network "$NETWORK" redis:8-alpine redis-server --appendonly yes

docker run -d --name sub2api-canary-$CANARY_SUFFIX \
  --network "$NETWORK" \
  -p 0.0.0.0:$CANARY_PORT:8080 \
  -e DATA_DIR=/app/data \
  -e DATABASE_HOST=sub2api-postgres -e DATABASE_PORT=5432 \
  -e DATABASE_USER=sub2api -e DATABASE_PASSWORD="$POSTGRES_PASSWORD" \
  -e DATABASE_DBNAME="$CANARY_DB" -e DATABASE_SSLMODE=disable \
  -e REDIS_HOST=sub2api-canary-redis-$CANARY_SUFFIX -e REDIS_PORT=6379 \
  -e RUNTIME_ROLE=full \
  -e JWT_SECRET="$JWT_SECRET" -e TOTP_ENCRYPTION_KEY="$TOTP_ENCRYPTION_KEY" \
  -v /root/sub2api-canary-$CANARY_SUFFIX/data:/app/data \
  "$IMAGE_TAG"
```

### 7.3 自动检查

```bash
curl -fsS http://127.0.0.1:$CANARY_PORT/health
for p in \
  /api/v1/admin/codex-eval/state \
  /api/v1/admin/settings/codex-eval-inspection \
  /codex-eval /admin/codex-eval; do
  printf '%s ' "$p"
  curl -s -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:$CANARY_PORT$p"
done
```

预期：`/health` 为 200；两个 API 为 **401**（路由存在）；两个页面为 200。若 API 为 404，说明 Model Guard 路由未注册，停止并检查角色/合并结果。

### 7.4 人工 UI 检查

使用管理员 token 打开 `http://$SERVER:$CANARY_PORT/admin/codex-eval`，逐项确认：

- 左上角版本为 `v$NEW_VERSION`。
- 糖果、指纹、历史记录、巡检设置四个页签都能切换。
- 真实账户、历史条数与基线一致。
- 巡检设置中的分组、模型、强度、间隔、通知配置与生产一致。
- 浏览器控制台无报错，页面无 423 合规拦截。

截图保存到 `.local-run/shots-canary-$NEW_VERSION/`。

### 7.5 Canary 清理

无论通过与否，验证结束后立即删除，避免 full 角色后台任务和巡检消耗额度：

```bash
docker rm -f sub2api-canary-$CANARY_SUFFIX sub2api-canary-redis-$CANARY_SUFFIX
docker exec -i sub2api-postgres dropdb -U sub2api --if-exists "$CANARY_DB"
rm -rf /root/sub2api-canary-$CANARY_SUFFIX
```

## 8. 生产切换

```bash
cd "$DEPLOY_DIR"
cp docker-compose.yml "docker-compose.yml.bak-$NEW_VERSION-$(date +%Y%m%d-%H%M%S)"
sed -i -E "s#image: ghcr.io/(ranxi2001/sub2api|ericzhouyihe/sub2api-codex-guard):.*#image: $IMAGE_TAG#" docker-compose.yml
grep 'image:' docker-compose.yml
docker compose up -d --pull never sub2api
```

只重建 `sub2api` 服务，不要执行 `docker compose down`，不要删除 `data`、`postgres_data`、`redis_data` 卷。

## 9. 生产验证

```bash
docker ps --filter name=^/sub2api$
curl -fsS http://127.0.0.1:8080/health
curl -fsS "$DOMAIN/health"

# 需要管理员 JWT
curl -fsS http://127.0.0.1:8080/api/v1/admin/system/version -H "Authorization: Bearer $JWT"
curl -fsS http://127.0.0.1:8080/api/v1/admin/codex-eval/state -H "Authorization: Bearer $JWT"
curl -fsS http://127.0.0.1:8080/api/v1/admin/settings/codex-eval-inspection -H "Authorization: Bearer $JWT"
curl -fsS http://127.0.0.1:8080/api/v1/auth/me -H "Authorization: Bearer $JWT"

for p in /codex-eval /admin/codex-eval; do
  printf '%s ' "$p"
  curl -s -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:8080$p"
done

docker logs --tail 200 sub2api | grep -Ei 'panic|fatal|error' || true
```

同时打开 `$DOMAIN/admin/codex-eval` 确认页面版本、四个页签、账户和历史记录。截图保存到 `.local-run/shots-prod-$NEW_VERSION/` 和 `.local-run/shots-domain-$NEW_VERSION/`。

**通过条件**：版本正确、健康 200、管理员身份正确、Model Guard API 返回 code 0、巡检设置与升级前一致、页面四页签正常、日志无真实 error/panic、数据计数与基线一致。

## 10. 回滚

### 10.1 仅镜像回滚（首选，通常 1–2 分钟）

```bash
cd "$DEPLOY_DIR"
sed -i -E "s#image: ghcr.io/(ranxi2001/sub2api|ericzhouyihe/sub2api-codex-guard):.*#image: ghcr.io/ericzhouyihe/sub2api-codex-guard:${OLD_VERSION}#" docker-compose.yml
docker compose up -d --pull never sub2api
curl -fsS http://127.0.0.1:8080/health
```

### 10.2 数据回滚（仅确认数据损坏时）

```bash
cd "$DEPLOY_DIR"
docker compose stop sub2api
tar -C "$DEPLOY_DIR" -xzf "$BACKUP_DIR/data.tar.gz"
docker exec -i sub2api-postgres pg_restore -U sub2api -d sub2api --clean --if-exists < "$BACKUP_DIR/db-sub2api.dump"
docker compose up -d sub2api
```

数据回滚会丢失备份时间点之后的写入；执行前必须确认影响范围并再次备份当前状态。

### 10.3 内置更新通道的回退边界（无本地数据）

内置更新通道的 Docker 更新不创建本地回退数据：

- `update_service.go` 在 Docker 模式拒绝页内回退，返回 `DOCKER_UPDATE_UNSUPPORTED`，不会写二进制备份或数据目录。
- Watchtower 以 `WATCHTOWER_CLEANUP=true` 删除旧镜像，服务器不保留旧镜像副本。
- 需要回退时，只把 compose 的 `image:` 指回 GHCR 中已发布的旧版本 tag，再执行 `docker compose up -d sub2api`。
- 不使用 10.2 的数据回滚，除非确认数据损坏并另行评估数据丢失；日常更新不创建 `$BACKUP_DIR`，避免数据越堆越多。

## 11. 证据记录

本次 2.33.1 执行证据见 [docs/upgrades/2.33.1.md](upgrades/2.33.1.md)；历史证据见 [docs/upgrades/2.32.6.md](upgrades/2.32.6.md)、[docs/upgrades/2.32.3.md](upgrades/2.32.3.md)、[docs/upgrades/2.32.2.md](upgrades/2.32.2.md)、[docs/upgrades/2.32.1.md](upgrades/2.32.1.md)、[docs/upgrades/2.31.0.md](upgrades/2.31.0.md)、[docs/upgrades/2.30.5.md](upgrades/2.30.5.md)、[docs/upgrades/2.30.1.md](upgrades/2.30.1.md)、[docs/upgrades/2.29.6.md](upgrades/2.29.6.md)、[docs/upgrades/2.29.5.md](upgrades/2.29.5.md)、[docs/upgrades/2.29.1.md](upgrades/2.29.1.md)、[docs/upgrades/2.28.4.md](upgrades/2.28.4.md)、[docs/upgrades/2.27.5.md](upgrades/2.27.5.md)、[docs/upgrades/2.27.0.md](upgrades/2.27.0.md)、[docs/upgrades/2.26.0.md](upgrades/2.26.0.md)、[docs/upgrades/2.25.6.md](upgrades/2.25.6.md)、 [docs/upgrades/2.25.4.md](upgrades/2.25.4.md)、[docs/upgrades/2.25.3.md](upgrades/2.25.3.md)、[docs/upgrades/2.25.0.md](upgrades/2.25.0.md)、[docs/upgrades/2.24.3.md](upgrades/2.24.3.md)、 [docs/upgrades/2.24.2.md](upgrades/2.24.2.md)、[docs/upgrades/2.24.1.md](upgrades/2.24.1.md)、[docs/upgrades/2.23.1.md](upgrades/2.23.1.md)、[docs/upgrades/2.21.5.md](upgrades/2.21.5.md)。升级记录不写入真实服务器地址或凭据，必要时只记录变量名。

> **更正（2026-11-24）**：2.21.6–2.24.3 期间服务器并未启用 Watchtower HTTP API 桥接，生产更新实际由 Watchtower 每 5 分钟轮询自动应用，而不是管理员点击「立即更新镜像」。此前各版证据表中的 `Production update: PENDING (admin clicks)` 应据此理解。2026-11-24 的后台截图确认：生产运行 2.24.2，内置检查已识别 2.24.3，但页面没有更新按钮。

| Gate | 结果 | 证据 |
|---|---|---|
| 合并无冲突 | PASS/FAIL | `git diff --name-only --diff-filter=U` 输出 |
| Model Guard 注册保留 | PASS/FAIL | routes/sidebar/router grep 输出 |
| Go 测试 | PASS/FAIL | 测试命令与结果 |
| embed 构建 | PASS/FAIL | 二进制路径与 `-version` |
| 镜像构建 | PASS/FAIL | image ID、大小、`-version` |
| Canary API | PASS/FAIL | 401/401/200/200 |
| Canary UI | PASS/FAIL | 截图路径、页签/账户/历史数量 |
| 生产健康 | PASS/FAIL | `/health`、容器状态 |
| 生产版本 | PASS/FAIL | `system/version` |
| Model Guard 生产 API | PASS/FAIL | state/settings 响应 |
| 公网页面 | PASS/FAIL | 域名截图 |
| 回滚路径 | PASS/FAIL | compose 备份路径、旧镜像 tag |
| 内置更新识别 | PASS/FAIL | `has_update=true`、`deployment=docker`、`update_supported=true` |
| 无本地回退数据 | PASS/FAIL | `WATCHTOWER_CLEANUP=true`、Docker 回退接口不可用 |
| 迁移影响评估 | PASS/不可逆 | 新增迁移清单、`DROP` 扫描、发布说明；不可逆时记录导出命令 |

## 12. 常见问题

| 现象 | 根因 | 处理 |
|---|---|---|
| 前端构建 `JavaScript heap out of memory` | 默认 Node heap 不足 | 确认 Dockerfile 第 44 行有 `NODE_OPTIONS=--max-old-space-size=4096`，重建 |
| Canary 的 Model Guard API 404 | 使用了 `RUNTIME_ROLE=gateway` | 改 `full` 重启；gateway 不注册 admin 路由 |
| 本机访问 canary 502 | 系统 HTTP 代理拦截 | 用 `curl --noproxy '*'`；不要用走代理的 `Invoke-RestMethod` |
| 本机连接 18082 失败 | 容器只绑定 `127.0.0.1` | 重建为 `-p 0.0.0.0:18082:8080` |
| Canary 应用启动失败/连不上 Redis | Redis 未先启动，或 `NETWORK` 写错 | 先启动 `sub2api-canary-redis-$CANARY_SUFFIX` 并等 `PONG`；`NETWORK` 用 `docker inspect sub2api` 的实际网络名（本机为 `sub2api-deploy_sub2api-network`） |
| 基线 `history_records=0` 但页面有历史 | `history.json` 不是 `records` 数组 | 用 `results` / `fingerprints` 统计 `candy_accounts`、`candy_records`、`fingerprint_records` |
| 升级后仍提示新版本 | 构建时 `VERSION` 带了后缀 | `VERSION` 用纯版本号，`-modelguard` 只放镜像 tag |
| Go 测试 setup 阶段下载依赖超时 | 上游新增了测试依赖（如 `jsonschema-go`），默认 `proxy.golang.org` 不可达 | 用 `GOPROXY=https://goproxy.cn,direct` 重跑测试与构建（2.24.1 首次发现） |
| 前端 `pnpm install` 长时间卡在最后一个包，或报 `ECONNRESET` | 个别依赖从 registry 以外的地址下载（`xlsx` 来自 `cdn.sheetjs.com`），直连极慢 | 用 `--reporter=append-only` 看进度；其余包会从本地 store 复用，给这一条命令设置 `HTTPS_PROXY` 为本机系统代理后重装（2.25.0 首次发现；2.32.6 再现：lock 里 `xlsx` 的 resolution 只剩 tarball 地址时会被重新下载，直连约 7.6 KB/s，走本机代理 `127.0.0.1:7897` 约 1.2 MB/s，9.7s 装完） |
| 日志出现 `INSTALL_OK`，但依赖并没有装好 | `pnpm install ... \| tail` 后面接 `&&`，管道掩盖了退出码 | 安装和门禁分开执行，逐条检查退出码；不要用带分类标记的 `ls` 判断 `.bin` 里有没有可执行文件（2.25.0 首次发现） |
| `pnpm install` 要求清空 `node_modules` | 本机 `pnpm` 与创建该目录的版本布局不同（Dockerfile 固定 `pnpm@9`） | 先看 `frontend/pnpm-lock.yaml` 有没有变化；没变就不要为了“刷新依赖”去清空，已有的依赖可以直接跑门禁。有变化时用**创建该目录的同一版本**增量安装，版本以 `frontend/node_modules/.modules.yaml` 的 `packageManager` 为准，两台设备可能不同（2.32.6：一台是 `pnpm@10.33.4`，另一台是 9.15.4）；用错版本会提示「modules directory will be removed and reinstalled from scratch」，无 TTY 时退出码 0 却什么都没装 |
| `pnpm install` 报 `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`，依赖没有更新 | corepack 里只有 pnpm 10/12，store 路径与创建 `node_modules` 的 pnpm 9.15.4 不同，pnpm 10 要求清空重装，无 TTY 时中止 | 不清空。lockfile 有变化时用同版本增量安装：`corepack pnpm@9.15.4 install --frozen-lockfile --prefer-offline`，装完核对三个升级包的版本（2.27.5 首次发现） |
| `TestAdminRoutePolicyCoverage` 报 `unclassified`，列出 `codex-eval` 路由 | 上游 2.27.3 起要求每条管理路由在 `admin-route-policy.tsv` 中有精确分类，fork 的 Model Guard 路由不在上游清单里 | 按（路径、方法）顺序补 13 行（见 5.2 第 7 条）。这 13 条都是 `admin` 认证、无 step-up、observer 拒绝、全权 Key 放行、无受限权限（2.27.5 首次发现） |
| `TestAdminRoutePolicyFullRouterParity` 在 `GetCodexInspectionSettings` 处 panic | 测试用不带服务的 handler 注册路由，Model Guard 初始化在注册阶段同步读设置 | `InitializeCodexEval`、`InitializeCodexInspection` 对 nil 服务直接返回；回归见 `TestModelGuardInitializersSkipUnwiredHandlers`（2.27.5 首次发现） |
| Git Bash 里 `grep -c '/codex-eval' <文件>` 得到 0，但接线其实还在 | MSYS 把以 `/` 开头的参数当成 POSIX 路径，改写成 Windows 路径后再匹配 | 加 `MSYS_NO_PATHCONV=1`，或改用不带前导斜杠的模式、`git grep`（2.25.3 首次发现） |
| 拉上游 tag 报 `curl 56 schannel: server closed abruptly` / `early EOF` | 本机到 GitHub 的连接中途断开 | 直接重试（2.25.3 首次发现，第 3 次成功） |
| 巡检重复执行/额度异常 | Canary 未关闭巡检 | 启动前把 `codex_eval_inspection_enabled` 设为 `false`，验证后删除 canary |
| 合并后页面入口消失 | 冲突时覆盖了 fork 文件 | 按 5.2 恢复 routes/sidebar/router，重跑测试 |
| `git fetch upstream --tags` 报 `would clobber existing tag` | 本地旧 tag 与上游同名不同对象（fork 的 Release 重建过同名 tag） | 属预期，忽略。上游提交以 `git ls-remote upstream "refs/tags/$NEW_TAG^{}"` 的哈希为准 |
| 合并带进来的上游新增 workflow 用 `git rm` 删不掉，提示 `has changes staged in the index` | 合并已经把它们暂存为新增 | 用 `git rm -f`（2.28.4 首次发现） |
| 想在推送前确认镜像的前端构建能过 | 本地门禁只覆盖 `vue-tsc` 和 `vitest`，Dockerfile 的 `pnpm run build` 还包含 `vite build` | 在 `frontend/` 执行 `NODE_OPTIONS=--max-old-space-size=4096 node node_modules/vite/bin/vite.js build --config vite.config.ts --outDir ../.local-run/dist-check-$NEW_VERSION`，产物不覆盖 `backend/internal/web/dist`（2.28.4 首次使用；`--config` 的原因见下一行） |
| `vite build` 预检报 `Rollup failed to resolve import "virtual:settings-fields"`，而 `vue-tsc`、`vitest run` 全绿 | 工作区有一份陈旧的、被 `.gitignore` 忽略的 `frontend/vite.config.js`（旧版 `tsconfig.node.json` 编译到根目录的产物，上游现已把产物重定向到 `node_modules/.tmp/vite`）；vite 配置解析 `.js` 优先于 `.ts`，加载的是没有 `settingsFields` 插件的旧配置。CI 的干净检出没有这个文件 | 预检命令加 `--config vite.config.ts`。`vitest.config.ts` 独立存在，`vitest run` 不受影响。不要把它当成合并问题，也不要提交该文件（2.32.6 首次发现） |
| 新增迁移含 `DELETE`，但只影响默认关闭的功能（2.32.6：455 删除分站↔专属分组的绑定，`subsites_enabled` 默认 `false`） | 1.1 的约束只看迁移是否清除数据，不看功能是否开启 | 仍停在推送前：把涉及的表、「功能未启用时 0 行」的条件和导出 SQL 交给管理员，由管理员决定；放行后证据表的 Migration review 记 PASS（管理员确认）。不要改写迁移文件（下次升级会 M → 校验和不匹配） |
| 推送后立刻查 Actions，得到空的 run 列表 | GitHub 在推送后约半分钟才创建 workflow run | 等一分钟再查。未认证 REST 限额 60 次/小时，等待期间每分钟只查一次；用 `.agents/skills/upstream-upgrade/tools/verify-release.mjs $NEW_VERSION $MERGE_COMMIT --wait --json` 核对 CI、Release 和两个镜像 tag 的 digest（2.28.4 首次发现） |
| 给 `.agents/skills/` 下的 skill 加脚本后 `git add` 报 `paths are ignored by one of your .gitignore files` | `.gitignore` 的裸 `scripts` 规则会忽略任意层级的 `scripts/` 目录 | 脚本放在 `.agents/skills/<name>/tools/`。不要改 `.gitignore`（它经常和上游冲突），也不要用 `git add -f`（下次仍会被忽略）（2.28.4 首次发现） |
| 上游升 Go 小版本后，`security-scan` 的 `Verify Go version` 失败，或镜像构建报 `go.mod requires go >= X (running Y; GOTOOLCHAIN=local)` | `backend/go.mod` 随合并升了版本，但 `security-scan.yml` 的版本断言或某个 Dockerfile 的 `golang:` 镜像没有跟上 | fork 没改过的行会随自动合并进入（2.29.1：三个 Dockerfile 和 `security-scan.yml` 都是），`backend-ci.yml`、`release.yml` 的冲突随之消失。合并后用 5.3 的工具链核对命令确认全链路一致，并同步 fork 文档里的 Go 版本（2.29.1 首次发现） |
| 本机 Go 命令提示需要新工具链，或开始下载 `go1.27.x` | 上游升了 Go 小版本，本机缓存里没有对应工具链 | 保持 `GOTOOLCHAIN=auto` 并设 `GOPROXY=https://goproxy.cn,direct`，自动下载（约 80 MB）。不要设成 `local`。旧编译缓存作废，首次门禁明显变慢（2.29.1 首次发现） |
| `CONTRIBUTING.md`、`DEV_GUIDE.md`、`README_CN.md`、`README_EN.md` 内容冲突 | 上游改了工具链版本号或章节名，正好落在 fork 改写过的行上 | 前两者保 fork 措辞、接受新版本号；后两者取 fork 侧（2.29.1 首次发现） |
| `update_service.go`、`VersionBadge.vue`、`api/admin/system.ts` 内容冲突 | 上游把安装状态重构成了 store，fork 的 Docker 镜像更新流程在同样的位置 | 按 5.2 第 12 条处理，合完跑 `VersionBadge.docker.spec.ts`（2.29.1 首次发现） |
| 上游 tag 的 `git cat-file -p` 只打出 `chore: bump version` | 该 tag 是轻量 tag，没有内嵌发布说明 | 用 `https://api.github.com/repos/ranxi2001/sub2api/releases/tags/<tag>` 取 Release 正文（2.29.1 首次发现） |
| 上游 tag 的 `git cat-file -p` 直接给出发布说明 | 该 tag 是 annotated tag（2.29.5 与 2.29.1 相反） | 直接用 tag message 作为发布说明，不必调用 Releases API（2.29.5 首次发现） |
| 未认证 GitHub REST 返回 403，取不到 Release 正文 | 本机此前已用尽 60 次/小时的匿名限额 | 优先从 annotated tag 取说明；必须用 API 时等限额恢复。`verify-release.mjs --wait` 已按限额让行重试（2.29.5 首次发现） |
| 本机 `eslint` 报 `Cannot find module 'vue-eslint-parser'` | 本地 `node_modules` 没有这个解析器，CI 也没有 lint 步骤 | 不作为门禁；前端改动靠 `vue-tsc` 和 `vitest run`（2.29.1 首次发现） |
| `sync-model-guard.ps1 -VerifyOnly` 在第一步 `git diff --cached --check` 就中止，报上游新增测试夹具 `new blank line at EOF`（2.30.1：`backend/internal/service/testdata/anthropic_compaction/stream.sse`） | SSE 等协议夹具以空行结尾是数据约定（事件终止符），原检查覆盖全部暂存文件 | 脚本自 2.30.1 起在合并进行中（有 `MERGE_HEAD`）只对与上游有差异的索引项做 `--check`，无合并时行为不变。不要改上游夹具（会破坏上游测试），也不要改 `.gitattributes`（上游文件，会产生 fork 增量）（2.30.1 首次发现） |
| 代理 shell 里 `go` 报 `The term 'go' is not recognized` | 代理 shell 不加载用户 PATH，注册表 PATH 也没有 Go；本机装在 `D:\tools\go\bin` | 门禁前 `$env:PATH = "D:\tools\go\bin;$env:PATH"`；`GOTOOLCHAIN=auto` 按 `go.mod` 选工具链（2.29.6 首次发现，2.30.1 写入流程） |
| 开始升级时工作区里有上次升级写完却没提交的证据文档 | 上一轮在第 8 步提交前中断，`git status --untracked-files=no` 不为空 | 先按第 8 步把它补提交（`docs: record <上一版> upgrade evidence [skip ci]`）并推送，再建备份分支合并；不要 stash 后带进合并（2.30.1 首次发现） |
| `deploy/docker-compose.local.yml` 出现内容冲突 | 上游在 `restart:`/`SERVER_MODE=` 之后插入部署参数（优雅停机），fork 在同一位置插入了 Watchtower 接线 | 按 5.2 第 14 条双方都留，上游行在前；合完 `docker compose -f deploy/docker-compose.local.yml config --quiet`，核对无重复键（2.30.5 首次发现） |
| `git rev-parse MERGE_HEAD` 返回的不是上游提交哈希 | `git merge <annotated tag>` 把 tag 对象写进 `MERGE_HEAD`，git 在比较时自动 peel；`HEAD^2` 仍是提交 | 脚本里要提交哈希用 `MERGE_HEAD^{commit}`；`git diff --cached MERGE_HEAD` 本身不受影响（2.30.5 首次发现） |
| PowerShell 里 `Sort-Object { [version](...) }` 给 tag 排序报 `Cannot convert value "2.8.8-rc.1"` | 上游历史上有预发布 tag，不是三段数字 | 看 `fetch` 新增的 tag 列表和 `ls-remote upstream "refs/tags/$NEW_TAG^{}"` 的解引用结果，不要依赖版本排序（2.30.5 首次发现） |
| 发布说明只列出部分迁移（2.32.0 只提 1 条、2.32.1 只提 2 条，实际 9 条） | 上游发布说明由人工撰写，漏掉了同批合并进来的其它分支的迁移 | 迁移清单一律以 `git diff --name-status $OLD $NEW -- backend/migrations` 为准，逐条通读，不照发布说明抄（2.32.1 首次发现） |
| `verify-release.mjs` 每分钟报 `transient: network error … fetch failed`，`git push`/`curl` 却正常 | 代理 shell 设置了 `HTTPS_PROXY`，git 和 curl 走代理，Node 的 `fetch`（undici）默认不读代理环境变量，直连 `api.github.com` 超时 | Node 24 下加 `NODE_USE_ENV_PROXY=1` 再跑脚本。另外代理出口 IP 是共享的，匿名 60 次/小时可能已被用尽，脚本识别 403 后会自动让行（2.32.1 首次发现） |
| PowerShell 里 `git show "v2.32.3^{commit}":backend/migrations/x.sql` 报 `fatal: path '…' does not exist`，文件其实在树里 | PowerShell 把双引号后面的 `:path` 与引号内的 `^{commit}` 一起解析坏，git 收到的不是预期的 `<rev>:<path>` | 改用显式提交哈希 `git show <sha>:path`；`^{commit}` 只在 `git rev-parse`、`git merge-base` 这类单独传参的命令里用（2.32.3 首次发现） |
| `git grep -n -e <pattern> --cached -- .` 报 `fatal: unable to resolve revision: --cached` | `git grep` 把 pattern 之后的首个参数当作 revision，`--cached` 放在 pattern 后面就不再是选项 | 选项一律放在 pattern 之前：`git grep --cached -n -e <pattern> -- .`（2.32.3 首次发现） |
| `verify-release.mjs` 让行 30 分钟后仍报限额 0、接着 `fetch failed`，45 分钟窗口耗尽 exit 1 | 走代理时匿名 REST 限额按共享出口 IP 计，别人用尽就一直为 0；`NODE_USE_ENV_PROXY=1` 让 Node 也走这个代理 | 先确认 tag 与 digest（`git ls-remote` + GHCR 匿名 manifest，不占限额）；然后去掉 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`/`NODE_USE_ENV_PROXY` 直连重跑——本机直连 `api.github.com` 可达且限额独立（2.32.3：直连 6 秒 `RESULT PASS`） |

## 13. 历史执行值：2.21.5

```text
OLD_VERSION=2.21.4
NEW_VERSION=2.21.5
NEW_TAG=v2.21.5
NEW_COMMIT=b9feadf7dd6228a4117e360821d9994b7cc54897
MERGE_COMMIT=fac0046b4
IMAGE_SOURCE_COMMIT=686e754c27565787ea17f7ebdca847c9dd7d63f3
IMAGE_TAG=ghcr.io/ranxi2001/sub2api:2.21.5-modelguard
IMAGE_ID=sha256:6ebbf6aa74431d44b4757b60b7e1ada33906fd50c681614d0d78215448870d8e
SOURCE_DIR=/root/sub2api-mg-src-2.21.5
BACKUP_DIR=/root/backups/model-guard-2.21.5-20261115-202743
COMPOSE_BACKUP=/root/sub2api-deploy/docker-compose.yml.bak-2.21.5-20261115-204657
CANARY_DB=sub2api_canary_215
CANARY_SUFFIX=215
CANARY_PORT=18082
EVIDENCE=docs/upgrades/2.21.5.md
```

> `MERGE_COMMIT` 是上游版本与 fork 的功能合并点；`IMAGE_SOURCE_COMMIT` 是实际构建的 `HEAD`，可能还包含合并后的文档提交。两者都记录，便于审计与回滚。

## 14. 2.23.1 执行值（内置更新通道）

```text
OLD_VERSION=2.22.0
NEW_VERSION=2.23.1
NEW_TAG=v2.23.1
NEW_COMMIT=00e00796080c632188cf9df7912050b144a1a44f
MERGE_COMMIT=30dd5e363
RELEASE_COMMIT=f68a2c088
RELEASE_TAG=v2.23.1
BACKUP_BRANCH=backup/model-guard-2.22.0-20261120-112441
IMAGE_TAG=ghcr.io/ericzhouyihe/sub2api-codex-guard:2.23.1
IMAGE_DIGEST=sha256:391c28a16cc07c1e27a0475b9447fdc58b0c74fb2ccd1bcc2613cd9beacc6fdc
EVIDENCE=docs/upgrades/2.23.1.md
UPDATE_PATH=后台内置检查 -> 立即更新镜像 -> Watchtower 拉取 :latest
SERVER_UPLOAD=none
```

> 本次不执行服务器 SSH/SCP、手动镜像构建或 canary；推送源码后由 GitHub Actions 创建 `v2.23.1` Release 和镜像，生产更新由管理员在后台点击完成。`WATCHTOWER_CLEANUP=true` 会删除旧镜像，服务器不保留本地回退数据。

## 15. 2.24.1 执行值（内置更新通道）

```text
OLD_VERSION=2.23.1
NEW_VERSION=2.24.1
NEW_TAG=v2.24.1
NEW_COMMIT=0755d5ef037f64d203828d0edcc513764b69e1d2
MERGE_COMMIT=7afdd54a4
BACKUP_BRANCH=backup/model-guard-2.23.1-20261122-124147
IMAGE_TAG=ghcr.io/ericzhouyihe/sub2api-codex-guard:2.24.1
IMAGE_DIGEST=sha256:f9a1b0a000e0497fa35c50c60ab1c8883730f5de3310dff542beda2b3de1d77d
EVIDENCE=docs/upgrades/2.24.1.md
UPDATE_PATH=后台内置检查 -> 立即更新镜像 -> Watchtower 拉取 :latest
SERVER_UPLOAD=none
GO_PROXY=GOPROXY=https://goproxy.cn,direct（上游新增测试依赖 jsonschema-go）
```

> 本次同样不执行服务器 SSH/SCP、手动镜像构建或 canary。冲突集中在 OAuth-429 模型屏蔽与巡检 extra 键的三个后端文件，按“保留双方”解决；工作流新增/恢复的 15 个文件全部删除。

## 16. 2.24.2 执行值（内置更新通道）

```text
OLD_VERSION=2.24.1
NEW_VERSION=2.24.2
NEW_TAG=v2.24.2
NEW_COMMIT=991cd30e2910d5eeb6ab55f6b7fc93e9a494e1a6
MERGE_COMMIT=7ac6872ce
BACKUP_BRANCH=backup/model-guard-2.24.1-20261123-102409
IMAGE_TAG=ghcr.io/ericzhouyihe/sub2api-codex-guard:2.24.2
IMAGE_DIGEST=sha256:410608c16d56c11dec46b13511d785b4aadbd1c34552acd4334fc69e25e7dfc4
EVIDENCE=docs/upgrades/2.24.2.md
UPDATE_PATH=后台内置检查 -> 立即更新镜像 -> Watchtower 拉取 :latest
SERVER_UPLOAD=none
```

> 本次冲突全部是「上游修改、fork 已删除」的 workflow 文件（4 个 modify/delete 加 1 个自动新增的 `billing-recovery-fairness.yml`），按惯例全部删除，只保留 fork 的 4 个工作流；后端、i18n、路由均自动合并，Model Guard 接线无需手工干预。数据库迁移 `393_account_usage_financial_rollups.sql` 随新镜像启动自动执行，不保留本地回退数据。

## 17. 2.24.3 执行值（内置更新通道）

```text
OLD_VERSION=2.24.2
NEW_VERSION=2.24.3
NEW_TAG=v2.24.3
NEW_COMMIT=691a36fc39aea4419bc2b114ef76303647dfccd1
MERGE_COMMIT=21c45cf4f
BACKUP_BRANCH=backup/model-guard-2.24.2-20261124-091757
IMAGE_TAG=ghcr.io/ericzhouyihe/sub2api-codex-guard:2.24.3
IMAGE_DIGEST=sha256:7812c3ed8e5a17cfb8dcc4662756ea0f00e8b2325ac1addb2809404b6909e9ac
EVIDENCE=docs/upgrades/2.24.3.md
UPDATE_PATH=后台内置检查 -> 立即更新镜像 -> Watchtower 拉取 :latest
SERVER_UPLOAD=none
```

> 本次冲突同样全部是「上游修改、fork 已删除」的 workflow 文件（3 个 workflow 加 `workflow-archive/README.md`），并删除上游自动新增的 2 个 workflow 和 1 个 `workflow-archive` 文件；只保留 fork 的 4 个工作流。后端、i18n、路由全部自动合并，Model Guard 接线无需手工干预。本版**无新增数据库迁移**。

## 18. 2.25.0 执行值（内置更新通道）

```text
OLD_VERSION=2.24.3
NEW_VERSION=2.25.0
NEW_TAG=v2.25.0
NEW_COMMIT=0fa2cb6ac91effee2a45b933bb44b460f05a8c49
MERGE_COMMIT=edcc1c22f
BACKUP_BRANCH=backup/model-guard-2.24.3-20261124-224339
IMAGE_TAG=ghcr.io/ericzhouyihe/sub2api-codex-guard:2.25.0
IMAGE_DIGEST=sha256:d8ba025685d35d98d4a0b05e25bf7385564f12db260cff7c2199febdb84dbf0a
EVIDENCE=docs/upgrades/2.25.0.md
UPDATE_PATH=后台内置检查 -> 立即更新镜像 -> Watchtower 拉取 :latest
SERVER_UPLOAD=none
MIGRATIONS=394–398（增量）；398_drop_user_traffic.sql（不可逆）
PRE_UPDATE_EXPORT=user_traffic_events, user_traffic_hourly
```

> 本次冲突仍然只是「上游修改、fork 已删除」的 workflow 文件（4 个 modify/delete 加 3 个上游新增的 workflow），全部删除，只保留 fork 的 4 个工作流；后端、i18n、路由全部自动合并，Model Guard 接线无需手工干预。
>
> **本版含不可逆迁移。** 上游移除「用户流量」功能，`398_drop_user_traffic.sql` 会删除 `user_traffic_events` 和 `user_traffic_hourly`，回退镜像无法恢复；内置通道不建快照。点击「立即更新镜像」之前，必须先在服务器导出这两张表（命令见证据文档）。

## 19. 2.25.3 执行值（内置更新通道）

```text
OLD_VERSION=2.25.0
NEW_VERSION=2.25.3
NEW_TAG=v2.25.3
NEW_COMMIT=c95ce812c7b13f6fc9b3873a82fd9859ffb0e513
MERGE_COMMIT=a86309ef6
BACKUP_BRANCH=backup/model-guard-2.25.0-20261126-210637
IMAGE_TAG=ghcr.io/ericzhouyihe/sub2api-codex-guard:2.25.3
IMAGE_DIGEST=sha256:449fc9b0d9c97a8cb033382abfb6dccb9625db731a709c1a8e020176873c27dd
EVIDENCE=docs/upgrades/2.25.3.md
UPDATE_PATH=后台内置检查 -> 立即更新镜像 -> Watchtower 拉取 :latest
SERVER_UPLOAD=none
MIGRATIONS=399_channel_monitor_v3_component_models、399_remove_oauth_429_model_blocks、400_quality_429_rounds（一次跨 v2.25.1–v2.25.3）
PRE_UPDATE_EXPORT=accounts.extra 中的 oauth_429_model_blocks（上游已废弃，仅在需要留档时导出）
```

> 本次一次跨过上游 v2.25.1、v2.25.2、v2.25.3。除惯例删除的 CI 文件（1 个 modify/delete 加 1 个上游新增 workflow）外，后端有两处内容冲突：上游移除 OAuth-429 模型屏蔽，正好挨着 Model Guard 的巡检键（`account_repo.go`、`scheduler_cache.go`）。按「跟上游删废弃键、保留 Model Guard 键」解决，`admin_account.go` 和 `openai_model_retirement.go` 自动合并。
>
> **本版有一条清除数据的迁移。** `399_remove_oauth_429_model_blocks.sql` 会从 `accounts.extra` 移除已废弃的 `oauth_429_model_blocks`，回退镜像无法恢复；它不是 `DROP`，关键字扫描发现不了。Model Guard 的 `codex_eval_inspection_blocked_models` 是另一个键，不受影响。生产若仍在 2.24.3 或更早，还会连带执行 2.25.0 的删表迁移，先看第 18 节。

## 20. 2.25.4 执行值（内置更新通道）

```text
OLD_VERSION=2.25.3
NEW_VERSION=2.25.4
NEW_TAG=v2.25.4
NEW_COMMIT=73b3dc4b9ce915be6dcf18a78e7ea31e6f62339d
MERGE_COMMIT=2b623678c
RELEASE_COMMIT=1007c3164
BACKUP_BRANCH=backup/model-guard-2.25.3-20261127-193946
IMAGE_TAG=ghcr.io/ericzhouyihe/sub2api-codex-guard:2.25.4
IMAGE_DIGEST=sha256:64ca724ddd6952b8ecb9128513f500c487ec47eae38bb1793fe4a07bbc7781bf
EVIDENCE=docs/upgrades/2.25.4.md
UPDATE_PATH=后台内置检查 -> 立即更新镜像 -> Watchtower 拉取 :latest
SERVER_UPLOAD=none
MIGRATIONS=400_drop_request_diagnostics.sql（不可逆，删除两张诊断表）
PRE_UPDATE_EXPORT=request_connection_traces、request_timing_details（仅在需要留档时导出）
```

> 本次只有 11 个上游提交，冲突仍是「上游修改、fork 已删除」的 5 个 workflow，全部删除后保留 fork 的 4 个工作流；后端自动合并，Model Guard 接线无需手工干预。前端全量 `pnpm vitest run` 633 个文件通过。
>
> **本版含不可逆删表迁移。** `400_drop_request_diagnostics.sql` 会删除 `request_timing_details` 和 `request_connection_traces`，回退镜像无法恢复；内置通道不建快照。Model Guard 巡检数据（`data/` 卷、`codex_eval_inspection_*`、`accounts.extra` 的 `codex_eval_inspection_blocked_models`）不受影响。上游另附 `deploy/retire-usage-billing-events.sql`，不在迁移目录内，不会被自动执行。

## 21. 2.25.6 执行值（内置更新通道）

```text
OLD_VERSION=2.25.4
NEW_VERSION=2.25.6
NEW_TAG=v2.25.6
NEW_COMMIT=82988694ae4cece6493562cd06bc323c8b290b14
MERGE_COMMIT=f0104bbb7
BACKUP_BRANCH=backup/model-guard-2.25.4-20261128-081812
IMAGE_TAG=ghcr.io/ericzhouyihe/sub2api-codex-guard:2.25.6
IMAGE_DIGEST=sha256:5f937fa4945520ea79a6e1a0a282e27a4d14f8017cc026c63d805ba7e165f2be
EVIDENCE=docs/upgrades/2.25.6.md
UPDATE_PATH=后台内置检查 -> 立即更新镜像 -> Watchtower 拉取 :latest
SERVER_UPLOAD=none
MIGRATIONS=401_usage_sla_excluded.sql、402_free_service_tier_statistics.sql（均为增量）
PRE_UPDATE_EXPORT=none
```

> 本次一次跨过上游 v2.25.5、v2.25.6。`git merge --no-ff --no-commit v2.25.6` 没有内容冲突，Model Guard
> 接线全部自动合并；只按惯例删除上游新增的 4 个 workflow（`issue1075-concurrency-display`、
> `issue1077-ws-account-rejection`、`issue1081-simple-mode`、`issue1081-single-group`），保留 fork 的 4 个。
> 前端全量 `vitest run` 634 个文件 / 6590 通过。
>
> **本版迁移都是增量。** 401 给 `usage_logs` 加 `sla_excluded` 列，402 新建 `usage_free_tier_quote()`、
> 重建两个利润视图并把既有五分钟汇总加入后台重算队列；没有 `DROP`/`TRUNCATE`/`DELETE`，也不需要
> 升级前导出。402 重算期间利润运维页可能短暂显示新旧口径并存，客户历史扣款不变。

## 22. 2.26.0 执行值（内置更新通道）

```text
OLD_VERSION=2.25.6
NEW_VERSION=2.26.0
NEW_TAG=v2.26.0
NEW_COMMIT=7282d9c4a787e2932208569f289c537404122e61
MERGE_COMMIT=6234bae14
BACKUP_BRANCH=backup/model-guard-pre-2.26.0-20261130-084114
IMAGE_TAG=ghcr.io/ericzhouyihe/sub2api-codex-guard:2.26.0
IMAGE_DIGEST=sha256:63cc3829277a4dbefce553c5c6d3ed52e25b40e905fcc5b43d3d6bc043a07e67
EVIDENCE=docs/upgrades/2.26.0.md
UPDATE_PATH=后台内置检查 -> 立即更新镜像 -> Watchtower 拉取 :latest
SERVER_UPLOAD=none
MIGRATIONS=249_mcp_oauth.sql、403_mcp_oauth_lifecycle_fence.sql（均为增量）
PRE_UPDATE_EXPORT=none
```

> 本次跨过上游 `v2.25.6..v2.26.0`（160 个提交、425 个文件）。冲突只有 3 个：两个上游新增 workflow
> 按惯例删除，`embed_on.go` 的 well-known OAuth 放行与 fork 的 `/codex-eval`、`/api/` 放行并存。
> 另按惯例删除上游新增的 7 个 workflow，`.github/workflows/` 保持 fork 的 4 个。前端全量
> `vitest run` 643 个文件 / 6765 通过。
>
> **本版迁移都是增量，且新增功能默认关闭。** 249 新建三张 `mcp_oauth_*` 表，403 只在该新表上建
> 函数和触发器；没有 `DROP`/`TRUNCATE`/`DELETE`，不需要升级前导出。管理 MCP 只有显式配置
> `MCP_PUBLIC_URL`（`https://<host>/api/v1/mcp`）才启用，生产不配置即维持原有行为。
> 注意本地 `v2.25.6` 标签指向 fork 的合并提交 `f0104bbb7`，不是上游 `82988694a`，基线要按提交算。

## 23. 2.27.0 执行值（内置更新通道）

```text
OLD_VERSION=2.26.0
NEW_VERSION=2.27.0
NEW_TAG=v2.27.0
NEW_COMMIT=e51db71ff7dceea1b343ad39bf48e84c0fb1ce95
MERGE_COMMIT=cf9d9f69f
BACKUP_BRANCH=backup/model-guard-2.26.0-20261205-121449
IMAGE_TAG=ghcr.io/ericzhouyihe/sub2api-codex-guard:2.27.0
IMAGE_DIGEST=sha256:60d5e2b98f795c723026ff576873f742b511bde7b86c857e1b503508cc369619
EVIDENCE=docs/upgrades/2.27.0.md
UPDATE_PATH=后台内置检查 -> 立即更新镜像 -> Watchtower 拉取 :latest
SERVER_UPLOAD=none
MIGRATIONS=404_ai_ops_emergency.sql（增量）
PRE_UPDATE_EXPORT=none
```

> 本次跨过上游 `v2.26.0..v2.27.0`（含 v2.26.1，288 个提交、598 个文件）。冲突 12 个：10 个「上游
> 修改、fork 已删除」的 workflow 保持删除；`.gitignore` 和 `account_repo.go` 两边都保留。另按惯例
> 删除上游新增的 5 个 workflow 和 1 个 `workflow-archive` 文件，`.github/workflows/` 保持 fork 的
> 4 个。前端全量 `vitest run` 651 个文件 / 6855 通过。
>
> **本版迁移是增量。** 404 新建 `ai_ops_fallback_policies`、`ai_ops_capacity_incidents` 两张表和索引；
> 没有 `DROP`/`TRUNCATE`/`DELETE`，不需要升级前导出。AI 运维应急兜底在管理员保存策略前不生效。
> 新增 `gateway.retry_after_max_seconds` 默认 300：下发给客户端的 `Retry-After` 超过 300 秒会被截断。
> 动手前先把本地 `feat/model-guard` 快进到 origin，上游基线按提交哈希算，不按本地 `VERSION`。

## 24. 2.27.5 执行值（内置更新通道）

```text
OLD_VERSION=2.27.0
NEW_VERSION=2.27.5
NEW_TAG=v2.27.5
NEW_COMMIT=166e11b2f9734d708f33b25025246da5dc009992
MERGE_COMMIT=1b5586087
BACKUP_BRANCH=backup/model-guard-2.27.0-20261208-153032
IMAGE_TAG=ghcr.io/ericzhouyihe/sub2api-codex-guard:2.27.5
IMAGE_DIGEST=sha256:d4f75f338610ead9398cb6e98ab96e194cd0cee986a2533a40ff9007ef730af3
EVIDENCE=docs/upgrades/2.27.5.md
UPDATE_PATH=后台内置检查 -> 立即更新镜像 -> Watchtower 拉取 :latest
SERVER_UPLOAD=none
MIGRATIONS=405_ops_error_report_metadata、406_group_forced_tier_oauth_only、406_oauth_initial_proxy_fence、407_oauth_initial_proxy_reservations、408_oauth_initial_proxy_daily_usage、239_add_qq_provider_type、409_reconcile_qq_provider_type、409_upstream_cost_guard_scan（均为增量）
PRE_UPDATE_EXPORT=none
```

> 本次跨过上游 `v2.27.0..v2.27.5`（含 v2.27.1–v2.27.4，535 个提交、1001 个文件）。冲突 19 个：
> 17 个「上游修改、fork 已删除」的 workflow 和 1 个 `workflow-archive/README.md` 保持删除，
> `.gitignore` 两边都保留。另按惯例删除上游新增的 11 个 workflow 和 10 个归档文件，
> `.github/workflows/` 保持 fork 的 4 个。前端全量 `vitest run` 673 个文件 / 7087 通过。
>
> **上游新增管理路由权限清单，必须同步适配。** 2.27.3 起 `TestAdminRoutePolicy*` 要求每条
> `/api/v1/admin/` 路由在 `admin-route-policy.tsv` 中精确分类：补 13 行 `codex-eval` 分类，
> 并给 `InitializeCodexEval`、`InitializeCodexInspection` 加 nil 服务保护（上游的全路由一致性校验
> 用不带服务的 handler 注册）。focused 门禁已加入 `./internal/server`、`./internal/server/routes`
> 和 `AdminRoutePolicy` 模式，详见 5.2 第 7、8 条与证据文档。
>
> **本版迁移都是增量。** `239_add_qq_provider_type.sql` 是补号迁移，会重建四张表的来源 CHECK 约束
> （只放宽到包含 `qq`），启动迁移时短暂全表校验；其余为新列、新表和触发器，没有删表删数据，
> 不需要升级前导出。`database.migration_mode` 保持默认 `apply`，
> `billing.inflight_reservation.aggregation_epoch` 保持为空以沿用旧预留路径。

## 25. 2.28.4 执行值（内置更新通道）

```text
OLD_VERSION=2.27.5
NEW_VERSION=2.28.4
NEW_TAG=v2.28.4
NEW_COMMIT=d7b250d8286e8f64db4253080e8564b4ea646955
MERGE_COMMIT=64316a86d
BACKUP_BRANCH=backup/model-guard-2.27.5-20261210-211606
IMAGE_TAG=ghcr.io/ericzhouyihe/sub2api-codex-guard:2.28.4
IMAGE_DIGEST=sha256:642df74ada27a6e9b3d06d6ca9a8059598ff54436171fa9906035f3f1e3643f5
EVIDENCE=docs/upgrades/2.28.4.md
UPDATE_PATH=后台内置检查 -> 立即更新镜像 -> Watchtower 拉取 :latest
SERVER_UPLOAD=none
MIGRATIONS=243_ollama_cloud_channel_monitor_provider、410_binance_uid_payment、410_channel_monitor_stream_probe、411_okx_uid_payment、412_agent_group_reseller（均为增量）
PRE_UPDATE_EXPORT=none
```

> 本次跨过上游 `v2.27.5..v2.28.4`（含 v2.28.0–v2.28.3，376 个提交、919 个文件）。冲突只有 4 个：
> 2 个「上游修改、fork 已删除」的 workflow 文件保持删除，`AppSidebar.vue` 保留上游新增的「媒体生成」
> 菜单项和 Model Guard 的「模型哨兵」，`README.md` 取 fork 侧。另按惯例删除上游新增的 3 个 workflow，
> `.github/workflows/` 保持 fork 的 4 个。前端全量 `vitest run` 686 个文件 / 7236 通过。
>
> **本版迁移都是增量。** `243_` 是补号迁移，把 `ollama_cloud` 加入渠道监控的 provider CHECK（只放宽）；
> 其余为币安 UID、OKX UID 收款表，`channel_monitors.stream` 列和代理商分润表，没有删表删数据，
> 不需要升级前导出。币安 UID 收款、OKX UID 收款和代理商消费分润都默认关闭。
>
> **两处不用开启就会生效的行为变化。** 充值返佣从 2.28.2 起只允许转入本站余额，不再接受新的线下提现；
> 2.28.3 起自定义上游渠道返回余额不足的 403 会停止调度，下一次余额检测确认可用后自动恢复
> （定时恢复需同时开启全局和账号的自动余额检测）。详见证据文档。
>
> 发布结果用 `.agents/skills/upstream-upgrade/tools/verify-release.mjs` 核对，操作清单见同目录的 `SKILL.md`。

## 26. 2.29.1 执行值（内置更新通道）

```text
OLD_VERSION=2.28.4
NEW_VERSION=2.29.1
NEW_TAG=v2.29.1
NEW_COMMIT=731bac249b282db7e05adcefbc908e3c6792cf5e
MERGE_COMMIT=b83485930
BACKUP_BRANCH=backup/model-guard-2.28.4-20261213-100547
IMAGE_TAG=ghcr.io/ericzhouyihe/sub2api-codex-guard:2.29.1
IMAGE_DIGEST=sha256:7469faa8a9e974264151fba56703a06cd7abbedf53e694a04cc345b7d31dac89
EVIDENCE=docs/upgrades/2.29.1.md
UPDATE_PATH=后台内置检查 -> 立即更新镜像 -> Watchtower 拉取 :latest
SERVER_UPLOAD=none
MIGRATIONS=413_video_task_history、414_video_task_observations、415_white_label_subsites、416_company_teams、417_pelican_question_banks、418_api_key_allowed_account_ids、418_pelican_question_bank_rounds、419_billing_balance_settlements（均为增量）
PRE_UPDATE_EXPORT=none
GO_TOOLCHAIN=1.27.5（上游从 1.27.4 升级，go.mod、三个 Dockerfile 与 security-scan.yml 的版本断言随合并更新）
```

> 本次跨过上游 `v2.28.4..v2.29.1`（含 v2.28.5–v2.29.0，171 个提交、558 个文件）。冲突 11 个：
> 3 个「上游修改、fork 已删除」的 workflow 文件保持删除，`README.md`、`README_EN.md`、`README_CN.md`
> 取 fork 侧，`CONTRIBUTING.md`、`DEV_GUIDE.md` 保 fork 措辞并接受 Go 1.27.5，更新状态组 3 个文件
> （`update_service.go`、`VersionBadge.vue`、`system.ts`）以上游的新 store 为底、挂回 fork 的 Docker
> 镜像更新流程（见 5.2 第 12 条）。另按惯例删除上游新增的 4 个 workflow，`.github/workflows/` 保持
> fork 的 4 个。前端全量 `vitest run` 699 个文件 / 7366 通过。
>
> **上游把 Go 工具链升到 1.27.5。** `go.mod`、三个 Dockerfile 的 `golang:` 镜像和 `security-scan.yml` 的
> 版本断言由合并带入；fork 文档里写明 Go 版本的 7 处在同一提交里同步为 1.27.5。本机需下载 go1.27.5
> 工具链，旧编译缓存作废。
>
> **本版迁移都是增量。** 413、414 新建视频任务表；415 新建分站表并给 `users` 等加可空列；416 新建团队表、
> 给 `api_keys` 和 `usage_billing_quotes` 等加可空列、在 `api_keys` 上装只盯着 `team_id` 的触发器，并把
> `usage_quote_wallet_debit_valid` 重建为旧约束（来自 385）的严格超集；417、两条 418、419 是新建表或带
> 默认值的列。没有 `DROP TABLE`/`TRUNCATE`/`DELETE FROM`/`DROP COLUMN`，不需要升级前导出。
> 416 带 `SET LOCAL lock_timeout = '5s'`，拿不到锁会整条回滚、重启后重试，建议低峰期更新。
>
> **不用开启就会生效的行为变化。** 充值与兑换共用一个用户入口（旧 `/redeem` 重定向）；上游精确的
> `upstream_error`/`Upstream request failed` 400 会触发账号故障转移；GPT-6.3 Astra 有了内置价卡和到
> `max` 的五档推理强度；独立搜索端点不被上游支持时不再冷却整个模型；兼容视频任务统一返回本站任务编号；
> 更新/回滚进度跨页面保持，断连后显示「结果未知」。白标分站、公司团队、余额合并结算默认关闭，
> 其中余额合并结算开启后**空名单表示对所有用户生效**。详见证据文档。

## 27. 2.29.5 执行值（内置更新通道）

```text
OLD_VERSION=2.29.1
NEW_VERSION=2.29.5
NEW_TAG=v2.29.5
NEW_COMMIT=7a660095800b93ca162682d7b3b35a7ccf265bc9
MERGE_COMMIT=6ca00c25e
BACKUP_BRANCH=backup/model-guard-2.29.1-20261215-091032
IMAGE_TAG=ghcr.io/ericzhouyihe/sub2api-codex-guard:2.29.5
IMAGE_DIGEST=sha256:2ee605be6b775a2c37bbcd37c33025ca854d42aa6d52db9b02a1fca4ceb9cb5e
EVIDENCE=docs/upgrades/2.29.5.md
UPDATE_PATH=后台内置检查 -> 立即更新镜像 -> Watchtower 拉取 :latest
SERVER_UPLOAD=none
MIGRATIONS=420_usage_discount、421_oauth_apps（均为增量）
PRE_UPDATE_EXPORT=none
GO_TOOLCHAIN=1.27.5（未变化）
```

> 本次跨过上游 `v2.29.1..v2.29.5`（含 v2.29.2–v2.29.4，55 个提交、161 个文件）。冲突只有 1 个：
> `.github/workflow-archive/README.md`「上游修改、fork 已删除」，按惯例保持删除；另删除上游新增的
> 归档 `pr1334-platform-picker-ui.yml`。上游本次没有新增 workflow，`.github/workflows/` 保持 fork 的
> 4 个。接线文件全部自动合并，Model Guard 的 13 行路由分类完整，上游新增的 7 行（`persistent-probe`
> 与用量优惠）一并保留。前端全量 `vitest run` 703 个文件 / 7392 通过。
>
> **本版迁移都是增量。** 420 新建用量优惠策略与发放表，写入默认关闭的单例行；421 新建内嵌应用
> OAuth 的五张表、索引和三个 `api_keys` 触发器。触发器只作用于用户状态变化和 `app:%` 托管 Key，
> 存量普通 Key 不受影响；没有 `DROP TABLE`/`TRUNCATE`/`DELETE FROM`/`DROP COLUMN`，不需要升级前导出。
>
> **不用开启就会生效的行为变化。** OpenAI API Key 账号支持 Files 与音频输入（仅非托管、非 Codex
> 协议、非自适应、支持 Responses 的账号）；原生搜索证据照常观测但不按工具计费；用户仪表盘显示昨日
> 全站名次（只读、只显示本人）；内嵌应用 OAuth 默认没有应用，需管理员创建。用量优惠默认关闭。
> 详见证据文档。

## 28. 2.29.6 执行值（内置更新通道）

```text
OLD_VERSION=2.29.5
NEW_VERSION=2.29.6
NEW_TAG=v2.29.6
NEW_COMMIT=bad1edee867ec1055bb9d1ab6013455b8a6d2c9f
MERGE_COMMIT=97650fa66
BACKUP_BRANCH=backup/model-guard-2.29.5-20261217-164647
IMAGE_TAG=ghcr.io/ericzhouyihe/sub2api-codex-guard:2.29.6
IMAGE_DIGEST=sha256:f5c585515520cd05f2ff769b54b4232eb237a96cc4326f2a65861d1181aea14f
EVIDENCE=docs/upgrades/2.29.6.md
UPDATE_PATH=后台内置检查 -> 立即更新镜像 -> Watchtower 拉取 :latest
SERVER_UPLOAD=none
MIGRATIONS=422_oauth_apps_smart_ops_sidebar_default_hidden、423_video_precharges、424_team_owner_pause、425_team_member_policy、426_team_invitation_delivery、427_team_access_requests、428_team_activity（均为增量；422 只追加一个隐藏菜单项）
PRE_UPDATE_EXPORT=none
GO_TOOLCHAIN=1.27.5（未变化）
```

> 本次跨过上游 `v2.29.5..v2.29.6`（中间没有其它 tag，39 个提交、191 个文件）。冲突只有 1 个：
> `.github/workflows/backend-ci.yml`「上游修改、fork 已删除」，按惯例保持删除；另按惯例删除上游新增的
> 16 个 workflow 和 47 个归档文件，`.github/workflows/` 保持 fork 的 4 个。接线文件全部自动合并，
> Model Guard 的 13 行路由分类完整，上游新增的 14 行一并保留。前端全量 `vitest run` 707 个文件 /
> 7434 通过。
>
> **本版迁移都是增量。** 422 把 `/admin/oauth-apps` 追加进智能运维的隐藏清单，是唯一改写既有行的迁移，
> 只追加不删除，可在侧边栏设置里改回；423–428 新建视频预扣、团队策略、团队申请、团队活动相关的表、
> 列、索引和触发器。没有 `DROP TABLE`/`TRUNCATE`/`DELETE FROM`/`DROP COLUMN`，不需要升级前导出。
>
> **不用开启就会生效的行为变化。** 非 `simple` 模式下 OpenAI 视频创建请求改为预扣，成功结算、明确失败
> 退款，余额不足会更早被拒绝；OAuth 应用入口移入「智能运维」并默认隐藏；Astra 音视频和 Files 上传按上游
> 能力路由。迁移写入需显式授权只影响多机 LB 滚动升级。详见证据文档。

## 29. 2.30.1 执行值（内置更新通道）

```text
OLD_VERSION=2.29.6
NEW_VERSION=2.30.1
NEW_TAG=v2.30.1
NEW_COMMIT=ea1035087be12e91659a45cc7ce001cc2d16981d
MERGE_COMMIT=6277a9099
BACKUP_BRANCH=backup/model-guard-2.29.6-20261218-091533
IMAGE_TAG=ghcr.io/ericzhouyihe/sub2api-codex-guard:2.30.1
IMAGE_DIGEST=sha256:5a2e13095e0e5fe622e395c9212e4d32487670dd37a093144ee2aac6f0d5cd99
EVIDENCE=docs/upgrades/2.30.1.md
UPDATE_PATH=后台内置检查 -> 立即更新镜像 -> Watchtower 拉取 :latest
SERVER_UPLOAD=none
MIGRATIONS=429_team_deposit_reservations、430_team_deposit_indexes_notx、431_catfk_orders（均为增量；430 为非事务 CONCURRENTLY 建索引）
PRE_UPDATE_EXPORT=none
GO_TOOLCHAIN=1.27.5（未变化）
```

> 本次跨过上游 `v2.29.6..v2.30.1`（中间一个 tag `v2.30.0`，142 个提交、414 个文件）。冲突 6 个，
> 全是 `.github/workflows/*` 的 modify/delete，按惯例保持删除；上游本次没有新增 workflow 或归档文件，
> `.github/workflows/` 保持 fork 的 4 个。接线文件全部自动合并，Model Guard 的 13 行路由分类完整。
> 前端全量 `vitest run` 715 个文件 / 7514 通过。新增依赖 `github.com/MoeForge/moego v0.1.0-alpha.1`
>（video_read 桥接的 MP4 解析，功能默认关）。
>
> **本版迁移都是增量。** 429 给 `personal_transfer_leases` 加两列一条约束、新建 `team_deposit_windows`；
> 430 非事务并发建三个索引（中途失败会留下 INVALID 索引且重试不自愈，需手工 `DROP INDEX CONCURRENTLY`）；
> 431 新建云猫卡网订单表。没有 `DROP TABLE`/`TRUNCATE`/`DELETE FROM`/`DROP COLUMN`，不需要升级前导出。
> 多机 LB 的 follower 回退到 2.29.6 时注意 `DATABASE_MIGRATION_MODE=validate` 会拒绝启动。
>
> **不用开启就会生效的行为变化。** 上游 400「No available accounts」改为换号、耗尽返回 503；OpenAI API-key
> 余额不足 403 冷却 10 分钟；Anthropic 非流式请求客户端断开后继续等上游最长 1800s 并计费（可设 0 关闭）；
> Anthropic 压缩请求开始计入计费；首字计时起点改为上游开始思考时刻；MCP 的 Host 必须与 `MCP_PUBLIC_URL`
> 一致否则 403。详见证据文档。
>
> **新坑。** 上游 SSE 夹具以空行结尾，`sync-model-guard.ps1 -VerifyOnly` 的 `git diff --cached --check` 误报并
> 中止；脚本自本提交起在合并进行中只检查与上游有差异的索引项。上次 2.29.6 的证据文档在工作区里未提交，
> 本次先补提交再合并。

## 30. 2.30.5 执行值（内置更新通道）

```text
OLD_VERSION=2.30.1
NEW_VERSION=2.30.5
NEW_TAG=v2.30.5
NEW_COMMIT=55652fa456091adf152eee9406fd499642e90655
MERGE_COMMIT=16593aec0
BACKUP_BRANCH=backup/model-guard-2.30.1-20261221-090042
IMAGE_TAG=ghcr.io/ericzhouyihe/sub2api-codex-guard:2.30.5
IMAGE_DIGEST=sha256:c47e540e2c708ae073e4b299684fac0f3b45b67d2656f76d9b2a77daf87eb7a9
EVIDENCE=docs/upgrades/2.30.5.md
UPDATE_PATH=后台内置检查 -> 立即更新镜像 -> Watchtower 拉取 :latest
SERVER_UPLOAD=none
MIGRATIONS=432_personal_transfer_review、433_announcement_show_in_header、434_global_price_catalog、435_personal_transfer_estimates（均为增量）
PRE_UPDATE_EXPORT=none
GO_TOOLCHAIN=1.27.5（未变化）
```

> 本次跨过上游 `v2.30.1..v2.30.5`（中间三个 tag `v2.30.2`、`v2.30.3`、`v2.30.4`，76 个提交、274 个文件）。
> 冲突只有 2 个：`README.md` 取 fork 侧；`deploy/docker-compose.local.yml` 双方都留（上游优雅停机 + fork Watchtower）。
> 上游本次没有改动 `.github/`，4 个 workflow 自动保持。接线文件全部自动合并，Model Guard 的 13 行路由分类完整。
> 依赖清单无变化；前端全量 `vitest run` 722 个文件 / 7605 通过。
>
> **本版迁移都是增量。** 432 给个人转入租约加三个可空列、新建转入复核表；433 给公告加 `show_in_header`（默认 FALSE）；
> 434 新建全局价卡两张表并写一行种子；435 给个人转入租约加 `estimated_amount`。没有 `DROP`/`TRUNCATE`/`DELETE`/`UPDATE`，
> 不需要升级前导出。多机 LB 的 follower 回退到 2.30.1 时注意 `DATABASE_MIGRATION_MODE=validate` 会拒绝启动。
>
> **不用开启就会生效的行为变化。** 后台「重启」改为优雅停机；compose 新增 `stop_grace_period`（默认 270s）并透传
> 优雅停机变量；内嵌前端的 `/v3/` 绕过收窄到 `/v3/contents/generations/tasks`；Anthropic API-key 透传账号预扣被拒时换号；
> 用量 API 日期参数新增 `start < end` 校验；有在途请求的个人账户也能转入团队钱包。全局价卡接管需要管理员在
> 「模型价卡」页保存配置后才生效，接管后没有回退开关。详见证据文档。
>
> **新坑。** `deploy/docker-compose.local.yml` 首次出现内容冲突（见 5.2 第 14 条）；`git rev-parse MERGE_HEAD` 在合并
> annotated tag 时返回 tag 对象而不是提交，脚本里用 `MERGE_HEAD^{commit}`。

## 31. 2.31.0 执行值（内置更新通道）

```text
OLD_VERSION=2.30.5
NEW_VERSION=2.31.0
NEW_TAG=v2.31.0
NEW_COMMIT=d968c617337fc9f7a076c2082b286e22df475cb6
MERGE_COMMIT=21e54314b
BACKUP_BRANCH=backup/model-guard-2.30.5-20261222-152000
IMAGE_TAG=ghcr.io/ericzhouyihe/sub2api-codex-guard:2.31.0
IMAGE_DIGEST=sha256:56d8e0b982117b9a9e2044902aad3678e8b2605aae3c88fa8ce37f1c031bd805
EVIDENCE=docs/upgrades/2.31.0.md
UPDATE_PATH=后台内置检查 -> 立即更新镜像 -> Watchtower 拉取 :latest
SERVER_UPLOAD=none
MIGRATIONS=436_channel_recharges、436_pelican_self_tests、437_pelican_personal_banks、437_user_recharge_provenance、438_user_recharge_indexes_notx、439_upstream_pools、440_group_image_price_8k（均为增量）
PRE_UPDATE_EXPORT=none
GO_TOOLCHAIN=1.27.5（未变化）
```

> 本次只跨上游 `v2.31.0` 一个版本（122 个提交、638 个文件）。冲突 4 个：`main.go` 首次冲突，取上游整文件后把 fork 的
> `codexeval.StopInspection()` 2 行加回 `BeginDrain()` 之后（见 5.2 第 15 条）；`update_service.go`、`update_service_test.go`、
> `VersionBadge.vue` 都是「双方各加一项」，两项都留。`README.md` 被自动合并带入上游 27 行（不冲突），用
> `git checkout HEAD -- README.md` 恢复。上游没有改动 workflow 集合，4 个 workflow 自动保持。接线文件全部自动合并，
> Model Guard 的 13 行路由分类完整。依赖清单与 Go 工具链无变化；前端全量 `vitest run` 738 个文件 / 7728 通过；
> `vite build` 预检通过。
>
> **本版迁移都是增量。** 436_channel 新建渠道成本表；436_pelican 给展示项加两列并回填空值、新建自测表；437_pelican 加
> `personal` 列、新建个人题库；437_user 给卡网订单加两列；438 并发建四个索引；439 新建号池表并在 accounts 建索引；
> 440 给分组加 `image_price_8k`。没有 `DROP`/`TRUNCATE`/`DELETE`，唯一的 `UPDATE` 只回填本文件刚加的两列，不需要升级前导出。
> 多机 LB 的 follower 回退到 2.30.5 时注意 `DATABASE_MIGRATION_MODE=validate` 会拒绝启动。
>
> **不用开启就会生效的行为变化。** 容器内进程模型变了：Unix/Docker 默认进入 blue-green supervisor 模式，主进程是
> supervisor、真正服务的是子 worker（`SUB2API_NO_SUPERVISOR=1` 可关）；后台「重启」在 supervisor 模式下是蓝绿 worker
> 切换而不是进程退出；SIGTERM 先排空再关监听（默认 drain 0 / timeout 5）；号池守卫不再把成功流误判为失败；OpenAI API Key
> 账号看视频读图要账号级显式开启；TypeSafe 分组的非 System One 端点 404、无定价模型 400。Responses 图片预算默认关闭。
> 详见证据文档。
>
> **新坑。** `main.go` 首次冲突（上游重写启动/关停，fork 的 `StopInspection` 正好在被重写的块里）；`git checkout --ours`
> 对非冲突路径无效。独立复核留了两条既有问题的后续项：`StopInspection` 同步阻塞在 `drain.Begin()` 之前无超时；
> `PerformUpdate` 的 Docker 分支触发失败后不清 `inProgress`。

## 32. 2.32.1 执行值（内置更新通道）

```text
OLD_VERSION=2.31.0
NEW_VERSION=2.32.1
NEW_TAG=v2.32.1
NEW_COMMIT=eff6ae3491a16ae238d6d700174d52a517e15239
MERGE_COMMIT=f5cf4aa90
BACKUP_BRANCH=backup/model-guard-2.31.0-20261223-092231
IMAGE_TAG=ghcr.io/ericzhouyihe/sub2api-codex-guard:2.32.1
IMAGE_DIGEST=sha256:73e5668b98c3165d541992c4d5c81b108d4818a30f05f35d154f1a35900abc3e
EVIDENCE=docs/upgrades/2.32.1.md
UPDATE_PATH=后台内置检查 -> 立即更新镜像 -> Watchtower 拉取 :latest
SERVER_UPLOAD=none
MIGRATIONS=439_oauth_app_browser_token、441_account_stream_only、441_oauth_channel_key、441_substation_center、441_support_ticket_attachments、442_oauth_app_stats、442_support_ticket_ai_reviews、442_user_support_ticket_banned、443_support_ticket_punishment（均为增量）
PRE_UPDATE_EXPORT=none
GO_TOOLCHAIN=1.27.5（未变化）
```

> 本次跨上游 `v2.32.0`、`v2.32.1` 两个版本（56 个提交、214 个文件）。**零冲突**：预演 `merge-tree` exit 0，
> 实合并 45 新增 / 169 修改 / 0 未解决，2.31.0 冲突过的 5 个文件这次上游都没碰；双方都改过的 8 个交集文件 hunk
> 互不重叠。上游没有改动 workflow 集合，4 个 workflow 自动保持。接线文件全部自动合并，Model Guard 的 13 行路由分类
> 完整，`main.go` 仍恰好 +2/−0。依赖清单与 Go 工具链无变化；前端全量 `vitest run` 742 个文件 / 7776 通过；
> `vite build` 预检通过。
>
> **本版迁移都是增量，但发布说明漏报了 7 条**——清单以 `git diff --name-status OLD NEW -- backend/migrations` 为准。
> 439 给 OAuth 会话加 `browser_hash`；441_account 给账号加 `stream_only`；441_oauth_channel 装渠道 Key 的 3 个触发器并把
> `oauth_retire_key()` 放宽到 `sk-app.` 前缀（严格超集，对存量无追溯）；441_substation 给分站加列、`DO NOTHING` 种两个
> 设置键；441_attachments、442_ai_reviews、443_punishment 新建表；442_oauth_stats 建索引；442_user_banned 给用户加列。
> 没有 `DROP`/`TRUNCATE`/`DELETE`，不需要升级前导出。多机 LB 的 follower 回退到 2.31.0 时注意
> `DATABASE_MIGRATION_MODE=validate` 会拒绝启动。
>
> **不用开启就会生效的行为变化。** 工单建单门槛默认 7 天 / 累计充值 500（存量配置缺字段就按默认生效，注册不满 7 天或
> 充值不足 500 的用户建单 403，管理员改成 0 即关闭）；工单连发 5 条 / 内容 10000 字 / 24h 内 3 次违规临时禁提 24h；
> 工单附件落 `/app/data/support-ticket-attachments`（生产 compose 要确认挂了 `/app/data` 卷）；网关准入阶段对所有 POST
> 都读一遍请求体判流模式；OAuth 申请 `channel:read` 发 `sk-app.` 真实 Key。账号级 stream_only、反蒸馏、OpenAI
> follow_inbound、Azure 头、Anthropic Beta 名单、AI 预审、分站中心开通费全部默认关闭/为 0。详见证据文档。
>
> **新坑。** `verify-release.mjs` 一直 `fetch failed`：shell 里有 `HTTPS_PROXY`，git/curl 走代理，但 Node 的 `fetch`
> 不读代理环境变量，直连 GitHub 超时；要加 `NODE_USE_ENV_PROXY=1`（Node 24）。代理出口 IP 共享，匿名限额可能已被
> 别人用尽，脚本会自动让行。

## 33. 2.32.2 执行值（内置更新通道）

```text
OLD_VERSION=2.32.1
NEW_VERSION=2.32.2
NEW_TAG=v2.32.2
NEW_COMMIT=c831409538c22ffc5932731fb11524f00b433ad5
MERGE_COMMIT=0f6f9dd2a
BACKUP_BRANCH=backup/model-guard-2.32.1-20261224-091723
IMAGE_TAG=ghcr.io/ericzhouyihe/sub2api-codex-guard:2.32.2
IMAGE_DIGEST=sha256:1b53edcecdb2aa90b437d82a95a1f2ccf1b52b0a014d7b0ef758ecbe5cb1eed4
EVIDENCE=docs/upgrades/2.32.2.md
UPDATE_PATH=后台内置检查 -> 立即更新镜像 -> Watchtower 拉取 :latest
SERVER_UPLOAD=none
MIGRATIONS=none（迁移目录零差异，数据库结构不变）
PRE_UPDATE_EXPORT=none
GO_TOOLCHAIN=1.27.5（未变化）
```

> 本次只跨上游 `v2.32.2` 一个版本（14 个提交、91 个文件，18 新增 / 73 修改）。**零冲突**：预演 `merge-tree` exit 0，
> 实合并 18 新增 / 73 修改 / 0 未解决。上游只碰了 `admin.go`（+2 严格巡检路由）和 `admin-route-policy.tsv`（+2 分类行）
> 两个接线文件，都自动合并，13 行 `codex-eval` 保留；`main.go` 仍恰好 +2/−0。workflow 集合与 Go 工具链无变化。
> 前端 lock 因 `parse5` override（GHSA-wp8c-jm64-5g84）变化，重装依赖后 `vue-tsc`、`vitest run`（742 文件 / 7785 通过）全绿。
>
> **本版没有迁移，数据库结构不变，不需要升级前导出。**
>
> **不用开启就会生效的行为变化。** 6 条发码路由的审计日志无条件脱敏（不再记录请求体、查询参数、操作者邮箱与凭据，
> `ClientIP` 取可信代理链）；绑定/通知/TOTP 发码成功响应新增 `countdown`；Grok `/v1/stt` 不再拒绝重复 `keyterm`/`redact`；
> 发码路径改为 Redis 事务内「确认冷却 + 占用 + 存码」，写入失败不发信、重复任务不写码（防护关闭时限流数值不变）。
> 严格降智巡检（`smart_ops_strict_quality_patrol`）和邮件验证码滥用防护（`email_code_protection`）**都默认关闭**。
>
> **回退注意。** 若开启过严格巡检，回退到 2.32.1 前先关掉它（旧镜像不认识「连续不合格确认」规则）。详见证据文档。

## 34. 2.32.3 执行值（内置更新通道）

```text
OLD_VERSION=2.32.2
NEW_VERSION=2.32.3
NEW_TAG=v2.32.3
NEW_COMMIT=a2f36b52dff6d5e4438980a2de3eb75400e255e2
MERGE_COMMIT=838e52edb
BACKUP_BRANCH=backup/model-guard-2.32.2-20261225-112750
IMAGE_TAG=ghcr.io/ericzhouyihe/sub2api-codex-guard:2.32.3
IMAGE_DIGEST=sha256:d2ac38e50a41f817fa1782d154be8e8447090c3802dcad013394432442e41a17
EVIDENCE=docs/upgrades/2.32.3.md
UPDATE_PATH=后台内置检查 -> 立即更新镜像 -> Watchtower 拉取 :latest
SERVER_UPLOAD=none
MIGRATIONS=444_mature_providers_key_probe_auth_mode（纯增量：放宽 auth_mode 约束为超集）
PRE_UPDATE_EXPORT=none
GO_TOOLCHAIN=1.27.5（未变化）
```

> 本次只跨上游 `v2.32.3` 一个版本（32 个提交、168 个文件，33 新增 / 135 修改）。**1 个冲突**：`README.md` 取 fork 侧，
> 其余 134 个修改自动合并；上游只碰了 `admin.go`（+2 WebSocket 入站设置路由）和 `admin-route-policy.tsv`（+4 分类行）
> 两个接线文件，13 行 `codex-eval` 保留；`main.go` 仍恰好 +2/−0。workflow 集合、依赖清单与 Go 工具链无变化。
> `vue-tsc`、`vitest run`（742 文件 / 7817 通过）全绿。
>
> **本版 1 条迁移 444，只放宽 `mature_providers_auth_mode_check` 加入 `key_probe`（346 内联约束的严格超集），
> 不需要升级前导出。**
>
> **不用开启就会生效的行为变化。** Responses WebSocket 入站新增门控、缺省 `auto`（分组内无可用上游 WS 账号时返回 426
> `prefer_http`，按账号握手冷却，握手失败降级 HTTP 桥接）；Turnstile 是唯一验证码提供商时累计充值 > 100 的账号登录免
> Turnstile（阈值设 0 关闭）；`/v1/responses` 模型类 404 改为换号 failover；管理端充值记录统一 CNY；测试连接时区跟随
> 代理出口；视频预扣费的 `rate_limit_1d` 改为北京时间自然日；`reset_rate_limit_usage` 不再重置每日窗口（改用
> `reset_daily_quota`）；供应商利润链路列表移除 `metrics.balance`。玩付宝、每日额度、key_probe 供应商、`c2c_dual`
> 汇率都是管理员配置后才生效。
>
> **回退注意。** 444 只放宽约束，回退到 2.32.2 不需要 SQL；但回退前先把 `auth_mode=key_probe` 的供应商改回
> `token`/`password` 或停用（旧镜像不认识该模式）。详见证据文档。

## 35. 2.32.6 执行值（内置更新通道）

```text
OLD_VERSION=2.32.3
NEW_VERSION=2.32.6
NEW_TAG=v2.32.6
NEW_COMMIT=f66f699136666f1439f09d144f1a0226c072ef16
MERGE_COMMIT=4ee4b8176
BACKUP_BRANCH=backup/model-guard-2.32.3-20261227-173933
IMAGE_TAG=ghcr.io/ericzhouyihe/sub2api-codex-guard:2.32.6
IMAGE_DIGEST=sha256:64e2f9ac7bc92858ce41f6163de8b2164e1e9401f6ea6a9578fb578843fd012f
EVIDENCE=docs/upgrades/2.32.6.md
UPDATE_PATH=后台内置检查 -> 立即更新镜像 -> Watchtower 拉取 :latest
SERVER_UPLOAD=none
MIGRATIONS=14 条 SQL：13 条纯增量；455 分站分组默认授权回填含 DELETE FROM subsite_groups（专属分组绑定，分站未启用时 0 行），管理员确认后放行
PRE_UPDATE_EXPORT=none（分站未启用时无需导出；已启用分站且要保留专属分组绑定时先导出该查询）
GO_TOOLCHAIN=1.27.5（未变化）
```

> 本次跨上游 `v2.32.4`、`v2.32.5`、`v2.32.6` 三个版本（162 个提交、600 个文件，166 新增 / 434 修改）。**1 个冲突**：
> `issue1306-whitelist-evidence.yml` modify/delete，保持删除；其余自动合并，13 行 `codex-eval` 保留，`main.go` 仍恰好 +2/−0。
> workflow 集合与 Go 工具链无变化。前端 lock 因 axios / es-toolkit 安全升级而变化，重装依赖后 `vue-tsc`、
> `vitest run`（753 文件 / 7998 通过）、`vite build` 预检全绿。
>
> **本版 14 条迁移，13 条纯增量；455 给所有分站补「非专属分组」授权并删除指向专属分组的绑定（不可逆）。
> 分站未启用（`subsites_enabled` 默认 `false`）时两条语句都是 0 行，不需要升级前导出；已启用分站且要留档的，
> 升级前先导出 `subsite_groups ⋈ groups WHERE is_exclusive`。`accounts` 上多次建索引会短暂阻塞写入，建议低峰更新。**
>
> **不用开启就会生效的行为变化。** 思考强度 fallback 默认开启（注入 `medium`）；管理员退款按比例扣回邀请返利；
> 管理员上分计入累计充值；优先调度改为按模型统计性能（仅已启用优先调度的站点）；关闭邮箱验证后不再发注册验证码；
> 工具续传 502 计入账号＋模型退避。跑付运维、自动换号、API Key 跨组故障转移、原生 IPv6 出口都默认关闭。
>
> **回退注意。** 14 条迁移只加结构，回退到 2.32.3 不需要 SQL；回退前把用了原生 IPv6 出口的账号换回普通代理、
> Codex 视频音轨 `auto` 改回布尔模式；若启用了分站，455 删掉的专属分组绑定需要在分站管理里重新授权。详见证据文档。

## 36. 2.33.1 执行值（内置更新通道）

```text
OLD_VERSION=2.32.6
NEW_VERSION=2.33.1
NEW_TAG=v2.33.1
NEW_COMMIT=e0ac1f767652dfa8f7f0ff77ee9e93604ff755a5
MERGE_COMMIT=f78a40f7d
BACKUP_BRANCH=backup/model-guard-2.32.6-20261229-120338
IMAGE_TAG=ghcr.io/ericzhouyihe/sub2api-codex-guard:2.33.1
IMAGE_DIGEST=sha256:91a6867329648e4088465ed46afde9d0a83c0f068c34384522ea0b7c4615ae91
EVIDENCE=docs/upgrades/2.33.1.md
UPDATE_PATH=后台内置检查 -> 立即更新镜像 -> Watchtower 拉取 :latest
SERVER_UPLOAD=none
MIGRATIONS=6 条 SQL（254、459–463，全部纯增量/超集放宽，无数据删除）
PRE_UPDATE_EXPORT=none
GO_TOOLCHAIN=1.27.5（未变化）
```

> 本次跨上游 `v2.33.0`、`v2.33.1` 两个版本（264 个提交、892 个文件，274 新增 / 617 修改 / 1 删除）。**2 个冲突**：
> `.github/workflows/release.yml`（modify/delete，保持删除）与 `backend/internal/repository/account_repo.go`
>（`BulkUpdate` 同时保留上游 `CodexVideoReadProbeKey` 清理与 fork 巡检键清理），另按规则删除上游新增的
> `.github/workflows/web-chat-screenshots.yml`。39 个 fork 改动文件相对上游增量零偏差，13 行 `codex-eval` 与
> `main.go` +2/−0 保留，workflow 集合仍为 4 个，Go 工具链 1.27.5 未变。前端 lock 仅 `overrides` 变更
>（`es-toolkit` 1.53.1 → 1.54.0），增量安装后 `vue-tsc`、`vitest run`（775 文件 / 8222 通过）、`vite build` 预检、
> `VerifyOnly`、embed 构建、更新状态测试与 Model Guard 静态测试全绿；`Docker Image #42`（含新增 `chat-builder` 阶段）
> 与 `CI #40` 全部通过。
>
> **本版 6 条迁移全部纯增量（`254` 补号 `NOT VALID` 放宽 `8K`，`459`–`463` 建表/加列/超集放宽约束），不需要升级前导出。**
>
> **不用开启就会生效的行为变化。** 余额异步结算批大小由 256 收紧为 64 并增加 `55P03` 退避抖动；安全惩罚配置缓存 TTL 放宽至 5s 且读库失败最长沿用旧有效配置 20 分钟；OpenAI 流内 `usage_limit_reached` 归类 429、无重置时间直接换号、429 兜底冷却不缩短长冷却、排队心跳不阻塞 failover；失败 tariff 拒绝零扣费；视频分辨率计费优先采用显式 `resolution`；用量阶梯折扣先过滤资格再截断；`/alpha/search` 默认每用户 3 并发限流；实时探活要求可见文本；Pelican 评测拦截截断与残缺 HTML/SVG；智能运维「渠道管理」改名「上游对接」；`Dockerfile` 新增 `chat-builder` 阶段（运行时 Web Chat 仍默认关闭）。
>
> **回退注意。** 6 条迁移均为纯增量，常规 `ApplyMigrations` 模式下回退到 `2.32.6` 不需要 SQL（启用 `DATABASE_MIGRATION_MODE=validate` 会拒绝未知迁移文件名）；回退前先停用或改回 `api_formats` 转换、`rules` 计费、上游连接 `auth_mode=key`/`provider_hold`、Web Chat 工作台及分站公告范围。详见证据文档。
