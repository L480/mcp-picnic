import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ToolResult } from "../../../src/tools/registry.js"

const mocks = vi.hoisted(() => ({ getPage: vi.fn(), getSearchResults: vi.fn() }))

vi.mock("../../../src/utils/picnic-client.js", () => ({
  getPicnicClient: () => ({
    app: { getPage: mocks.getPage },
    catalog: { getSearchResults: mocks.getSearchResults },
  }),
  initializePicnicClient: vi.fn(),
  saveSession: vi.fn(),
  verifyPicnic2FACode: vi.fn(),
}))

async function search(args: Record<string, unknown>) {
  const { toolRegistry } = await import("../../../src/tools/registry.js")
  await import("../../../src/tools/picnic-tools.js")
  const result: ToolResult = await toolRegistry.executeTool("picnic_search", args)
  return JSON.parse(result.content[0].text ?? "")
}

function fusionTile(id: string, name: string) {
  const sellingUnit = { id, name, display_price: 99, unit_quantity: "1L", image_id: `image-${id}` }
  return { type: "PML", content: { type: "SELLING_UNIT_TILE", sellingUnit } }
}

describe("picnic_search", () => {
  beforeEach(() => {
    vi.resetAllMocks()
  })

  it("returns each product once with its catalog name", async () => {
    const butter = fusionTile("s1", "Kerrygold extra mit Rapsöl ungesalzen")
    mocks.getPage.mockResolvedValue({
      format: "fusion",
      page: { body: [butter, { children: [fusionTile("s2", "Oatly Haferdrink"), butter] }] },
    })

    const payload = await search({ query: "butter & öl", limit: 1 })

    expect(mocks.getPage).toHaveBeenCalledWith(
      "search-page-results?search_term=butter%20%26%20%C3%B6l",
    )
    expect(payload.results).toEqual([
      {
        id: "s1",
        name: "Kerrygold extra mit Rapsöl ungesalzen",
        price: 99,
        unit: "1L",
        image_id: "image-s1",
      },
    ])
    expect(payload.pagination).toEqual({
      offset: 0,
      limit: 1,
      returned: 1,
      total: 2,
      hasMore: true,
    })
  })

  it("reads the tiles of a page that Picnic serves as RSC", async () => {
    const tile = {
      id: "s1",
      name: "Hafer-Drink",
      namePrefix: null,
      brand: "Oatly",
      displayPrice: 199,
      unitQuantity: "1L",
      imageId: null,
      labels: [],
    }
    mocks.getPage.mockResolvedValue({ format: "rsc", content: {} })
    mocks.getSearchResults.mockResolvedValue({
      products: { sections: [{ products: [tile] }, { products: [tile] }] },
    })

    const payload = await search({ query: "hafer" })

    expect(payload.results).toEqual([
      { id: "s1", name: "Oatly Hafer-Drink", price: 199, unit: "1L" },
    ])
  })

  it("returns no results when an RSC page has no products", async () => {
    mocks.getPage.mockResolvedValue({ format: "rsc", content: {} })
    mocks.getSearchResults.mockResolvedValue({ products: null })

    expect((await search({ query: "xqzvbnm" })).results).toEqual([])
  })
})
