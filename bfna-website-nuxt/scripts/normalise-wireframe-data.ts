/**
 * Build-time normaliser — wireframe snapshots → canonical `content/bf/**` JSON.
 *
 * Reads all six `src/assets/wireframe-data/*.json` snapshots READ-ONLY and writes one
 * JSON document per item under `content/bf/<collection>/<slug>.json`, plus the site
 * chrome (`MENUS`) as `src/assets/bf-data/menus.json` and its footer variant as
 * `src/assets/bf-data/footer-menus.json`.
 * Authored excerpts in `src/assets/content-overrides/insight-excerpts.json` fill
 * missing insight excerpts. Reviewed revisions apply only to an exact source match,
 * so subsequent CMS edits still take priority.
 *
 * Every synthesis `src/composables/useWfContent.ts` performs for these collections is
 * materialised here as a plain stored field, so `bf-*` components stay presentational
 * and the data composables only `queryCollection`. `useWfContent.ts` itself is NOT
 * modified — the `/wireframes/*` prototype keeps using it verbatim.
 *
 * Ported from `useWfContent.ts`:
 *   - `plain()`                 (l.272-277) — HTML strip + entity decode
 *   - `PENDING`                 (l.114)     → `pending: 'Q6' | 'Q7'`
 *   - `inProjectGrid`           (l.127-128) → `grid_eligible: boolean`
 *   - `GRID_ORDER` + `gridSort` (l.132-141) → `grid_order: number` (snapshot index as the
 *                                                fallback ordinal — gh#89)
 *   - `FEATURED_SLUGS`          (l.144)     → `featured: boolean`
 *   - `NAV_SLUGS`               (l.148)     → `nav: boolean`
 *   - programs `heading → name` (l.109-110), `legacy_workstreams` dropped; the
 *     snapshot's curated array position → `order: number` (gh#180)
 *   - `insights.json.featured` / `.retired_news` → booleans on the insight document
 *   - board predicate             (l.264)     → `board: boolean` on the person document
 *   - `MENUS`                     (l.153-186) → `src/assets/bf-data/menus.json`, plus the
 *                                                footer's own variant of that list as
 *                                                `src/assets/bf-data/footer-menus.json`
 * New (issue 07 Decisions): `Program.tagline` = first sentence of `intro`.
 *
 * Emitted field lists mirror the zod schemas of issue 09 (`bfInsights`, `bfProjects`,
 * `bfPrograms`, `bfPeople`, `bfPages`, `bfAnnouncements`) — that is what validates this
 * output; source fields issue 09 does not declare are dropped. `bfPages` is the one
 * full passthrough: all 19 source fields, `copy_source` and `legacy` included.
 *
 * Output is deterministic: fixed key order, no timestamps, no generated ids. Running
 * the script twice produces byte-identical files.
 *
 * Usage: `npm run data:normalise`
 *        `npx tsx scripts/normalise-wireframe-data.ts --check`  — assert only, writes nothing
 *
 * NULL-BOOLEAN ASSERTION (gh#140): every boolean flag listed in `BOOLEAN_FIELDS` must be a
 * real `true`/`false` in every emitted document. `--check` runs that assertion against the
 * files already on disk without regenerating them, and a normal writing run ends with the
 * same assertion, so `content/bf/**` and the schemas cannot drift apart unnoticed.
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// The canonical menu contracts (issue 02). Reused directly — the normaliser never
// redeclares a shared shape (BRIEF §5 rule 11). Type-only, so tsx erases it at runtime.
import type { Menu, MenuItem } from '../src/types/bf-contracts'

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SRC_DIR = join(appRoot, 'src', 'assets', 'wireframe-data')
const OUT_DIR = join(appRoot, 'content', 'bf')
const BF_DATA_DIR = join(appRoot, 'src', 'assets', 'bf-data')

// ---- shared helpers --------------------------------------------------------

/**
 * Verbatim port of `useWfContent.ts`'s `plain()` (l.272-277): strips HTML tags and
 * decodes the fixed entity set legacy Directus copy carries. Unmapped entities are
 * dropped, exactly as in the original.
 *
 * Applied to short display strings ONLY. `content` / `intro` body copy passes through
 * untouched — `wfProse` parses markdown-or-legacy-HTML itself, and flattening it here
 * would collapse block boundaries into run-on text.
 */
const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&nbsp;': ' ',
  '&rsquo;': '’',
  '&lsquo;': '‘',
  '&ldquo;': '“',
  '&rdquo;': '”',
  '&#8217;': '’',
  '&#8220;': '“',
  '&#8221;': '”',
  '&quot;': '"'
}

