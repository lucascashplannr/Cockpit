/**
 * The remote tools (core `remoteTools.ts`) are the engine's own verbs on a
 * repository on another machine. Drawn as those verbs, so a remote edit reads
 * as an edit and a remote command as a command, with the repository named.
 */
const AS: Record<string, string> = {
  mcp__cockpit__remote_read: 'Read',
  mcp__cockpit__remote_edit: 'Edit',
  mcp__cockpit__remote_write: 'Write',
  mcp__cockpit__remote_files: 'Glob',
  mcp__cockpit__remote_grep: 'Grep',
  mcp__cockpit__remote_run: 'Bash',
}

/** The local tool it is drawn as; the name itself for any other tool. */
export function asLocal(tool: string): string {
  return AS[tool] ?? tool
}

export function isRemoteTool(tool: string): boolean {
  return tool in AS
}

/** How a call is named to a person: `Bash on api` for a remote one, the tool's name otherwise. */
export function toolTitle(tool: string, input: Record<string, unknown> | undefined): string {
  if (!isRemoteTool(tool)) return tool
  const repo = typeof input?.repo === 'string' ? input.repo : ''
  return asLocal(tool) + (repo ? ' on ' + repo : '')
}
