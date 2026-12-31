/**
 * Picnic recipe references and lists.
 *
 * Picnic models recipes as "selling groups": a recipe id IS a `selling_group_id`. The cookbook
 * (`GET /pages/cookbook-page-content`) and the category pages are Fusion (PML) pages, parsed here.
 *
 * Cookbook tiles carry a typed `segment_type` (SAVED_RECIPES,
 * USER_DEFINED_RECIPES, NEW_RECIPES, …) used to group recipes by tab.
 */

/** A single recipe entry from the cookbook / recipe overview. */
export interface RecipeListItem {
  recipeId: string
  name: string | null
  imageUrl: string | null
  /** Cookbook segments the recipe belongs to (e.g. ["SAVED_RECIPES"]). */
  segments: string[]
}

// ── Recipe ID resolution ─────────────────────────────────────────────────────

// A recipe id (selling_group_id) is 24 hex chars for catalog recipes and 32 for
// the user's own (user-defined) recipes.
const RECIPE_ID_RE = /^[a-f0-9]{24,32}$/
// A recipe id as a URL path segment (DE rezepte / NL recepten / FR recettes).
const RECIPE_ID_IN_URL_RE = /\/([a-f0-9]{24,32})(?:[/?#]|$)/
// `selling_group_id=<id>` (or the legacy `recipe_id=<id>`) in a deep link.
const ID_PARAM_RE = /(?:selling_group_id|recipe_id)=([a-f0-9]{24,32})/
// Any recipe id reference, used when grouping cookbook tiles by segment.
const ANY_ID_REF_RE = /(?:selling_group_id|recipe_id|recipeIds)=([a-f0-9]{24,32})/g

const RECIPE_PATH_BY_COUNTRY: Record<string, string> = {
  NL: "recepten",
  DE: "rezepte",
  FR: "recettes",
}

/**
 * Build the canonical picnic.app recipe URL for a given country and recipe ID.
 * Falls back to a neutral `recipes` path segment for unknown country codes.
 */
export function buildRecipeSourceUrl(countryCode: string, recipeId: string): string {
  const segment = RECIPE_PATH_BY_COUNTRY[countryCode.toUpperCase()] ?? "recipes"
  return `https://picnic.app/${countryCode.toLowerCase()}/${segment}/${recipeId}`
}

const ALLOWED_SHARE_HOSTS = new Set(["picnic.app"])

function isAllowedShareHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return ALLOWED_SHARE_HOSTS.has(host) || host.endsWith(".picnic.app")
}

function assertAllowedShareUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`Not a valid recipe URL: ${raw}`)
  }
  if (url.protocol !== "https:") {
    throw new Error(`Refusing to resolve a non-https recipe URL: ${raw}`)
  }
  if (!isAllowedShareHost(url.hostname)) {
    throw new Error(`Refusing to resolve a recipe URL outside picnic.app: ${url.hostname}`)
  }
  return url
}

const MAX_SHARE_REDIRECTS = 5

/**
 * Follow a share link's HTTP redirects one hop at a time, checking every target host before
 * requesting it. With `redirect: "follow"` the runtime would already have sent a request to an
 * off-domain target by the time its final URL could be checked.
 */
async function followShareRedirects(start: URL): Promise<URL> {
  let current = start
  for (let hop = 0; hop <= MAX_SHARE_REDIRECTS; hop++) {
    const res = await fetch(current.href, { method: "HEAD", redirect: "manual" })
    const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null
    if (!location) return current

    const next = new URL(location, current)
    if (!isAllowedShareHost(next.hostname)) {
      throw new Error(
        `Recipe share link redirected off picnic.app to ${next.hostname}; refusing to follow`,
      )
    }
    if (next.protocol !== "https:") {
      throw new Error(`Recipe share link redirected to non-https ${next.href}; refusing to follow`)
    }
    current = next
  }
  throw new Error(`Recipe share link exceeded ${MAX_SHARE_REDIRECTS} redirects`)
}

/**
 * Resolve a Picnic recipe URL (any format) or bare recipe id to a 24-char hex
 * recipe id (a selling_group_id). The redirect-following request for short
 * share links is restricted to `picnic.app` hosts over HTTPS (host checked
 * before every redirect hop) so it cannot be steered at arbitrary/internal hosts.
 */
export async function resolveRecipeId(input: string): Promise<string> {
  const trimmed = input.trim()

  if (RECIPE_ID_RE.test(trimmed)) return trimmed

  const longMatch = trimmed.match(RECIPE_ID_IN_URL_RE)
  if (longMatch) return longMatch[1]

  const paramMatch = trimmed.match(ID_PARAM_RE)
  if (paramMatch) return paramMatch[1]

  if (/^https?:\/\//i.test(trimmed)) {
    const finalUrl = await followShareRedirects(assertAllowedShareUrl(trimmed))
    const resolvedMatch = finalUrl.href.match(RECIPE_ID_IN_URL_RE) ?? finalUrl.href.match(ID_PARAM_RE)
    if (resolvedMatch) return resolvedMatch[1]
  }

  throw new Error(`Cannot extract a Picnic recipe id from: ${input}`)
}

