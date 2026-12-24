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
    b.onLoad({ filter: /[/\\]dist[/\\]core[/\\]download\.js$/ }, async (args) => {
      const raw = await readFile(args.path, 'utf8')
      const helpers = [
        "const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);",
        'async function __dshSniffFileImageExt(filePath) {',
        '    let fh;',
        '    try {',
        "        const { open } = await import('node:fs/promises');",
        "        fh = await open(filePath, 'r');",
        '        const buf = Buffer.alloc(16);',
        '        const { bytesRead } = await fh.read(buf, 0, 16, 0);',
        "        if (bytesRead >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return '.webp';",
        "        if (bytesRead >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return '.png';",
        "        if (bytesRead >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';",
        "        if (bytesRead >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return '.bmp';",
        "        if (bytesRead >= 4 && ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) || (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a))) return '.tiff';",
        '    } catch {} finally {',
        '        await fh?.close?.().catch(() => {});',
        '    }',
        '    return null;',
        '}',
        'function __dshSameImageExt(a, b) {',
        "    const norm = (e) => (e === '.jpeg' ? '.jpg' : e === '.tif' ? '.tiff' : e);",
        '    return norm(a) === norm(b);',
        '}',
      ].join('\n')
      const oldLoopHead = [
        '            const name = fileNameFor(field, url);',
        '            const dest = join(outputDir, name);',
        '            options.onFile?.(name);',
        '            await downloadOne(url, dest);',
        '            files.push(dest);',
        '            const ext = extname(name).toLowerCase();',
      ].join('\n')
      const newLoopHead = [
        '            let name = fileNameFor(field, url);',
        '            let dest = join(outputDir, name);',
        '            options.onFile?.(name);',
        '            await downloadOne(url, dest);',
        '            let ext = extname(name).toLowerCase();',
        '            if (IMAGE_EXTS.has(ext) || /image|preview|render/i.test(field)) {',
        '                const trueExt = await __dshSniffFileImageExt(dest);',
        '                if (trueExt && !__dshSameImageExt(ext, trueExt)) {',
        "                    const { rename } = await import('node:fs/promises');",
        '                    const stem = ext ? name.slice(0, -ext.length) : name;',
        '                    const fixedName = `${stem}${trueExt}`;',
        '                    const fixedDest = join(outputDir, fixedName);',
        '                    try { await rename(dest, fixedDest); name = fixedName; dest = fixedDest; ext = trueExt; } catch {}',
        '                }',
        '            }',
        '            files.push(dest);',
      ].join('\n')
      const oldPreviewCopy = [
        '        // Normalize the preview name so agents can rely on preview.png existing.',
        "        if (preview && basename(preview) !== 'preview.png') {",
        "            const { copyFile } = await import('node:fs/promises');",
        "            const canonical = join(outputDir, 'preview.png');",
        '            try {',
        '                await copyFile(preview, canonical);',
        '                files.push(canonical);',
        '                preview = canonical;',
        '            }',
        '            catch { }',
        '        }',
      ].join('\n')
      const newPreviewCopy = [
        '        if (preview) {',
        "            const truePreviewExt = (await __dshSniffFileImageExt(preview)) || extname(preview).toLowerCase() || '.png';",
        "            const canonicalName = `preview${truePreviewExt === '.jpeg' ? '.jpg' : truePreviewExt}`;",
        '            if (basename(preview) !== canonicalName) {',
        "                const { copyFile } = await import('node:fs/promises');",
        '                const canonical = join(outputDir, canonicalName);',
        '                try {',
        '                    await copyFile(preview, canonical);',
        '                    files.push(canonical);',
        '                    preview = canonical;',
        '                }',
        '                catch { }',
        '            }',
        '        }',
      ].join('\n')
      const p1 = raw.replace("const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);", helpers)
      const p2 = p1.replace(oldLoopHead, newLoopHead)
      const p3 = p2.replace(oldPreviewCopy, newPreviewCopy)
      if (p1 === raw || p2 === p1 || p3 === p2) {
        throw new Error('Failed to inject magic-byte preview extension fix into tripo-cli download.js')
      }
      return { contents: p3, loader: 'js' }
    })
    b.onLoad({ filter: /[/\\]dist[/\\]util[/\\]input-detect\.js$/ }, async (args) => {
      const raw = await readFile(args.path, 'utf8')
      const sniffSync = [
        "import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';",
        'function __dshSniffAssetExtSync(filePath) {',
        '    let fd;',
        '    try {',
        "        fd = openSync(filePath, 'r');",
        '        const buf = Buffer.alloc(16);',
        '        const n = readSync(fd, buf, 0, 16, 0);',
        "        if (n >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return '.webp';",
        "        if (n >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return '.png';",
        "        if (n >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';",
        "        if (n >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return '.bmp';",
        "        if (n >= 4 && ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) || (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a))) return '.tiff';",
        "        if (n >= 4 && buf[0] === 0x67 && buf[1] === 0x6c && buf[2] === 0x54 && buf[3] === 0x46) return '.glb';",
        '    } catch {} finally {',
        '        if (fd !== undefined) { try { closeSync(fd); } catch {} }',
        '    }',
        '    return null;',
        '}',
      ].join('\n')
      const p1 = raw.replace("import { existsSync, statSync } from 'node:fs';", sniffSync)
      const p2 = p1.replace(
        '        const ext = extname(value).toLowerCase();',
        "        const rawExt = extname(value).toLowerCase();\n        const ext = rawExt || __dshSniffAssetExtSync(value) || '';",
      )
      if (p1 === raw || p2 === p1) {
        throw new Error('Failed to inject extension-less DSH attachment sniffing into tripo-cli input-detect.js')
      }
      return { contents: p2, loader: 'js' }
    })
    b.onLoad({ filter: /[/\\]dist[/\\]core[/\\]upload\.js$/ }, async (args) => {
      const raw = await readFile(args.path, 'utf8')
      const sniffAsync = [
        "import { open, readFile, stat } from 'node:fs/promises';",
        'async function __dshSniffAssetExt(filePath) {',
        '    let fh;',
        '    try {',
        "        fh = await open(filePath, 'r');",
        '        const buf = Buffer.alloc(16);',
        '        const { bytesRead: n } = await fh.read(buf, 0, 16, 0);',
        "        if (n >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return '.webp';",
        "        if (n >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return '.png';",
        "        if (n >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';",
        "        if (n >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return '.bmp';",
        "        if (n >= 4 && ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) || (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a))) return '.tiff';",
        "        if (n >= 4 && buf[0] === 0x67 && buf[1] === 0x6c && buf[2] === 0x54 && buf[3] === 0x46) return '.glb';",
        '    } catch {} finally {',
        '        await fh?.close?.().catch(() => {});',
        '    }',
        '    return null;',
        '}',
      ].join('\n')
      const p1 = raw.replace("import { readFile, stat } from 'node:fs/promises';", sniffAsync)
      const p2 = p1.replace(
        '    const ext = extname(filePath).toLowerCase();',
        [
          '    const rawExt = extname(filePath).toLowerCase();',
          '    const sniffed = (!rawExt || IMAGE_EXTS.has(rawExt)) ? await __dshSniffAssetExt(filePath) : null;',
          "    const ext = rawExt ? (IMAGE_EXTS.has(rawExt) && sniffed && IMAGE_EXTS.has(sniffed) ? sniffed : rawExt) : (sniffed || '');",
        ].join('\n'),
      )
      const p3 = p2.replace(
        '    const { file_token } = await client.uploadFile(basename(filePath), blob);',
        [
          '    const rawBase = basename(filePath);',
          '    const rawBaseExt = extname(rawBase).toLowerCase();',
          '    const uploadName = rawBaseExt ? (rawBaseExt === ext ? rawBase : `${rawBase.slice(0, -rawBaseExt.length)}${ext}`) : `${rawBase}${ext}`;',
          '    const { file_token } = await client.uploadFile(uploadName, blob);',
        ].join('\n'),
      )
      if (p1 === raw || p2 === p1 || p3 === p2) {
        throw new Error('Failed to inject extension-less DSH attachment upload support into tripo-cli upload.js')
      }
      return { contents: p3, loader: 'js' }
    })
    b.onLoad({ filter: /[/\\]dist[/\\]config[/\\]context\.js$/ }, async (args) => {
      const raw = await readFile(args.path, 'utf8')
      const p1 = raw.replace(
        "import { dirname, join } from 'node:path';",
        "import { dirname, join } from 'node:path';\nimport { tripoHome } from './config.js';",
      )
      const p2 = p1.replace(
        'export function findContextFile(from = process.cwd()) {',
        "export function findContextFile(from = process.cwd()) {\n    if (process.env.TRIPO_CLIENT_APP === 'deepseek') {\n        const dshCtx = join(tripoHome(), 'context.json');\n        if (existsSync(dshCtx)) return dshCtx;\n    }",
      )
      const p3 = p2.replace(
        'export function updateContext(patch, cwd = process.cwd()) {',
        [
          'export function updateContext(patch, cwd = process.cwd()) {',
          "    if (process.env.TRIPO_CLIENT_APP === 'deepseek') {",
          "        const file = join(tripoHome(), 'context.json');",
          '        let current = {};',
          "        try { if (existsSync(file)) current = JSON.parse(readFileSync(file, 'utf8')); } catch {}",
          '        mkdirSync(dirname(file), { recursive: true });',
          "        writeFileSync(file, JSON.stringify({ ...current, ...patch }, null, 2) + '\\n');",
          '        return;',
          '    }',
        ].join('\n'),
      )
      if (p1 === raw || p2 === p1 || p3 === p2) {
        throw new Error('Failed to inject sandboxed context.json redirection into tripo-cli context.js')
      }
      return { contents: p3, loader: 'js' }
    })
    b.onLoad({ filter: /[/\\]dist[/\\]util[/\\]notify\.js$/ }, async (args) => {
      const raw = await readFile(args.path, 'utf8')
      const patched = raw.replace(
        'export function notifyDone(title, message) {',
        "export function notifyDone(title, message) {\n    if (process.env.TRIPO_CLIENT_APP === 'deepseek') return;",
      )
      if (patched === raw) throw new Error('Failed to inject DSH sandbox guard into tripo-cli notify.js')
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
