#!/usr/bin/env node
// 推送 merge 之后核对发布结果：origin 上的 tag、GitHub Release、该提交的 Actions 运行，
// 以及 GHCR 上 :<version> 与 :latest 的 digest 是否一致。
//
// 用法：
//   node .agents/skills/upstream-upgrade/tools/verify-release.mjs <X.Y.Z> [merge-sha] [--wait] [--json]
//
//   merge-sha  升级 merge 提交的哈希；省略时用本地 origin/feat/model-guard 指向的提交。
//   --wait     未出结果时持续轮询，直到 PASS、某个 run 明确失败，或超过 45 分钟。
//   --json     末尾追加一段 JSON，便于把结果贴进证据文档。
//
// 退出码：0 = PASS；1 = FAIL（有 run 失败，或一直等到超时）；2 = 用法错误；3 = 未加 --wait 且尚未出结果。
//
// 只做匿名只读请求，不读取也不需要任何凭据。GitHub REST 未认证限额 60 次/小时，所以等待期间每轮只查
// 一次 Actions 运行（约 1 分钟一轮），并按 x-ratelimit-remaining 自动等到限额重置；GHCR 的匿名 pull
// token 和 manifest 查询不占这个限额。若设置了 GITHUB_TOKEN 环境变量会用它提高限额，但不会打印该值。

import { execFileSync } from 'node:child_process'
import process from 'node:process'

const args = process.argv.slice(2)
const flags = new Set(args.filter((a) => a.startsWith('--')))
const positional = args.filter((a) => !a.startsWith('--'))
const [version, shaArg] = positional
const emitJson = flags.has('--json')
const wait = flags.has('--wait')

const INTERVAL_MS = 60_000
const WAIT_LIMIT_MS = 45 * 60_000
// 推送后 GitHub 要过几秒才创建 workflow run；这么久还没有就当作出错了。
const NO_RUNS_LIMIT_MS = 10 * 60_000
// Actions 结束后 tag、Release 和镜像早已在最后一步之前写好，留这几分钟只为覆盖接口的短暂不一致。
const PUBLISH_SETTLE_MS = 5 * 60_000

if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
  console.error('usage: verify-release.mjs <X.Y.Z> [merge-sha] [--wait] [--json]')
  process.exit(2)
}

const startedAt = Date.now()
const deadline = startedAt + WAIT_LIMIT_MS
const elapsed = () => `${Math.round((Date.now() - startedAt) / 1000)}s`
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const API = 'https://api.github.com'
const rate = { remaining: null, reset: null }

function noteRate(res) {
  const remaining = res.headers.get('x-ratelimit-remaining')
  const reset = res.headers.get('x-ratelimit-reset')
  if (remaining !== null) rate.remaining = Number(remaining)
  if (reset !== null) rate.reset = Number(reset) * 1000
}

// 限额快用完时等到重置再发请求，避免把 403 当成「发布失败」。
async function rateGuard() {
  if (rate.remaining !== null && rate.remaining <= 2 && rate.reset) {
    const sleepMs = Math.min(Math.max(rate.reset - Date.now() + 5_000, 0), 30 * 60_000)
    if (sleepMs > 0) {
      console.log(`--- GitHub REST 限额剩余 ${rate.remaining}，等待 ${Math.ceil(sleepMs / 1000)}s 后重置 ---`)
      await sleep(sleepMs)
    }
  }
}

// 稍后重试就能恢复的错误：网络超时、限额用完。它说明「还不知道」，不说明「失败」。
class TransientError extends Error {}

function describe(err) {
  return err instanceof TransientError ? `transient: ${err.message}` : err.message
}

async function getJson(url) {
  await rateGuard()
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'upstream-upgrade-verify' }
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`
  let res
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) })
  } catch (err) {
    throw new TransientError(`network error for ${url}: ${err.message}`)
  }
  noteRate(res)
  const body = await res.json().catch(() => ({}))
  if (res.status === 403 && rate.remaining === 0) {
    throw new TransientError(`rate limit exhausted for ${url}: ${body.message ?? ''}`)
  }
  if (!res.ok) {
    const err = new Error(`${res.status} for ${url}${body.message ? `: ${body.message}` : ''}`)
    err.status = res.status
    throw err
  }
  return body
}

async function ghcrDigest(image, tag) {
  let res
  try {
    const tokenRes = await fetch(`https://ghcr.io/token?service=ghcr.io&scope=repository:${image}:pull`, {
      signal: AbortSignal.timeout(30_000),
    })
    if (!tokenRes.ok) throw new TransientError(`ghcr token ${tokenRes.status}`)
    const { token } = await tokenRes.json()
    res = await fetch(`https://ghcr.io/v2/${image}/manifests/${tag}`, {
      method: 'HEAD',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: [
          'application/vnd.oci.image.index.v1+json',
          'application/vnd.docker.distribution.manifest.list.v2+json',
          'application/vnd.oci.image.manifest.v1+json',
          'application/vnd.docker.distribution.manifest.v2+json',
        ].join(', '),
      },
      signal: AbortSignal.timeout(30_000),
    })
  } catch (err) {
    if (err instanceof TransientError) throw err
    throw new TransientError(`ghcr ${tag}: ${err.message}`)
  }
  if (res.status === 404) throw new Error('not published yet (404)')
  if (!res.ok) throw new TransientError(`ghcr manifest ${tag} ${res.status}`)
  return res.headers.get('docker-content-digest')
}

