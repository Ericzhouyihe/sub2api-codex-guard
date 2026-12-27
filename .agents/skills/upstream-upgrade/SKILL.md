---
name: upstream-upgrade
description: "把上游 ranxi2001/sub2api 的新版本合并进 feat/model-guard（保留 Model Guard）的完整升级流程：对齐基线、合并与冲突处理、迁移审查、门禁、推送、核对 CI/Release/GHCR、写证据文档。用户说「上游更新了」「升级/更新到 vX.Y.Z」「同步上游」「更新一下最新版本」「merge upstream」「update to the latest Sub2API」，或提到 docs/UPGRADING.md、docs/upgrades/、docker-image.yml 发版时使用——即使没明说「升级」二字。"
---

# 上游升级（保留 Model Guard）

把 `ranxi2001/sub2api` 的稳定 tag 合并进 `feat/model-guard`，走完门禁后推送，由 CI 自动发版，
最后补证据文档。本 skill 是操作顺序和命令的浓缩版；规则本身以仓库文档为准，两者不一致时以文档为准：

- `docs/UPGRADING.md`：1.1（更新通道）、5（合并与冲突规则）、6.1（门禁）、12（常见问题）。
- `docs/UPSTREAM_SYNC.md` 第 4 节：接线点冲突的处理原则。
- `docs/upgrades/<上一次版本>.md`：证据文档的格式模板，照着最近一份的结构写。

全程不在服务器上执行任何操作，也不读取 `.env`：发布链路只推送源码，生产更新由管理员在后台点击完成。
不要 SSH、scp 或把服务器凭据写进任何文件。

## 固定事实

| 项 | 值 |
|---|---|
| 分支 / 远端 | `feat/model-guard`；`origin` = fork，`upstream` = `https://github.com/ranxi2001/sub2api.git` |
| 保留的 workflow | 只有 `ci.yml`、`docker-image.yml`、`security-scan.yml`、`upstream-sync.yml`；不保留 `.github/workflow-archive/` |
| 版本文件 | `backend/cmd/server/VERSION`（合并后应等于目标版本） |
| 合并提交 | `merge: upgrade to Sub2API <X.Y.Z>` |
| 证据提交 | `docs: record <X.Y.Z> upgrade evidence [skip ci]` |
| 镜像 | `ghcr.io/ericzhouyihe/sub2api-codex-guard:<X.Y.Z>` 和 `:latest`，由 `docker-image.yml` 在 `VERSION` 对应的 tag 不存在时自动创建 tag/Release 并推送 |

## 0. 先对齐基线

本地检出经常落后于 origin——升级可能在另一台设备上做过（2.27.0、2.27.5、2.28.4 连续三次都是）。
直接按本地 `VERSION` 算基线会跨错版本，所以基线一律按提交哈希算，而且第一步永远是快进。

```bash
git switch feat/model-guard
git fetch origin --prune
git fetch upstream --tags --prune        # 旧 tag 报 “would clobber existing tag” 属预期：fork 的 tag 与上游同名不同对象
git status --short --untracked-files=no  # 必须为空
git rev-list --left-right --count HEAD...origin/feat/model-guard   # 左=本地独有  右=落后
```

右侧大于 0 且左侧为 0：`git merge --ff-only origin/feat/model-guard`。左侧不为 0 说明本地有未推送的
独有提交，停下来告诉用户，不要自行合并或丢弃。

`git status` 不为空、但改动的正是上次升级写完没提交的证据文档（`docs/upgrades/<上一版>.md` 和两处索引）时，
先按第 8 步把它补提交（`docs: record <上一版> upgrade evidence [skip ci]`）并推送，再继续；不要 stash 后带进合并。

确定目标版本和基线：

```bash
NEW_TAG=$(git ls-remote --tags --refs upstream 'v*' | awk '{print $2}' | sed 's#refs/tags/##' | sort -V | tail -1)
git merge-base --is-ancestor "$NEW_TAG^{commit}" upstream/production && echo "on production"   # 必须成立
git ls-remote upstream "refs/tags/$NEW_TAG^{}"                       # NEW_COMMIT（annotated tag 要解引用）

git log --first-parent --format='%h %s' -8 origin/feat/model-guard | grep 'merge: upgrade'   # 上一个 merge 提交
git rev-parse "<上一个 merge 提交>^2"                                  # OLD_UPSTREAM_COMMIT
```