// ── Shared helpers ───────────────────────────────────────────────────────────

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Object keys carrying actions/analytics/fallback UI rather than content. */
const SKIP_KEYS = new Set([
  "analytics",
  "tracking_attributes",
  "loadingConfig",
  "errorConfig",
  "placeholder",
  "fallbackSource",
  "presets",
  "viewabilityListeners",
])

/** Strip Picnic colour markup, markdown action links and emphasis from a line. */
export function cleanLine(line: string): string {
  return line
    .replace(/#\(#[0-9a-fA-F]{6}\)/g, "")
    .replace(/\[([^\]]+)\]\((?:action|app|https?):\/\/[^)]*\)/g, "$1")
    .replace(/^\s*#{1,6}\s+/, "")
    .replace(/^\s*[-*+]\s+/, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
}

const TIME_RE = /\b\d+\s*min\b/i
const SERVINGS_RE = /\b(portion(en|s)?|porties|personen|personnes?)\b|\b\d+\s*pers\b/i

export function buildImageUrl(
  imageId: string | null,
  namespace: string | null,
  imageBaseUrl?: string,
): string | null {
  if (!imageId || !imageBaseUrl) return null
  const path = namespace && !imageId.includes("/") ? `${namespace}/${imageId}` : imageId
  return `${imageBaseUrl.replace(/\/$/, "")}/${path}/large.png`
}

export interface ParseRecipeOptions {
  /** Base for recipe image URLs, e.g. `https://storefront-prod.de…/static/images`. */
  imageBaseUrl?: string
}

// ── Cookbook list parsing (grouped by segment) ───────────────────────────────

function findSegmentType(analytics: unknown): string | null {
  const match = JSON.stringify(analytics).match(/"segment_type"\s*:\s*"([^"]+)"/)
  return match ? match[1] : null
}

/**
 * Map every recipe id in a cookbook page to the set of segment types it belongs
 * to (SAVED_RECIPES, USER_DEFINED_RECIPES, NEW_RECIPES, …). Segment membership
 * lives in the `segment_type` analytics on each tile/shelf, alongside the
 * recipe's `selling_group_id` (single tiles) or `recipeIds` list (see-more).
 */
function collectSegmentsById(page: unknown): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>()
  const add = (id: string, seg: string): void => {
    const existing = map.get(id)
    if (existing) existing.add(seg)
    else map.set(id, new Set([seg]))
  }
  const visit = (n: unknown): void => {
    if (Array.isArray(n)) {
      for (const x of n) visit(x)
      return
    }
    if (!isRecord(n)) return
    if (n.analytics !== undefined) {
      const seg = findSegmentType(n.analytics)
      if (seg) {
        for (const m of JSON.stringify(n).matchAll(ANY_ID_REF_RE)) add(m[1], seg)
        return
      }
    }
    for (const [key, v] of Object.entries(n)) {
      if (key === "analytics" || SKIP_KEYS.has(key)) continue
      if (isRecord(v) || Array.isArray(v)) visit(v)
    }
  }
  visit(page)
  return map
}

function findLinkedRecipeId(node: unknown, depth: number): string | null {
  if (depth > 8 || node === null || node === undefined) return null
  if (typeof node === "string") {
    const m = node.match(ID_PARAM_RE)
    return m ? m[1] : null
  }
  if (Array.isArray(node)) {
    for (const child of node) {
      const id = findLinkedRecipeId(child, depth + 1)
      if (id) return id
    }
    return null
  }
  if (!isRecord(node)) return null
  for (const v of Object.values(node)) {
    const id = findLinkedRecipeId(v, depth + 1)
    if (id) return id
  }
  return null
}

/** Longest free-text RICH_TEXT line under a node (the recipe name, not a tag). */
function firstRecipeNameIn(node: unknown): string | null {
  const labels = new Set(["hinzufügen", "nicht alles vorrätig", "add", "toevoegen", "ajouter"])
  let best: string | null = null
  const visit = (n: unknown): void => {
    if (Array.isArray(n)) {
      for (const x of n) visit(x)
      return
    }
    if (!isRecord(n)) return
    if (n.type === "RICH_TEXT" && typeof n.markdown === "string") {
      for (const raw of n.markdown.split("\n")) {
        const v = cleanLine(raw)
        if (
          v.length > 6 &&
          v.length <= 90 &&
          !labels.has(v.toLowerCase()) &&
          !TIME_RE.test(v) &&
          !SERVINGS_RE.test(v) &&
          (best === null || v.length > best.length)
        ) {
          best = v
        }
      }
    }
    for (const [key, v] of Object.entries(n)) {
      if (key === "onPress" || SKIP_KEYS.has(key)) continue
      if (isRecord(v) || Array.isArray(v)) visit(v)
    }
  }
  visit(node)
  return best
}

