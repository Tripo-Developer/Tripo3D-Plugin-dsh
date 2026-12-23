/**
 * Normalize bundled `runTripo` shell command strings (POSIX and Windows PowerShell `& `
 * invocations of `cli-shim.js` with `--dsh-argv-b64` or direct arguments) to the canonical
 * `tripo ...` / `node -e ...` prefixes asserted by existing unit test mock shells.
 */
export function normalizeMockTripoCommand(command) {
  if (typeof command !== 'string') return command
  const b64Relay = /^(?:&\s+)?'[^']+'\s+'[^']*[/\\]cli-shim\.js'\s+--dsh-(?:argv|global)-b64\s+([A-Za-z0-9_-]+)$/.exec(command)
  if (b64Relay) return `node -e relay ${b64Relay[1]}`
  const nonLiteral = /^(?:&\s+)?'[^']+'\s+'[^']*[/\\]cli-shim\.js'\s+(.+)$/.exec(command)
  if (nonLiteral) return `tripo ${nonLiteral[1]}`
  const literal = /^(?:&\s+)?'[^']+'\s+(-e\s+.+)$/.exec(command)
  if (literal) return `node ${literal[1]}`
  return command
}
