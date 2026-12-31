import { describe, expect, it } from "vitest"
import { toRecipeIngredients, toRecipeResult } from "../../../src/utils/recipe-details.js"

type Recipe = Parameters<typeof toRecipeResult>[0]
type Page = Parameters<typeof toRecipeResult>[1]

const IMAGE_BASE = "https://cdn.example/static/images"

const ingredient = {
  ingredientId: "i1",
  sellingUnitId: "s1",
  name: "Gyros",
  unitQuantity: "400g",
  neededText: "(250 g benötigt)",
  price: 399,
  quantity: 1,
  checked: true,
  type: "CORE",
}
const cupboard = {
  ...ingredient,
  ingredientId: "i2",
  sellingUnitId: "s2",
  name: "Salz",
  unitQuantity: "500g",
  neededText: null,
  price: null,
  quantity: 1,
  checked: false,
  type: "CUPBOARD",
}

function recipe(overrides: Record<string, unknown> = {}) {
  return {
    id: "0123456789abcdef01234567",
    name: "Gyros-Reispfanne",
    portions: 2,
    isSaved: true,
    imageId: "recipes/img1",
    tag: "One-Pot-Favorit",
    description: "Eine schnelle Reispfanne.",
    times: [
      { label: "Zubereitung", value: "10 min" },
      { label: "Gesamt", value: "30 min" },
    ],
    ingredients: [ingredient, cupboard],
    steps: ["**1 Paprika** waschen.", "Salz** und **Pfeffer** zugeben.", "Dazu passt **Salat**."],
    note: null,
    ...overrides,
  } as unknown as Recipe
}

function rscPage(instructions: unknown) {
  const props = { viewModel: { content: { instructions } } }
  const nodes = [{ props: {}, children: [{ props, children: [] }] }]
  return {
    format: "rsc",
    pageId: "x",
    content: { pageId: "x", tokens: {}, nodes },
  } as unknown as Page
}

describe("toRecipeResult", () => {
  it("combines the recipe with the details of the page", () => {
    const page = rscPage({
      ingredientSummary: { portions: 2, rows: ["**Paprika** 1 Stk.", "**Gyros** 250 g"] },
      details: [
        { type: "kitchen", text: "0,5 Stk. Knoblauch, Olivenöl, Salz und Pfeffer" },
        { type: "utensils", text: "Bratpfanne, Mörser und Stößel" },
      ],
      steps: [
        { type: "STEP", number: 1, body: "**1 Paprika** waschen." },
        { type: "TIP", body: "Dazu passt **Salat**." },
      ],
    })

    expect(toRecipeResult(recipe(), page, IMAGE_BASE)).toEqual({
      name: "Gyros-Reispfanne",
      description: "Eine schnelle Reispfanne.",
      qualityCue: "One-Pot-Favorit",
      prepTime: "10 min",
      totalTime: "30 min",
      servings: "2",
      imageUrl: `${IMAGE_BASE}/recipes/img1/large.png`,
      isSaved: true,
      ingredients: ["Paprika 1 Stk.", "Gyros 250 g"],
      pantryIngredients: ["0,5 Stk. Knoblauch", "Olivenöl", "Salz und Pfeffer"],
      tools: ["Bratpfanne", "Mörser und Stößel"],
      tips: ["Dazu passt Salat."],
      instructions: ["1 Paprika waschen.", "Salz und Pfeffer zugeben."],
      note: null,
    })
  })

  it.each([
    ["a Fusion page", { format: "fusion", pageId: "x", page: {} } as unknown as Page],
    ["a page with an unknown structure", rscPage({ details: "?", steps: null })],
  ])("lists the recipe's products for %s", (_name, page) => {
    const result = toRecipeResult(recipe({ note: "<p>Mehr Chili</p>" }), page, IMAGE_BASE)

    expect(result.ingredients).toEqual(["Gyros (250 g benötigt)"])
    expect(result.pantryIngredients).toEqual(["Salz 500g"])
    expect(result.tools).toEqual([])
    expect(result.instructions).toHaveLength(3)
    expect(result.note).toBe("<p>Mehr Chili</p>")
  })
})

describe("toRecipeIngredients", () => {
  it("marks unchecked ingredients as pantry items and keeps unknown prices null", () => {
    expect(toRecipeIngredients(recipe()).ingredients).toEqual([
      {
        ingredientId: "i1",
        sellingUnitId: "s1",
        name: "Gyros",
        packageInfo: "400g",
        priceCents: 399,
        quantity: 1,
        isPantryItem: false,
      },
      {
        ingredientId: "i2",
        sellingUnitId: "s2",
        name: "Salz",
        packageInfo: "500g",
        priceCents: null,
        quantity: 1,
        isPantryItem: true,
      },
    ])
  })
})
