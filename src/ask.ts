export interface RunConfig {
  model?: string
  concurrency: number
  roles: Record<string, string>
}

/** Reads "role=provider/model" pairs, comma or newline separated. */
export function parseRoles(text: string): Record<string, string> {
  const roles: Record<string, string> = {}
  for (const raw of text.split(/[,\n]/)) {
    const entry = raw.trim()
    if (!entry) continue
    const eq = entry.indexOf("=")
    if (eq < 1) throw new Error(`role must be "role=provider/model": ${entry}`)
    const role = entry.slice(0, eq).trim()
    const model = entry.slice(eq + 1).trim()
    if (!model.includes("/")) throw new Error(`role "${role}" needs a "provider/model" value: ${model}`)
    roles[role] = model
  }
  return roles
}
