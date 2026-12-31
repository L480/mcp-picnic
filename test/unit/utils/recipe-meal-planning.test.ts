import { describe, expect, it } from "vitest"
import {
  buildShoppingList,
  findMealCombinations,
  type StructuredRecipeIngredients,
} from "../../../src/utils/recipe-meal-planning.js"

function recipe(
  recipeId: string,
  recipeName: string,
  ingredients: StructuredRecipeIngredients["ingredients"],
): StructuredRecipeIngredients {
  return { recipeId, recipeName, portions: 2, ingredients }
}

function ingredient(
  sellingUnitId: string,
  name: string,
  priceCents: number,
  quantity = 1,
  isPantryItem = false,
) {
  return {
    ingredientId: `ingredient-${sellingUnitId}`,
    sellingUnitId,
    name,
    packageInfo: "1 pack",
    priceCents,
    quantity,
    isPantryItem,
  }
}

describe("buildShoppingList", () => {
  it("deduplicates per recipe, skips pantry items, and totals price times quantity", () => {
    const shoppingList = buildShoppingList([
      recipe("a", "Pasta", [
        ingredient("shared", "Pasta", 150, 2),
        ingredient("shared", "Pasta duplicate", 150, 99),
        ingredient("pantry", "Salt", 40, 1, true),
      ]),
      recipe("b", "Soup", [
        ingredient("shared", "Pasta", 150, 1),
        ingredient("tomato", "Tomato", 80, 3),
      ]),
    ])

    expect(shoppingList.totalPriceCents).toBe(690)
    expect(shoppingList.shoppingList).toEqual([
      {
        sellingUnitId: "shared",
        name: "Pasta",
        packageInfo: "1 pack",
        priceCents: 150,
        quantity: 3,
        usedInRecipes: [
          { recipeId: "a", recipeName: "Pasta" },
          { recipeId: "b", recipeName: "Soup" },
        ],
      },
      {
        sellingUnitId: "tomato",
        name: "Tomato",
        packageInfo: "1 pack",
        priceCents: 80,
        quantity: 3,
        usedInRecipes: [{ recipeId: "b", recipeName: "Soup" }],
      },
    ])
    expect(shoppingList.sharedItems.map((item) => item.sellingUnitId)).toEqual(["shared"])
  })
})

describe("findMealCombinations", () => {
  it("uses exhaustive search over the full pool when the combination count is under the limit", () => {
    const combinations = findMealCombinations({
      recipes: [
        recipe("a", "A", [ingredient("x", "X", 100), ingredient("a-only", "A", 100)]),
        recipe("b", "B", [ingredient("x", "X", 100), ingredient("b-only", "B", 100)]),
        recipe("c", "C", [ingredient("y", "Y", 100), ingredient("z", "Z", 100)]),
        recipe("d", "D", [ingredient("y", "Y", 100), ingredient("z", "Z", 100)]),
      ],
      count: 2,
      topK: 1,
    })

    expect(combinations).toHaveLength(1)
    expect(combinations[0]).toMatchObject({
      algorithm: "exhaustive",
      score: 2,
      recipes: [
        { recipeId: "c", recipeName: "C" },
        { recipeId: "d", recipeName: "D" },
      ],
    })
  })

  it("uses greedy fallback over the full candidate pool when exhaustive search is too large", () => {
    const recipes = Array.from({ length: 302 }, (_, index) =>
      recipe(`recipe-${index}`, `Recipe ${index}`, [
        ingredient(`only-${index}`, `Only ${index}`, 100),
      ]),
    )
    recipes[300] = recipe("late-a", "Late A", [ingredient("late-shared", "Late shared", 100)])
    recipes[301] = recipe("late-b", "Late B", [ingredient("late-shared", "Late shared", 100)])

    const combinations = findMealCombinations({ recipes, count: 2, topK: 1 })

    expect(combinations[0]).toMatchObject({
      algorithm: "greedy",
      score: 1,
      recipes: [
        { recipeId: "late-a", recipeName: "Late A" },
        { recipeId: "late-b", recipeName: "Late B" },
      ],
    })
  })

  it("applies budget filtering using the shopping-list cost calculation", () => {
    const combinations = findMealCombinations({
      recipes: [
        recipe("expensive-a", "Expensive A", [ingredient("shared-expensive", "Expensive", 500, 2)]),
        recipe("expensive-b", "Expensive B", [ingredient("shared-expensive", "Expensive", 500, 1)]),
        recipe("cheap-a", "Cheap A", [ingredient("shared-cheap", "Cheap", 100, 1)]),
        recipe("cheap-b", "Cheap B", [ingredient("shared-cheap", "Cheap", 100, 1)]),
      ],
      count: 2,
      topK: 5,
      maxTotalBudgetCents: 250,
    })

    expect(combinations).toHaveLength(1)
    expect(combinations[0]).toMatchObject({
      totalPriceCents: 200,
      recipes: [
        { recipeId: "cheap-a", recipeName: "Cheap A" },
        { recipeId: "cheap-b", recipeName: "Cheap B" },
      ],
    })
  })
})
