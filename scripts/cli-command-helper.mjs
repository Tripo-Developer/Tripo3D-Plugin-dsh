/**
 * Normalize bundled `runTripo` shell command strings (`'<node>' '<cli-shim.js>' ...`
 * and `'<node>' -e ...`) to the canonical `tripo ...` / `node -e ...` prefixes asserted
 * by existing unit test mock shells, while verifying that the bundled shim path is used.
 */
export function normalizeMockTripoCommand(command) {
  if (typeof command !== 'string') return command
  const nonLiteral = /^'[^']+'\s+'[^']*[/\\]cli-shim\.js'\s+(.+)$/.exec(command)
  if (nonLiteral) return `tripo ${nonLiteral[1]}`
  const literal = /^'[^']+'\s+(-e\s+.+)$/.exec(command)
  if (literal) return `node ${literal[1]}`
  return command
}