PowerShell 里不要用 `Sort-Object { [version](...) }` 给 tag 排序（`v2.8.8-rc.1` 这类预发布 tag 会让 `[version]` 转换报错）：
直接看 `git fetch upstream --tags` 新增的 tag，或先 `Select-String 'refs/tags/v\d+\.\d+\.\d+$'` 过滤掉预发布再排。

本地 tag 可能与上游同名不同对象，所以 `NEW_COMMIT` 以 `ls-remote upstream` 为准。

## 1. 摸清增量

```bash
OLD=<OLD_UPSTREAM_COMMIT>; NEW=<NEW_COMMIT>
git rev-list --count $OLD..$NEW; git diff --shortstat $OLD $NEW
git diff --name-status $OLD $NEW -- backend/migrations
git diff --stat $OLD $NEW -- frontend/pnpm-lock.yaml frontend/package.json backend/go.mod backend/go.sum
for t in <区间内的每个 tag>; do git cat-file -p $t | sed -n '5,80p'; done     # 发布说明，含「升级提示」
```

annotated tag（2.29.5 就是）用 `git cat-file -p <tag>` 直接取 tag message 作为发布说明。轻量 tag
（2.29.1 就是）没有内嵌的发布说明，`git cat-file -p` 只会打出提交信息，改用 Releases API：

```bash
curl -fsS -m 30 https://api.github.com/repos/ranxi2001/sub2api/releases/tags/<tag> \
  | node -e "const s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log(j.published_at);console.log(j.body)})"
```

本机 WebFetch 连 `github.com` 会超时，但 `api.github.com` 可达。未认证 REST 限额 60 次/小时，用尽后返回
403；此时优先改用 annotated tag 的 tag message，`verify-release.mjs --wait` 已按限额让行重试。

依赖清单没有变化时，沿用现有 `node_modules` 和 Go 模块缓存，不要重装。`backend/go.mod` 的 `go` 指令变了
就是上游升了工具链（2.29.1：1.27.4 → 1.27.5），第 4 步要核对全链路的版本号。

## 2. 审查迁移（决定能不能直接推送）

新增的每条 SQL 都要完整读一遍，再对照发布说明的「升级提示」。发布说明会漏报（2.32.0/2.32.1 两版合计只提了 9 条中的
3 条），迁移清单一律以 `git diff --name-status $OLD $NEW -- backend/migrations` 为准。关键字扫描只能当线索：

- `DROP TABLE` / `TRUNCATE` / `DELETE FROM` / `DROP COLUMN`，以及用 `UPDATE` 改写既有业务表
  （例如 `extra = extra - '键'`）→ **清除数据**，关键字扫描不一定能发现 `UPDATE` 这一类。
- `DROP CONSTRAINT`、`DROP TRIGGER` 后由同一文件重建 → 只是在放宽约束或装触发器，不算删数据。
  确认新约束是旧约束的超集：沿着同名约束把历次迁移的取值列出来对比。
- 只有 `CREATE TABLE IF NOT EXISTS`、`ADD COLUMN`、`CREATE INDEX` → 增量。
- 补号的低序号迁移（`239_`、`243_`）照常应用：运行器以完整文件名为键，区间内既有迁移文件没有被改动
  就不会触发校验和不匹配。
- 既有表上新增触发器（只盯着新列）、`SET LOCAL lock_timeout` → 也是增量。运行器把每个迁移文件放在一个
  事务里执行（`migrations_runner.go`），拿不到锁会整条回滚并让启动失败，重启后重试，不会留下半截结构。
- 清除数据的范围取决于某个默认关闭的功能是否启用（2.32.6：455 `DELETE FROM subsite_groups` 删分站↔专属分组的
  绑定，`subsites_enabled` 默认 `false`）→ 仍算清除数据，按下面的规则停在推送前；汇报时写明「功能未启用时 0 行」
  和导出 SQL，不要替用户默认功能没开。
- `UPDATE` 只回填本次新增的列、`WHERE` 也只依赖本次新增列（458 的 `supplier_rate_override`）→ 升级时 0 行，属增量。
  向 `settings` 补种默认键（`ON CONFLICT DO NOTHING`）也属增量，但像 `supplier_invite_token` 这种首启自动生成、
  让某功能默认可用的键要在证据文档里单列。

