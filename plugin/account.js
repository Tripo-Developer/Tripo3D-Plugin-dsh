// Host-side account hosting RPC (`remote.tripoAccount`) for the Plugin Details
// Settings tab (`plugins.bundle.config`) and the Right-Sidebar Studio header.
//
// Keeps API keys strictly on the Host (`~/.tripo/config.json` with mode 0600) so
// raw `tsk_...` secrets never enter LLM conversation prompts or workspace files.
import {
  inspectHostTripoAccount,
  saveHostTripoApiKey,
  saveHostTripoProxy,
  signInOnHost,
  signOutHostTripoAccount,
} from './shell-env.js'
import { accountEndpoints, accountRemotePackage, taskRegions } from './workspace.js'

function preferredRegionFromConfig(config, explicitRegion) {
  if (taskRegions.includes(explicitRegion)) return explicitRegion
  const configured = config?.defaultRegion?.get?.() ?? config?.defaultRegion
  return taskRegions.includes(configured) ? configured : undefined
}

export function registerAccountRemote(ctx, config, options = {}) {
  const namespace = 'tripoAccount'
  const handler = {
    async status(input, signal) {
      signal?.throwIfAborted?.()
      const region = preferredRegionFromConfig(config, input?.region)
      return await inspectHostTripoAccount({
        region,
        profile: input?.profile,
        runner: options.runner,
        signal,
      })
    },
    async signIn(input, signal) {
      signal?.throwIfAborted?.()
      const region = preferredRegionFromConfig(config, input?.region) ?? 'cn'
      return await signInOnHost({
        region,
        profile: input?.profile,
        runner: options.runner,
        signal,
      })
    },
    async saveKey(input, signal) {
      signal?.throwIfAborted?.()
      return await saveHostTripoApiKey({
        region: input?.region,
        apiKey: input?.apiKey,
        profile: input?.profile,
        runner: options.runner,
        signal,
      })
    },
    async setProxy(input, signal) {
      signal?.throwIfAborted?.()
      const region = preferredRegionFromConfig(config, input?.region)
      return await saveHostTripoProxy({
        proxyUrl: input?.proxyUrl,
        region,
        profile: input?.profile,
        runner: options.runner,
        signal,
      })
    },
    async signOut(input, signal) {
      signal?.throwIfAborted?.()
      return await signOutHostTripoAccount({
        profile: input?.profile,
        runner: options.runner,
        signal,
      })
    },
  }
  handler.typertRemote = { service: handler, serviceKey: namespace, namespace }
  ctx.provide(namespace, handler)
  ctx.typert.register({
    package: accountRemotePackage,
    face: 'host',
    schemas: [],
    invocations: accountEndpoints,
  })
}