function firstImageIn(node: unknown): { id: string; namespace: string | null } | null {
  let found: { id: string; namespace: string | null } | null = null
  const visit = (n: unknown): void => {
    if (found) return
    if (Array.isArray(n)) {
      for (const x of n) visit(x)
      return
    }
    if (!isRecord(n)) return
    if (n.type === "IMAGE" && isRecord(n.source) && typeof n.source.id === "string") {
      const ns = typeof n.source.namespace === "string" ? n.source.namespace : null
      found = { id: n.source.id, namespace: ns }
      return
    }
    for (const [key, v] of Object.entries(n)) {
      if (key === "onPress" || SKIP_KEYS.has(key)) continue
      if (isRecord(v) || Array.isArray(v)) visit(v)
    }
  }
  visit(node)
  return found
}

function hasRecipeTileAnalytics(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(hasRecipeTileAnalytics)
  if (!isRecord(node)) return false
  // `recipe_tile` is a catalog tile; `recipe_tile_mini` is a user-defined-recipe tile.
  if (node.type === "recipe_tile" || node.type === "recipe_tile_mini") return true
  return Object.values(node).some(hasRecipeTileAnalytics)
}

// Recipe names are also carried in `recipe` analytics contexts
// ({recipe_id, recipe_name}) — the reliable source for user-defined recipes,
// whose name is only present there (often inside an EXPRESSION string), not as
// a rendered RICH_TEXT tile.
const RECIPE_NAME_CONTEXT_RE =
  /"recipe_id"\s*:\s*"([a-f0-9]{24,32})"[\s\S]{0,160}?"recipe_name"\s*:\s*"([^"]+)"/g

function collectRecipeNames(page: unknown): Map<string, string> {
  const map = new Map<string, string>()
  const visit = (n: unknown): void => {
    if (typeof n === "string") {
      for (const m of n.matchAll(RECIPE_NAME_CONTEXT_RE)) if (!map.has(m[1])) map.set(m[1], m[2])
      return
    }
    if (Array.isArray(n)) {
      for (const x of n) visit(x)
      return
    }
    if (!isRecord(n)) return
    if (
      typeof n.recipe_id === "string" &&
      typeof n.recipe_name === "string" &&
      !map.has(n.recipe_id)
    ) {
      map.set(n.recipe_id, n.recipe_name)
    }
    for (const v of Object.values(n)) visit(v)
  }
  visit(page)
  return map
}

/** Collect rendered recipe tiles → name/image by recipe id. */
function collectTileInfo(
  page: unknown,
  opts: ParseRecipeOptions,
): Map<string, { name: string | null; imageUrl: string | null }> {
  const info = new Map<string, { name: string | null; imageUrl: string | null }>()
  const visit = (n: unknown): void => {
    if (Array.isArray(n)) {
      for (const x of n) visit(x)
      return
    }
    if (!isRecord(n)) return
    if (n.analytics !== undefined && hasRecipeTileAnalytics(n.analytics)) {
      const recipeId = findLinkedRecipeId(n, 0)
      if (recipeId && !info.has(recipeId)) {
        const img = firstImageIn(n)
        info.set(recipeId, {
          name: firstRecipeNameIn(n),
          imageUrl: img ? buildImageUrl(img.id, img.namespace, opts.imageBaseUrl) : null,
        })
      }
      return
    }
    for (const [key, v] of Object.entries(n)) {
      if (SKIP_KEYS.has(key)) continue
      if (isRecord(v) || Array.isArray(v)) visit(v)
    }
  }
  visit(page)
  return info
}

/**
 * Parse a cookbook / recipe-overview page into a flat list of recipe entries,
 * each tagged with the cookbook segments it belongs to. Names and images come
 * from the rendered tiles; recipes that exist only in a segment list (e.g.
 * saved/own recipes not currently rendered) are still included, without a name.
 */
export function parseRecipeList(page: unknown, opts: ParseRecipeOptions = {}): RecipeListItem[] {
  const segById = collectSegmentsById(page)
  const tileInfo = collectTileInfo(page, opts)
  const names = collectRecipeNames(page)
  const out: RecipeListItem[] = []
  const seen = new Set<string>()

  for (const [id, segs] of segById) {
    seen.add(id)
    const info = tileInfo.get(id)
    out.push({
      recipeId: id,
      name: info?.name ?? names.get(id) ?? null,
      imageUrl: info?.imageUrl ?? null,
      segments: [...segs],
    })
  }
  for (const [id, info] of tileInfo) {
    if (seen.has(id)) continue
    out.push({ recipeId: id, name: info.name ?? names.get(id) ?? null, imageUrl: info.imageUrl, segments: [] })
  }
  return out
}