结论是「全部增量」才能走完第 6 步直接推送：推送会让 CI 发布 `:latest`，而生产的 Watchtower
在未启用桥接时会自动拉取更新，等于直接上生产。只要有一条清除数据的迁移，就停在推送之前，
把涉及的表和导出建议告诉用户，由用户决定。发布说明里的回滚注意事项（例如「有待付款订单时
不要回退」）也要记下来，写进证据文档。
停在推送前时门禁照跑、合并先本地提交但不推送（比留着进行中的 merge 稳妥），用户确认后从第 6 步的 `git push` 继续。

区间内**一条迁移都没有**时（2.32.2 首次出现，`git diff --name-status` 为空），迁移一节直接记「无迁移、结构不变」，
但仍要读 diff 找不走迁移的行为变化：用 Go 代码新增的设置键及其默认值（是否默认开启）、审计中间件的脱敏、
请求校验的放宽/收紧、发码/计费路径的重构。只有「默认关闭 + 不开启就无变化」的才归入可选配置，其余进
「不需要开启就会生效」那张表。

## 3. 合并

先在内存里预演，看清冲突形态再动工作区：

```bash
git merge-tree --write-tree --name-only HEAD "$NEW_TAG^{commit}"   # 退出码 1 表示有冲突，只列名字，不改工作区
STAMP=$(date +%Y%m%d-%H%M%S)
git branch "backup/model-guard-$(tr -d '[:space:]' < backend/cmd/server/VERSION)-$STAMP" HEAD
git merge --no-ff --no-commit "$NEW_TAG"
git diff --name-only --diff-filter=U
```

按类型处理，不要整文件选 `ours`/`theirs`：

| 冲突 | 处理 |
|---|---|
| `.github/workflows/*` 或 `.github/workflow-archive/*` 的 modify/delete | 保持删除：`git rm <文件>` |
| 合并带进来的上游新增 workflow / 归档文件 | 按惯例删除：`git rm -f <文件>`（合并已暂存为新增，必须带 `-f`） |
| 接线文件内容冲突（`admin.go`、`router.go`、`AppSidebar.vue`、`account_repo.go` 等） | 先留上游新逻辑，再把 Model Guard 那一项放回去；双方各加一项时两项都留 |
| `backend/internal/server/routes/testdata/admin-route-policy.tsv` | 保留双方，13 行 `codex-eval` 分类必须在；上游新增的行照收 |
| `.gitignore` | 保留双方：fork 的本地忽略规则 + `docs/` 例外，加上游新增的行 |
| `deploy/docker-compose.local.yml`、`deploy/.env.example` | 双方都留，不选边：上游加的是部署参数（2.30.5：`stop_grace_period`、`SERVER_GRACEFUL_SHUTDOWN_TIMEOUT`/`SERVER_SHUTDOWN_DRAIN_DELAY` 透传），fork 加的是 Watchtower 镜像更新接线（镜像源、`pull_policy`、label、`SUB2API_DEPLOYMENT`、`WATCHTOWER_HTTP_API_*`、整个 `watchtower` 服务）。两边都紧挨 `restart:`/`SERVER_MODE=` 插入才会冲突；上游行在前、fork 行紧随，合完跑 `docker compose -f deploy/docker-compose.local.yml config --quiet`（占位密码）并核对无重复键（2.30.5 首次出现） |
| `README.md` | 取 fork 侧。有冲突时 `git checkout --ours -- README.md`；上游改动被自动合并带入（不冲突）时 `--ours` 无效，要用 `git checkout HEAD -- README.md` 恢复索引和工作区，合完 `git diff --cached HEAD -- README.md` 应为空（2.31.0 首次出现）。fork 首页已整体重写、与上游 README 解耦，历次合并都不改动它 |
| `README_CN.md`、`README_EN.md` | 取 fork 侧（2.29.1 首次出现）。`README_CN.md` 是指向 `README.md` 的跳转页，锚点要对应 fork 首页的章节名：fork 是「快速部署」，上游改成了「快速开始」 |
| `CONTRIBUTING.md`、`DEV_GUIDE.md` | 保 fork 措辞（指向 fork 的 `ci.yml`、`security-scan.yml`），接受上游改动的版本号。上游升 Go 版本时冲突（2.29.1 首次出现） |
| `update_service.go`、`frontend/src/components/common/VersionBadge.vue`、`frontend/src/api/admin/system.ts`（更新状态组） | 以上游的新结构为底，再把 fork 的 Docker 镜像更新流程挂回去，不要选边；合完跑 `VersionBadge.docker.spec.ts`。规则见 `docs/UPGRADING.md` 5.2 第 12 条 |
| `backend/cmd/server/main.go` | fork 的增量只有 `codexeval` import 和 `codexeval.StopInspection()`（紧跟 `BeginDrain()`）。上游重写启动/关停流程时会整块冲突：`git checkout --theirs -- backend/cmd/server/main.go` 取上游整文件，再把这 2 行加回 `app.ServerLifecycle.BeginDrain()` 之后；合完 `git diff --cached 'MERGE_HEAD^{commit}' -- backend/cmd/server/main.go` 必须恰好 +2/-0（2.31.0 首次出现，上游引入 blue-green supervisor，`app.Lifecycle` 改名 `app.ServerLifecycle`） |

