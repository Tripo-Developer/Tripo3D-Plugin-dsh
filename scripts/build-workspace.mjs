import { build } from 'esbuild'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const rootDir = fileURLToPath(new URL('..', import.meta.url))
const requireFromRoot = createRequire(import.meta.url)

const threeLicense = await readFile(new URL('../node_modules/three/LICENSE', import.meta.url), 'utf8')
const tripoCliPkgPath = requireFromRoot.resolve('tripo-cli/package.json')
const tripoCliRoot = dirname(tripoCliPkgPath)
const tripoCliPkg = JSON.parse(await readFile(tripoCliPkgPath, 'utf8'))
const tripoCliEntry = join(tripoCliRoot, typeof tripoCliPkg.bin === 'string' ? tripoCliPkg.bin : tripoCliPkg.bin.tripo)

async function collectMarkdownFiles(baseDir, currentDir = baseDir, acc = {}) {
  const entries = await readdir(currentDir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(currentDir, entry.name)
    if (entry.isDirectory()) {
      await collectMarkdownFiles(baseDir, full, acc)
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      const rel = relative(baseDir, full).split(sep).join('/')
      acc[rel] = await readFile(full, 'utf8')
    }
  }
  return acc
}

const embeddedCliDocs = await collectMarkdownFiles(join(tripoCliRoot, 'skill'))

