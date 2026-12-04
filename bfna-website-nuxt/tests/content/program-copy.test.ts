import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect } from 'vitest'

/**
 * The client's copy choices on GGS's closeout items (Irene Braam, Dec 4 2026),
 * read from what the normaliser emitted. These lock the three program lines
 * (items 3-6: under each hub title and on the home cards) and the menu label
 * (item 7), so a later `npm run data:normalise` cannot quietly bring back the
 * derived first sentence or "Programs".
 */
const appRoot = resolve(__dirname, '../..')
const readJson = <T>(path: string): T =>
  JSON.parse(readFileSync(resolve(appRoot, path), 'utf8')) as T

describe('program taglines (Irene, Dec 4 2026)', () => {
  const cases: Array<[string, string]> = [
    ['democracy', 'Understanding the challenges facing democracy and the ideas shaping its future'],
    ['transatlantic-relations-global-challenges', 'Understanding global change and opportunities for transatlantic cooperation'],
    ['future-leadership', 'Building relationships for the next generation of transatlantic leadership']
  ]

  it.each(cases)('%s carries the chosen line', (slug, line) => {
    const doc = readJson<{ tagline: string }>(`content/bf/programs/${slug}.json`)
    expect(doc.tagline).toBe(line)
  })
})

describe('menu label for the three areas (Irene, Dec 4 2026)', () => {
  it.each(['src/assets/bf-data/menus.json', 'src/assets/bf-data/footer-menus.json'])(
    '%s says "Focus Areas", not "Programs"',
    (path) => {
      const labels = readJson<Array<{ label: string }>>(path).map(m => m.label)
      expect(labels).toContain('Focus Areas')
      expect(labels).not.toContain('Programs')
    }
  )
})