上游自己也会批量删除或新增 workflow，所以冲突数量每次差别很大（2.27.5 有 19 个，2.28.4 只有 4 个，2.30.1 只有 6 个，
2.30.5 只有 2 个且都不在 `.github/` 下，2.32.1 一个都没有：预演 exit 0、实合并 45 新增 / 169 修改 / 0 冲突）。
零冲突时不需要走下面的冲突表，但备份分支、第 4 步「双方改动都没丢」核对和第 5 步门禁照做。
上游本次没改的 workflow / 归档文件会在合并里自动保持删除，既不出现在冲突里，也不需要 `git rm`；
只有 modify/delete 冲突和上游新增的才要处理（2.30.1：6 个冲突、0 个新增；2.30.5：上游没动 `.github/`，2 个冲突都在部署文件）。
以最终结果为准：`ls .github/workflows` 必须恰好是上面 4 个文件，且没有 `.github/workflow-archive/`。
`.github/scripts/*`、`.github/ci/*` 是普通脚本，按先例保留。

在 Git Bash 里核对带前导斜杠的标记要用 `git grep -F`（或加 `MSYS_NO_PATHCONV=1`）：MSYS 会把
`/codex-eval` 这样的参数改写成 Windows 路径，`grep` 得到 0 是误报。

PowerShell 里读上游文件用显式哈希 `git show <sha>:path`：`git show "v2.32.3^{commit}":path` 会报 `path does not exist`
（引号后的 `:path` 被一起解析坏）。`git grep` 的 `--cached` 要放在 pattern 之前，放在后面会报
`unable to resolve revision: --cached`（2.32.3 首次发现）。

## 4. 合并后检查

```bash
tr -d '[:space:]' < backend/cmd/server/VERSION            # = 目标版本
grep -n 'max-old-space-size' Dockerfile                   # 保留 4096
git diff --cached --name-status --diff-filter=D HEAD | grep -i -E 'codexeval|model-guard|codex_inspection|codex_eval'   # 应为空
git grep -c 'codex-eval' -- backend/internal/server/routes/testdata/admin-route-policy.tsv   # 13
git grep -c 'accountEvaluation' -- frontend/src/i18n/locales/en/common.ts frontend/src/i18n/locales/zh/common.ts
git diff --cached --check                                 # 无冲突标记、无空白错误（上游 *.sse 夹具尾部的空行是事件终止符，裸跑会误报）
git grep -n -E '^go |go1\.[0-9]+\.[0-9]+|golang:1\.[0-9]+' -- backend/go.mod .github/workflows Dockerfile deploy/Dockerfile backend/Dockerfile   # 工具链版本号全链路一致
```

`git diff --cached --check` 对上游带进来的协议夹具可能误报（2.30.1：`backend/internal/service/testdata/anthropic_compaction/stream.sse`
以空行结尾，是 SSE 事件终止符，去掉会破坏上游测试）。`sync-model-guard.ps1` 自 2.30.1 起在合并进行中只对与 `MERGE_HEAD`
有差异的索引项做 `--check`（与上游 blob 相同的文件不可能含 fork 引入的空白错误或冲突标记）；手工核对时同样只看
`git diff --cached --check HEAD -- <fork 有增量的文件>`。不要改上游夹具，也不要改 `.gitattributes`（上游文件，会产生 fork 增量）。

12 个接线标记由下一步的 `sync-model-guard.ps1 -VerifyOnly` 逐个检查，不必手工重复。