const tripoCliEmbedPlugin = {
  name: 'tripo-cli-embed',
  setup(b) {
    b.onLoad({ filter: /[/\\]dist[/\\]cli\.js$/ }, async (args) => {
      const raw = await readFile(args.path, 'utf8')
      return { contents: raw.replace(/^#!.*\r?\n/, ''), loader: 'js' }
    })
    b.onLoad({ filter: /[/\\]dist[/\\]config[/\\]config\.js$/ }, async (args) => {
      const raw = await readFile(args.path, 'utf8')
      const patched = raw.replace(
        /function configPath\(\)\s*\{\s*return join\(tripoHome\(\),\s*'config\.json'\);\s*\}/,
        "function configPath() {\n    return process.env.TRIPO_DSH_HOST_CONFIG || join(tripoHome(), 'config.json');\n}",
      )
      if (patched === raw) throw new Error('Failed to inject TRIPO_DSH_HOST_CONFIG seam into tripo-cli config.js')
      return { contents: patched, loader: 'js' }
    })
    b.onLoad({ filter: /[/\\]dist[/\\]core[/\\]client\.js$/ }, async (args) => {
      const raw = await readFile(args.path, 'utf8')
      const patched = raw.replace(
        /this\.timeoutMs\s*=\s*options\.timeoutMs\s*\?\?\s*60_000;\s*this\.maxRetries\s*=\s*options\.maxRetries\s*\?\?\s*3;/,
        [
          'const __dshTimeoutRaw = process.env.TRIPO_DSH_HTTP_TIMEOUT_MS?.trim();',
          'const __dshRetriesRaw = process.env.TRIPO_DSH_MAX_RETRIES?.trim();',
          'const __dshTimeout = __dshTimeoutRaw ? Number(__dshTimeoutRaw) : NaN;',
          'const __dshRetries = __dshRetriesRaw ? Number(__dshRetriesRaw) : NaN;',
          'this.timeoutMs = options.timeoutMs ?? (Number.isInteger(__dshTimeout) && __dshTimeout >= 500 ? __dshTimeout : 60_000);',
          'this.maxRetries = options.maxRetries ?? (Number.isInteger(__dshRetries) && __dshRetries >= 0 ? __dshRetries : 3);',
        ].join('\n        '),
      )
      if (patched === raw) throw new Error('Failed to inject TRIPO_DSH_HTTP_TIMEOUT_MS seam into tripo-cli client.js')
      return { contents: patched, loader: 'js' }
    })
    b.onLoad({ filter: /[/\\]dist[/\\]util[/\\]spinner\.js$/ }, async (args) => {
      const raw = await readFile(args.path, 'utf8')
      const patched = raw
        .replace('let lastPlainLog = 0;', 'let lastPlainLog = 0;\n    let lastPlainText = initialText;')
        .replace(
          'if (Date.now() - lastPlainLog > 5000) {\n                    process.stderr.write(`${next}\\n`);\n                    lastPlainLog = Date.now();\n                }',
          'if (next !== lastPlainText && Date.now() - lastPlainLog > 800) {\n                    process.stderr.write(`${next}\\n`);\n                    lastPlainLog = Date.now();\n                    lastPlainText = next;\n                }',
        )
      if (patched === raw) throw new Error('Failed to inject fast non-TTY progress seam into tripo-cli spinner.js')
      return { contents: patched, loader: 'js' }
    })
    b.onLoad({ filter: /[/\\]dist[/\\]version\.js$/ }, () => ({
      contents: `export function cliVersion() { return ${JSON.stringify(tripoCliPkg.version)}; }\n`,
      loader: 'js',
    }))
    b.onLoad({ filter: /[/\\]dist[/\\]commands[/\\]docs\.js$/ }, () => ({
      contents: `
        import { UsageError } from '../core/errors.js'
        const DOCS = ${JSON.stringify(embeddedCliDocs)}
        export function skillRoot() { return new URL('file:///bundled-tripo-cli/skill/') }
        export function readSkillFile(rel) {
          const key = String(rel ?? '').replace(/^\\.?\\/+/, '')
          if (!Object.hasOwn(DOCS, key)) throw new UsageError(\`documentation file not found: \${rel}\`)
          return DOCS[key]
        }
        export function registerDocsCommand(program) {
          program
            .command('docs')
            .description('print bundled docs (default: the LLM/agent skill map)')
            .option('--llm', 'print the agent-facing SKILL.md (default)')
            .option('--topic <name>', 'print a specific doc: commands/<cmd> or examples/<scenario> or common-errors')
            .action((opts) => {
              if (opts.topic) {
                const file = opts.topic.endsWith('.md') ? opts.topic : \`\${opts.topic}.md\`
                process.stdout.write(readSkillFile(file))
                return
              }
              process.stdout.write(readSkillFile('SKILL.md'))
            })
        }
      `,
      loader: 'js',
    }))
  },
}

// 1. Bundle @deepseek-ai/schemastery so plugin/package.json carries zero runtime dependencies.
await build({
  absWorkingDir: rootDir,
  entryPoints: [requireFromRoot.resolve('@deepseek-ai/schemastery')],
  outfile: 'plugin/dist/schemastery.js',
  bundle: true,
  minify: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  legalComments: 'eof',
})

// 2. Bundle tripo-cli + its runtime dependencies into a single standalone Node ESM binary.
await build({
  absWorkingDir: rootDir,
  entryPoints: [tripoCliEntry],
  outfile: 'plugin/dist/tripo-cli.js',
  bundle: true,
  minify: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  plugins: [tripoCliEmbedPlugin],
  banner: {
    js: 'import { createRequire as __tripoCreateRequire } from "node:module"; const require = __tripoCreateRequire(import.meta.url);',
  },
  legalComments: 'eof',
})

// 3. Three.js and the multi-format 3D viewer ship as their own lazy chunk.
await build({
  absWorkingDir: rootDir,
  entryPoints: ['src/viewer.js'],
  outfile: 'plugin/dist/client.viewer.js',
  bundle: true,
  minify: true,
  format: 'cjs',
  external: ['react', 'react/jsx-runtime'],
  legalComments: 'eof',
  banner: {
    js: 'window.__ModuleLoader__.load({id:"@vastai/tripo-dsh",chunk:"client.viewer.js",factory:(require)=>{const module={exports:{}};const exports=module.exports;',
  },
  footer: {
    js: `return module.exports;}});\n/*\nMeshoptimizer copyright (C) 2016-2024 Arseny Kapoulkine\n\n${threeLicense.trim()}\n*/`,
  },
})

// 4. First-screen DSH client UI bundle (keeps Three.js off startup).
await build({
  absWorkingDir: rootDir,
  entryPoints: ['src/client.jsx'],
  outfile: 'plugin/dist/client.js',
  bundle: true,
  minify: true,
  format: 'cjs',
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime'],
  loader: { '.glb': 'binary' },
  legalComments: 'eof',
  banner: {
    js: 'window.__ModuleLoader__.load({id:"@vastai/tripo-dsh",factory:(require)=>{const module={exports:{}};const exports=module.exports;',
  },
  footer: {
    js: `return module.exports;}});\n/*\nMeshoptimizer copyright (C) 2016-2024 Arseny Kapoulkine\n\n${threeLicense.trim()}\n*/`,
  },
})
