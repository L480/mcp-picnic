import type { getPicnicClient } from "./picnic-client.js"
import type { StructuredRecipeIngredients } from "./recipe-meal-planning.js"
import { buildImageUrl, cleanLine, isRecord } from "./recipe-parser.js"

type Client = ReturnType<typeof getPicnicClient>
type Recipe = Awaited<ReturnType<Client["recipe"]["getRecipe"]>>
type Page = Awaited<ReturnType<Client["app"]["getPage"]>>

/** Structured recipe data returned by `picnic_get_recipe`. */
export interface RecipeResult {
  name: string
  description: string | null
  /** Short marketing tag, e.g. "Schnell und einfach". */
  qualityCue: string | null
  prepTime: string | null
  /** e.g. "20 min" (total). */
  totalTime: string | null
  /** Portion count, e.g. "4". */
  servings: string
  imageUrl: string | null
  isSaved: boolean
  /** Recipe ingredient lines, e.g. ["Paprika 1 Stk.", "Basmatireis 100 g"]. */
  ingredients: string[]
  /** Staples from the user's own kitchen. */
  pantryIngredients: string[]
  /** Equipment needed, e.g. ["Bratpfanne"]. */
  tools: string[]
  /** Editorial tips, not cooking steps. */
  tips: string[]
  /** Preparation step texts in order. */
  instructions: string[]
  /** The user's own note as HTML; holds the preparation of user-defined recipes. */
  note: string | null
}

/** What the recipe page shows but picnic-api's recipe model leaves out. */
interface PageDetails {
  ingredientLines: string[]
  pantry: string[]
  tools: string[]
  tips: string[]
}

const TOTAL_TIME_RE = /\b(gesamt|insgesamt|total|totaal)\b/i

function plainText(markdown: string): string {
  // Picnic's bold markers are not always balanced, so drop them all.
  return cleanLine(markdown.replaceAll("**", ""))
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : []
}

function texts(items: Record<string, unknown>[], type: string, key: string): string[] {
  return items.flatMap((item) => {
    const text = item[key]
    return item.type === type && typeof text === "string" && text ? [plainText(text)] : []
  })
}

function findInstructions(nodes: unknown): Record<string, unknown> | null {
  for (const node of records(nodes)) {
    const viewModel = isRecord(node.props) ? node.props.viewModel : undefined
    if (isRecord(viewModel) && isRecord(viewModel.content)) {
      const { instructions } = viewModel.content
      if (isRecord(instructions)) return instructions
    }
    const nested = findInstructions(node.children)
    if (nested) return nested
  }
  return null
}

function readPageDetails(page: Page): PageDetails {
  const instructions = page.format === "rsc" ? findInstructions(page.content.nodes) : null
  const summary = instructions?.ingredientSummary
  const rows = isRecord(summary) && Array.isArray(summary.rows) ? summary.rows : []
  const details = records(instructions?.details)
  const list = (type: string) => texts(details, type, "text").flatMap((text) => text.split(/,\s+/))

  return {
    ingredientLines: rows.filter((row) => typeof row === "string").map(plainText),
    pantry: list("kitchen"),
    tools: list("utensils"),
    tips: texts(records(instructions?.steps), "TIP", "body"),
  }
}

function ingredientLine({ name, neededText, unitQuantity }: Recipe["ingredients"][number]): string {
  // neededText reads "(150 g benötigt)"; the bare package size is the next best amount.
  return [name, neededText ?? unitQuantity].filter(Boolean).join(" ")
}

/** Combines picnic-api's recipe with the details only the recipe page has. */
export function toRecipeResult(recipe: Recipe, page: Page, imageBaseUrl: string): RecipeResult {
  const details = readPageDetails(page)
  const cupboard = recipe.ingredients.filter((ingredient) => ingredient.type === "CUPBOARD")
  const bought = recipe.ingredients.filter((ingredient) => ingredient.type !== "CUPBOARD")
  const isTotal = (time: Recipe["times"][number]) => TOTAL_TIME_RE.test(time.label)

  return {
    name: recipe.name,
    description: recipe.description,
    qualityCue: recipe.tag,
    prepTime: recipe.times.find((time) => !isTotal(time))?.value ?? null,
    totalTime: recipe.times.find(isTotal)?.value ?? null,
    servings: String(recipe.portions),
    imageUrl: buildImageUrl(recipe.imageId, null, imageBaseUrl),
    isSaved: recipe.isSaved,
    ingredients:
      details.ingredientLines.length > 0 ? details.ingredientLines : bought.map(ingredientLine),
    pantryIngredients: details.pantry.length > 0 ? details.pantry : cupboard.map(ingredientLine),
    tools: details.tools,
    tips: details.tips,
    // picnic-api lists the tips among the steps.
    instructions: recipe.steps.map(plainText).filter((step) => !details.tips.includes(step)),
    note: recipe.note || null,
  }
}

/** The products behind a recipe's ingredients, for meal planning. */
export function toRecipeIngredients(recipe: Recipe): StructuredRecipeIngredients {
  return {
    recipeId: recipe.id,
    recipeName: recipe.name,
    portions: recipe.portions,
    ingredients: recipe.ingredients.map((ingredient) => ({
      ingredientId: ingredient.ingredientId,
      sellingUnitId: ingredient.sellingUnitId,
      name: ingredient.name ?? "",
      packageInfo: ingredient.unitQuantity ?? "",
      priceCents: ingredient.price,
      quantity: ingredient.quantity,
      isPantryItem: !ingredient.checked,
    })),
  }
}
