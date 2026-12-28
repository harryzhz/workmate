#!/usr/bin/env node
/**
 * Self-contained bundle builder for root `@harryzhz/workmate`
 * (Host Workbench + Brand + External Runtimes + Web/Desktop Client + Unified CLI).
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const rootPackageName = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')).name
const distDir = resolve(repoRoot, 'dist')

const workbenchEntry = resolve(repoRoot, 'packages/workbench/src/index.ts')
const dbCliEntry = resolve(repoRoot, 'packages/workbench/src/storage/db-cli.ts')
const brandHostEntry = resolve(repoRoot, 'packages/brand/src/index.ts')
const brandClientEntry = resolve(repoRoot, 'packages/brand/src/client.tsx')
const channelLarkEntry = resolve(repoRoot, 'packages/channels/lark/src/index.ts')
const uiClientEntry = resolve(repoRoot, 'packages/ui/src/client.tsx')
const runtimesEntry = resolve(repoRoot, 'packages/runtimes/plugin/src/index.ts')
const sharedStdioEntry = resolve(repoRoot, 'packages/runtimes/shared-stdio/src/index.ts')
const codexEntry = resolve(repoRoot, 'packages/runtimes/codex/src/index.ts')
const acpEntry = resolve(repoRoot, 'packages/runtimes/acp/src/index.ts')
const cliSource = resolve(repoRoot, 'packages/cli/bin/workmate.mjs')

const hostOut = resolve(distDir, 'index.js')
const runtimesOut = resolve(distDir, 'runtimes.js')
const clientOut = resolve(distDir, 'client.js')
const cliOut = resolve(distDir, 'workmate.mjs')

const workspaceAliasPlugin = {
  name: 'workmate-workspace-aliases',
  setup(buildApi) {
    const aliases = new Map([
      ['@workmate/brand', brandHostEntry],
      ['@workmate/brand/client', brandClientEntry],
      ['@workmate/channel-lark', channelLarkEntry],
      ['@workmate/errors', resolve(repoRoot, 'packages/errors/src/index.ts')],
      ['@workmate/live/stream-page', resolve(repoRoot, 'packages/live/src/stream-page.ts')],
      ['@workmate/live/page-privacy', resolve(repoRoot, 'packages/live/src/page-privacy.ts')],
      ['@workmate/live/sandbox', resolve(repoRoot, 'packages/live/src/sandbox.ts')],
      ['@workmate/live', resolve(repoRoot, 'packages/live/src/index.ts')],
      ['@workmate/workbench/db-cli', dbCliEntry],
      ['@workmate/runtime-shared-stdio', sharedStdioEntry],
      ['@workmate/runtime-codex', codexEntry],
      ['@workmate/runtime-acp', acpEntry],
    ])
    buildApi.onResolve({ filter: /^@workmate\// }, (args) => {
      const target = aliases.get(args.path)
      return target ? { path: target } : null
    })
  },
}

export async function buildWorkmateRootBundle() {
  if (!existsSync(workbenchEntry) || !existsSync(uiClientEntry) || !existsSync(runtimesEntry)) {
    if (existsSync(hostOut) && existsSync(runtimesOut) && existsSync(clientOut)) {
      return
    }
    throw new Error(`Cannot locate WorkMate source entries under ${repoRoot}`)
  }

  mkdirSync(distDir, { recursive: true })

  await build({
    entryPoints: [resolve(repoRoot, 'packages/ui/src/live/page.tsx')],
    outfile: resolve(distDir, 'live-page.js'),
    bundle: true, format: 'iife', platform: 'browser', target: ['es2022'],
    minify: true, jsx: 'automatic', plugins: [workspaceAliasPlugin],
  })

  // 1. Bundle Host plugin (`@workmate/workbench` + `@workmate/brand` + `@workmate/channel-lark`)
  await build({
    entryPoints: [workbenchEntry],
    outfile: hostOut,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node22'],
    sourcemap: false,
    plugins: [workspaceAliasPlugin],
    external: [
      'node:*',
      '@deepseek-ai/*',
      '@larksuiteoapi/node-sdk',
      'qrcode-terminal',
      'zod',
    ],
  })

  // 2. Bundle External Runtimes plugin (`@workmate/runtimes` + codex/acp/shared-stdio)
  await build({
    entryPoints: [runtimesEntry],
    outfile: runtimesOut,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node22'],
    sourcemap: false,
    plugins: [workspaceAliasPlugin],
    external: ['node:*', '@deepseek-ai/*'],
  })

  // 3. Bundle Client UI + Brand for host `window.__ModuleLoader__` (id must match root package name)
  const clientResult = await build({
    entryPoints: [uiClientEntry],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    target: ['es2022'],
    jsx: 'automatic',
    plugins: [workspaceAliasPlugin],
    external: [
      'react',
      'react/jsx-runtime',
      'react-dom',
      'react-dom/client',
      '@deepseek-ai/cordis',
      '@deepseek-ai/dsh-client-ui-primitives',
      'zod',
    ],
  })

  const bundledCode = clientResult.outputFiles[0]?.text ?? ''
  const wrapped = `window.__ModuleLoader__.load({
  id: ${JSON.stringify(rootPackageName)},
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
${bundledCode}
    return module.exports;
  },
});
`
  writeFileSync(clientOut, wrapped, 'utf8')

  // 4. Bundle unified `workmate` CLI next to `dist/index.js`
  if (existsSync(cliSource)) {
    await build({
      entryPoints: [cliSource],
      outfile: cliOut,
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: ['node22'],
      sourcemap: false,
      plugins: [workspaceAliasPlugin],
      external: ['node:*', '@deepseek-ai/*', '@larksuiteoapi/node-sdk', 'qrcode-terminal'],
    })
    if (process.platform !== 'win32') {
      chmodSync(cliOut, 0o755)
    }
  }

  console.log(`Built WorkMate standalone bundle ${rootPackageName}:`, distDir)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildWorkmateRootBundle()
}
