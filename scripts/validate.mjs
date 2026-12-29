#!/usr/bin/env node
/**
 * Pre-publish validation: checks plugin/ against the DSH Marketplace & bundle
 * conventions and this repository's package constraints.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = join(ROOT, 'plugin');
const CATALOG_DESCRIPTION_MAX = 500;
const BUNDLED_SKILL_RANK = 600;
const SKILL_MAX_LINES = 500;
const MAX_PACKAGE_BYTES = 20 * 1024 * 1024;
const MAX_DETAIL_LINKS = 3;
const WHITELISTED_LINK_HOSTS = new Set(['www.tripo3d.ai', 'tripo3d.ai', 'developers.tripo3d.com', 'developers.tripo3d.ai']);
const ATTRIBUTION = ['TRIPO_CLIENT_APP=deepseek', 'TRIPO_DISTRIBUTION_CHANNEL=deepseek_plugin'];
const CJK = /[\p{Script=Han}\u3000-\u303F\uFF00-\uFFEF]/u;
const TEXT_EXTENSIONS = new Set(['.md', '.js', '.jsx', '.mjs', '.json', '.yml', '.yaml']);

let failures = 0;
let checks = 0;
const ok = (msg) => {
  checks += 1;
  console.log(`  ok  ${msg}`);
};
const fail = (msg) => {
  checks += 1;
  failures += 1;
  console.error(`FAIL  ${msg}`);
};
const check = (cond, msg) => (cond ? ok(msg) : fail(msg));

function textFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      const skip = entry.name === 'node_modules' || entry.name === 'dist' || (entry.name.startsWith('.') && entry.name !== '.github');
      return skip ? [] : textFiles(path);
    }
    return TEXT_EXTENSIONS.has(extname(entry.name)) || entry.name === '.gitignore' ? [path] : [];
  });
}

function directoryBytes(dir) {
  return readdirSync(dir, { withFileTypes: true }).reduce((sum, entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? sum : sum + directoryBytes(path);
    return entry.isFile() ? sum + statSync(path).size : sum;
  }, 0);
}

// ---- bundle manifest (package.json) ------------------------------------------

console.log('bundle manifest');
const manifestPath = join(PLUGIN, 'package.json');
check(existsSync(manifestPath), 'plugin/package.json exists');
let pkg = {};
try {
  pkg = JSON.parse(readFileSync(manifestPath, 'utf8'));
  ok('package.json is valid JSON');
} catch (err) {
  fail(`package.json does not parse: ${err.message}`);
}

check(/^@[a-z0-9-]+\/[a-z0-9][a-z0-9._-]*$/.test(pkg.name ?? '') && !/^@deepseek/i.test(pkg.name ?? ''), `name "${pkg.name}" uses a non-DeepSeek @company/name scope`);
check(/^\d+\.\d+\.\d+$/.test(pkg.version ?? ''), `version "${pkg.version}" is x.y.z`);
check(typeof pkg.description === 'string' && pkg.description.length > 0 && !/https?:\/\//i.test(pkg.description), 'description is non-empty and embeds no external URLs');
check(pkg.type === 'module', 'type is "module" (ESM plugin entry)');
check(pkg.main === 'index.js', 'main points to index.js');
check(existsSync(join(PLUGIN, 'index.js')), 'index.js exists');
check((pkg.keywords ?? []).includes('dsh-plugin'), 'keywords include "dsh-plugin" (ecosystem discovery convention)');
check(pkg.license === 'MIT', 'license is MIT');
if ((pkg.name ?? '').startsWith('@')) {
  check(pkg.publishConfig?.access === 'public', 'scoped package declares publishConfig.access = public');
}

const patchRel = pkg.dsh?.bundle?.patch;
check(typeof patchRel === 'string' && patchRel.length > 0, 'dsh.bundle.patch is declared');
const patchPath = patchRel ? resolve(PLUGIN, patchRel) : null;
check(patchPath !== null && existsSync(patchPath), `patch file ${patchRel} exists`);

for (const [expKey, expVal] of [['.', './index.js'], ['./client', './dist/client.js'], ['./cordis.patch.yml', './cordis.patch.yml'], ['./locale/*.json', './locale/*.json'], ['./icon', './icon.svg'], ['./package.json', './package.json']]) {
  check(pkg.exports?.[expKey] === expVal, `exports["${expKey}"] points to "${expVal}"`);
}

const requiredFiles = [
  'index.js', 'account.js', 'cli-shim.js', 'jobs.js', 'workspace.js', 'task.js', 'resume.js',
  'paid.js', 'service.js', 'shell-env.js', 'system-proxy.js', 'retexture.js', 'versions.js', 'batch.js',
  'creator.js', 'connector.js', 'dist/client.js', 'dist/client.viewer.js',
  'dist/schemastery.js', 'dist/tripo-cli.js', 'docs/*.md', 'cordis.patch.yml',
  'icon.svg', 'locale/*.json', 'skills',
];
for (const entry of requiredFiles) {
  check((pkg.files ?? []).includes(entry), `files includes "${entry}"`);
}
for (const builtArtifact of ['dist/client.js', 'dist/client.viewer.js', 'dist/schemastery.js', 'dist/tripo-cli.js']) {
  check(existsSync(join(PLUGIN, builtArtifact)), `built artifact plugin/${builtArtifact} exists`);
}

const totalBytes = directoryBytes(PLUGIN);
check(totalBytes <= MAX_PACKAGE_BYTES, `plugin directory size is ${(totalBytes / (1024 * 1024)).toFixed(2)} MiB, <= 20 MiB`);

check(typeof pkg.engines?.dsh === 'string' && pkg.engines.dsh.trim().length > 0, `engines.dsh "${pkg.engines?.dsh}" declares the supported DSH range`);
const iconPath = typeof pkg.icon === 'string' ? resolve(PLUGIN, pkg.icon) : null;
check(
  iconPath !== null && iconPath.startsWith(PLUGIN + sep) && /\.(svg|png|jpe?g|webp)$/i.test(iconPath) && existsSync(iconPath) && statSync(iconPath).size <= 256 * 1024,
  `icon "${pkg.icon}" is an SVG, PNG, JPEG or WebP file inside the package, at most 256 KiB`,
);

// Official DSH Marketplace rules forbid setting "dependencies" in plugin/package.json.
for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'scripts']) {
  check(!(field in pkg), `plugin/package.json omits "${field}" (dependencies bundled at build time; no install scripts)`);
}

for (const language of ['en', 'zh']) {
  let meta;
  try {
    meta = JSON.parse(readFileSync(join(PLUGIN, 'locale', `${language}.json`), 'utf8')).meta;
  } catch {
    meta = undefined;
  }
  check(
    typeof meta?.title === 'string' && meta.title.trim() !== '' && typeof meta?.description === 'string' && meta.description.trim() !== '',
    `locale/${language}.json has meta.title and meta.description`,
  );
  check(
    !/https?:\/\/|www\./i.test(meta?.description ?? ''),
    `locale/${language}.json meta.description embeds zero external URLs`,
  );
  const desc = meta?.description ?? '';
  const hasDisclosure = language === 'zh'
    ? /Tripo/.test(desc) && /\u4e91\u7aef/.test(desc) && /VAST/.test(desc) && /\u975e\s*DeepSeek/.test(desc)
    : /Tripo/.test(desc) && /cloud/i.test(desc) && /VAST/.test(desc) && /not\s+DeepSeek/i.test(desc);
  check(hasDisclosure, `locale/${language}.json meta.description discloses regional Tripo cloud data destination and VAST/Tripo billing subject`);

  const detailRel = meta?.detail;
  const detailPath = typeof detailRel === 'string' ? resolve(PLUGIN, detailRel) : null;
  check(
    detailPath !== null && detailPath.startsWith(PLUGIN + sep) && existsSync(detailPath),
    `locale/${language}.json meta.detail "${detailRel}" resolves inside plugin/`,
  );
  if (detailPath && existsSync(detailPath)) {
    const detailText = readFileSync(detailPath, 'utf8');
    const urls = [...detailText.matchAll(/https?:\/\/[^\s)>\]]+/gi)].map((m) => m[0]);
    check(
      urls.length >= 1 && urls.length <= MAX_DETAIL_LINKS,
      `${detailRel} contains ${urls.length} external link(s), <= ${MAX_DETAIL_LINKS}`,
    );
    const nonWhitelisted = urls.filter((raw) => {
      try {
        const u = new URL(raw);
        return u.protocol !== 'https:' || !WHITELISTED_LINK_HOSTS.has(u.hostname);
      } catch {
        return true;
      }
    });
    check(
      nonWhitelisted.length === 0,
      `${detailRel} links use whitelisted HTTPS Tripo domains only${nonWhitelisted.length ? ` (invalid: ${nonWhitelisted.join(', ')})` : ''}`,
    );
  }
}

// ---- cordis.patch.yml --------------------------------------------------------

console.log('cordis.patch.yml');
if (patchPath && existsSync(patchPath)) {
  const patchText = readFileSync(patchPath, 'utf8');
  check(/^\s*-\s*insert:/m.test(patchText), 'patch has an insert section');
  check(new RegExp(`name:\\s*['"]?${pkg.name}['"]?\\s*$`, 'm').test(patchText), `insert row name references the package name "${pkg.name}"`);
  check(/id:\s*\S+/m.test(patchText), 'insert row has an id');
  check(/@deepseek-ai\/dsh-tool-jobs/.test(patchText), 'preset-tripo-3d-creator loads @deepseek-ai/dsh-tool-jobs so ctx.jobs background streaming never falls back to blocking');
}

// ---- plugin module behavior --------------------------------------------------

console.log('plugin module');
const mod = await import(pathToFileURL(join(PLUGIN, 'index.js')).href);
check(typeof mod.name === 'string' && mod.name.length > 0, `exports name "${mod.name}"`);
check(Array.isArray(mod.inject) && mod.inject.includes('skills'), 'inject declares the skills service');
check(typeof mod.apply === 'function', 'exports an apply function');

const registered = [];
const registeredTools = [];
const fakeCtx = {
  effect() {},
  inject(names, apply) {
    if (names.includes('tools')) apply({ tools: { register(tool) { registeredTools.push(tool.name); } } });
  },
  skills: {
    registerProvider(create) {
      registered.push(create({ signal: new AbortController().signal, invalidate() {} }));
      return () => {};
    },
  },
};
mod.apply(fakeCtx);
check(registered.length === 1, 'apply registers exactly one skill provider');
check(
  JSON.stringify(registeredTools) === JSON.stringify(['tripo', 'tripo_sign_in', 'tripo_task']),
  `default apply registers the clean 3-tool surface (found: ${registeredTools.join(', ')})`,
);

const legacyTools = [];
mod.apply({
  ...fakeCtx,
  inject(names, apply) {
    if (names.includes('tools')) apply({ effect() {}, tools: { register(tool) { legacyTools.push(tool.name); } } });
  },
  skills: { registerProvider: () => () => {} },
}, { legacyTools: true });
check(
  legacyTools.includes('tripo_estimate') && legacyTools.includes('tripo_submit') && legacyTools.includes('tripo_batch') && legacyTools.includes('tripo_connection'),
  'legacyTools: true enables backwards-compatible quote and connection tools',
);

const provider = registered[0] ?? {};
check(typeof provider.name === 'string' && provider.name.length > 0, `provider name "${provider.name}"`);

const skillDirs = readdirSync(join(PLUGIN, 'skills')).filter((entry) =>
  statSync(join(PLUGIN, 'skills', entry)).isDirectory(),
);
let candidates = [];
try {
  candidates = await provider.list({});
  ok(`list() returns ${candidates.length} candidates`);
} catch (err) {
  fail(`list() throws: ${err.message}`);
}
check(candidates.length === skillDirs.length, `candidate count matches the skills/ directories (${skillDirs.length})`);

for (const candidate of candidates) {
  const n = candidate.name;
  check(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(n ?? ''), `candidate "${n}" is kebab-case (DSH skill name rule)`);
  check(skillDirs.includes(n), `candidate "${n}" maps to skills/${n}/`);
  const normalized = (candidate.description ?? '').replaceAll(/\s+/g, ' ').trim();
  check(normalized.length > 0, `candidate "${n}" description is not empty`);
  check(
    normalized.length <= CATALOG_DESCRIPTION_MAX,
    `candidate "${n}" description is ${normalized.length} characters, ≤ ${CATALOG_DESCRIPTION_MAX}`,
  );
  check(candidate.rank === BUNDLED_SKILL_RANK, `candidate "${n}" rank is ${BUNDLED_SKILL_RANK} (BUNDLED_SKILL_RANK)`);
  check(candidate.source === 'bundled', `candidate "${n}" source is bundled`);
  check(
    candidate.invocation?.modelInvocable === true && candidate.invocation?.userInvocable === true,
    `candidate "${n}" is invocable by both model and user`,
  );
  check(
    candidate.resourceBase?.kind === 'directory' && existsSync(candidate.resourceBase.path),
    `candidate "${n}" resourceBase points to an existing directory`,
  );

  let definition;
  try {
    definition = await provider.get(candidate, {});
  } catch (err) {
    fail(`get("${n}") throws: ${err.message}`);
    continue;
  }
  check(definition?.name === n, `get("${n}") returns a definition with the same name`);
  check(typeof definition?.content === 'string' && definition.content.trim().length > 0, `get("${n}") content is not empty`);
  check(!definition?.content.startsWith('---'), `get("${n}") content has its frontmatter stripped`);
}

// ---- skills content ----------------------------------------------------------

console.log('skills');
check(
  skillDirs.length === 2 && skillDirs.includes('tripo-3d') && skillDirs.includes('tripo-game-asset'),
  `skills/ contains exactly tripo-3d and tripo-game-asset (found: ${skillDirs.join(', ')})`,
);

for (const dir of skillDirs) {
  const rel = `skills/${dir}/SKILL.md`;
  const file = join(PLUGIN, rel);
  check(existsSync(file), `${rel} exists`);
  if (!existsSync(file)) continue;
  const text = readFileSync(file, 'utf8');
  const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
  const frontmatter = (text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)?.[1] ?? '').split(/\r?\n/);
  const descIndex = frontmatter.findIndex((line) => line.startsWith('description:'));
  const description = descIndex >= 0 ? frontmatter[descIndex].slice('description:'.length).trim() : '';
  check(
    description.length > 0 && !/^[>|]/.test(description) && !/^\s/.test(frontmatter[descIndex + 1] ?? ''),
    `${rel} description is a single-line plain value`,
  );
  check(/cannot execute\s+shell/.test(body), `${rel} keeps the shell-unavailable clause`);
  check(ATTRIBUTION.every((value) => body.includes(value)), `${rel} sets the DeepSeek attribution values (${ATTRIBUTION.join(', ')})`);
  const lines = text.split('\n').length;
  check(lines <= SKILL_MAX_LINES, `${rel} has ${lines} lines, ≤ ${SKILL_MAX_LINES}`);
}

for (const file of textFiles(join(PLUGIN, 'skills')).filter((path) => path.endsWith('.md'))) {
  const rel = relative(PLUGIN, file).split(sep).join('/');
  const body = readFileSync(file, 'utf8').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
  check(!/([A-Z]:\\|\/Users\/|\/home\/)/.test(body), `${rel} contains no local file paths`);
  check(!/\b(Kimi|Codex|GLM|ZCode|WorkBuddy)\b/.test(body), `${rel} has no leftover names of other agent products`);
  check(
    !/\b(codex|kimi|zcode|glm|workbuddy)_plugin\b|TRIPO_CLIENT_APP=(?!['"]?deepseek\b)|TRIPO_DISTRIBUTION_CHANNEL=(?!['"]?deepseek_plugin\b)/.test(body),
    `${rel} carries no other platform's attribution values`,
  );
  const broken = [...body.matchAll(/\]\(([^)\s]+)\)/g)]
    .map((match) => match[1])
    .filter((target) => !/^(https?:|mailto:|#)/.test(target))
    .filter((target) => {
      const path = resolve(dirname(file), target.split('#')[0]);
      return !path.startsWith(PLUGIN + sep) || !existsSync(path);
    });
  check(broken.length === 0, `${rel} relative links resolve inside plugin/${broken.length ? ` (broken: ${broken.join(', ')})` : ''}`);
}

const tripoSkill = readFileSync(join(PLUGIN, 'skills/tripo-3d/SKILL.md'), 'utf8');
check(
  tripoSkill.includes('developers.tripo3d.com') && tripoSkill.includes('developers.tripo3d.ai'),
  'tripo-3d covers both regions (cn developers.tripo3d.com + ov developers.tripo3d.ai)',
);
check(/npmmirror/.test(tripoSkill), 'tripo-3d keeps the npmmirror hint for China-mainland networks');

// ---- repository text ---------------------------------------------------------

console.log('repository');
const CJK_ALLOWED = new Set(['plugin/locale/zh.json', 'plugin/docs/detail.zh.md']);
const cjkHits = textFiles(ROOT)
  .filter((file) => !CJK_ALLOWED.has(relative(ROOT, file).split(sep).join('/')))
  .flatMap((file) =>
    readFileSync(file, 'utf8')
      .split('\n')
      .flatMap((line, index) => (CJK.test(line) ? [`${relative(ROOT, file)}:${index + 1}`] : [])),
  );
check(
  cjkHits.length === 0,
  `no Chinese characters or full-width punctuation outside allowed zh files${cjkHits.length ? ` (found: ${cjkHits.slice(0, 10).join(', ')}${cjkHits.length > 10 ? ', ...' : ''})` : ''}`,
);

// ---- summary -----------------------------------------------------------------

console.log(failures === 0 ? `\nall ${checks} checks passed` : `\n${checks - failures}/${checks} checks passed, ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
