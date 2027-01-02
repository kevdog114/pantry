import { FileMeta } from "./product";
import { RecipeStep } from "./recipe-step";

export interface Recipe {
    id: number;
    title: string;
    name?: string;
    description: string;
    prepTime?: number | null;
    cookTime?: number | null;
    totalTime?: number | null;
    yield?: string | null;
    steps: RecipeStep[];
    source?: string;
    createdAt?: Date;
    ingredientText?: string;
    type?: string;
    instructionForProductId?: number;
    ingredients?: {
        id?: number;
        name: string;
        amount?: number;
        unit?: string;
        /** The same amount the other way: "240 g" for 2 cups */
        equivalent?: string | null;
        productId?: number;
        product?: any; // Avoiding circular dependency for now, or use Product type if available
    }[];
    thawInstructions?: string;
    customPrepInstructions?: string;
    prepTasks?: {
        id?: number;
        description: string;
        daysInAdvance: number;
    }[];
    files?: FileMeta[];
    quickActions?: RecipeQuickAction[];
    cookbooks?: { id: number; name: string }[];
    duplicateOfRecipeId?: number | null;
}

export interface RecipeQuickAction {
    id?: number;
    name: string;
    type: string; // "timer"
    value: string;
}

