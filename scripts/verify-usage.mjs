#!/usr/bin/env node
/**
 * verify-usage.mjs — 标准版插件「真实使用」级可用性校验。
 *
 * 在隔离 DSH_HOME 中覆盖 HANDOFF 阶段 1 的可用性验收：
 *   1. 安装后 profiles/web/package.json：依赖存在 + dsh.profile.bundles 含插件
 *   2. 插件自身 package.json（node_modules）：dsh.client.immediately=true +
 *      dsh.client.inject 非空 + dsh.bundle.patch=./cordis.patch.yml
 *   3. cordis.patch.yml 注册 id=endfield-ui
 *   4. dsh --profile web 启动（标准 bundle，无 --patch）
 *   5. GET / → 200 且为 html
 *   6. GET /endfield-ui/theme.css → 200，内容含终末地标记（#fff44f / .ef-overlay / --ef-yellow）
 *   7. 插件 client 入口由 harness 经包名路由暴露 GET /@rison/dsh-endfield-ui/client.js → 200
 *   8. 已安装 client.js（node_modules）含 overrideTokens 与插件 id（运行时注入可加载）
 *   9. client.js / theme.css 引用的全部素材（10 图 + 4 字体）→ 200
 *
 * 用法：
 *   node scripts/verify-usage.mjs [plugin-tgz-or-dir]
 *   默认 plugin-tgz-or-dir = endfield-ui-plugin/rison-dsh-endfield-ui-1.3.0.tgz
 */

import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TARGET_INPUT = process.argv[2] || join(ROOT, 'endfield-ui-plugin', 'rison-dsh-endfield-ui-1.3.0.tgz')
const TARGET = isAbsolute(TARGET_INPUT) ? TARGET_INPUT : resolve(process.cwd(), TARGET_INPUT)
const DSH_BIN = process.env.DSH_BIN || 'dsh'
const PLUGIN_NAME = '@rison/dsh-endfield-ui'
const SIDEBAR_NAME = 'dsh-better-sidebar'
const SIDEBAR_VERSION = '0.33.0'
const NODE_LINKER = process.env.DSH_TEST_NODE_LINKER || 'isolated'
const WITH_SIDEBAR = process.env.DSH_TEST_WITH_SIDEBAR !== '0'
const PORT_TIMEOUT_MS = 30000

const results = []
const ok = (name, cond, detail = '') => {
  results.push({ name, pass: !!cond, detail })
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
}

function runDsh(args, env) {
  // A clean DSH 0.2 profile performs supply-chain checks and may need more
  // than one minute before pnpm materializes native dependencies.
  const r = spawnSync(DSH_BIN, args, { env, encoding: 'utf8', timeout: 180000, killSignal: 'SIGTERM' })
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' }
}