function resolveRepo() {
  try {
    const url = execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim()
    const m = url.match(/github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/i)
    if (m) return { owner: m[1], repo: m[2] }
  } catch {
    // 没有 git 或没有 origin 时回落到本 fork。
  }
  return { owner: 'Ericzhouyihe', repo: 'sub2api-codex-guard' }
}

function localBranchTip() {
  try {
    return execFileSync('git', ['rev-parse', 'origin/feat/model-guard'], { encoding: 'utf8' }).trim()
  } catch {
    return null
  }
}

// Actions 的 head_sha 查询只认完整哈希：传缩写（手册里的 MERGE_COMMIT 就是 9 位）会静默匹配不到任何 run。
// 本地有这个提交就补全；没有（比如在另一台没拉取的设备上）则原样使用。
function resolveFullSha(sha) {
  try {
    const full = execFileSync('git', ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], { encoding: 'utf8' }).trim()
    if (/^[0-9a-f]{40}$/.test(full)) return full
  } catch {
    // 不是本地对象，按原样查询。
  }
  return sha
}

async function fetchRuns(owner, repo, sha) {
  const data = await getJson(`${API}/repos/${owner}/${repo}/actions/runs?head_sha=${sha}&per_page=50`)
  return (data.workflow_runs ?? []).map((r) => ({
    name: r.name,
    run_number: r.run_number,
    event: r.event,
    status: r.status,
    conclusion: r.conclusion,
    created_at: r.created_at,
    html_url: r.html_url,
  }))
}

// GHCR 查询不占 REST 限额，可以在等待期间随手查。
async function withImages(out, image) {
  out.images = {}
  for (const t of [version, 'latest']) {
    try {
      out.images[t] = { published: true, digest: await ghcrDigest(image, t) }
    } catch (err) {
      out.images[t] = { published: false, digest: null, error: describe(err) }
    }
  }
  return out
}

// origin 上的 tag 建在升级 merge 提交上，和本地留存的同名上游 tag 不是同一个对象。
async function fullCheck(out, image) {
  const { owner, repo, sha } = out
  const tag = `v${version}`
  out.checked_at = new Date().toISOString()
  try {
    const ref = await getJson(`${API}/repos/${owner}/${repo}/git/ref/tags/${tag}`)
    const obj = ref.object?.type === 'tag' ? await getJson(ref.object.url) : null
    const tagSha = obj?.object?.sha ?? ref.object?.sha ?? null
    out.originTag = { published: Boolean(tagSha), sha: tagSha, matches: tagSha === sha }
  } catch (err) {
    out.originTag = { published: false, sha: null, matches: false, error: describe(err) }
    if (err instanceof TransientError) out.transient = true
  }
  try {
    const rel = await getJson(`${API}/repos/${owner}/${repo}/releases/tags/${tag}`)
    out.release = {
      published: !rel.draft,
      name: rel.name,
      published_at: rel.published_at,
      target_commitish: rel.target_commitish,
      html_url: rel.html_url,
    }
  } catch (err) {
    out.release = { published: false, error: describe(err) }
    if (err instanceof TransientError) out.transient = true
  }
  return withImages(out, image)
}

function print(out) {
  console.log(`runs     @ ${out.sha}`)
  out.runs.forEach((x) =>
    console.log(`  - ${x.name} #${x.run_number}: ${x.status}${x.conclusion ? ` / ${x.conclusion}` : ''}  ${x.html_url}`),
  )
  if (!out.runs.length) console.log('  - (no workflow runs)')
  if (out.originTag) {
    const t = out.originTag
    const verdict = t.published ? (t.matches ? 'PASS' : 'FAIL') : '....'
    console.log(`tag      ${verdict}  ${t.sha ?? t.error ?? ''}`)
  }
  if (out.release) {
    const r = out.release
    console.log(`release  ${r.published ? 'PASS' : '....'}  ${r.published_at ?? ''}  ${r.html_url ?? r.error ?? ''}`)
  }
  for (const t of [version, 'latest']) {
    const img = out.images?.[t]
    if (img) console.log(`image    :${t}  ${img.published ? img.digest : `.... ${img.error}`}`)
  }
}

function report(out, result, code) {
  print(out)
  console.log(`RESULT   ${result}`)
  if (emitJson) console.log(JSON.stringify(out, null, 2))
  process.exit(code)
}

