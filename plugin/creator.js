import z from './dist/schemastery.js'
import { createTripoQuery, resolveTripoProfile, runTripo } from './task.js'
import { isTaskProfile, taskRegions } from './workspace.js'

const defaultRegions = ['auto', ...taskRegions]
const exportFormats = ['GLB', 'FBX', 'OBJ', 'STL']
const choices = (values) => z.union(values.map(value => z.const(value)))

export const Config = z.object({
  workspaceDemo: z.boolean().default(false),
  legacyTools: z.boolean().default(false),
  defaultRegion: choices(defaultRegions).default('auto').volatile(),
  exportFormat: choices(exportFormats).default('GLB').volatile(),
  remoteConnectorRegion: choices(['off', ...taskRegions]).default('off'),
})

const defaultRegion = (config) => config?.defaultRegion?.get() ?? 'auto'

function getOptionalService(ctx, name) {
  if (!ctx || typeof ctx !== 'object') return undefined
  return typeof ctx.get === 'function' ? (ctx.get(name) ?? ctx[name]) : ctx[name]
}

function visibleToolNames(ctx, scope, toolSet) {
  const tools = getOptionalService(ctx, 'tools')
  if (!tools) return null
  if (typeof tools.definitions === 'function') {
    try {
      const defs = tools.definitions(scope, toolSet)
      if (Array.isArray(defs)) return new Set(defs.map(d => d?.name).filter(Boolean))
    } catch {}
  }
  if (typeof tools.schemas === 'function') {
    try {
      const schemas = tools.schemas(scope, toolSet)
      if (Array.isArray(schemas)) return new Set(schemas.map(s => s?.name).filter(Boolean))
    } catch {}
  }
  if (typeof tools.get === 'function') {
    const found = new Set()
    for (const probe of ['tripo', 'tripo_sign_in', 'tripo_task']) {
      try {
        if (tools.get(probe, scope, toolSet)) found.add(probe)
      } catch {}
    }
    return found
  }
  return null
}

/**
 * Build the adaptive `tripo:compose` system-prompt section so DSH sessions use
 * the non-blocking native `tripo` tool (`ctx.jobs` background streaming) and
 * fast editable `tripo-p2` topology by default.
 */
export function buildTripoComposeText(ctx, config, { scope, toolSet } = {}) {
  const names = visibleToolNames(ctx, scope, toolSet)
  if (names && toolSet && ![...names].some(n => n === 'tripo' || n.startsWith('tripo_'))) {
    return ''
  }
  const regionPref = defaultRegion(config)
  const formatPref = config?.exportFormat?.get?.() ?? 'GLB'
  return [
    '## Tripo 3D Creation (Non-Blocking Native Workflow)',
    '- Run Tripo commands through the native `tripo` tool (`args: [...]`, omitting the leading `tripo`), never via `tripo` or `npm install` in the shell. The plugin runs signed in as the user inside this workspace with sandbox-safe `TRIPO_HOME` isolation.',
    '- Non-blocking background execution: paid and long-running commands (`make`, `generate`, `model`, `anim`, `mesh`, `redo`, `batch`, `task watch`) launch as background DSH jobs (`status: "started"`, `jobId`) and immediately unblock the turn while streaming live percentage progress to the chat card and the right-sidebar **Tripo 3D** studio. Once `tripo` returns `status: "started"`, reply right away so the user can keep chatting or queue other work — never poll `tripo task get` in a loop and never resubmit while a background job is running; a completion notice arrives automatically when finished.',
    '- Pass a short `title` (2-5 words in the user\'s language naming the asset, such as `"wooden treasure chest"`) when submitting a generation or processing command so the live progress card and studio tab display a clear asset name.',
    '- Default fast editable topology (`tripo-p2`): for game assets, props, WebGL/AR previews, rigging-ready characters (`<= 100,000` faces), or general 3D requests without an explicit dense-sculpt requirement, pass `--model tripo-p2 -p pbr=false` (`P2-20260801`, clean 2-6 MB topology that generates and loads rapidly; use `tripo-p1` only when the user names or picks it as the lower-cost option). Choose dense H-series models (`--model tripo-v3.5` or `--model tripo-v3.1`) only when dense high-detail sculpts, 3D printing, or H-only features (`generate_parts` on `tripo-v3.5` / `tripo-v3.1`, or `smart_low_poly` on `tripo-v3.1`) are needed. Always pass `-p pbr=false` unless the user explicitly asks for PBR.',
    '- Paid commands run an automatic fast preflight and ask for user confirmation (or run immediately with cumulative 100-credit spend notices when the user sets the chat to Full access). If credentials are missing, call `tripo_sign_in` (never `tripo login`). Completed workspace `.glb` files open automatically in the right-sidebar **Tripo 3D** studio.',
    `- Current user creation preferences: default region = \`${regionPref}\`, preferred export format = \`${formatPref}\`.`,
  ].join('\n')
}

export function registerCreatorPrompt(ctx, config) {
  ctx.effect(() => ctx.systemPrompt.variable('tripo_default_region', () => defaultRegion(config)))
  ctx.effect(() => ctx.systemPrompt.variable('tripo_export_format', () => config?.exportFormat?.get() ?? 'GLB'))
  if (typeof ctx.systemPrompt?.section === 'function') {
    ctx.effect(() => ctx.systemPrompt.section({
      name: 'tripo:compose',
      order: 500,
      interpolate: false,
      text: (assembleCtx) => buildTripoComposeText(ctx, config, assembleCtx),
    }))
  }
}

export function registerCreatorConnection(ctx, config) {
  ctx.tools.register({
    name: 'tripo_connection',
    description: 'Check the active Tripo CLI account and region, or check a named CLI profile, without charging credits or changing credentials. Uses the Tripo default region when no region is specified.',
    parameters: { type: 'object', additionalProperties: false, properties: {
      region: { type: 'string', enum: taskRegions }, profile: { type: 'string' },
    } },
    output: {
      schema: { type: 'object', additionalProperties: false, required: ['status', 'expectedRegion'], properties: {
        status: { type: 'string', enum: ['connected', 'regionMismatch', 'unavailable'] },
        expectedRegion: { type: 'string', enum: defaultRegions },
        region: { type: 'string', enum: taskRegions }, profile: { type: 'string' },
      } },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
    },
    async execute({ region, profile }, exec) {
      if ((region !== undefined && !taskRegions.includes(region)) || (profile !== undefined && !isTaskProfile(profile))) {
        throw new Error('Choose a valid Tripo region and CLI profile.')
      }
      const expectedRegion = region ?? defaultRegion(config)
      const unavailable = { status: 'unavailable', expectedRegion }
      const query = createTripoQuery(ctx, exec)
      try {
        const { result, data } = await runTripo(ctx, query, ['whoami'], profile)
        if (result.exitCode !== 0 || !taskRegions.includes(data?.region) || !Number.isFinite(data.balance)) return unavailable
        const detected = resolveTripoProfile(data, data.region, profile)
        if (!detected) return unavailable
        return {
          status: expectedRegion === 'auto' || expectedRegion === data.region ? 'connected' : 'regionMismatch',
          expectedRegion, region: data.region, ...detected,
        }
      } catch {
        query.signal.throwIfAborted()
        return unavailable
      }
    },
  })
}