`ci.yml` 和 `docker-image.yml`（根目录 `Dockerfile`，`GOTOOLCHAIN=local`）都按 `go.mod` 选工具链。上游升 Go 小版本时，
三个 Dockerfile 的 `golang:` 镜像和 fork 保留的 `security-scan.yml` 里的 `go version | grep` 断言会随自动合并
进入（fork 没改过这些行），`backend-ci.yml`、`release.yml` 的冲突随之消失；漏掉任何一处，`security-scan` 会在
版本断言失败，镜像构建会报 `go.mod requires go >= X (running Y; GOTOOLCHAIN=local)`。同一提交里把 fork 文档中
写明 Go 版本的地方一起改掉（`git grep -n -F '1.27.<旧>' -- '*.md'`；历史证据 `docs/upgrades/`、导入记录
`docs/upstream-*`、`specs/` 不动）：README 两个徽章、
`docs/MULTI_DEVICE.md`、`docs/lottery.md`、`docs/model-guard.md`，并在提交说明里单列。

提交之前，趁 `MERGE_HEAD` 还在，核对合并没有丢掉任何一方的改动。合并结果相对上游应当只差 fork 的增量：

```bash
# 被 fork 丢弃的上游文件应当只有 .github/ 下的 workflow（输出应为空）
git diff --cached --name-status MERGE_HEAD | awk -F'\t' '$1=="D"{print $2}' | grep -v '^\.github/'

# 自动合并的文件：fork 相对上游的增量在合并前后应当一致（手工处理正确时冲突文件也不该出现，只有刻意取 fork 侧的 README.md 会列出）
for f in $(git diff --cached --name-status MERGE_HEAD | awk -F'\t' '$1=="M"{print $2}'); do
  b=$(git diff --numstat "$OLD" HEAD -- "$f" | awk '{print "+"$1"/-"$2}'); a=$(git diff --cached --numstat MERGE_HEAD -- "$f" | awk '{print "+"$1"/-"$2}')
  [ "$b" != "$a" ] && echo "DELTA CHANGED  $f  before=$b after=$a"
done
```

第一条有输出，或第二条列出了没有手工处理过的文件（或手工处理的文件增量明显变了），说明合并结果不对，回头检查再提交。

`git merge <annotated tag>` 把 tag 对象写进 `MERGE_HEAD`（`git rev-parse MERGE_HEAD` 返回 tag 哈希，不是提交），
`git diff --cached MERGE_HEAD` 会自动 peel、不受影响，merge 提交的 `^2` 也是提交；脚本里要提交哈希用
`MERGE_HEAD^{commit}`（2.30.5 复核者指出）。

## 5. 门禁

五组都要过。任何一组失败就停下修复，不要带病推送。

```bash
# (a) 接线完整性 + diff 检查 + focused Go 测试 + server 编译（约 5–10 分钟，首次编译更久）
$env:PATH = "D:\tools\go\bin;$env:PATH"   # 代理 shell 的 PATH 里没有 go（注册表 PATH 和 profile 也没有）
export GOPROXY=https://goproxy.cn,direct
pwsh -NoLogo -File tools/upstream/sync-model-guard.ps1 -VerifyOnly

# (b) 可运行的 embed 二进制，留作证据
cd backend && go build -p 1 -tags embed -trimpath -o ../.local-run/model-guard-<X.Y.Z>.exe ./cmd/server && cd ..
.local-run/model-guard-<X.Y.Z>.exe -version            # 报告 Sub2API <X.Y.Z>

# (c) 前端：类型检查 + 全量测试（含 check:i18n 依赖的 localeKeyCompleteness）
cd frontend
node node_modules/vue-tsc/bin/vue-tsc.js --noEmit
node node_modules/vitest/vitest.mjs run
cd ..

# (d) fork 自带的 Model Guard 静态测试
node --test tests/model-guard-ui.test.cjs tests/model-guard-dom.test.cjs

# (e) 更新状态组的 Go 测试（focused 门禁的 -run 模式不含它们）
cd backend && go test -p 1 -tags unit ./internal/service -run 'TestUpdateService' -count=1 \
  && go test -p 1 -tags unit ./internal/handler/admin -run 'TestSystemHandler' -count=1 && cd ..
```

