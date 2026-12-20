import { build } from 'esbuild'
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const defaultOut = join(root, '.runtime/r49-build/dist')
const usage = '用法：node scripts/build-r49.mjs [--out-dir <隔离输出目录>]（也支持 STORYOS_R49_BUILD_OUT / STORYOS_BUILD_OUT）；未指定时写入 .runtime/r49-build/dist，绝不触碰根 dist。'

function fail(message) { console.error('[R49 build] ' + message); process.exit(1) }
function insideOrSame(parent, child) { const rel = relative(parent, child); return rel === '' || (rel !== '..' && !rel.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) && !isAbsolute(rel)) }

let outArg = process.env.STORYOS_R49_BUILD_OUT || process.env.STORYOS_BUILD_OUT || ''
const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--help' || a === '-h') { console.log(usage); process.exit(0) }
  if (a === '--out-dir') { const v = argv[++i]; if (!v) fail('--out-dir 缺少目录参数'); outArg = v }
  else if (a.startsWith('--out-dir=')) { const v = a.slice('--out-dir='.length); if (!v) fail('--out-dir 缺少目录参数'); outArg = v }
  else fail('未知参数：' + a + '；' + usage)
}
const out = resolve(root, outArg || defaultOut)
const protectedPaths = [
  join(root, 'dist'), join(root, 'release'), join(root, 'outputs'), join(root, 'src'), join(root, 'scripts'),
  join(root, 'tests'), join(root, 'docs'), join(root, 'icon.svg'), join(root, 'package.json'), join(root, 'package-lock.json'),
  join(root, '.runtime/r45-node'), join(root, 'node_modules'),
]
if (out === root) fail('拒绝把构建输出指向项目根目录')
for (const p of protectedPaths) if (insideOrSame(p, out)) fail('拒绝把构建输出写进受保护路径：' + out + '（保护：' + p + '）')
if (existsSync(out) && !lstatSync(out).isDirectory()) fail('输出目标不是普通目录：' + out)
const allowedExisting = new Set(['storyos-server.mjs', 'app.js'])
if (existsSync(out)) {
  const extras = readdirSync(out).filter(n => !allowedExisting.has(n))
  if (extras.length) fail('输出目录含未知文件，拒绝覆盖：' + out + '（' + extras.slice(0, 5).join(', ') + '）')
}
mkdirSync(out, { recursive: true })
for (const name of allowedExisting) rmSync(join(out, name), { force: true })
console.log('[R49 build] 隔离输出：' + out)
await build({
  entryPoints: [join(root, 'src/standalone/server.ts')],
  outfile: join(out, 'storyos-server.mjs'),
  bundle: true, format: 'esm', platform: 'node', target: 'node24', sourcemap: false,
  packages: 'bundle', legalComments: 'none', logLevel: 'info',
})
await build({
  entryPoints: [join(root, 'src/client/entry.tsx')],
  outfile: join(out, 'app.js'),
  bundle: true, format: 'iife', platform: 'browser', target: 'es2022', jsx: 'transform',
  jsxFactory: 'React.createElement', jsxFragment: 'React.Fragment', legalComments: 'none', logLevel: 'info',
  define: { 'process.env.NODE_ENV': '"production"' },
  minify: true, charset: 'utf8', loader: { '.css': 'text', '.svg': 'dataurl' },
})
