export interface RunConfig {
  model?: string
  concurrency: number
  roles: Record<string, string>
}

/** Collapses a provider repeated in the model id ("a/a/m" -> "a/m"), the paste
 * error the model makes when it copies "provider/model" next to the provider. */
export function normalizeModel(text: string): string {
  const [ref, variant] = text.trim().split("#", 2)
  const parts = ref.split("/")
  while (parts.length > 2 && parts[0] === parts[1]) parts.shift()
  return parts.join("/") + (variant ? `#${variant}` : "")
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
    const model = normalizeModel(entry.slice(eq + 1).trim())
    if (!model.includes("/")) throw new Error(`role "${role}" needs a "provider/model" value: ${model}`)
    roles[role] = model
  }
  return roles
}
