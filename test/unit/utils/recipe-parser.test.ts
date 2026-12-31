import { describe, it, expect, vi, afterEach } from "vitest"
import {
  resolveRecipeId,
  parseRecipeList,
  buildRecipeSourceUrl,
} from "../../../src/utils/recipe-parser.js"

const RECIPE_ID = "0123456789abcdef01234567"
// User-defined recipe ids are 32 hex chars (catalog recipe ids are 24).
const OWN_ID = "fedcba9876543210fedcba9876543210"
const NEW_ID = "aaaaaaaaaaaaaaaaaaaaaaaa"
const IMAGE_BASE = "https://cdn.example/static/images"

function richText(markdown: string) {
  return { type: "RICH_TEXT", markdown }
}

describe("resolveRecipeId", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("returns a bare recipe id unchanged (24- or 32-char)", async () => {
    await expect(resolveRecipeId(`  ${RECIPE_ID}  `)).resolves.toBe(RECIPE_ID)
    await expect(resolveRecipeId(OWN_ID)).resolves.toBe(OWN_ID)
    await expect(resolveRecipeId(`https://picnic.app/de/rezepte/${OWN_ID}/own`)).resolves.toBe(OWN_ID)
  })

  it("extracts the id from full recipe URLs across markets and deep links", async () => {
    await expect(resolveRecipeId(`https://picnic.app/de/rezepte/${RECIPE_ID}/gyros`)).resolves.toBe(RECIPE_ID)
    await expect(resolveRecipeId(`https://picnic.app/nl/recepten/${RECIPE_ID}/x`)).resolves.toBe(RECIPE_ID)
    await expect(resolveRecipeId(`https://picnic.app/fr/recettes/${RECIPE_ID}?u=1`)).resolves.toBe(RECIPE_ID)
    await expect(
      resolveRecipeId(`app.picnic://store/page;id=selling-group-details-page,selling_group_id=${RECIPE_ID}`),
    ).resolves.toBe(RECIPE_ID)
  })

  const redirectTo = (location: string) => new Response(null, { status: 302, headers: { location } })

  it("follows a short share link redirect on picnic.app", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(redirectTo("/de/go/abc123/next"))
      .mockResolvedValueOnce(
        redirectTo(`https://picnic.app/de/rezepte/${RECIPE_ID}?path=selling_group_id%3D${RECIPE_ID}`),
      )
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
    vi.stubGlobal("fetch", fetchMock)
    await expect(resolveRecipeId("https://picnic.app/de/go/abc123")).resolves.toBe(RECIPE_ID)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock.mock.calls[1][0]).toBe("https://picnic.app/de/go/abc123/next")
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: "manual" })
  })

  it("refuses to request a non-picnic host (SSRF guard)", async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    await expect(resolveRecipeId("https://10.0.0.5/")).rejects.toThrow(/picnic\.app/)
    await expect(resolveRecipeId("http://169.254.169.254/")).rejects.toThrow()
    await expect(resolveRecipeId("http://picnic.app/de/go/x")).rejects.toThrow(/non-https/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("refuses when a picnic.app link redirects off-domain, without requesting the target", async () => {
    const fetchMock = vi.fn().mockResolvedValue(redirectTo("http://169.254.169.254/latest/meta-data"))
    vi.stubGlobal("fetch", fetchMock)
    await expect(resolveRecipeId("https://picnic.app/de/go/xxx")).rejects.toThrow(/redirected off/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("refuses a same-host redirect that downgrades to http", async () => {
    const fetchMock = vi.fn().mockResolvedValue(redirectTo("http://picnic.app/de/go/next"))
    vi.stubGlobal("fetch", fetchMock)
    await expect(resolveRecipeId("https://picnic.app/de/go/xxx")).rejects.toThrow(/non-https/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("stops after too many redirects", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => redirectTo("https://picnic.app/de/go/loop"))
    vi.stubGlobal("fetch", fetchMock)
    await expect(resolveRecipeId("https://picnic.app/de/go/loop")).rejects.toThrow(/exceeded 5 redirects/)
    expect(fetchMock).toHaveBeenCalledTimes(6)
  })

  it("throws when no id can be extracted", async () => {
    await expect(resolveRecipeId("not-a-recipe")).rejects.toThrow(/Cannot extract/)
  })
})

describe("parseRecipeList", () => {
  function cookbookTile(id: string, name: string, segmentType: string, imageId: string) {
    return {
      type: "PML",
      id: `tile-${id}`,
      analytics: {
        contexts: [
          { data: { type: "recipe_tile", template_id: "cookbook-recipe-tile" }, schema: "iglu:x/pml_component/1" },
          { data: { segment_name: segmentType, segment_type: segmentType }, schema: "iglu:x/segment/1" },
        ],
      },
      pml: {
        component: {
          type: "TOUCHABLE",
          onPress: {
            type: "EXPRESSION",
            expression: `onPMLAction({ actionType: "OPEN", target: "app.picnic://store/page;id=selling-group-details-page,selling_group_id=${id}" })`,
          },
          child: {
            type: "STACK",
            children: [{ type: "IMAGE", source: { id: imageId, namespace: "recipes" } }, richText(name)],
          },
        },
      },
    }
  }

  // A user-defined-recipe tile: recipe_tile_mini, name only in the analytics
  // `recipe` context (inside an EXPRESSION), no rendered RICH_TEXT name.
  function udrTile(id: string, name: string) {
    return {
      type: "CONTAINER",
      analytics: {
        contexts: [
          { data: { type: "recipe_tile_mini", template_id: "core-uds-recipe-tile" }, schema: "iglu:x/pml_component/1" },
          { data: { recipe_id: id, recipe_image_type: "GALLERY", recipe_name: name }, schema: "iglu:x/recipe/1" },
          { data: { segment_name: "Eigene Rezepte", segment_type: "USER_DEFINED_RECIPES" }, schema: "iglu:x/segment/1" },
        ],
      },
      child: {
        type: "TOUCHABLE",
        onPress: {
          type: "EXPRESSION",
          expression: `onPMLAction({ actionType: "OPEN", target: "app.picnic://store/page;id=selling-group-details-page,selling_group_id=${id}" })`,
        },
      },
    }
  }

  function cookbook(children: unknown[]) {
    return { id: "cookbook", body: { type: "STATE_BOUNDARY", child: { type: "BLOCK", children } } }
  }

  it("groups recipes by segment, with names/images from tiles", () => {
    const page = cookbook([
      cookbookTile(RECIPE_ID, "Gyros-Reispfanne mit Feta", "SAVED_RECIPES", "abc"),
      udrTile(OWN_ID, "My Recipe"),
      cookbookTile(NEW_ID, "Neues Rezept", "NEW_RECIPES", "ghi"),
    ])
    const list = parseRecipeList(page, { imageBaseUrl: IMAGE_BASE })
    expect(list).toHaveLength(3)

    const saved = list.filter((r) => r.segments.includes("SAVED_RECIPES"))
    expect(saved).toEqual([
      {
        recipeId: RECIPE_ID,
        name: "Gyros-Reispfanne mit Feta",
        imageUrl: `${IMAGE_BASE}/recipes/abc/large.png`,
        segments: ["SAVED_RECIPES"],
      },
    ])

    const own = list.filter((r) => r.segments.includes("USER_DEFINED_RECIPES"))
    expect(own.map((r) => [r.recipeId, r.name])).toEqual([[OWN_ID, "My Recipe"]])
  })

  it("returns an empty list for a page with no recipe tiles", () => {
    expect(parseRecipeList(cookbook([richText("Hello")]))).toEqual([])
  })
})

describe("buildRecipeSourceUrl", () => {
  it("uses the localized path segment per country, with a neutral fallback", () => {
    expect(buildRecipeSourceUrl("DE", RECIPE_ID)).toBe(`https://picnic.app/de/rezepte/${RECIPE_ID}`)
    expect(buildRecipeSourceUrl("NL", RECIPE_ID)).toBe(`https://picnic.app/nl/recepten/${RECIPE_ID}`)
    expect(buildRecipeSourceUrl("FR", RECIPE_ID)).toBe(`https://picnic.app/fr/recettes/${RECIPE_ID}`)
    expect(buildRecipeSourceUrl("XX", RECIPE_ID)).toBe(`https://picnic.app/xx/recipes/${RECIPE_ID}`)
  })
})
