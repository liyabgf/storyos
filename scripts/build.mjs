import { build } from 'esbuild'
import { rmSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dist = path.join(root, 'dist')
rmSync(dist, { recursive: true, force: true })
mkdirSync(dist, { recursive: true })
await build({
  entryPoints: [path.join(root, 'src/standalone/server.ts')],
  outfile: path.join(dist, 'storyos-server.mjs'),
  bundle: true, format: 'esm', platform: 'node', target: 'node24', sourcemap: false,
  packages: 'bundle', legalComments: 'none', logLevel: 'info',
})
await build({
  entryPoints: [path.join(root, 'src/client/entry.tsx')],
  outfile: path.join(dist, 'app.js'),
  bundle: true, format: 'iife', platform: 'browser', target: 'es2022', jsx: 'transform',
  jsxFactory: 'React.createElement', jsxFragment: 'React.Fragment', legalComments: 'none', logLevel: 'info',
  define: { 'process.env.NODE_ENV': '"production"' },
  minify: true, charset: 'utf8', loader: { '.css': 'text', '.svg': 'dataurl' },
})