function startServer(env) {
  return new Promise((resolve) => {
    const child = spawn(DSH_BIN, ['--profile', 'web', '--no-open', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let buf = ''
    let settled = false
    const finish = (url, stderr, authenticatedUrl = null) => {
      if (!settled) { settled = true; resolve({ url, authenticatedUrl, child, stderr }) }
    }
    const onData = (chunk) => {
      buf += chunk.toString()
      const m = buf.match(/dsh web:\s+(http:\/\/127\.0\.0\.1:(\d+)\/[^\s]*)/)
      if (m) finish(`http://127.0.0.1:${m[2]}`, '', m[1])
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    setTimeout(() => finish(null, 'timeout waiting for port'), PORT_TIMEOUT_MS)
    child.on('error', (e) => finish(null, String(e)))
  })
}

async function get(url, cookie = '') {
  try {
    const res = await fetch(url, { method: 'GET', headers: cookie ? { cookie } : undefined })
    const text = await res.text()
    return { status: res.status, ct: res.headers.get('content-type') || '', body: text, ok: res.ok }
  } catch (e) {
    return { status: -1, ct: '', body: '', ok: false, error: String(e) }
  }
}

async function exchangeWebToken(authenticatedUrl, cleanUrl) {
  if (!authenticatedUrl) return { page: await get(cleanUrl), cookie: '' }
  const handoff = await fetch(authenticatedUrl, { redirect: 'manual' })
  if (handoff.status === 200) {
    return {
      page: { status: 200, ct: handoff.headers.get('content-type') || '', body: await handoff.text(), ok: true },
      cookie: '',
    }
  }
  const cookie = (handoff.headers.get('set-cookie') || '').split(';', 1)[0]
  const destination = new URL(handoff.headers.get('location') || '/', authenticatedUrl).href
  return { page: await get(destination, cookie), cookie }
}

async function main() {
  const DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-verify-'))
  const env = { ...process.env, DSH_HOME }
  console.log(`[verify] 隔离 DSH_HOME = ${DSH_HOME}`)
  console.log(`[verify] 安装目标      = ${TARGET}`)
  console.log(`[verify] dsh 可执行     = ${DSH_BIN}`)
  console.log(`[verify] pnpm nodeLinker = ${NODE_LINKER}`)
  console.log(`[verify] install sidebar  = ${WITH_SIDEBAR}`)

  const PLUGIN_ROOT = join(DSH_HOME, 'profiles', 'web', 'node_modules', PLUGIN_NAME)
  const PROFILE_ROOT = join(DSH_HOME, 'profiles', 'web')

  // Pre-create only the pnpm policy. DSH still owns the profile manifest and
  // patch files, while this lets the same test exercise both supported linker
  // layouts without touching the user's real profile.
  mkdirSync(PROFILE_ROOT, { recursive: true })
  writeFileSync(join(PROFILE_ROOT, 'pnpm-workspace.yaml'), `packages:\n  - .\n\nnodeLinker: ${NODE_LINKER}\nautoInstallPeers: false\n`)

  // 1. 安装
  const addTargets = WITH_SIDEBAR
    ? [`${SIDEBAR_NAME}@${SIDEBAR_VERSION}`, TARGET]
    : [TARGET]
  let add = runDsh(['plugin', '--profile', 'web', 'add', ...addTargets], env)
  // DSH 0.2 initializes a missing profile on the first plugin invocation and
  // exits successfully without forwarding the requested add to pnpm. Replay
  // once only when the freshly-created manifest still has no dependencies.
  const initializedProfilePath = join(PROFILE_ROOT, 'package.json')
  if (add.status === 0 && existsSync(initializedProfilePath)) {
    const initializedProfile = JSON.parse(readFileSync(initializedProfilePath, 'utf8'))
    const initializedDeps = {
      ...(initializedProfile.dependencies || {}),
      ...(initializedProfile.optionalDependencies || {}),
    }
    if (!initializedDeps[PLUGIN_NAME]) {
      console.log('[verify] DSH 0.2 initialized the profile; replaying plugin add')
      add = runDsh(['plugin', '--profile', 'web', 'add', ...addTargets], env)
    }
  }
  ok('plugin add 退出码为 0', add.status === 0, add.stderr.trim().split('\n').slice(-3).join(' '))

  // 2. profile 清单：依赖 + bundles
  const profilePkgPath = join(DSH_HOME, 'profiles', 'web', 'package.json')
  const pkg = JSON.parse(readFileSync(profilePkgPath, 'utf8'))
  const deps = { ...(pkg.dependencies || {}), ...(pkg.optionalDependencies || {}) }
  ok('插件依赖进入 profiles/web/package.json', !!deps[PLUGIN_NAME], `deps=${JSON.stringify(deps)}`)
  ok(WITH_SIDEBAR ? 'better-sidebar 是 profile 直接依赖' : '降级测试未安装 better-sidebar',
    WITH_SIDEBAR ? !!deps[SIDEBAR_NAME] : !deps[SIDEBAR_NAME],
    `deps=${JSON.stringify(deps)}`)
  const bundles = pkg.dsh?.profile?.bundles || pkg.profile?.bundles || []
  ok('dsh.profile.bundles 自动包含插件', Array.isArray(bundles) && bundles.includes(PLUGIN_NAME), `bundles=${JSON.stringify(bundles)}`)
  ok(WITH_SIDEBAR ? 'better-sidebar 与 Endfield 都是唯一根级 bundle（顺序无关）' : 'Endfield 可作为唯一扩展 bundle 降级启动',
    (WITH_SIDEBAR ? bundles.filter((name) => name === SIDEBAR_NAME).length === 1 : !bundles.includes(SIDEBAR_NAME))
      && bundles.filter((name) => name === PLUGIN_NAME).length === 1,
    `bundles=${JSON.stringify(bundles)}`)

  // 3. 插件自身清单（node_modules 下）：client / bundle 声明
  const pluginPkgPath = join(PLUGIN_ROOT, 'package.json')
  if (!existsSync(pluginPkgPath)) throw new Error(`plugin install did not materialize ${pluginPkgPath}`)
  const pluginPkg = JSON.parse(readFileSync(pluginPkgPath, 'utf8'))
  ok('插件 package.json：dsh.client.immediately = true', pluginPkg.dsh?.client?.immediately === true, JSON.stringify(pluginPkg.dsh?.client))
  ok('插件 package.json：dsh.client.inject 非空', Array.isArray(pluginPkg.dsh?.client?.inject) && pluginPkg.dsh.client.inject.length > 0, JSON.stringify(pluginPkg.dsh?.client?.inject))
  ok('插件 package.json：dsh.bundle.patch = ./cordis.patch.yml', pluginPkg.dsh?.bundle?.patch === './cordis.patch.yml', String(pluginPkg.dsh?.bundle?.patch))
  ok('插件不再携带会被 DSH 当作启动项的传递依赖',
    !pluginPkg.dependencies?.['dsh-better-sidebar'] && !pluginPkg.dependencies?.['dsh-shikitor'],
    JSON.stringify(pluginPkg.dependencies || {}))
  const sidebarPkgPath = join(PROFILE_ROOT, 'node_modules', SIDEBAR_NAME, 'package.json')
  const sidebarVersion = existsSync(sidebarPkgPath)
    ? JSON.parse(readFileSync(sidebarPkgPath, 'utf8')).version
    : null
  ok(WITH_SIDEBAR
    ? `${SIDEBAR_NAME}@${SIDEBAR_VERSION} 已在 profile 根级安装`
    : '缺少 sidebar 时不存在意外的嵌套提升副本',
  WITH_SIDEBAR ? sidebarVersion === SIDEBAR_VERSION : sidebarVersion === null,
  `actual=${sidebarVersion}`)

  // 4. cordis.patch.yml 注册 id=endfield-ui
  const patchPath = join(PLUGIN_ROOT, 'cordis.patch.yml')
  let patchOk = false
  if (existsSync(patchPath)) {
    const txt = readFileSync(patchPath, 'utf8')
    const endfieldAt = txt.indexOf('id: endfield-ui')
    patchOk = endfieldAt >= 0
      && !txt.includes('id: better-sidebar')
      && !txt.includes('id: dsh-shikitor')
      && /name:\s*'@rison\/dsh-endfield-ui'/.test(txt)
  }
  ok('cordis.patch.yml 只注册 Endfield 自身', patchOk, patchOk ? patchPath : 'missing/unexpected nested mount')

  // 5. 启动
  const { url, authenticatedUrl, child, stderr } = await startServer(env)
  ok('dsh --profile web 启动（无 --patch）', !!url, url ? url : stderr.trim().split('\n').slice(-5).join(' '))

  if (url) {
    // 6. 首屏
    const { page: idx, cookie } = await exchangeWebToken(authenticatedUrl, `${url}/`)
    ok('GET / → 200 且为 html', idx.status === 200 && /html/.test(idx.ct), `status=${idx.status} ct=${idx.ct}`)
    ok('首屏 HTML 含 endfield 字样（bundle 已激活）', /endfield/i.test(idx.body), `len=${idx.body.length}`)

    // 7. theme.css 内容
    const css = await get(`${url}/endfield-ui/theme.css`, cookie)
    ok('GET /endfield-ui/theme.css → 200', css.status === 200, `status=${css.status}`)
    ok('theme.css 含终末地标记（#fff44f / .ef-overlay / --ef-yellow）',
      css.ok && css.body.includes('#fff44f') && css.body.includes('.ef-overlay') && css.body.includes('--ef-yellow'),
      `len=${css.body.length}`)
    ok('theme.css 含右栏 Ardot 工业网格 + 等高线纹理 + 圆形进度环样式',
      css.ok && css.body.includes('ardot/endfield-industrial-grid.webp') && css.body.includes('contour-texture.png') && css.body.includes('.ef-context-ring'),
      `len=${css.body.length}`)
    ok('Ardot 纹理覆盖 DSH 0.2 原生右栏，开屏期间与工作台一起隐藏',
      css.ok
        && /\[data-dsh-better-sidebar\]::before\s*\{[^}]*mix-blend-mode:\s*screen/s.test(css.body)
        && /\[data-dsh-better-sidebar\]::before\s*\{[^}]*opacity:\s*\.1/s.test(css.body)
        && css.body.includes('[data-rightbar-col]')
        && css.body.includes('[data-sidebar-right-panel]')
        && css.body.includes('[data-sidebar-right-guide="true"]')
        && css.body.includes('body[data-endfield-booting] [data-dsh-better-sidebar],')
        && /body\[data-endfield-booting\] \[data-dsh-panel-host\]\s*\{[^}]*visibility:\s*hidden\s*!important/s.test(css.body)
        && css.body.includes('body[data-endfield-booting] [data-dsh-better-sidebar]::before')
        && !/\[data-dsh-better-sidebar\]::before\s*\{[^}]*linear-gradient/s.test(css.body),
      '原生 DockKit 右栏使用暗色工业网格；兼容 portal 仅低透明度提亮')
    ok('Endfield 适配层不覆盖 better-sidebar 原生 fixed 定位',
      css.ok
        && css.body.includes('width: var(--dsh-sidebar-width, 0px)')
        && !/\[data-dsh-better-sidebar\]\s*>\s*\*\s*\{[^}]*position\s*:/s.test(css.body),
      '右栏几何结构完全交还 better-sidebar 0.33.0')
    ok('右栏滚动链隔离，整页不再跟随下滚',
      css.ok
        && /html,\s*\nbody\s*\{[^}]*overflow:\s*hidden\s*!important[^}]*overscroll-behavior:\s*none/s.test(css.body)
        && /#root\s*\{[^}]*overflow:\s*hidden\s*!important/s.test(css.body)
        && /\[data-sidebar-right-panel\] \[data-dockkit-surface="true"\],[\s\S]*?background-color:\s*rgba\(9, 11, 13, \.94\)/s.test(css.body)
        && /\[data-sidebar-right-panel\]\s*\{[^}]*background-color:\s*transparent\s*!important/s.test(css.body)
        && /\[data-dsh-better-sidebar\] > \[data-dsh-panel-host\]\s*\{[^}]*position:\s*fixed\s*!important[^}]*overflow:\s*hidden[^}]*overscroll-behavior:\s*none/s.test(css.body)
        && /\[data-dsh-better-sidebar\] \[data-dsh-panel\] \*\s*\{[^}]*overscroll-behavior:\s*contain/s.test(css.body),
      'DSH 0.2 原生右栏暗色化；兼容 portal 固定于视口并隔离滚动链')
    ok('右栏首页使用终末地工业徽记与六类语义图标',
      css.ok
        && css.body.includes('/endfield-ui/assets/workbench-icons/home-emblem.png')
        && css.body.includes('[data-sidebar-right-guide-entry="endfield:objective"]')
        && css.body.includes('[data-sidebar-right-guide-entry="editor"]')
        && css.body.includes('[data-sidebar-right-guide-entry="git"]')
        && css.body.includes('[data-sidebar-right-guide-entry="terminal"]')
        && css.body.includes('[data-sidebar-right-guide-entry="subagent"]')
        && css.body.includes('[data-sidebar-right-guide-entry="sidechat"]')
        && css.body.includes('FIELD ACCESS  /  WORKBENCH'),
      '只依赖公开 guide-entry kind，不依赖哈希类名')
    ok('折叠右栏不保留网格轨道或半透明绘制层',
      css.ok
        && css.body.includes('[data-sidebar-right-panel][aria-hidden="true"]')
        && /\[data-sidebar-right-panel\]\[aria-hidden="true"\]\s*\{[^}]*visibility:\s*hidden\s*!important[^}]*clip-path:\s*inset\(0 0 0 100%\)/s.test(css.body)
        && /\[data-rightbar-col\]:has\(\[data-sidebar-right-panel\]\[aria-hidden="true"\]\)\s*\{[^}]*background:\s*transparent\s*!important/s.test(css.body)
        && css.body.includes('grid-template-columns: auto minmax(0, 1fr) 0 !important')
        && /body:has\(\[data-sidebar-right-panel\]\) \[data-dsh-better-sidebar\]::before\s*\{[^}]*display:\s*none\s*!important/s.test(css.body),
      'aria-hidden 是折叠绘制真值；保留几何探针但彻底去除黑色占位')
    ok('Electron 标题拖拽区避让右侧工作台与折叠按钮',
      css.ok
        && /\.ef-titlebar\s*\{[^}]*right:\s*max\(var\(--dsh-sidebar-width, 0px\), 78px\)/s.test(css.body)
        && /\.ef-titlebar\s*\{[^}]*-webkit-app-region:\s*drag/s.test(css.body),
      '展开时避让整个右栏，折叠时保留 78px 交互安全区')
    ok('0.7.x 对话背景旋转圆环已恢复并按右栏宽度裁切',
      css.ok
        && /\.ef-atmosphere-ring\s*\{[^}]*animation:\s*ef-ring-drift 32s linear infinite/s.test(css.body)
        && css.body.includes('clip-path: inset(0 var(--dsh-sidebar-width, 0px) 0 56px)')
        && !/\.ef-atmosphere-ring\s*\{[^}]*display:\s*none/s.test(css.body),
      '旋转层只覆盖 conversation，且保留 reduced-motion 降级')
    ok('theme.css 含命令按钮（aria-label=命令）柠檬黄覆盖',
      css.ok && css.body.includes('aria-label="命令"') && css.body.includes('var(--ef-yellow)'),
      `len=${css.body.length}`)
    ok('回到底部按钮使用黄黑高对比配色',
      css.ok
        && /button\[aria-label="回到底部"\],[\s\S]*?background:\s*var\(--ef-yellow\)\s*!important/s.test(css.body)
        && /button\[aria-label="Back to bottom"\]:hover\s*\{[^}]*background:\s*#090b0d\s*!important/s.test(css.body),
      '中英文 aria-label 均覆盖，hover 反转为黑底黄字')
    ok('左侧栏不创建隔离层，原生设置对话框可越过折叠栏完整显示',
      css.ok
        && !/\[data-slot="sidebar"\]\s*>\s*div\s*\{[^}]*isolation:\s*isolate/s.test(css.body)
        && /\[data-slot="sidebar"\]\s*>\s*div::after\s*\{[^}]*z-index:\s*0/s.test(css.body),
      '避免 fixed Settings dialog 被困在 56px sidebarCol 中')
    ok('Shikitor 输入由单一原生投影坐标系绘制文字与黑色合成光标',
      css.ok
        && /textarea\.shikitor-input--attached\s*\{[^}]*color:\s*transparent\s*!important[^}]*caret-color:\s*transparent\s*!important/s.test(css.body)
        && /\.shikitor--attached\s*\{[^}]*--shikitor-caret-color:\s*var\(--ef-composer-ink\)\s*!important/s.test(css.body)
        && /\.shikitor--attached\s+\.shikitor-cursors > \.shikitor-cursor:first-child::after\s*\{[^}]*background-color:\s*var\(--ef-composer-ink\)\s*!important/s.test(css.body)
        && !/\.shikitor-cursors > \.shikitor-cursor:first-child::after\s*\{[^}]*display:\s*none\s*!important/s.test(css.body),
      '原生 caret 完全透明，唯一可见本地 caret 由 Shikitor 自身维护')
    ok('Shikitor 选择区域复用原生单层实现，不再叠加 Endfield 几何层',
      css.ok
        && /textarea\.shikitor-input--attached::selection\s*\{[^}]*color:\s*transparent\s*!important[^}]*background:\s*var\(--ef-selection-fill\)\s*!important/s.test(css.body)
        && /\.dsh-shikitor-selection\s*\{[^}]*background:\s*var\(--ef-selection-fill\)\s*!important/s.test(css.body)
        && !css.body.includes('.ef-shikitor-selection-layer')
        && !css.body.includes('.ef-shikitor-selection')
        && /\[data-composer-card\]::after\s*\{[^}]*background:\s*rgba\(17,\s*20,\s*23,\s*\.38\)\s*!important/s.test(css.body)
        && existsSync(join(PLUGIN_ROOT, 'client.js'))
        && readFileSync(join(PLUGIN_ROOT, 'client.js'), 'utf8').includes('function connectComposerReflowSync()')
        && readFileSync(join(PLUGIN_ROOT, 'client.js'), 'utf8').includes("output.dispatchEvent(new view.Event('scroll'))")
        && !readFileSync(join(PLUGIN_ROOT, 'client.js'), 'utf8').includes('collectProjectedBoundaries')
        && !readFileSync(join(PLUGIN_ROOT, 'client.js'), 'utf8').includes("style.setProperty('--shikitor-cursor-t'"),
      '普通文字与富文本 atom 使用 Shikitor 自带选择态；兼容层只触发重排后的原生重测')
    ok('新建会话的 Shikitor 可见输入投影固定使用黑色字形',
      css.ok
        && /\[data-composer-card\] \.shikitor--attached\s*\{[^}]*--shikitor-fg-color:\s*var\(--ef-composer-ink\)\s*!important/s.test(css.body)
        && /data-dsh-shikitor-source-kind="text"\]:not\(\.dsh-shikitor-token-icon\)[\s\S]*?-webkit-text-fill-color:\s*var\(--ef-composer-ink\)\s*!important/s.test(css.body)
        && /\.dsh-shikitor-token-icon\s*\{[^}]*color:\s*transparent\s*!important/s.test(css.body)
        && /\.shikitor-placeholder\s*\{[^}]*color:\s*var\(--ef-composer-ink-tertiary\)\s*!important/s.test(css.body),
      '白色 hero composer 中输入为黑色，占位提示保留中灰')
    ok('技能、命令与富文本引用使用白底专用语义色',
      css.ok
        && /\.dsh-shikitor-token-icon > svg\s*\{[^}]*color:\s*var\(--ef-composer-ink-secondary\)\s*!important/s.test(css.body)
        && /\.dsh-shikitor-file-reference, \.dsh-shikitor-session-reference\)[\s\S]*?background:\s*var\(--ef-composer-surface-muted\)\s*!important/s.test(css.body)
        && !/\.shikitor-output-line \*\s*\{[^}]*color:\s*#111417\s*!important/s.test(css.body),
      '不再以 output-line * 覆盖图标和标签内部语义')
    ok('DSH 浅色、深色与跟随系统模式使用独立可读色板',
      css.ok
        && /body\[data-ds-dark-theme\]\s*\{[^}]*--ef-composer-surface:/s.test(css.body)
        && css.body.includes(':nth-child(2):has([data-composer-card])')
        && /:where\([\s\S]*?\)\s*\{[^}]*--dsw-alias-label-primary:\s*var\(--ef-chat-ink\)/s.test(css.body)
        && /\) \[data-composer-card\]\s*\{[^}]*--dsw-alias-label-primary:\s*var\(--ef-composer-ink\)[^}]*background:\s*var\(--ef-composer-surface\)\s*!important/s.test(css.body)
        && /\[data-dsh-better-sidebar\],\s*\n\[data-sidebar-right-panel\]\s*\{[^}]*--dsw-alias-label-primary:\s*#eef0ed/s.test(css.body)
        && /\.dsh-shikitor-editor,[\s\S]*?--dsw-alias-label-primary:\s*#eef0ed/s.test(css.body),
      '官方 data-ds-dark-theme 标记驱动色板，深色对话与浅色输入表面分区隔离')
    ok('设置页根卡片、派生弹窗与菜单共享暗色高对比语义色',
      css.ok
        && /\[data-endfield-settings-surface\]\s*\{[^}]*--dsw-alias-label-primary:\s*#f3f4ef[^}]*--dsw-alias-label-secondary:\s*#b9bfbd[^}]*--dsw-alias-label-error:\s*#ff8585/s.test(css.body)
        && /\[data-endfield-settings-surface\]\s*\{[^}]*--dsw-alias-settings-card-fill:\s*#181c20[^}]*--dsw-alias-settings-card-stroke:\s*rgba\(255,244,79,\.22\)/s.test(css.body)
        && /\[data-endfield-settings-surface="derived"\]\s*\{[^}]*background:\s*#15191d\s*!important/s.test(css.body)
        && /\[data-endfield-settings-surface="popup"\]\s*\{[^}]*background:\s*#20252a\s*!important/s.test(css.body)
        && /\[data-endfield-settings-surface\] :is\(input, textarea, select\)\s*\{[^}]*-webkit-text-fill-color:\s*var\(--dsw-alias-label-primary\)\s*!important/s.test(css.body)
        && !/settings\.header[^}]+\) button\s*\{\s*color:\s*inherit/s.test(css.body),
      '设置专用卡片 token 固定为暗底浅字；portal surface 由运行时标记继承同一色板')
    ok('Shikitor 接管后隐藏原生 textarea 文字，斜杠命令只绘制一层',
      css.ok
        && /textarea\.shikitor-input--attached\s*\{[^}]*color:\s*transparent\s*!important[^}]*-webkit-text-fill-color:\s*transparent\s*!important[^}]*background:\s*transparent\s*!important/s.test(css.body)
        && /body:has\(textarea\[placeholder="描述你想要构建的内容"\]\) textarea\[placeholder="描述你想要构建的内容"\]:not\(\.shikitor-input--attached\)/.test(css.body)
        && /textarea:not\(\.shikitor-input--attached\)/.test(css.body),
      '避免 /goal、/compact 双字形，并防止 hero textarea 白色渐变遮住 Shikitor 黑字')
    ok('等待审批浅色卡片使用深色标题、原因、命令与按钮文字',
      css.ok
        && /\[data-approval-key\] > div\s*\{[^}]*--dsw-alias-label-primary:\s*#111417/s.test(css.body)
        && /\[data-approval-key\] \[data-approval-scroll\],[\s\S]*?color:\s*#111417\s*!important/s.test(css.body)
        && /\[data-approval-key\] button\s*\{[^}]*color:\s*#111417\s*!important/s.test(css.body),
      '审批卡片以 data-approval-key 稳定锚点隔离，不修改对话区全局 token')
    ok('用户问答卡片跨 Desktop 构建保持浅底深字',
      css.ok
        && /\[data-question-key\] > section\s*\{[^}]*--dsw-alias-label-primary:\s*#111417[^}]*--dsw-alias-label-tertiary:\s*#535c61[^}]*background:\s*#f5f6f2\s*!important/s.test(css.body)
        && /\[data-question-key\] > section\s*\{[^}]*--dsw-specific-sidebar-nav-item-active-accent:\s*rgba\(255,244,79,\.7\)[^}]*--dsw-alias-button-info-fill:\s*#111417/s.test(css.body)
        && css.body.includes('[data-question-key] [data-question-scroll] [role="radio"] > span:first-child')
        && css.body.includes('[data-question-key] textarea::placeholder')
        && !/\.Mbwy4a_[A-Za-z]+\s*\{/.test(css.body),
      '使用 data-question-key 等稳定锚点；不依赖官方 Desktop 与 Web 不同的 CSS Module 前缀')

    // 8. 新版 Harness 会在首屏 manifest 中为 client 入口生成带 rev 的路由。
    const clientPath = idx.body.match(/"id":"@rison\/dsh-endfield-ui","url":"([^"]+)"/)?.[1]
    const clientRoute = clientPath ? await get(new URL(clientPath, url).href, cookie) : { status: -1, ct: '', body: '', ok: false }
    ok('首屏 manifest 中的 Endfield client 路由 → 200', !!clientPath && clientRoute.status === 200, `path=${clientPath || 'missing'} status=${clientRoute.status} ct=${clientRoute.ct}`)

    // 9. 已安装 client.js 内容（运行时注入逻辑可加载）
    const clientFile = join(PLUGIN_ROOT, 'client.js')
    let clientOk = false
    if (existsSync(clientFile)) {
      const c = readFileSync(clientFile, 'utf8')
      // 真实数据源：订阅官方 contextPressure 投影（faceOf），而非 DOM 扒取(JObwrW) 或 sin 模拟。
      clientOk = c.includes('@rison/dsh-endfield-ui') && c.includes('overrideTokens') && c.includes("'/endfield-ui/theme.css?v=1.3.0'")
        && c.includes('ContextRing') && c.includes('ef-context-ring')
        && c.includes('connectRing') && c.includes("faceOf('contextPressure')")
        && c.includes("registerTab({") && c.includes("id: 'endfield:objective'")
        && c.includes("faceOf('goal')") && c.includes('ctx.remote.goals.edit')
        && c.includes('function connectComposerReflowSync()')
        && c.includes("output.dispatchEvent(new view.Event('scroll'))")
        && c.includes("'data-endfield-settings-surface'")
        && c.includes("'endfield-ui: settings surface contrast'")
        && !c.includes('collectProjectedBoundaries') && !c.includes('publishProjectedCaret')
        && !c.includes('JObwrW_root') && !/Math\.sin/.test(c)
    }
    ok('已安装 client.js 含注入逻辑 + 订阅官方 contextPressure 真实数据源（无 DOM 扒取/模拟）', clientOk, clientFile)
    let bootGateOk = false
    if (existsSync(clientFile)) {
      const c = readFileSync(clientFile, 'utf8')
      bootGateOk = css.ok
        && css.body.includes('html:has(> body[data-endfield-booting])')
        && css.body.includes('--dsh-sidebar-width: 0px !important')
        && css.body.includes('--dsh-sidebar-height: 0px !important')
        && css.body.includes('body[data-endfield-booting] #root')
        && css.body.includes(':has(> [data-rightbar-col])')
        && css.body.includes('body[data-endfield-booting] [data-rightbar-col],')
        && css.body.includes('body[data-endfield-booting] [data-sidebar-right-panel]')
        && c.includes("setAttribute('data-endfield-booting', '')")
        && c.includes("dispatchEvent(new Event('resize'))")
        && c.includes('reducedMotion ? 80 : 3650')
        && !c.includes("style.setProperty('display', 'none', 'important')")
    }
    ok('开屏期间隐藏工作台，结束后释放原生展开状态', bootGateOk,
      'DSH 0.2 grid track 归零；不隐藏几何探针、不写 better-sidebar Store')
    ok('开屏黄色擦除后直接露出主界面，无黑色接力方框',
      css.ok
        && css.body.includes('animation: ef-boot-dismiss 3.22s')
        && css.body.includes('clip-path: inset(0 0 0 100%)')
        && !css.body.includes('ef-black-wipe')
        && !/\.ef-boot::after\s*\{/s.test(css.body),
      '删除原 #080a0b 全屏 black wipe，改由开屏容器跟随黄色前沿裁切')

    // 10. 全部运行时与保留素材可达
    const assets = [
      '/endfield-ui/assets/ring.png',
      '/endfield-ui/assets/operator-xaihi.png',
      '/endfield-ui/assets/triangles.svg',
      '/endfield-ui/assets/endfield-logo.png',
      '/endfield-ui/assets/deepseek-harness-brand.png',
      '/endfield-ui/assets/prof-caster.jpg',
      '/endfield-ui/assets/prof-support.jpg',
      '/endfield-ui/assets/ele-electric.jpg',
      '/endfield-ui/assets/ele-ice.jpg',
      '/endfield-ui/assets/operator-icon.png',
      '/endfield-ui/assets/chat-grid-bg.jpg',
      '/endfield-ui/assets/ardot/endfield-industrial-grid.webp',
      '/endfield-ui/assets/contour-texture.png',
      '/endfield-ui/assets/endfield-sidebar-texture.png',
      '/endfield-ui/assets/endfield-stripes-texture.svg',
      '/endfield-ui/assets/workbench-icons/objective.png',
      '/endfield-ui/assets/workbench-icons/files.png',
      '/endfield-ui/assets/workbench-icons/git-diff.png',
      '/endfield-ui/assets/workbench-icons/terminal.png',
      '/endfield-ui/assets/workbench-icons/tasks.png',
      '/endfield-ui/assets/workbench-icons/chat.png',
      '/endfield-ui/assets/workbench-icons/home-emblem.png',
      '/endfield-ui/assets/harmony-regular.woff2',
      '/endfield-ui/assets/harmony-bold.woff2',
      '/endfield-ui/assets/novecento.woff2',
      '/endfield-ui/assets/space-grotesk.woff2',
    ]
    let allAssets = true
    const assetDetail = []
    for (const a of assets) {
      const r = await get(`${url}${a}`, cookie)
      const good = r.status === 200 && /image|svg|font/.test(r.ct)
      if (!good) { allAssets = false; assetDetail.push(`${a}=${r.status}/${r.ct}`) }
    }
    ok(`全部 ${assets.length} 个素材（图+字体）→ 200 且为图片/字体`, allAssets, assetDetail.length ? assetDetail.join(' ') : `${assets.length} 个均就绪`)
  }

  if (child && !child.killed) {
    child.kill('SIGTERM')
    await new Promise((r) => setTimeout(r, 800))
    if (!child.killed) child.kill('SIGKILL')
  }

  const removeTargets = WITH_SIDEBAR ? [PLUGIN_NAME, SIDEBAR_NAME] : [PLUGIN_NAME]
  const remove = runDsh(['plugin', '--profile', 'web', 'remove', ...removeTargets], env)
  ok('卸载整合插件退出码为 0', remove.status === 0, remove.stderr.trim().split('\n').slice(-3).join(' '))
  const removedPkg = JSON.parse(readFileSync(profilePkgPath, 'utf8'))
  const removedDeps = removedPkg.dependencies || {}
  const removedBundles = removedPkg.dsh?.profile?.bundles || []
  ok('卸载后不留 Endfield / sidebar 依赖或组合层',
    !removedDeps[PLUGIN_NAME] && !removedDeps[SIDEBAR_NAME]
      && !removedBundles.includes(PLUGIN_NAME) && !removedBundles.includes(SIDEBAR_NAME),
    `deps=${JSON.stringify(removedDeps)} bundles=${JSON.stringify(removedBundles)}`)

  rmSync(DSH_HOME, { recursive: true, force: true })

  const failed = results.filter((r) => !r.pass)
  console.log(`\n[verify] 结果：${results.length - failed.length}/${results.length} 通过`)
  process.exit(failed.length === 0 ? 0 : 1)
}

main().catch((e) => { console.error('[verify] 异常：', e); process.exit(1) })