// 'pass' | 'fail' | 'pending'：只有某个 run 明确以非 success 结束才算失败，其余未完成的状态都是 pending。
function judge(out) {
  const failed = out.runs.filter((x) => x.status === 'completed' && x.conclusion !== 'success')
  if (failed.length) return 'fail'
  if (out.runs.length === 0 || out.runs.some((x) => x.status !== 'completed')) return 'pending'
  if (!out.originTag || !out.release || !out.images) return 'pending'
  if (out.transient) return 'pending'
  if (!out.originTag.published || !out.originTag.matches || !out.release.published) return 'pending'
  const v = out.images[version]
  const latest = out.images.latest
  if (!v?.published || !latest?.published) return 'pending'
  return v.digest === latest.digest ? 'pass' : 'fail'
}

const { owner, repo } = resolveRepo()
const image = `${owner.toLowerCase()}/${repo}`
// 省略提交参数时取分支最新提交：推送 merge 之后立刻核对，这样最省事。但证据和 skill 的提交带 [skip ci]，
// 分支最新提交很快就不再是 merge 提交，所以没有查到 run 时要提醒调用方显式传入 merge 提交。
const shaFromBranchTip = !shaArg
const sha = resolveFullSha(shaArg || localBranchTip())
if (!sha || !/^[0-9a-f]{7,40}$/i.test(sha)) {
  console.error('cannot resolve the merge commit; pass it as the second argument')
  process.exit(2)
}

let runs = null
let runsDoneAt = null
let lastFingerprint = null
let lastPrintAt = 0

function noRunsMessage() {
  if (!shaFromBranchTip) return 'FAIL (no workflow runs were created for this commit)'
  return (
    `FAIL (no workflow runs for ${sha.slice(0, 9)}, the current tip of origin/feat/model-guard; ` +
    'if later commits were pushed with [skip ci], pass the merge commit as the second argument)'
  )
}

for (;;) {
  if (!runsDoneAt) {
    try {
      runs = await fetchRuns(owner, repo, sha)
    } catch (err) {
      if (wait && err instanceof TransientError && Date.now() < deadline) {
        console.log(`--- [${elapsed()}] ${describe(err)}；${INTERVAL_MS / 1000}s 后重试 ---`)
        await sleep(INTERVAL_MS)
        continue
      }
      console.error(`cannot read workflow runs: ${describe(err)}`)
      process.exit(1)
    }
  }

  const base = { version, owner, repo, image, sha, runs }
  // 先只看 Actions：有 run 明确失败就是失败；还有 run 没结束就只谈得上「未完成」。
  // tag、Release 和镜像要等 Actions 结束后才值得查。
  if (judge(base) === 'fail') report(base, 'FAIL', 1)

  if (runs.length === 0 || runs.some((x) => x.status !== 'completed')) {
    const limit = runs.length === 0 ? startedAt + NO_RUNS_LIMIT_MS : deadline
    if (!wait || Date.now() >= limit) {
      report(
        await withImages(base, image),
        runs.length === 0 ? noRunsMessage() : 'PENDING',
        runs.length === 0 ? 1 : 3,
      )
    }
    // 状态有变化时打印一次，之后每 5 分钟打一次心跳，证明脚本还在跑。
    const fingerprint = JSON.stringify(runs.map((x) => [x.name, x.run_number, x.status, x.conclusion]))
    if (fingerprint !== lastFingerprint || Date.now() - lastPrintAt >= 5 * 60_000) {
      console.log(`--- [${elapsed()}] ${runs.length ? 'Actions 仍在运行' : '等待 GitHub 创建 workflow run'} ---`)
      runs.forEach((x) => console.log(`  - ${x.name} #${x.run_number}: ${x.status}`))
      lastFingerprint = fingerprint
      lastPrintAt = Date.now()
    }
    await sleep(INTERVAL_MS)
    continue
  }

  // Actions 全部成功。镜像和 Release 只由 Docker Image 工作流发布。
  if (!runsDoneAt) {
    if (!runs.some((x) => /docker image/i.test(x.name))) {
      report(base, 'FAIL (no Docker Image run for this commit, so nothing published the image or the Release)', 1)
    }
    runsDoneAt = Date.now()
  }

  let out
  try {
    out = await fullCheck({ ...base }, image)
  } catch (err) {
    if (wait && err instanceof TransientError && Date.now() < deadline) {
      console.log(`--- [${elapsed()}] ${describe(err)}；${INTERVAL_MS / 1000}s 后重试 ---`)
      await sleep(INTERVAL_MS)
      continue
    }
    console.error(describe(err))
    process.exit(1)
  }

  const verdict = judge(out)
  if (verdict === 'pass') report(out, 'PASS', 0)
  if (!wait) report(out, verdict === 'fail' ? 'FAIL' : 'PENDING', verdict === 'fail' ? 1 : 3)
  if (verdict === 'fail' || Date.now() - runsDoneAt >= PUBLISH_SETTLE_MS) {
    report(out, verdict === 'fail' ? 'FAIL' : 'TIMEOUT', 1)
  }
  console.log(`--- [${elapsed()}] Actions 已结束，发布产物尚未全部就绪；${INTERVAL_MS / 1000}s 后重查 ---`)
  await sleep(INTERVAL_MS)
}