- (a) 和 (c) 互不依赖，可以一个放后台、一个前台同时跑。
- 上游升了 Go 小版本时，本机 `GOTOOLCHAIN=auto` 会按 `go.mod` 下载新工具链（约 80 MB，走 `goproxy.cn`
  十几秒）；旧工具链的编译缓存全部作废，(a) 会明显变慢。
- (e) 的 `TestUpdateServiceRequiresRestartBeforeNextMutation` 在 Windows 上按测试自身的条件跳过（就地替换
  可执行文件需要 Unix 的 rename 语义），CI 的 Linux 上会执行。fork 的 Docker 镜像更新流程和上游的安装状态机
  都在这 27 个用例里，更新状态组有冲突时必跑。
- 可选预检：Dockerfile 的 `pnpm run build` 最后一步是 `vite build`，本地门禁不覆盖。想提前确认就在
  `frontend/` 跑 `NODE_OPTIONS=--max-old-space-size=4096 node node_modules/vite/bin/vite.js build --config vite.config.ts --outDir ../.local-run/dist-check-<X.Y.Z>`
  （约半分钟；一定要带 `--outDir`，否则会清空 `backend/internal/web/dist` 里已有的构建；带 `--config` 是因为
  本机可能有一份被忽略的陈旧 `vite.config.js`，vite 解析 `.js` 优先于 `.ts`，2.32.6 因此误报
  `virtual:settings-fields` 无法解析）。
- `pnpm-lock.yaml` 有变化时才重装依赖，并且用创建 `node_modules` 的同一版本增量安装。版本以
  `frontend/node_modules/.modules.yaml` 的 `packageManager` 为准（两台设备不同：一台 `pnpm@10.33.4`，一台 9.15.4）：
  `corepack pnpm@<该版本> install --frozen-lockfile --prefer-offline --reporter=append-only`。版本不对会提示
  「modules directory will be removed and reinstalled from scratch」，无 TTY 时退出码 0 却什么都没装，装完要核对包版本。
  卡在最后几个包（`xlsx` 要从 `cdn.sheetjs.com` 重新下载，直连个位数 KB/s）就给这一条命令设
  `HTTPS_PROXY`/`HTTP_PROXY` 为本机系统代理；停掉卡住的 pnpm 时按命令行筛选要排除当前 shell（命令文本本身含关键字）。
- Windows 上 `go test ./internal/server/...` 有两个环境相关的失败（符号链接权限、目录 fsync），
  与合并无关；focused 门禁不含这两个用例，CI 在 Linux 上不受影响。

## 6. 提交并推送

前提：第 2 步结论为「全部增量」，且第 5 步五组全绿。有待用户决定的迁移时见第 2 步末尾：本地已提交、未推送，
用户确认后从这里继续（此时 `rev-list --left-right` 左侧为 1）。

```bash
git status --short | grep -v '^[AMDR] '          # 应为空：没有未解决的冲突
git commit -m "merge: upgrade to Sub2API <X.Y.Z>" -m "Upstream tag vX.Y.Z (<上游提交前 9 位>), <提交数> commits, <文件数> files; crosses <跨过的版本>.
Keeps Model Guard wiring and the fork workflow set (4 workflows).
<一句话迁移结论>"
git push origin feat/model-guard
```

门禁脚本等 fork 工具的小修正并入 merge 提交，不要单独提交：`verify-release.mjs` 按 `head_sha` 找 run，
并要求 origin 上的 tag 与传入的 merge 提交一致，推送的 tip 必须就是 merge 提交（2.30.1）。

推送后 `ci.yml` 跑 Model Guard 单测，`docker-image.yml` 创建 `v<X.Y.Z>` tag/Release 并推送
`:<X.Y.Z>` 和 `:latest`。上游 tag 只留在本地，不要把本地的 `vX.Y.Z` 推到 fork——fork 上同名的
tag 由 CI 建在 merge 提交上。

`docs/MULTI_DEVICE.md` 5.2 写的是推到 `sync/upstream-<tag>` 分支再开 PR，那是 Actions 自动同步的
备选路径；日常升级按 `docs/UPGRADING.md` 1.1 和历次证据的做法直接推送 `feat/model-guard`。

## 7. 核对发布

```bash
node .agents/skills/upstream-upgrade/tools/verify-release.mjs <X.Y.Z> <merge-sha> --wait --json
```