const plain = (s: string | null | undefined): string =>
  (s ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/&[a-z#0-9]+;/gi, m => ENTITIES[m.toLowerCase()] ?? '')
    .trim()

/** `plain()` that preserves the `null` of an absent source field. */
const plainOrNull = (s: unknown): string | null => {
  if (typeof s !== 'string') return null
  const out = plain(s)
  return out === '' ? null : out
}

const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)

/**
 * Every boolean flag this normaliser emits goes through here, and it NEVER returns
 * `null` (gh#140, promoted residual #139).
 *
 * The predecessor was `boolOrNull()`, which preserved the `null` of an absent source
 * flag. That looked faithful and was in fact a trap: `@nuxt/content` stores a nullable
 * boolean column in a shape its own `.where(field, '=', true)` predicate does not match,
 * so `queryCollection('bfProjects').where('external_only', '=', true).all()` returned
 * ZERO rows while `transponder-magazine.json` plainly carried `"external_only": true` —
 * an empty result set with no error. Non-nullable flags (`featured`, `nav`, `board`,
 * `retired_news`, `grid_eligible`) never had the problem.
 *
 * Collapsing the state loses nothing: `archived: null` and `archived: false` mean the
 * same thing to every consumer, and every consumer to date already tested truthiness
 * (`!i.archived`, `p.external_only`) rather than `=== null`. `isGridEligible()` reads
 * the RAW snapshot row, where `null` and `false` are equally falsy, so `grid_eligible`,
 * `nav` and the derived `menus.json` are provably unchanged by this.
 */
const boolFlag = (v: unknown): boolean =>
  (v === null || v === undefined ? false : Boolean(v))

const strArray = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []

const readSnapshot = <T>(file: string): T =>
  JSON.parse(readFileSync(join(SRC_DIR, file), 'utf8')) as T

/** Deterministic write: 2-space JSON + trailing newline, fixed key order. */
const writeDoc = (collection: string, fileStem: string, doc: unknown): void => {
  writeFileSync(join(OUT_DIR, collection, `${fileStem}.json`), `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
}

const resetCollection = (collection: string): void => {
  const dir = join(OUT_DIR, collection)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
}

/**
 * Unique file stem per document. `insights.json` carries two cross-collection
 * duplicate slugs (`graphic-images-autocrats-and-the-use-of-power`, `uncivil-war`, both
 * flagged `duplicate_of` in the snapshot); all rows are kept, so the nth occurrence in
 * snapshot order becomes `<slug>-<n>.json`.
 *
 * The `slug` FIELD now follows the stem (gh#151 / BF-218 F1). It used to keep the raw
 * source value, which made `slug` non-unique in a collection every consumer looks rows up
 * by: `bySlug()` silently returned whichever row the content database happened to yield
 * first, and `/wireframes/archive` rendered 255 hrefs for 256 archived items with no
 * error anywhere. The caller reads `.disambiguated` to learn that it happened and records
 * the slug that was collided with as `duplicate_of`, so the migration signal survives for
 * issue #57's redirect map instead of being inferred from a filename.
 */
interface Stem {
  /** The unique file stem — and, for the collections that adopt it, the `slug` field. */
  stem: string
  /** `true` when a collision forced a `-<n>` suffix, i.e. `stem !== slug`. */
  disambiguated: boolean
}

const makeStemFactory = () => {
  const used = new Set<string>()
  return (slug: string): Stem => {
    if (!used.has(slug)) {
      used.add(slug)
      return { stem: slug, disambiguated: false }
    }
    // Guard against a real slug that already looks like a disambiguated one
    // (e.g. `nord-stream-2` existing alongside a duplicated `nord-stream`).
    let n = 2
    while (used.has(`${slug}-${n}`)) n++
    used.add(`${slug}-${n}`)
    return { stem: `${slug}-${n}`, disambiguated: true }
  }
}

/**
 * Provenance pointer into the legacy Directus / contentful records, shared by insights and
 * projects (gh#151 / BF-218 F2). Mirrors `bfEntityLegacySchema` in `content.config.ts`:
 * five keys, `id` a string for contentful-sourced rows and a number for directus ones.
 *
 * Emitted as the snapshot object rather than flattened, for the reason issue 08 gave for
 * `bfPages.legacy`: the redirect map needs `source` + `type` + `id` together, and a
 * flattened `legacy_source` string throws away the pair that identifies the record.
 */
interface RawEntityLegacy {
  source: string | null
  type: string | null
  workstream: string | null
  product_type: string | null
  id: string | number | null
}

/**
 * Normalises a snapshot `legacy` object to the five declared keys in a fixed order.
 *
 * Written key-by-key rather than spread so that a sixth key appearing in a future snapshot
 * is dropped here — where the schema would reject it — instead of reaching
 * `@nuxt/content` and failing the build with a zod error two steps removed from the cause.
 * Fixed order also keeps the emitted JSON byte-stable across runs (the idempotence check).
 */
const toLegacy = (raw: RawEntityLegacy | null | undefined): RawEntityLegacy | null => {
  if (!raw || typeof raw !== 'object') return null
  return {
    source: strOrNull(raw.source),
    type: strOrNull(raw.type),
    workstream: strOrNull(raw.workstream),
    product_type: strOrNull(raw.product_type),
    id: typeof raw.id === 'string' || typeof raw.id === 'number' ? raw.id : null
  }
}

// ---- insights --------------------------------------------------------------

type InsightExcerpt = string | { original: string, text: string }

/** A string fills missing copy; a revision replaces only its known source text. */
const readInsightExcerpts = (): Record<string, InsightExcerpt> => {
  const value: unknown = JSON.parse(readFileSync(
    join(appRoot, 'src', 'assets', 'content-overrides', 'insight-excerpts.json'), 'utf8'
  ))
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('insight-excerpts.json must contain a slug-to-excerpt object')
  }
  const excerpts: Record<string, InsightExcerpt> = {}
  for (const [slug, excerpt] of Object.entries(value)) {
    const isPlainText = (text: unknown): text is string =>
      typeof text === 'string' && Boolean(text.trim()) && text === plain(text)
    if (isPlainText(excerpt)) {
      excerpts[slug] = excerpt
    } else if (excerpt && typeof excerpt === 'object'
      && isPlainText(excerpt.original) && isPlainText(excerpt.text)) {
      excerpts[slug] = { original: excerpt.original, text: excerpt.text }
    } else {
      throw new Error(`insight-excerpts.json: ${slug} must contain nonempty plain text`)
    }
  }
  return excerpts
}

const insightExcerpts = readInsightExcerpts()

interface InsightCardCover {
  source_image: string
  card_cover: string
}

/** Reviewed Directus cover links supplement the frozen migration snapshots. */
const insightCardCoverData: unknown = JSON.parse(readFileSync(
  join(appRoot, 'src', 'assets', 'content-overrides', 'insight-card-covers.json'), 'utf8'
))
if (!insightCardCoverData || typeof insightCardCoverData !== 'object' || Array.isArray(insightCardCoverData)) {
  throw new Error('insight-card-covers.json must contain a slug-to-cover object')
}
const insightCardCovers: Record<string, InsightCardCover> = {}
for (const [slug, cover] of Object.entries(insightCardCoverData)) {
  if (!cover || typeof cover !== 'object' || Array.isArray(cover)
    || typeof cover.source_image !== 'string' || !cover.source_image.trim()
    || typeof cover.card_cover !== 'string' || !cover.card_cover.trim()) {
    throw new Error(`insight-card-covers.json: invalid cover for ${slug}`)
  }
  insightCardCovers[slug] = { source_image: cover.source_image, card_cover: cover.card_cover }
}

const resolveInsightExcerpt = (slug: string, raw: string | null | undefined): string | null => {
  const source = plainOrNull(raw)
  const authored = insightExcerpts[slug]
  if (typeof authored === 'string') return source ?? authored
  return authored && source === authored.original ? authored.text : source
}

interface RawInsight {
  slug: string
  heading?: string | null
  subheading?: string | null
  excerpt?: string | null
  content?: string | null
  authors?: string[]
  image?: string | null
  card_cover?: string | null
  video_url?: string | null
  download?: string | null
  external_url?: string | null
  publish_date?: string | null
  format?: string | null
  program?: string | null
  projects?: string[]
  archived?: boolean | null
  evergreen?: boolean | null
  legacy?: RawEntityLegacy | null
  slug_note?: string | null
}

interface InsightsSnapshot {
  items: RawInsight[]
  featured: RawInsight[]
  retired_news: RawInsight[]
}

interface InsightDoc {
  slug: string
  heading: string | null
  subheading: string | null
  excerpt: string | null
  content: string | null
  image: string | null
  card_cover?: string | null
  video_url: string | null
  download: string | null
  external_url: string | null
  publish_date: string | null
  format: string | null
  program: string | null
  authors: string[]
  projects: string[]
  archived: boolean
  evergreen: boolean
  featured: boolean
  retired_news: boolean
  legacy: RawEntityLegacy | null
  /** Only on a document whose slug this run disambiguated — see `toInsightDoc`. */
  duplicate_of?: string
  /** Only on the two snapshot rows that carry the note. */
  slug_note?: string
}

/**
 * Source excerpts are `plain()`-cleaned. Missing excerpts use the reviewed, authored
 * map. Short-copy revisions match the original exactly; there is no automatic
 * body-text fallback, and a future source update takes precedence.
 * The frozen `/wireframes/*` prototype continues to use its original snapshots.
 */
const toInsightDoc = (
  raw: RawInsight,
  stem: Stem,
  flags: { featured: boolean, retired_news: boolean }
): InsightDoc => {
  const doc: InsightDoc = {
    // `slug` is the STEM, not `raw.slug` (gh#151 / F1). For 369 of the 371 documents those
    // are the same string; for the two collisions the stem is what makes the field unique,
    // and it is also what the file on disk is called, so a `bySlug()` lookup and a filename
    // can no longer disagree.
    slug: stem.stem,
    heading: plainOrNull(raw.heading),
    subheading: plainOrNull(raw.subheading),
    excerpt: resolveInsightExcerpt(stem.stem, raw.excerpt),
    content: strOrNull(raw.content),
    image: strOrNull(raw.image),
    video_url: strOrNull(raw.video_url),
    download: strOrNull(raw.download),
    external_url: strOrNull(raw.external_url),
    publish_date: strOrNull(raw.publish_date),
    format: strOrNull(raw.format),
    program: strOrNull(raw.program),
    authors: strArray(raw.authors),
    projects: strArray(raw.projects),
    archived: boolFlag(raw.archived),
    evergreen: boolFlag(raw.evergreen),
    featured: flags.featured,
    retired_news: flags.retired_news,
    legacy: toLegacy(raw.legacy)
  }
  // Appended rather than declared inline so the key is ABSENT — not `null` — on the 369
  // documents that have neither. `content.config.ts` declares both `.optional()`.
  if (stem.disambiguated) doc.duplicate_of = raw.slug
  // An explicit upstream value (including a deliberate null) wins. A source
  // image change invalidates the old derivative rather than reusing stale art.
  const cover = insightCardCovers[stem.stem]
  if ('card_cover' in raw) doc.card_cover = strOrNull(raw.card_cover)
  else if (cover?.source_image === raw.image) doc.card_cover = cover.card_cover
  const note = strOrNull(raw.slug_note)
  if (note !== null) doc.slug_note = note
  return doc
}

const normaliseInsights = (): number => {
  const snap = readSnapshot<InsightsSnapshot>('insights.json')
  const stem = makeStemFactory()

  const itemSlugs = new Set(snap.items.map(i => i.slug))
  const featuredSlugs = new Set(snap.featured.map(i => i.slug))
  const retiredSlugs = new Set(snap.retired_news.map(i => i.slug))

  const items = snap.items.map(raw => {
    const s = stem(raw.slug)
    return toInsightDoc(raw, s, {
      featured: featuredSlugs.has(raw.slug),
      retired_news: retiredSlugs.has(raw.slug)
    })
  })
  const canonicalItemSlugs = new Set(items.map(item => item.slug))
  for (const slug of Object.keys(insightExcerpts)) {
    if (!canonicalItemSlugs.has(slug)) {
      throw new Error(`insight-excerpts.json: unknown insight slug ${slug}`)
    }
  }
  for (const slug of Object.keys(insightCardCovers)) {
    if (!canonicalItemSlugs.has(slug)) {
      throw new Error(`insight-card-covers.json: unknown insight slug ${slug}`)
    }
  }

  // Validate before deleting any existing output. Highlight records cannot be targets.
  resetCollection('insights')
  let written = 0
  for (const item of items) {
    writeDoc('insights', item.slug, item)
    written++
  }

  // `featured` (8) and `retired_news` (9) are separate Directus-highlight records with
  // zero slug overlap with `items` — the homepage strip `useWfContent.highlights()`
  // renders. BRIEF §6 keeps them in `bfInsights` ("not separate collections"), so they
  // are emitted as additional documents carrying the boolean. See issue 07 Decisions.
  for (const raw of snap.featured) {
    if (itemSlugs.has(raw.slug)) continue
    const s = stem(raw.slug)
    writeDoc('insights', s.stem, toInsightDoc(raw, s, { featured: true, retired_news: false }))
    written++
  }
  for (const raw of snap.retired_news) {
    if (itemSlugs.has(raw.slug) || featuredSlugs.has(raw.slug)) continue
    const s = stem(raw.slug)
    writeDoc('insights', s.stem, toInsightDoc(raw, s, { featured: false, retired_news: true }))
    written++
  }
  return written
}

// ---- projects --------------------------------------------------------------

interface ProjectImageOverride {
  source_image: string | null
  image: string
  provenance: string
}

/** Reviewed artwork for projects added after the frozen migration snapshot. */
const projectImages: Record<string, ProjectImageOverride> = JSON.parse(readFileSync(
  join(appRoot, 'src', 'assets', 'content-overrides', 'project-images.json'), 'utf8'
))
for (const [slug, override] of Object.entries(projectImages)) {
  if (!override || (override.source_image !== null && typeof override.source_image !== 'string')
    || typeof override.image !== 'string' || !override.image.trim()
    || typeof override.provenance !== 'string' || !override.provenance.trim()) {
    throw new Error(`project-images.json: invalid image for ${slug}`)
  }
}

interface ProjectPodcast {
  title: string
  host: string | null
  source_note: string | null
  episodes: { title: string, description: string | null }[]
}

interface RawProject {
  slug: string
  heading?: string | null
  excerpt?: string | null
  description?: string | null
  kind?: string | null
  program?: string | null
  external_url?: string | null
  image?: string | null
  parent_project?: string | null
  archived?: boolean | null
  exclude_from_grid?: boolean | null
  external_only?: boolean | null
  microsite_cta?: string | null
  participation?: { title: string, ctas: string[] } | null
  podcast?: ProjectPodcast | null
  legacy?: RawEntityLegacy | null
  aka?: RawProjectAka[] | null
}

/**
 * A former slug of a project, with its own provenance record (gh#151 / BF-218 F2). Seven
 * of the 38 projects carry exactly one — a Directus record renamed at some point, whose
 * old URL issue #57's redirect map still has to resolve. Mirrors `bfProjectAkaSchema`.
 */
interface RawProjectAka {
  slug: string
  heading?: string | null
  legacy?: RawEntityLegacy | null
}

interface ProjectDoc {
  slug: string
  heading: string
  excerpt: string | null
  description: string | null
  kind: string | null
  program: string | null
  external_url: string | null
  image: string | null
  parent_project: string | null
  archived: boolean
  exclude_from_grid: boolean
  external_only: boolean
  featured: boolean
  nav: boolean
  grid_eligible: boolean
  grid_order: number
  microsite_cta: string | null
  participation: { title: string, ctas: string[] } | null
  podcast: ProjectPodcast | null
  pending?: string
  legacy: RawEntityLegacy | null
  /** Only on the 7 projects that were renamed; the other 31 omit the key. */
  aka?: { slug: string, heading: string | null, legacy: RawEntityLegacy | null }[]
}

/** Copy-pending chips — `useWfContent.ts:114`, verbatim. */
const PENDING: Record<string, string> = { 'transponder-magazine': 'Q6', 'bfna-documentaries': 'Q7' }

/** Client-specified program-grid ordering — `useWfContent.ts:132-135`, verbatim. */
const GRID_ORDER: Record<string, string[]> = {
  Democracy: ['graphic-images', 'city-solutions-series', 'how-to-fix-democracy', 'election-analysis'],
  'Future Leadership': ['the-bertelsmann-foundation-fellowship', 'summer-enrichment-series', 'leadership-in-action']
}

/** Homepage + nav curation — `useWfContent.ts:144` / `:148`, verbatim. */
const FEATURED_SLUGS = ['transatlantic-barometer', 'transatlantic-periscope', 'how-to-fix-democracy', 'the-bertelsmann-foundation-fellowship']
const NAV_SLUGS = ['transatlantic-barometer', 'transatlantic-periscope', 'range', 'how-to-fix-democracy', 'the-bertelsmann-foundation-fellowship']

/** `inProjectGrid` — `useWfContent.ts:127-128`, materialised as a stored flag. */
const isGridEligible = (p: RawProject): boolean =>
  !p.archived && !p.exclude_from_grid && !p.external_only && p.kind !== 'podcast'

/**
 * Offset for projects the client did not place. Larger than any conceivable
 * `GRID_ORDER` list, so every declared rank sorts ahead of every fallback.
 */
const GRID_ORDER_FALLBACK = 1_000_000

/**
 * `gridSort` rank — `useWfContent.ts:136-141`.
 *
 * Placed slugs get their declared rank. Everything else — an unlisted slug inside a
 * placed program, or *any* slug in a program with no declared order at all — gets
 * `GRID_ORDER_FALLBACK + <index in the snapshot's items array>`.
 *
 * The ordinal matters (gh#89, promoted residual of gh#21). `gridSort` leaned on a
 * *stable* sort: unlisted slugs all took `rank = order.length`, and unlisted programs
 * were returned untouched, so in both cases the ties resolved to the composable's own
 * input order — snapshot order. Per-file documents lose that: `queryCollection` hands
 * the composable file-stem (alphabetical) order, so a sentinel that ties would render
 * Transatlantic Relations & Global Challenges alphabetically where the wireframe
 * rendered it in snapshot order. Materialising the snapshot index as a real ordinal
 * carries the input order across the move, and needs nothing of the consumer —
 * `useBfProjects` still just sorts ascending on `grid_order`.
 */
const gridOrderOf = (p: RawProject, index: number): number => {
  const order = p.program ? GRID_ORDER[p.program] : undefined
  const i = order ? order.indexOf(p.slug) : -1
  return i === -1 ? GRID_ORDER_FALLBACK + index : i
}

const normaliseProjects = (): number => {
  const snap = readSnapshot<{ items: RawProject[] }>('projects.json')
  resetCollection('projects')
  const stem = makeStemFactory()

  for (const [index, raw] of snap.items.entries()) {
    const sourceImage = strOrNull(raw.image)
    const imageOverride = projectImages[raw.slug]
    const doc: ProjectDoc = {
      slug: raw.slug,
      heading: plainOrNull(raw.heading) ?? '',
      excerpt: plainOrNull(raw.excerpt),
      description: plainOrNull(raw.description),
      kind: strOrNull(raw.kind),
      program: strOrNull(raw.program),
      external_url: strOrNull(raw.external_url),
      image: imageOverride?.source_image === sourceImage ? imageOverride.image : sourceImage,
      parent_project: strOrNull(raw.parent_project),
      archived: boolFlag(raw.archived),
      exclude_from_grid: boolFlag(raw.exclude_from_grid),
      external_only: boolFlag(raw.external_only),
      featured: FEATURED_SLUGS.includes(raw.slug),
      nav: NAV_SLUGS.includes(raw.slug),
      grid_eligible: isGridEligible(raw),
      grid_order: gridOrderOf(raw, index),
      microsite_cta: strOrNull(raw.microsite_cta),
      participation: raw.participation ?? null,
      podcast: raw.podcast ?? null,
      legacy: toLegacy(raw.legacy)
    }
    if (PENDING[raw.slug]) doc.pending = PENDING[raw.slug]
    // Rebuilt key-by-key for the reason `toLegacy` is: a source key the schema does not
    // declare is dropped here rather than failing the build one step removed from its
    // cause. `heading` gets `plainOrNull` like every other short display string (#16).
    if (Array.isArray(raw.aka) && raw.aka.length > 0) {
      doc.aka = raw.aka.map(a => ({
        slug: a.slug,
        heading: plainOrNull(a.heading),
        legacy: toLegacy(a.legacy)
      }))
    }
    writeDoc('projects', stem(raw.slug).stem, doc)
  }
  return snap.items.length
}

// ---- programs --------------------------------------------------------------

interface RawProgram {
  slug: string
  heading?: string | null
  intro?: string | null
  image?: string | null
}

interface ProgramDoc {
  slug: string
  name: string
  tagline: string
  intro: string | null
  image: string | null
  order: number
}

/**
 * `Program.tagline` (issue 07 / 09 / 25 Decision): the first sentence of `intro`.
 * Sentence end = `.`/`!`/`?` followed by whitespace or end-of-paragraph; common
 * abbreviations (`U.S.`, `e.g.`, `Dr.`, …) are stepped over so they do not cut early.
 * Falls back to the whole first paragraph when no terminator is present.
 */
const ABBREVIATIONS = /(?:\b(?:[A-Z]|Mr|Mrs|Ms|Dr|Prof|St|vs|etc|e\.g|i\.e|approx|no|No|Jr|Sr|Inc|Ltd|Co|U\.S|U\.K|E\.U)\.)$/

const firstSentence = (intro: string | null | undefined): string => {
  const para = plain(intro).split(/\n{2,}/)[0]?.trim() ?? ''
  if (!para) return ''
  const terminator = /[.!?](?=\s|$)/g
  let match: RegExpExecArray | null
  while ((match = terminator.exec(para)) !== null) {
    const candidate = para.slice(0, match.index + 1)
    if (ABBREVIATIONS.test(candidate)) continue
    return candidate.trim()
  }
  return para
}

/**
 * `Program.order` (gh#180) — the snapshot's array position, 1-based.
 *
 * The three programs are a **curated** sequence: `programs.json` lists Democracy,
 * Transatlantic Relations & Global Challenges, Future Leadership, and every
 * wireframe surface that loops over them (`useWfContent`'s `PROGRAMS`) renders
 * them in that order because it reads the array itself. Per-file documents lose
 * it — `queryCollection` hands the composable file-stem (alphabetical) order, so
 * the home Programs band rendered Future Leadership second.
 *
 * Same fix as `grid_order` (gh#89): materialise the input order as a real stored
 * ordinal so it survives the move, and the consumer only ever sorts ascending on
 * it. 1-based because the value is read by humans in the emitted JSON; nothing
 * compares it to an index.
 */
const orderOf = (index: number): number => index + 1

/**
 * The client's chosen short line per program (Irene Braam, Dec 4 2026, answering
 * GGS's closeout items 3-6 in the "BFNA website" thread). It is shown under each
 * hub's title and on the home Focus Areas cards ("Use the same taglines as above"),
 * so all three cards carry a line of similar length. It replaces the derived first
 * sentence of `intro`; a program missing from this map keeps that derivation.
 */
const PROGRAM_TAGLINES: Readonly<Record<string, string>> = {
  democracy: 'Understanding the challenges facing democracy and the ideas shaping its future',
  'transatlantic-relations-global-challenges': 'Understanding global change and opportunities for transatlantic cooperation',
  'future-leadership': 'Building relationships for the next generation of transatlantic leadership'
}

const normalisePrograms = (): number => {
  const snap = readSnapshot<{ items: RawProgram[] }>('programs.json')
  resetCollection('programs')
  const stem = makeStemFactory()

  for (const [index, raw] of snap.items.entries()) {
    // `heading → name` and `legacy_workstreams` dropped — useWfContent.ts:109-110.
    const doc: ProgramDoc = {
      slug: raw.slug,
      name: plainOrNull(raw.heading) ?? '',
      tagline: PROGRAM_TAGLINES[raw.slug] ?? firstSentence(raw.intro),
      intro: strOrNull(raw.intro),
      image: strOrNull(raw.image),
      order: orderOf(index)
    }
    writeDoc('programs', stem(raw.slug).stem, doc)
  }
  return snap.items.length
}

// ---- people ----------------------------------------------------------------

interface RawPerson {
  slug: string
  name?: string | null
  job_title?: string | null
  bio?: string | null
  email?: string | null
  linkedin?: string | null
  twitter?: string | null
  image?: string | null
  board?: boolean | null
}

interface PersonDoc {
  slug: string
  name: string
  job_title: string | null
  bio: string | null
  email: string | null
  linkedin: string | null
  twitter: string | null
  image: string | null
  board: boolean
}

/**
 * `boardMembers` predicate — `useWfContent.ts:264`, ported verbatim and materialised
 * as a single resolved boolean. BOTH halves are load-bearing against the real data:
 *   - raw flag only:  `irene-braam` (job title "Executive Director" — no regex match,
 *                     but her snapshot record carries `board: true`)
 *   - regex only:     `liz-mohn` ("President of the Board of Directors"),
 *                     `stephen-f-szabo` ("Member of the Board of Directors"),
 *                     `wilhelm-friedrich-uhr` ("Executive Board and Chief Operating
 *                     Officer")
 * Dropping either half silently loses people from `/about#board`. The spec's prose
 * says 3; the predicate resolves 4 — the predicate is what the wireframe renders
 * today, so it wins. See issue 08 Decisions.
 *
 * !! `board` is NOT the complement of the Team list. `useWfContent.ts` runs two
 * INDEPENDENT predicates: `teamMembers` (l.266) is `!/board/i.test(job_title)` — the
 * regex half only — so `irene-braam` (raw flag, job title "Executive Director")
 * appears in BOTH Board and Team by design (l.261-262). A consumer that derives the
 * team list as `!p.board` silently drops her. Issue 09's `bfPeople` schema declares no
 * `team` field, so it is not emitted here; issue 13's `bfTeamMembers()` must keep the
 * job-title predicate until 09 declares one. See the residual issue linked from PR #80.
 */
const isBoardMember = (p: RawPerson): boolean => Boolean(p.board || /board/i.test(p.job_title ?? ''))

const normalisePeople = (): number => {
  // Top-level key is `people`, NOT `items` (BRIEF §6 / D3).
  const snap = readSnapshot<{ people: RawPerson[] }>('people.json')
  resetCollection('people')
  const stem = makeStemFactory()

  for (const raw of snap.people) {
    // `status`, `source` and `legacy` are dropped — issue 09's `bfPeople` schema does
    // not declare them, and #16 set the precedent that emitted fields follow 09.
    const doc: PersonDoc = {
      slug: raw.slug,
      name: plainOrNull(raw.name) ?? '',
      job_title: plainOrNull(raw.job_title),
      bio: strOrNull(raw.bio),
      email: strOrNull(raw.email),
      linkedin: strOrNull(raw.linkedin),
      twitter: strOrNull(raw.twitter),
      image: strOrNull(raw.image),
      board: isBoardMember(raw)
    }
    writeDoc('people', stem(raw.slug).stem, doc)
  }
  return snap.people.length
}

// ---- pages -----------------------------------------------------------------

/** `pages.json` carries a nested legacy provenance object, not a string. */
interface RawPageLegacy {
  source: string | null
  type: string | null
  workstream: string | null
  id: number | null
}

interface RawPage {
  slug: string
  heading?: string | null
  subheading?: string | null
  excerpt?: string | null
  description?: string | null
  authors?: string[]
  image?: string | null
  video_url?: string | null
  download?: string | null
  external_url?: string | null
  publish_date?: string | null
  bucket?: string | null
  format?: string | null
  kind?: string | null
  program?: string | null
  archived?: boolean | null
  evergreen?: boolean | null
  copy_source?: string | null
  legacy?: RawPageLegacy | null
}

interface PageDoc {
  slug: string
  heading: string | null
  subheading: string | null
  excerpt: string | null
  description: string | null
  authors: string[]
  image: string | null
  video_url: string | null
  download: string | null
  external_url: string | null
  publish_date: string | null
  bucket: string | null
  format: string | null
  kind: string | null
  program: string | null
  archived: boolean
  evergreen: boolean
  copy_source: string | null
  legacy: RawPageLegacy | null
}

/**
 * Full 19-field passthrough — no field dropped. Today's inline wireframe type reads
 * only `slug`/`heading`/`description`; the audit flagged that as the "needs a real
 * schema, 17 fields available" gap (01 §D/§F), so `copy_source` and `legacy` are
 * emitted too. `plain()` is applied to the short display strings only (#16's rule);
 * `description` is body copy and passes through byte-identical.
 */
const normalisePages = (): number => {
  const snap = readSnapshot<{ items: RawPage[] }>('pages.json')
  resetCollection('pages')
  const stem = makeStemFactory()

  for (const raw of snap.items) {
    const doc: PageDoc = {
      slug: raw.slug,
      heading: plainOrNull(raw.heading),
      subheading: plainOrNull(raw.subheading),
      excerpt: plainOrNull(raw.excerpt),
      description: strOrNull(raw.description),
      authors: strArray(raw.authors),
      image: strOrNull(raw.image),
      video_url: strOrNull(raw.video_url),
      download: strOrNull(raw.download),
      external_url: strOrNull(raw.external_url),
      publish_date: strOrNull(raw.publish_date),
      bucket: strOrNull(raw.bucket),
      format: strOrNull(raw.format),
      kind: strOrNull(raw.kind),
      program: strOrNull(raw.program),
      archived: boolFlag(raw.archived),
      evergreen: boolFlag(raw.evergreen),
      copy_source: strOrNull(raw.copy_source),
      legacy: raw.legacy ?? null
    }
    writeDoc('pages', stem(raw.slug).stem, doc)
  }
  return snap.items.length
}

// ---- announcements ---------------------------------------------------------

interface RawAnnouncement {
  status?: string | null
  url?: string | null
  message?: string | null
  heading?: string | null
  excerpt?: string | null
  workstream?: number | null
}

interface AnnouncementDoc {
  status: string | null
  url: string | null
  message: string | null
  heading: string | null
  excerpt: string | null
  workstream: number | null
}

/** Fixed stem: `announcements.json.items` is the Directus singleton, so exactly one. */
const ANNOUNCEMENT_STEM = 'announcement'

/**
 * `announcements.json.items` is a SINGLE OBJECT, not an array (BRIEF §6 / D3) — it is
 * a Directus singleton. One document is emitted under a fixed filename rather than a
 * file-per-item sweep. The Directus audit columns (`id`, `user_created`,
 * `date_created`, `user_updated`, `date_updated`) are dropped: issue 09's
 * `bfAnnouncements` schema declares none of them, and `@nuxt/content` mints its own id.
 * The `status === 'published'` gate stays in the composable (issue 13), per BRIEF §6.
 */
const normaliseAnnouncements = (): number => {
  const snap = readSnapshot<{ items: RawAnnouncement | null }>('announcements.json')
  resetCollection('announcements')
  const raw = snap.items
  // Guard the singleton shape explicitly: an array or a non-object would otherwise
  // resolve every field to `null` and still report 1 document, so `main()`'s
  // zero-document check would pass while an all-null file was written.
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    console.error('normalise-wireframe-data: announcements.json.items is not a singleton object')
    return 0
  }

  const doc: AnnouncementDoc = {
    status: strOrNull(raw.status),
    url: strOrNull(raw.url),
    message: plainOrNull(raw.message),
    heading: plainOrNull(raw.heading),
    excerpt: plainOrNull(raw.excerpt),
    workstream: typeof raw.workstream === 'number' ? raw.workstream : null
  }
  writeDoc('announcements', ANNOUNCEMENT_STEM, doc)
  return 1
}

// ---- menus (site chrome) ---------------------------------------------------

/**
 * `MENUS` is not a snapshot — it is a hardcoded constant in `useWfContent.ts:153-186`.
 * BRIEF §6 keeps the collection count at six by emitting it as a typed JSON module
 * instead of a seventh collection: `src/assets/bf-data/menus.json`, read by the layout
 * and passed as props to `bfNav` / `bfFooter` (D8 — nav and footer are presentational).
 *
 * The tree below is a VERBATIM port of the constant, `/wireframes/…` paths and all;
 * `deWireframe()` then re-roots every internal `to` in one auditable pass, because
 * menus.json serves the final `bf-*` site at `/` and not the wireframe prototype.
 * `href` targets are external and pass through untouched.
 */
// The lookahead covers `/wireframes`, `/wireframes/…`, and — should `MENUS` ever grow
// one — a query- or hash-only `/wireframes?x` / `/wireframes#x`, which would otherwise
// ship un-re-rooted and 404 on the `bf-*` site.
const WIREFRAME_PREFIX = /^\/wireframes(?=[/?#]|$)/

const deWireframe = (to: string): string => {
  const stripped = to.replace(WIREFRAME_PREFIX, '')
  return stripped === '' ? '/' : stripped
}

/** Fixed key order, and no key emitted for an absent optional — deterministic output. */
const menuItem = (item: MenuItem): MenuItem => {
  const out: MenuItem = { label: item.label }
  if (item.to !== undefined) out.to = deWireframe(item.to)
  if (item.href !== undefined) out.href = item.href
  if (item.external !== undefined) out.external = item.external
  if (item.strong !== undefined) out.strong = item.strong
  return out
}

const menuGroup = (menu: Menu): Menu => {
  const out: Menu = { label: menu.label }
  if (menu.items !== undefined) out.items = menu.items.map(menuItem)
  if (menu.to !== undefined) out.to = deWireframe(menu.to)
  if (menu.href !== undefined) out.href = menu.href
  if (menu.external !== undefined) out.external = menu.external
  return out
}

const buildMenus = (): Menu[] => {
  const programs = readSnapshot<{ items: RawProgram[] }>('programs.json').items
  const projects = readSnapshot<{ items: RawProject[] }>('projects.json').items

  // Same derivations the composable makes at l.109-110 / l.148 / l.127-128.
  const programEntries = programs.map(a => ({ slug: a.slug, name: plainOrNull(a.heading) ?? '' }))
  const navProjects = NAV_SLUGS
    .map(slug => projects.find(p => p.slug === slug))
    .filter((p): p is RawProject => Boolean(p))
    .filter(isGridEligible)
  const transponderUrl = projects.find(p => p.slug === 'transponder-magazine')?.external_url
    ?? '#transponder-magazine-url'

  const source: Menu[] = [
    { label: 'About', items: [
      { label: 'Mission', to: '/wireframes/about' },
      { label: 'Board of Directors', to: '/wireframes/about#board' },
      { label: 'Team', to: '/wireframes/about#team' },
      { label: 'Bertelsmann Stiftung', href: '#', external: true },
      { label: 'Contact', to: '/wireframes/about#contact' }
    ] },
    // "Focus Areas", not "Programs" (Irene, Dec 4 2026, GGS closeout item 7): the
    // label keeps the three areas apart from the Projects menu beside it.
    { label: 'Focus Areas', items: programEntries.map(a => ({ label: a.name, to: `/wireframes/${a.slug}` })) },
    { label: 'Projects', items: [
      // Only on-site, active projects link here — external_only products, podcasts and
      // archived rows are pruned so the menu tracks the data (Aug 4 mapping).
      ...navProjects.map(p => ({ label: plainOrNull(p.heading) ?? '', to: `/wireframes/projects/${p.slug}` })),
      { label: 'All Projects →', to: '/wireframes/projects', strong: true }
    ] },
    { label: 'Insights', items: [
      { label: 'All Insights', to: '/wireframes/insights' },
      { label: 'Articles', to: '/wireframes/insights?format=article' },
      { label: 'Reports', to: '/wireframes/insights?format=report' },
      { label: 'Videos', to: '/wireframes/insights?format=video' },
      { label: 'Infographics', to: '/wireframes/insights?format=infographic' },
      // Transponder Magazine lives under Insights. It is an external product, so the
      // link is its own site — PLACEHOLDER until Irene supplies the URL (Q6).
      { label: 'Transponder Magazine', href: transponderUrl, external: true },
      { label: 'Archive', to: '/wireframes/archive', strong: true }
    ] },
    // Pruned-nav plain buttons (BF-142): external links, no dropdowns, no landing pages.
    // NOTE: podcast-platform URL is a PLACEHOLDER — Irene to supply the real one.
    { label: 'Podcasts', href: '#podcast-platform-url', external: true },
    { label: 'Documentaries', href: 'https://bfnadocs.org', external: true }
  ]

  return source.map(menuGroup)
}

/**
 * The two destinations the FOOTER lifts out of their parent lists (BF footer round 3).
 *
 * In the footer's grid every top-level entry is a column, and an entry with no `items`
 * is a heading that is itself a link — which is what `Podcasts` and `Documentaries`
 * already are. "All Projects" and "Archive" are the two list items that behave like
 * those two (a whole section, not a sibling of the rows above them), so in the footer
 * they leave their lists and join that second row: at four columns it reads
 * Podcasts · Documentaries · All Projects · Archive, which puts All Projects directly
 * under Projects and Archive under Insights. The placement is grid auto-flow, not an
 * authored column — nothing in `Footer.vue` changes for this.
 *
 * **The nav is not touched.** `bfNav` keeps reading `menus.json`, where both entries
 * stay exactly where they are; this second list is the footer's alone, which is the
 * whole reason it is a second list rather than a reshape of the first.
 *
 * Matched by DESTINATION, never by label text or array position: the labels are copy
 * (one of them carries an arrow) and the positions move whenever the lists do, while
 * `/projects` and `/archive` are the routes themselves.
 *
 * Order here is the order they are appended in, so the emitted list is deterministic
 * regardless of where the two were found.
 */
const FOOTER_HOISTED: readonly string[] = ['/projects', '/archive']

/**
 * The trailing arrow on "All Projects →".
 *
 * It is part of the label string in `MENUS`, where it reads as "…and the rest of them"
 * at the foot of a list. A row-2 heading is not the end of a list and the other three
 * carry no arrow, so it comes off here — in the hoisted COPY only. The nav's label,
 * still in `menus.json`, keeps it.
 */
const TRAILING_ARROW = /\s*→\s*$/

/**
 * The footer's menu list: `menus` with the `FOOTER_HOISTED` destinations pulled out of
 * their parents and appended as heading-only entries (`label` + `to`, no `items`).
 *
 * Returns `[]` — the loud failure `main()` reports and exits non-zero on — when a
 * destination is not found, because the interesting failure is silent: a renamed route
 * would otherwise emit a footer that simply lacks a column, and nothing downstream
 * knows the column was meant to be there.
 *
 * `strong` is dropped with the rest of the `MenuItem` extras: it styles an emphasised
 * row inside a list, and these are headings now.
 */
const buildFooterMenus = (menus: Menu[]): Menu[] => {
  const hoisted = new Map<string, Menu>()

  const kept = menus.map((menu): Menu => {
    if (!menu.items) return menu
    const items = menu.items.filter((item) => {
      if (item.to === undefined || !FOOTER_HOISTED.includes(item.to)) return true
      hoisted.set(item.to, { label: item.label.replace(TRAILING_ARROW, ''), to: item.to })
      return false
    })
    return { ...menu, items }
  })

  const missing = FOOTER_HOISTED.filter(to => !hoisted.has(to))
  if (missing.length) {
    console.error(
      `normalise-wireframe-data: footer menus — no menu item points at ${missing.join(', ')};`
      + ' the footer\'s second row is built from those destinations, not from labels'
    )
    return []
  }

  return [...kept, ...FOOTER_HOISTED.map(to => hoisted.get(to)!)]
}

const normaliseMenus = (menus: Menu[]): number => {
  mkdirSync(BF_DATA_DIR, { recursive: true })
  // A bare array, so `src/assets/bf-data/menus.ts` can type it as `Menu[]` directly.
  writeFileSync(join(BF_DATA_DIR, 'menus.json'), `${JSON.stringify(menus, null, 2)}\n`, 'utf8')
  return menus.length
}

/**
 * The footer list, emitted as its own file beside `menus.json` and in the same shape —
 * a bare `Menu[]`, so `src/assets/bf-data/menus.ts` types it with the same annotation.
 *
 * Two files rather than one object with `nav` / `footer` keys: `menus.json` is consumed
 * as a bare array by the typed accessor, the composable and the layout, and turning it
 * into a wrapper object would rewrite all three to express a difference that only the
 * footer has. A sibling file leaves the nav's path through the codebase untouched, which
 * is also what makes "the nav is unchanged" checkable by diffing one generated file.
 */
const normaliseFooterMenus = (menus: Menu[]): number => {
  const footerMenus = buildFooterMenus(menus)
  if (!footerMenus.length) return 0
  mkdirSync(BF_DATA_DIR, { recursive: true })
  writeFileSync(
    join(BF_DATA_DIR, 'footer-menus.json'),
    `${JSON.stringify(footerMenus, null, 2)}\n`,
    'utf8'
  )
  return footerMenus.length
}

// ---- boolean-flag assertion (gh#140) ---------------------------------------

/**
 * Every boolean field the `bf*` zod schemas declare, per collection.
 *
 * This is the machine-readable half of the gh#140 contract: `content.config.ts` declares
 * each of these `z.boolean()` (never `.nullable()`, never `.optional()`), so a `null` or a
 * missing key here is a build-breaking schema violation — but only *after* someone runs
 * `nuxt generate`, and only with a zod error that does not say "this is the #139 trap
 * again". The assertion below says it in one line, and runs in a second rather than a
 * three-minute prerender.
 *
 * Keep in sync with `content.config.ts` when a flag is added to a collection — though
 * `findNullBooleans()` also INFERS flags from the data (any field that is a boolean on at
 * least one document must be a boolean on all of them), so a stale entry here degrades to
 * a slightly later failure rather than a silent pass. The declared list still matters for
 * the one case inference cannot see: a flag that is `null` on every row.
 */
const BOOLEAN_FIELDS: Record<string, string[]> = {
  insights: ['archived', 'evergreen', 'featured', 'retired_news'],
  projects: ['archived', 'exclude_from_grid', 'external_only', 'featured', 'nav', 'grid_eligible'],
  programs: [],
  people: ['board'],
  pages: ['archived', 'evergreen'],
  announcements: []
}

/**
 * Reads the emitted `content/bf/**` documents and reports every boolean flag that is not a
 * real `true`/`false`. Returns the human-readable violations; an empty array is a pass.
 *
 * Missing keys count as violations alongside explicit `null`s: an omitted flag reaches
 * `@nuxt/content` as `undefined`, which stores exactly like the `null` that broke #139.
 */
const findNullBooleans = (): string[] => {
  const problems: string[] = []
  for (const collection of Object.keys(BOOLEAN_FIELDS)) {
    const dir = join(OUT_DIR, collection)
    let files: string[]
    try {
      files = readdirSync(dir).filter(f => f.endsWith('.json')).sort()
    } catch {
      problems.push(`${collection}: directory is missing — run the normaliser`)
      continue
    }
    if (files.length === 0) {
      problems.push(`${collection}: no documents on disk`)
      continue
    }

    const docs = files.map(file => ({
      file,
      doc: JSON.parse(readFileSync(join(dir, file), 'utf8')) as Record<string, unknown>
    }))

    // The declared flags, PLUS every field that is a boolean on at least one document.
    // The second half is what keeps a `BOOLEAN_FIELDS` that has fallen behind
    // `content.config.ts` from silently under-asserting: a flag added to a collection is
    // caught by its own data the moment one document carries a real `true`/`false` and
    // another does not. The declared list is still needed for the case the inference
    // cannot see — a flag that is null on 100% of rows, which looks like no flag at all.
    const inferred = new Set(BOOLEAN_FIELDS[collection])
    for (const { doc } of docs) {
      for (const [key, value] of Object.entries(doc)) {
        if (typeof value === 'boolean') inferred.add(key)
      }
    }

    for (const { file, doc } of docs) {
      for (const field of [...inferred].sort()) {
        const value = doc[field]
        if (typeof value === 'boolean') continue
        problems.push(
          `${collection}/${file}: ${field} is ${value === undefined ? 'missing' : JSON.stringify(value)}, expected a boolean`
        )
      }
    }
  }
  return problems
}

/** Prints the verdict. Returns `true` on a pass. */
const reportBooleanFlags = (): boolean => {
  const problems = findNullBooleans()
  if (problems.length === 0) {
    const declared = Object.values(BOOLEAN_FIELDS).flat().length
    console.log(`boolean-flag check: OK — ${declared} declared flag columns (plus any inferred), no null/undefined values`)
    return true
  }
  console.error(`boolean-flag check: ${problems.length} violation(s) — a nullable boolean silently breaks queryCollection().where() (gh#140 / #139)`)
  for (const p of problems.slice(0, 20)) console.error(`  ${p}`)
  if (problems.length > 20) console.error(`  … and ${problems.length - 20} more`)
  return false
}

// ---- run -------------------------------------------------------------------

const main = (): void => {
  // `--check` asserts against what is already on disk and writes nothing, so CI and the
  // issue acceptance can run it without a snapshot round trip.
  if (process.argv.slice(2).includes('--check')) {
    if (!reportBooleanFlags()) process.exitCode = 1
    return
  }

  mkdirSync(OUT_DIR, { recursive: true })
  const counts = {
    insights: normaliseInsights(),
    projects: normaliseProjects(),
    programs: normalisePrograms(),
    people: normalisePeople(),
    pages: normalisePages(),
    announcements: normaliseAnnouncements()
  }
  // Built once and emitted twice: the footer list is the nav list with two entries
  // hoisted, so deriving it from the same array is what keeps the two in step.
  const menuList = buildMenus()
  const menus = normaliseMenus(menuList)
  const footerMenus = normaliseFooterMenus(menuList)

  console.log('normalise-wireframe-data → content/bf/')
  for (const [name, n] of Object.entries(counts)) console.log(`  ${name.padEnd(13)} ${n}`)
  console.log(`→ src/assets/bf-data/menus.json  ${menus} top-level menus`)
  console.log(`→ src/assets/bf-data/footer-menus.json  ${footerMenus} top-level menus`)

  const empty = Object.entries(counts).filter(([, n]) => !n).map(([name]) => name)
  const emptyChrome = [...(menus ? [] : ['menus']), ...(footerMenus ? [] : ['footer menus'])]
  if (empty.length || emptyChrome.length) {
    console.error(`normalise-wireframe-data: produced zero documents for ${[...empty, ...emptyChrome].join(', ')}`)
    process.exitCode = 1
  }

  // Same assertion `--check` runs, on the files just written — the writing path cannot
  // regress while the check path stays green.
  if (!reportBooleanFlags()) process.exitCode = 1
}

main()
