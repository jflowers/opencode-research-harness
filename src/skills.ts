import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

/** The skills this package ships, at the package root next to src/. */
export const SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "skills")

/**
 * Adds the bundled skills directory to opencode's `skills.paths`, so the
 * skills load wherever the plugin does (npm or a checkout) with nothing to
 * link into ~/.config/opencode. The plugin SDK's Config type doesn't declare
 * `skills` yet, but opencode reads it at runtime.
 */
export function registerSkills(config: object, dir: string = SKILLS_DIR): void {
  const cfg = config as { skills?: { paths?: string[] } }
  cfg.skills ??= {}
  cfg.skills.paths ??= []
  if (!cfg.skills.paths.includes(dir)) cfg.skills.paths.push(dir)
}

export interface BundledSkill {
  id: string
  name: string
  description?: string
  /** Absolute path of the SKILL.md. */
  path: string
  /** The body after the frontmatter. */
  content: string
}

/**
 * The bundled skills as OpenCode v2's skill editor takes them. v2 has no
 * `skills.paths` config transform, so the plugin adds each skill itself.
 * Each `<dir>/<name>/SKILL.md` gives `name` and `description` from its
 * frontmatter; the body is the content.
 */
export function bundledSkills(dir: string = SKILLS_DIR): BundledSkill[] {
  if (!existsSync(dir)) return []
  const out: BundledSkill[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const path = join(dir, entry.name, "SKILL.md")
    if (!existsSync(path)) continue
    const text = readFileSync(path, "utf8")
    const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
    const field = (key: string) => m?.[1]?.match(new RegExp(`^${key}:\\s*(.+)$`, "m"))?.[1]?.trim()
    const name = field("name") ?? entry.name
    out.push({ id: name, name, description: field("description"), path, content: m ? text.slice(m[0].length) : text })
  }
  return out
}
