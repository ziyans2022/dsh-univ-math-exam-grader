/**
 * dsh-univ-math-exam-grader — registers the bundled `grade-university-exam`
 * skill (v2.12.0) on the DeepSeek Harness skill registry (`ctx.skills`).
 *
 * The grading tools themselves come from the bundled local MCP server
 * (`dist/mcp/server.js`), mounted by `cordis.patch.yml` through
 * `@deepseek-ai/dsh-mcp-client` as `mcp__univ-math-exam-grader__<tool>`.
 * The skill body comes from `skills/grade-university-exam/SKILL.md` and is
 * resolved on demand through `resourceBase`.
 */
import { readFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-univ-math-exam-grader'
export const inject = ['skills']

export const SKILL = 'grade-university-exam'

/**
 * Split the leading YAML frontmatter off a `SKILL.md`.
 * @param {string} raw - full file contents.
 * @returns {{ block: string, body: string }} frontmatter block and remaining body.
 */
export function splitFrontmatter(raw) {
  const text = raw.replace(/^\uFEFF/u, '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text)
  if (match?.[1] === undefined) {
    throw new Error(`${name}: skills/${SKILL}/SKILL.md has no YAML frontmatter`)
  }
  return { block: match[1], body: text.slice(match[0].length) }
}

/**
 * Read one top-level scalar from a frontmatter block.
 * @param {string} block - frontmatter text without the delimiters.
 * @param {string} key - top-level key to read.
 * @returns {string | undefined} the scalar, with YAML quoting removed.
 */
export function frontmatterValue(block, key) {
  const line = new RegExp(`^${key}:[ \t]*(.*)$`, 'mu').exec(block)
  if (line?.[1] === undefined) return undefined
  const value = line[1].trim()
  if (value.startsWith('"')) {
    try {
      return JSON.parse(value)
    } catch {
      return value.slice(1, -1)
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'")
  return value
}

/**
 * Read and validate the bundled skill.
 * @returns {{ directory: string, description: string, content: string }}
 */
export function loadSkill() {
  const directory = fileURLToPath(new URL(`./skills/${SKILL}/`, import.meta.url))
  const raw = readFileSync(join(directory, 'SKILL.md'), 'utf8')
  const { block, body } = splitFrontmatter(raw)
  const declared = frontmatterValue(block, 'name')
  if (declared !== SKILL) {
    throw new Error(`${name}: SKILL.md declares name ${JSON.stringify(declared)}, expected ${SKILL}`)
  }
  const description = frontmatterValue(block, 'description')?.trim()
  if (!description) {
    throw new Error(`${name}: skills/${SKILL}/SKILL.md has no description`)
  }
  return { directory, description, content: body.trim() }
}

/**
 * Register the bundled skill for the lifetime of this plugin.
 * @param {import('@deepseek-ai/cordis').Context} ctx - context carrying the skill registry.
 */
export function apply(ctx) {
  const { directory, description, content } = loadSkill()
  ctx.skills.register({
    name: SKILL,
    description,
    content,
    source: 'plugin',
    provider: name,
    resourceBase: { kind: 'directory', path: directory.split(sep).join('/') },
  })
}
