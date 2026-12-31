export interface RecipeIngredient {
  ingredientId: string
  sellingUnitId: string
  name: string
  packageInfo: string
  priceCents: number | null
  quantity: number
  isPantryItem: boolean
}

export interface StructuredRecipeIngredients {
  recipeId: string
  recipeName: string
  portions: number
  ingredients: RecipeIngredient[]
}

export interface RecipeSummary {
  recipeId: string
  recipeName: string
}

export interface ShoppingListItem {
  sellingUnitId: string
  name: string
  packageInfo: string
  priceCents: number | null
  quantity: number
  usedInRecipes: RecipeSummary[]
}

export interface ShoppingListResult {
  shoppingList: ShoppingListItem[]
  sharedItems: ShoppingListItem[]
  totalPriceCents: number
  recipesSummary: Array<RecipeSummary & { portions: number }>
}

export interface MealCombination {
  recipes: RecipeSummary[]
  sharedItems: Array<{
    sellingUnitId: string
    name: string
    packageInfo: string
    usedInRecipes: RecipeSummary[]
  }>
  totalPriceCents: number
  score: number
  algorithm: "exhaustive" | "greedy"
}

export interface FindMealCombinationsInput {
  recipes: StructuredRecipeIngredients[]
  count: number
  topK?: number
  maxTotalBudgetCents?: number
}

const EXHAUSTIVE_LIMIT = 30_000
function lineTotal(item: Pick<ShoppingListItem, "priceCents" | "quantity">): number {
  return (item.priceCents ?? 0) * item.quantity
}

export function buildShoppingList(recipes: StructuredRecipeIngredients[]): ShoppingListResult {
  const items = new Map<string, ShoppingListItem>()

  for (const recipe of recipes) {
    const seenInRecipe = new Set<string>()
    for (const ingredient of recipe.ingredients) {
      if (ingredient.isPantryItem || seenInRecipe.has(ingredient.sellingUnitId)) continue
      seenInRecipe.add(ingredient.sellingUnitId)

      const existing = items.get(ingredient.sellingUnitId)
      const recipeSummary = { recipeId: recipe.recipeId, recipeName: recipe.recipeName }
      if (existing) {
        existing.quantity += ingredient.quantity
        existing.usedInRecipes.push(recipeSummary)
        if (existing.priceCents === null && ingredient.priceCents !== null) {
          existing.priceCents = ingredient.priceCents
        }
        continue
      }

      items.set(ingredient.sellingUnitId, {
        sellingUnitId: ingredient.sellingUnitId,
        name: ingredient.name,
        packageInfo: ingredient.packageInfo,
        priceCents: ingredient.priceCents,
        quantity: ingredient.quantity,
        usedInRecipes: [recipeSummary],
      })
    }
  }

  const shoppingList = Array.from(items.values()).sort(
    (a, b) =>
      lineTotal(b) - lineTotal(a) ||
      a.name.localeCompare(b.name) ||
      a.sellingUnitId.localeCompare(b.sellingUnitId),
  )
  const sharedItems = shoppingList.filter((item) => item.usedInRecipes.length > 1)

  return {
    shoppingList,
    sharedItems,
    totalPriceCents: shoppingList.reduce((sum, item) => sum + lineTotal(item), 0),
    recipesSummary: recipes.map((recipe) => ({
      recipeId: recipe.recipeId,
      recipeName: recipe.recipeName,
      portions: recipe.portions,
    })),
  }
}

function nChooseK(n: number, k: number): number {
  if (k > n) return 0
  if (k === 0 || k === n) return 1
  const limitedK = Math.min(k, n - k)
  let result = 1
  for (let index = 1; index <= limitedK; index++) {
    result = (result * (n - limitedK + index)) / index
    if (result > EXHAUSTIVE_LIMIT) return result
  }
  return Math.round(result)
}

function scoreCombination(
  recipes: StructuredRecipeIngredients[],
  algorithm: "exhaustive" | "greedy",
): MealCombination {
  const shoppingList = buildShoppingList(recipes)
  const sharedItems = shoppingList.sharedItems.map((item) => ({
    sellingUnitId: item.sellingUnitId,
    name: item.name,
    packageInfo: item.packageInfo,
    usedInRecipes: item.usedInRecipes,
  }))
  const score = sharedItems.reduce((sum, item) => sum + item.usedInRecipes.length - 1, 0)

  return {
    recipes: recipes.map((recipe) => ({
      recipeId: recipe.recipeId,
      recipeName: recipe.recipeName,
    })),
    sharedItems,
    totalPriceCents: shoppingList.totalPriceCents,
    score,
    algorithm,
  }
}

function recipeTieBreaker(recipes: RecipeSummary[]): string {
  return recipes
    .map((recipe) => recipe.recipeId)
    .sort()
    .join(",")
}

function compareCombinations(a: MealCombination, b: MealCombination): number {
  return (
    b.score - a.score ||
    a.totalPriceCents - b.totalPriceCents ||
    recipeTieBreaker(a.recipes).localeCompare(recipeTieBreaker(b.recipes))
  )
}

function addCombination(
  seen: Map<string, MealCombination>,
  recipes: StructuredRecipeIngredients[],
  algorithm: "exhaustive" | "greedy",
  maxTotalBudgetCents: number | undefined,
): void {
  const key = recipes
    .map((recipe) => recipe.recipeId)
    .sort()
    .join(",")
  if (seen.has(key)) return

  const result = scoreCombination(recipes, algorithm)
  if (maxTotalBudgetCents === undefined || result.totalPriceCents <= maxTotalBudgetCents) {
    seen.set(key, result)
  }
}

export function findMealCombinations(input: FindMealCombinationsInput): MealCombination[] {
  if (input.count < 2 || input.recipes.length < input.count) return []

  const topK = input.topK ?? 5
  const seen = new Map<string, MealCombination>()
  const useExhaustive = nChooseK(input.recipes.length, input.count) <= EXHAUSTIVE_LIMIT

  if (useExhaustive) {
    function combine(start: number, current: StructuredRecipeIngredients[]): void {
      if (current.length === input.count) {
        addCombination(seen, current, "exhaustive", input.maxTotalBudgetCents)
        return
      }
      for (
        let index = start;
        index <= input.recipes.length - (input.count - current.length);
        index++
      ) {
        combine(index + 1, [...current, input.recipes[index]])
      }
    }

    combine(0, [])
  } else {
    for (const start of input.recipes) {
      const selected = [start]
      const selectedIds = new Set([start.recipeId])

      while (selected.length < input.count) {
        let bestRecipe: StructuredRecipeIngredients | null = null
        let bestCombination: MealCombination | null = null

        for (const candidate of input.recipes) {
          if (selectedIds.has(candidate.recipeId)) continue
          const candidateCombination = scoreCombination([...selected, candidate], "greedy")
          if (!bestCombination || compareCombinations(candidateCombination, bestCombination) < 0) {
            bestRecipe = candidate
            bestCombination = candidateCombination
          }
        }

        if (!bestRecipe) break
        selected.push(bestRecipe)
        selectedIds.add(bestRecipe.recipeId)
      }

      if (selected.length === input.count) {
        addCombination(seen, selected, "greedy", input.maxTotalBudgetCents)
      }
    }
  }

  return Array.from(seen.values()).sort(compareCombinations).slice(0, topK)
}