脚本只发匿名只读请求：该提交的 Actions 运行、origin 上的 tag、Release、GHCR 上两个 tag 的 digest。
`RESULT PASS` 表示 CI 与镜像构建成功、Release 已发布、`:latest` 与 `:<X.Y.Z>` 是同一个 digest；
某个 run 明确失败才是 `FAIL`，其余都是 `PENDING`。镜像构建通常要十来分钟。

不要自己写循环反复查询：推送后约半分钟 GitHub 才创建 workflow run，立刻查会得到空列表；
未认证的 GitHub REST 限额是 60 次/小时，脚本的等待模式已经按每分钟一次、限额不足时自动让行来设计。
本机 shell 设了 `HTTPS_PROXY` 时，git/curl 走代理，但 Node 的 `fetch` 不读代理环境变量，脚本会一直报 `fetch failed`；
Node 24 下要加 `NODE_USE_ENV_PROXY=1` 再跑（2.32.1）。代理出口 IP 是共享的，匿名限额可能已被别人用尽，脚本识别 403 后自动让行。
代理出口限额长期为 0 时不要干等：本机直连 `api.github.com` 可达且匿名限额独立，去掉 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`
和 `NODE_USE_ENV_PROXY` 后重跑脚本即可（2.32.3：走代理 44 分钟 exit 1，直连 6 秒 `RESULT PASS`）。

脚本放在 `tools/` 而不是惯例的 `scripts/`：仓库 `.gitignore` 有一条裸 `scripts` 规则，会忽略任意层级的
`scripts/` 目录，放在那里的文件 `git add` 会直接报错。给本 skill 增加脚本时沿用 `tools/`。

限额让行的睡眠可能跨过脚本 45 分钟的总窗口，但醒来后仍会做一次检查（2.32.2：睡眠 30 分钟醒来时窗口已过，
这一次检查直接 `RESULT PASS`，全程约 56 分钟）。若脚本以 exit 1 结束且最后一条是限额/transient，等限额重置后
重跑即可；等待期间可用 `git ls-remote origin refs/tags/<tag>` 和 GHCR 匿名 manifest 查询（都不占 REST 限额）
先行确认 tag 与 digest。

## 8. 证据文档

照上一份 `docs/upgrades/` 的结构写 `docs/upgrades/<X.Y.Z>.md`，内容全部来自本次的真实输出：

- 头部：上游 tag 对象与提交、上一个上游提交、merge 提交、备份分支、镜像 digest、上一镜像。
- 跨过的每个上游版本各一行（提交数、文件数），再加迁移逐条结论、上游亮点、新增可选配置。
  上游「不需要开启就会生效」的行为变化单独列一张表，这是管理员升级前最需要知道的。
- 冲突清单与处理方式；门禁结果表（VerifyOnly、各测试包、embed 构建版本、vue-tsc、vitest 文件/用例数、
  workflow 集合、迁移结论、推送、CI run、镜像构建 run、Release、两个 digest）。
- 「Built-in update check」「Production update」两行保持 PENDING——那需要管理员会话。
- 更新路径与回滚路径（上一版本的镜像 tag、迁移是否可撤销、发布说明里的回滚注意事项）。

然后更新三处索引：

- `docs/UPGRADING.md`：第 11 节的「本次/历史证据」链接；文末追加新的一节「<N>. <X.Y.Z> 执行值」
  （变量块 + 一段说明）。本次新踩的坑写进第 12 节的表或 5.2 的规则里。
- `docs/UPSTREAM_SYNC.md` 第 6 节：「本次升级证据」指向新文件（2.27.5 那次漏改过，记得核对）。
- 本 skill：流程有变化或出现新的处理规则时同步修改，不要让它和文档走样。

```bash
git add docs/upgrades/<X.Y.Z>.md docs/UPGRADING.md docs/UPSTREAM_SYNC.md
git commit -m "docs: record <X.Y.Z> upgrade evidence [skip ci]"
git push origin feat/model-guard
```

`[skip ci]` 必须带：没有它，这次推送会再触发一轮 CI 和镜像构建。

## 9. 向用户汇报

说清楚这几件事：从哪个版本升到哪个版本、跨过了哪些上游版本；冲突在哪、怎么解的；迁移是否增量、
是否需要升级前导出；上游的行为变化里会影响现有用户的（例如某功能默认值改变、某入口不再接受新请求）；
门禁结果；以及还差的一步——生产要等管理员在后台点击「立即更新镜像」，回退用上一个版本的镜像 tag。
