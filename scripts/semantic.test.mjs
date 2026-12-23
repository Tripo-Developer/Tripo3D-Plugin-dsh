import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { apply } from '../plugin/index.js';
import { readDemoTaskIds } from '../plugin/workspace.js';
const root = resolve(import.meta.dirname, '..');
const read = p => readFileSync(resolve(root, p), 'utf8');
const main = read('plugin/skills/tripo-3d/SKILL.md');
const game = read('plugin/skills/tripo-game-asset/SKILL.md');
const refPath = 'plugin/skills/tripo-3d/references/capability.md';
const capability = existsSync(resolve(root, refPath)) ? read(refPath) : main;
const all = [main, game, capability].join('\n');
const releases = read('CHANGELOG.md').split(/^## /m).slice(1);

test('workspace demo is opt-in and renders only recognised sample task IDs', async () => {
  const tools = [];
  const context = {
    effect() {},
    skills: { registerProvider() {} },
    inject(names, register) {
      if (names.includes('tools')) register({ effect() {}, tools: { register(tool) { tools.push(tool); } } });
    },
  };
  apply(context);
  const standard = ['tripo', 'tripo_sign_in', 'tripo_task'];
  assert.deepEqual(tools.map(({ name }) => name), standard);
  tools.length = 0;
  apply(context, { workspaceDemo: true });
  assert.deepEqual(tools.map(({ name }) => name), [...standard, 'tripo_workspace_demo']);
  const tool = tools.at(-1);
  const ids = await tool.execute({});
  assert.deepEqual(readDemoTaskIds(tool.output.render({}, ids)), ['demo-mesh-a', 'demo-mesh-b']);
  assert.deepEqual(readDemoTaskIds([{ type: 'text', text: '["demo-mesh-a","demo-mesh-a","file:///tmp/x.glb"]' }]), ['demo-mesh-a']);
  tools.length = 0;
  apply(context, { legacyTools: true });
  assert.deepEqual(
    tools.map(({ name }) => name),
    ['tripo', 'tripo_sign_in', 'tripo_task', 'tripo_batch', 'tripo_estimate', 'tripo_submit', 'tripo_batch_estimate', 'tripo_batch_submit', 'tripo_connection'],
  );
});

test('release metadata and shared regional package stay consistent', () => {
  const { name, version } = JSON.parse(read('plugin/package.json'));
  const [current] = releases;
  assert.equal(name, '@vastai/tripo-dsh');
  assert.equal(current.split('\n')[0], version);
  assert.ok(read('README.md').includes(`Version **${version}**`), 'README.md must name the version');
  for (const [name, text] of [['package', all + read('plugin/README.md')], ['README.md', read('README.md')], [`CHANGELOG ${version}`, current]]) {
    assert.doesNotMatch(text, /local candidate|not yet published|unreleased|unpublished/i, name);
    assert.doesNotMatch(text, /\bPreview\b/, name);
  }
  assert.ok(main.includes('developers.tripo3d.com') && main.includes('developers.tripo3d.ai'));
});

test('candidate runbooks and examples cannot bypass the version or model gate', () => {
  const docs = [all, read('README.md'), read('plugin/README.md')].join('\n');
  assert.ok(!/npx(?:\.cmd)? tripo-cli@latest/.test(docs), 'active docs must not execute npm latest');
  assert.ok(!/build the same plan by hand/.test(main), 'old CLI must stop, not bypass dry-run');
  for (const line of all.replace(/\\\r?\n\s*/g, ' ').split('\n').filter(l => /^tripo make (?:"|concept|front)/.test(l))) {
    assert.ok(line.includes('--model '), `generation example requires explicit model: ${line}`);
  }
});

test('model selection is explicit, use-based and keeps alternatives', () => {
  for (const alias of ['H3.1', 'P1.0', 'P2.0']) assert.ok(capability.includes(alias), `missing CLI 0.8 alias ${alias}`);
  assert.match(capability, /P2[^\n]*more credits than H\/P1/);
  assert.match(capability, /50–20000/);
  assert.match(capability, /48–50000[\s\S]*48–25000/);
  assert.match(game, /--for game-pc --model tripo-p2/);
  assert.match(game, /--model tripo-v3\.1 -p generate_parts=true/);
  assert.match(capability, /P1[^\n]*lower cost/);
  assert.doesNotMatch(all, /never auto-selected|Let the CLI choose|auto-selects the low-poly|any\s+`face_limit` ≤ 20000\*\* pick P1|PC\/console, film, print/i);
});

test('P2 is the P-series default; P1 only when the user names or picks it', () => {
  const flat = text => text.replace(/\s+/g, ' ');
  assert.match(flat(main), /within the P series the default is P2, and P1 is used only when the user names it or picks it/);
  assert.match(main, /`tripo-p2` → `P2-20260801`/);
  assert.match(flat(capability), /Within the P series the default is P2; choose P1 only when the user names it or picks it/);
  assert.match(capability, /\| `tripo-p2` \|[^\n]*\| P series default:/);
  assert.match(capability, /\| `tripo-p1` \|[^\n]*only when the user names it or picks it/);
  assert.match(flat(game), /an optional lower cost alternative \(30–50 generation credits\), used only when the user names it or picks it/);
  assert.match(flat(read('README.md')), /P1 is used only when the user names it or picks it/);
  assert.match(flat(read('plugin/README.md')), /P1 is used only when you name it or pick it/);
  assert.match(flat(releases.find(entry => entry.startsWith('0.2.0 (legacy tripo-dsh)\n')) ?? ''), /P-series default; P1 is used only when the user names it or picks it/);
  for (const line of all.split('\n').filter(l => /^tripo (?:generate|make) /.test(l))) {
    assert.ok(!line.includes('--model tripo-p1'), `P1 must not be a generic example: ${line}`);
  }
  assert.doesNotMatch(flat(all + read('README.md') + read('plugin/README.md')), /Choose P1 deliberately|lower cost matters and its capabilities fit|capabilities or lower cost suit|P1 remains/);
});

test('processing and image lifecycle match the candidate contract', () => {
  assert.match(capability, /CLI 0\.8\.0\/0\.9\.0 default to `v3\.0-20260909` for every body type/);
  assert.match(capability, /CLI 0\.10\.0 and later default to `v2\.5-20260210` for `quadruped` and `v3\.0-20260909` otherwise/);
  assert.match(capability, /An explicitly selected rig model takes precedence; resolve incompatibilities before submission/);
  assert.match(capability, /Otherwise, pass the model by body type: `model=rig-v3\.0` for `biped`[^\n]*`model=rig-v2\.5` \(`v2\.5-20260210`, the official animal rig\)[^\n]*raw API default is `v1\.0-20240301`/);
  assert.match(capability, /v2\.5\/v3\.0/);
  assert.match(capability, /avian[\s\S]*others[\s\S]*no presets/);
  assert.match(capability, /fast[\s\S]*v3\.5-20260815/);
  assert.doesNotMatch(all, /CLI.{0,35}(?:validation.{0,15})?rejects (?:it|v3\.5)|default v2\.5 rig|biped rig is v1\.0|default\s+humanoid rig[^\n]*v1\.0/i);
  for (const id of ['banana', 'banana_pro', 'banana2']) assert.ok(capability.includes('`'+id+'`'));
  assert.doesNotMatch(capability, /`gemini-(?:2\.5-flash|3-pro|3\.1-flash)`/);
  assert.match(capability, /`chat_image_1` and `chat_image_1\.5` are retired/);
  assert.doesNotMatch(capability, /retires on 2026-12-01|v2\.5-20250123`[^|]*\| Legacy|`v1\.0-20250506` \(geometry/);
  assert.match(capability, /smart_uv[\s\S]*no atlas image/);
  assert.match(capability, /\| `uv` \|/);
  assert.match(all, /Do not add (?:a |an )?(?:separate|paid) UV task/);
});

test('every generation and texture command keeps PBR off unless asked', () => {
  const flat = all.replace(/\\\r?\n\s*/g, ' ');
  const commands = [
    ...flat.split('\n').map(l => l.trim()).filter(l => l.startsWith('tripo ')),
    ...[...flat.matchAll(/`(tripo [^`]+)`/g)].map(m => m[1]),
  ];
  const generates = c => /^tripo make (?!@)(?:"|[\w./-]+\.(?:png|jpe?g|webp)\b)/.test(c) || /^tripo generate (?:text|image|multiview)-to-model\b/.test(c);
  const textures = c => /^tripo model texture (?!-\S*)\S/.test(c) || /--then\s+\S*\btexture\b/.test(c);
  const addsPbrLater = c => /^tripo (?:make|model texture) (?:<task_id>|@last) /.test(c) && /(?:texture:|-p )pbr=true\b/.test(c);
  const checked = commands.filter(c => generates(c) || textures(c));
  assert.ok(checked.length >= 10, `expected generation examples, found ${checked.length}`);
  for (const c of checked.filter(c => !addsPbrLater(c))) assert.match(c, /-p pbr=false|texture:pbr=false/, c);
  for (const l of flat.split('\n').filter(l => /^\s+params: \{|defaults: \{/.test(l))) assert.match(l, /pbr: false/, l);
  assert.match(main, /7\. \*\*PBR is opt-in\.\*\*/);
  assert.match(all, /tripo-cli 0\.8\.0\/0\.8\.1 presets \(all except `print`\) turn PBR on, so\s+always add\s+`-p pbr=false`/);
  assert.doesNotMatch(all, /"pbr":true|pbr=true\s+~|detailed PBR|PBR hero/);
});

test('CLI dependency and plan disclosure do not promise enforcement', () => {
  assert.match(main, /Requires the latest `tripo-cli`/);
  assert.match(main, /npm install -g tripo-cli@latest\b/);
  assert.doesNotMatch(main, /npx tripo-cli@latest|npm install -g tripo-cli@\d/);
  for (const text of [main, read('README.md'), read('plugin/README.md')].map(t => t.replace(/\s+/g, ' '))) {
    assert.match(text, /Versions below 0\.11\.0 collect only [^;]*; 0\.11\.0 and later also collect (?:China-site|`cn`)/);
    assert.doesNotMatch(text, /run only for (?:`ov`|international-site)|`cn` usage is never attributed|planned 0\.11\.0/);
  }
  assert.match(main, /not estimated/);
  assert.match(main, /not a server-enforced/);
  assert.match(main, /more credits than H\/P1/);
  assert.doesNotMatch(all, /~?5\s*[x×]|five times/i);
});

test('API facts: model has no fallback and URLs last about 2 hours', () => {
  assert.doesNotMatch(all, /API fallback|falls back to H/);
  assert.doesNotMatch(all, /five minutes|anything with `--dry-run`/);
  assert.match(capability, /about 2 hours/);
  assert.match(capability, /request without `model` returns `1004 model is required`/);
});

test('texture preflight is capability-gated and uses the same request with guidance', () => {
  assert.match(main, /`tripo model texture --help` for `--dry-run`/);
  assert.match(main, /If it is absent, stop that workflow/);
  assert.match(main, /Do not treat a hand-written plan as machine validation/);
  assert.match(main, /`valid=true` means local checks passed/);
  assert.match(main, /`generation_credits_estimate` is `null` \(not estimated, never zero\)/);
  assert.match(main, /tripo model texture hero\.glb -p pbr=false -p 'texture_prompt=\{"text":"worn leather"\}' --dry-run --json/);
  assert.match(main, /tripo model texture <task_id> -p pbr=true -p 'texture_prompt=\{"image":"<file_token>"\}' --dry-run --json/);
  assert.match(main, /same command without `--dry-run`/);
  assert.doesNotMatch(main, /Only `tripo make` takes `--dry-run`|which has no dry run/);
});

test('rig dry-run examples explicitly select a rig model', () => {
  assert.match(main, /--then rig:model=rig-v3\.0,convert:fbx --dry-run --json/);
  for (const command of main.split('\n').filter(line => /^tripo .*--dry-run/.test(line))) {
    const chain = command.match(/--then\s+(\S+)/)?.[1];
    if (chain && /(?:^|,)rig(?=:|,|$)/.test(chain)) {
      assert.match(chain, /(?:^|,)rig:(?:[^,]+,)*model=rig-v(?:1\.0|2\.[05]|3\.0)/, command);
    }
  }
});


test('AR delivery and LOD examples preserve their source model', () => {
  assert.match(game, /source_model_file` is the source GLB for Three\.js/);
  assert.match(game, /model_file` is the final USDZ/);
  assert.match(game, /source_task_id` to fetch the source GLB/);
  assert.match(main, /tripo task get <source_task_id> --download/);
  assert.doesNotMatch(main, /<chain task_id> --download|model\.fbx[^\n]*\+ model\.glb/);
  const lod = game.split('## LOD chain from one source')[1].split('## ')[0];
  assert.match(lod, /-p texture_quality=detailed/);
  assert.match(lod, /including the detailed-texture cost/);
  assert.equal([...lod.matchAll(/tripo make GENERATION_TASK_ID --then decimate:/g)].length, 2);
  assert.doesNotMatch(lod, /tripo make @last --then decimate|bakes normals/);
  assert.doesNotMatch(main, /hero\.glb --then texture/);
});
