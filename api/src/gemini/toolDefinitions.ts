/**
 * Tool definitions for Gemini AI.
 * These define the function schemas that Gemini can call.
 */

import { getAudioToolDefinitions } from "../ai/mcp/homeAudio";

// SchemaType compatibility - maps old SDK's SchemaType to new SDK's Type
export const SchemaType = {
    OBJECT: "OBJECT",
    STRING: "STRING",
    NUMBER: "NUMBER",
    INTEGER: "INTEGER",
    BOOLEAN: "BOOLEAN",
    ARRAY: "ARRAY"
};

/**
 * Context tools - read-only tools for gathering information
 */
export const contextToolDefinitions = [
    {
        name: "getWeatherForecast",
        description: "Get the weather forecast for the next few days. Useful for meal planning based on weather.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                days: { type: SchemaType.INTEGER, description: "Number of days to forecast (default 5)" }
            }
        }
    },
    {
        name: "getFamilyPreferences",
        description: "Get family member dietary preferences, restrictions, and allergies. ALWAYS call this before recommending recipes.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {}
        }
    },
    {
        name: "getAvailableEquipment",
        description: "Get the list of available cooking equipment and appliances.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {}
        }
    },
    {
        name: "searchInventory",
        description: "Search for products in inventory by name, category, or tag. Returns matching products with their current stock levels.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                query: { type: SchemaType.STRING, description: "Search term (matches product title or tags)" }
            },
            required: ["query"]
        }
    },
    {
        name: "getAllProducts",
        description: "Get a list of ALL products in the system with their stock levels. Use when you need to browse or see everything available.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {}
        }
    },
    {
        name: "getStockExpiringSoon",
        description: "Get products with stock that will expire within a specified number of days.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                days: { type: SchemaType.INTEGER, description: "Number of days to look ahead (default 7)" }
            }
        }
    }
];

/**
 * Stock management tools
 */
export const stockToolDefinitions = [
    {
        name: "getStockEntries",
        description: "Get a list of stock entries for a specific product. Returns details including ID.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                productId: { type: SchemaType.INTEGER, description: "ID of the product" }
            },
            required: ["productId"]
        }
    },
    {
        name: "createStockEntry",
        description: "Add a new stock entry for a product.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                productId: { type: SchemaType.INTEGER, description: "ID of the product" },
                quantity: { type: SchemaType.NUMBER, description: "Quantity/Amount" },
                unit: { type: SchemaType.STRING, description: "Unit of measure (e.g. 'grams', 'lbs', 'count')" },
                expirationDate: { type: SchemaType.STRING, description: "YYYY-MM-DD" },
                frozen: { type: SchemaType.BOOLEAN },
                opened: { type: SchemaType.BOOLEAN }
            },
            required: ["productId", "quantity"]
        }
    },
    {
        name: "editStockEntry",
        description: "Update an existing stock entry.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                stockId: { type: SchemaType.INTEGER, description: "ID of the stock item" },
                quantity: { type: SchemaType.NUMBER, nullable: true },
                unit: { type: SchemaType.STRING, nullable: true },
                expirationDate: { type: SchemaType.STRING, nullable: true, description: "YYYY-MM-DD or null to clear" },
                frozen: { type: SchemaType.BOOLEAN, nullable: true },
                opened: { type: SchemaType.BOOLEAN, nullable: true }
            },
            required: ["stockId"]
        }
    },
    {
        name: "deleteStockEntry",
        description: "Delete a stock entry.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                stockId: { type: SchemaType.INTEGER, description: "ID of the stock item" }
            },
            required: ["stockId"]
        }
    }
];

/**
 * Shopping list tools
 */
export const shoppingListToolDefinitions = [
    {
        name: "getShoppingList",
        description: "Get the current shopping list items with their IDs, names, quantities, units, and checked status.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {}
        }
    },
    {
        name: "addToShoppingList",
        description: "Add an item to the shopping list.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                item: { type: SchemaType.STRING, description: "Name of the item" },
                quantity: { type: SchemaType.NUMBER, description: "Quantity" },
                unit: { type: SchemaType.STRING, description: "Unit (e.g. 'pkg', 'oz')" }
            },
            required: ["item"]
        }
    },
    {
        name: "updateShoppingListItem",
        description: "Update a shopping list item by its ID. Can update quantity, unit, name, or checked status.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                itemId: { type: SchemaType.INTEGER, description: "ID of the shopping list item" },
                name: { type: SchemaType.STRING, description: "New name for the item" },
                quantity: { type: SchemaType.NUMBER, description: "New quantity" },
                unit: { type: SchemaType.STRING, description: "New unit" },
                checked: { type: SchemaType.BOOLEAN, description: "Whether the item is checked off" }
            },
            required: ["itemId"]
        }
    },
    {
        name: "removeFromShoppingList",
        description: "Remove an item from the shopping list by item name (partial match).",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                item: { type: SchemaType.STRING, description: "Name of the item to remove" }
            },
            required: ["item"]
        }
    },
    {
        name: "removeShoppingListItemById",
        description: "Remove a specific item from the shopping list by its ID.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                itemId: { type: SchemaType.INTEGER, description: "ID of the item to remove" }
            },
            required: ["itemId"]
        }
    }
];

/**
 * Recipe tools
 */
export const recipeToolDefinitions = [
    {
        name: "getProducts",
        description: "Search for products in inventory by name/keyword. Returns list of matches with IDs.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                query: { type: SchemaType.STRING, description: "Search term" }
            },
            required: ["query"]
        }
    },
    {
        name: "getRecipes",
        description: "Search for recipes by name/keyword. Returns list of matches with IDs.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                query: { type: SchemaType.STRING, description: "Search term" }
            },
            required: ["query"]
        }
    },
    {
        name: "searchRecipes",
        description: "Search for recipes by name/keyword. Returns list of matches with IDs.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                query: { type: SchemaType.STRING, description: "Search term" }
            },
            required: ["query"]
        }
    },
    {
        name: "getRecipeDetails",
        description: "Get full details of a recipe including ingredients and steps.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                recipeId: { type: SchemaType.INTEGER, description: "ID of the recipe" }
            },
            required: ["recipeId"]
        }
    },
    {
        name: "getAllRecipes",
        description: "Get ALL recipes in the system (no search filter). Returns list of all recipes with IDs, names, descriptions, and times. Use when you need to browse the full recipe list, find duplicates, or analyze the entire recipe collection.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {}
        }
    },
    {
        name: "setDuplicateOfRecipeId",
        description: "Mark a recipe as a duplicate of another recipe. The duplicate recipe will redirect to the parent recipe. Use this to resolve duplicate recipes - the 'duplicateId' is the recipe to mark as duplicate, and 'parentRecipeId' is the recipe it should redirect to.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                duplicateId: { type: SchemaType.INTEGER, description: "ID of the recipe that is a duplicate (will redirect)" },
                parentRecipeId: { type: SchemaType.INTEGER, description: "ID of the parent/kept recipe (will be the target)" }
            },
            required: ["duplicateId", "parentRecipeId"]
        }
    },
    {
        name: "createRecipe",
        description: "Create a new recipe in the recipe book.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                title: { type: SchemaType.STRING, description: "Title of the recipe" },
                description: { type: SchemaType.STRING, description: "Description or summary" },
                ingredients: {
                    type: SchemaType.ARRAY,
                    description: "List of ingredients",
                    items: {
                        type: SchemaType.OBJECT,
                        properties: {
                            name: { type: SchemaType.STRING, description: "Ingredient, with any prep or substitute in parentheses: 'garlic (finely minced)', 'beef base (or vegetable base)'. Never put the unit here." },
                            amount: { type: SchemaType.NUMBER },
                            unit: { type: SchemaType.STRING, description: "Unit for the amount: cup, tbsp, g, count" },
                            productId: { type: SchemaType.INTEGER, description: "Optional product ID link" }
                        },
                        required: ["name"]
                    }
                },
                steps: {
                    type: SchemaType.ARRAY,
                    description: "Ordered list of instructions",
                    items: { type: SchemaType.STRING }
                },
                prepTime: { type: SchemaType.INTEGER, description: "Prep time in minutes" },
                cookTime: { type: SchemaType.INTEGER, description: "Cook time in minutes" },
                yield: { type: SchemaType.STRING, description: "e.g. '4 servings'" },
                printSteps: {
                    type: SchemaType.ARRAY,
                    description: "Condensed steps for receipt printing",
                    items: { type: SchemaType.STRING }
                }
            },
            required: ["title", "ingredients", "steps"]
        }
    }
];

/**
 * Meal plan tools
 */
export const mealPlanToolDefinitions = [
    {
        name: "getMealPlan",
        description: "Get the meal plan for a date range.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                startDate: { type: SchemaType.STRING, description: "StartDate (YYYY-MM-DD)" },
                endDate: { type: SchemaType.STRING, description: "EndDate (YYYY-MM-DD)" }
            },
            required: ["startDate", "endDate"]
        }
    },
    {
        name: "addToMealPlan",
        description: "Add a recipe OR a product to the meal plan.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                date: { type: SchemaType.STRING, description: "Date (YYYY-MM-DD)" },
                recipeId: { type: SchemaType.INTEGER, description: "ID of the recipe (optional)" },
                productId: { type: SchemaType.INTEGER, description: "ID of the product (optional)" }
            },
            required: ["date"]
        }
    },
    {
        name: "removeFromMealPlan",
        description: "Remove a meal from the plan using its unique plan ID.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                mealPlanId: { type: SchemaType.INTEGER, description: "ID of the meal plan entry" }
            },
            required: ["mealPlanId"]
        }
    },
    {
        name: "moveMealPlan",
        description: "Move a meal plan entry to a new date.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                mealPlanId: { type: SchemaType.INTEGER },
                newDate: { type: SchemaType.STRING, description: "New Date (YYYY-MM-DD)" }
            },
            required: ["mealPlanId", "newDate"]
        }
    }
];

/**
 * Timer tools
 */
export const timerToolDefinitions = [
    {
        name: "getTimers",
        description: "Get all active timers.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {}
        }
    },
    {
        name: "createTimer",
        description: "Create and start a new timer.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                name: { type: SchemaType.STRING, description: "Name/label for the timer" },
                durationSeconds: { type: SchemaType.INTEGER, description: "Duration in seconds" }
            },
            required: ["durationSeconds"]
        }
    },
    {
        name: "deleteTimer",
        description: "Delete/stop a timer.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                timerId: { type: SchemaType.INTEGER, description: "ID of the timer" }
            },
            required: ["timerId"]
        }
    }
];

/**
 * Abbreviation tools - manage word abbreviations for labels
 */
export const abbreviationToolDefinitions = [
    {
        name: "getAbbreviations",
        description: "Get all word abbreviations. Returns list of abbreviations with full word(s) and abbreviated text.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {}
        }
    },
    {
        name: "createAbbreviation",
        description: "Create a new word abbreviation. The 'words' field can contain comma-separated variants (e.g. 'chicken,chkn'). The 'short' field is the abbreviated replacement text.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                words: { type: SchemaType.STRING, description: "Full word(s) to match, comma-separated for multiple variants" },
                short: { type: SchemaType.STRING, description: "The abbreviated text to replace with" }
            },
            required: ["words", "short"]
        }
    },
    {
        name: "updateAbbreviation",
        description: "Update an existing abbreviation by ID.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                id: { type: SchemaType.INTEGER, description: "ID of the abbreviation to update" },
                words: { type: SchemaType.STRING, description: "New full word(s)" },
                short: { type: SchemaType.STRING, description: "New abbreviated text" }
            },
            required: ["id"]
        }
    },
    {
        name: "deleteAbbreviation",
        description: "Delete an abbreviation by ID.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                id: { type: SchemaType.INTEGER, description: "ID of the abbreviation to delete" }
            },
            required: ["id"]
        }
    }
];

/**
 * Other tools (printing, notifications, cooking instructions)
 */
export const otherToolDefinitions = [
    {
        name: "printReceipt",
        description: "Print to the receipt printer, only when the user asked for a printout. For a saved recipe pass recipeId and nothing else: it prints all ingredients and steps. For anything else (a list, a note) pass title with text or items. Call once per recipe or list.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                recipeId: { type: SchemaType.INTEGER, description: "ID of a saved recipe to print in full (from searchRecipes, getRecipes or createRecipe)" },
                title: { type: SchemaType.STRING, description: "Title line, when not printing a saved recipe" },
                text: { type: SchemaType.STRING, description: "Optional body text" },
                items: {
                    type: SchemaType.ARRAY,
                    description: "List items",
                    items: { type: SchemaType.STRING }
                },
                footer: { type: SchemaType.STRING, description: "Footer text" }
            }
        }
    },
    {
        name: "printProductLabel",
        description: "Print a product label (QR code, product name, expiration date) on the kiosk's label printer. Labels belong to a stock entry. Pass stockItemId when you know it; otherwise pass productId and the most recently added stock entry with quantity left is used. Use this, not printReceipt, whenever the user asks for a label or sticker for a product.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                productId: { type: SchemaType.INTEGER, description: "Product ID (from getProducts/searchInventory)" },
                stockItemId: { type: SchemaType.INTEGER, description: "Specific stock entry ID, if known" },
                copies: { type: SchemaType.INTEGER, description: "Number of labels, e.g. one per container (default 1, max 10)" }
            }
        }
    },
    {
        name: "printRecipeLabel",
        description: "Print a recipe label (QR code, recipe name, today's date as the prepared date) on the kiosk's label printer, e.g. for leftovers or meal prep containers. Use this, not printReceipt, when the user asks for a label for a recipe or dish.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                recipeId: { type: SchemaType.INTEGER, description: "Recipe ID (from searchRecipes/getRecipes)" },
                copies: { type: SchemaType.INTEGER, description: "Number of labels, e.g. one per container (default 1, max 10)" }
            },
            required: ["recipeId"]
        }
    },
    {
        name: "printPlainLabel",
        description: "Print plain stickers on the label printer: a dated one ('4 labels prepared today': kind), the user's own words ('a label that says spicy': words), or words with a date under them (both). Needs no product or recipe, so don't look one up. Call it once per different label and use copies for more of the same. Say nothing about printing until it has answered.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                words: { type: SchemaType.STRING, description: "The user's own text for it, capitalized like a title, e.g. 'Spicy'. Never the kind or the day. Omit when they only want a dated label." },
                kind: { type: SchemaType.STRING, description: "What happened or happens on the day, in the user's own word: 'prepared', 'made', 'opened', 'thawed', 'frozen', 'best by', 'use by', 'expires'. Always pass it when they said one, also together with words. Omit when they want no date." },
                day: { type: SchemaType.STRING, description: "The day in the user's own words, e.g. 'yesterday', 'this morning', 'next Friday', 'March 3', '3 days ago'. Do not turn it into a date yourself. Omit for today." },
                copies: { type: SchemaType.INTEGER, description: "How many, as the user said it (default 1)" }
            }
        }
    },
    {
        name: "createCookingInstruction",
        description: "Save cooking instructions for a product (e.g., Microwave, Oven methods from package).",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                productId: { type: SchemaType.INTEGER, description: "ID of the product" },
                method: { type: SchemaType.STRING, description: "Method label (e.g. 'Microwave', 'Oven')" },
                description: { type: SchemaType.STRING, description: "Brief description" },
                prepTime: { type: SchemaType.INTEGER, description: "Prep time minutes" },
                cookTime: { type: SchemaType.INTEGER, description: "Cook time minutes" },
                steps: {
                    type: SchemaType.ARRAY,
                    description: "Step-by-step instructions",
                    items: { type: SchemaType.STRING }
                }
            },
            required: ["productId", "method", "steps"]
        }
    },
    {
        name: "sendPushNotification",
        description: "Send a push notification to the user's devices.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                title: { type: SchemaType.STRING, description: "Notification title" },
                body: { type: SchemaType.STRING, description: "Notification body" }
            },
            required: ["title", "body"]
        }
    }
];

/**
 * Chat context tools - allow Gemini to retrieve missing details from summarized conversations
 */
export const chatContextToolDefinitions = [
    {
        name: "getFullChatHistory",
        description: "Retrieve the full, unabridged chat history for the current conversation session, including the complete recipe data (ingredients, steps, times, etc.) for any recipes you provided. Use this when the conversation has been summarized and you need specific details, exact quotes, or context that may have been omitted from the summary. If you just need all recipes from the chat, this tool returns them too — look for messages with type 'recipe' and their 'recipeData' field.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {}
        }
    },
    {
        name: "getChatRecipe",
        description: "Retrieve the full details of a recipe that you (Gemini) provided earlier in this conversation. Use this when the conversation has been summarized and you need the exact ingredients, steps, or other details of a recipe you previously generated in this chat. This does NOT search the saved recipe database — use 'searchRecipes' or 'getRecipeDetails' for that.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                recipeName: { type: SchemaType.STRING, description: "Name/title of the recipe you provided earlier in this chat (partial match supported)" }
            }
        }
    }
];

/**
 * Kitchen tools - the kiosk's screen and scale, and measuring
 */
export const kitchenToolDefinitions = [
    {
        name: "showRecipeOnKiosk",
        description: "Open a saved recipe on the kitchen screen, for requests like 'open/show/pull up the lasagna recipe'. Find the ID with searchRecipes first. If several recipes fit equally well, ask which one instead of guessing.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                recipeId: { type: SchemaType.INTEGER, description: "ID of the recipe to open" }
            },
            required: ["recipeId"]
        }
    },
    {
        name: "turnRecipeStep",
        description: "Turn the recipe on the kitchen screen to another step, for 'next step', 'what's next', 'go back a step' or 'go to step four'. Not for questions about the recipe.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                move: { type: SchemaType.STRING, description: "'next' or 'previous'" },
                step: { type: SchemaType.INTEGER, description: "A step number to go to, instead of move" }
            }
        }
    },
    {
        name: "askForPhoto",
        description: "Ask for a photo from the user's phone, when they want you to look at something ('look at this', 'is this done?', 'what does this label say?') or when a question can only be answered by seeing it. You have no camera yourself. The answer is given by itself once the photo is taken, so afterwards only say that the phone is ready. An earlier photo only counts for more questions about that same photo ('and what color is it?'). When they ask you to look at something, ask for a new one.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                question: { type: SchemaType.STRING, description: "What the user wants to know about it, as a full question" },
                person: { type: SchemaType.STRING, description: "Whose phone, only if the user said so" }
            },
            required: ["question"]
        }
    },
    {
        name: "getScaleWeight",
        description: "Read what the kitchen scale shows right now, in grams and ounces. Only for questions about the scale, or whether what is being weighed is enough; it does not know how much a recipe needs. Read it again each time, as an earlier reading is out of date.",
        parameters: { type: SchemaType.OBJECT, properties: {} }
    },
    {
        name: "zeroScale",
        description: "Zero (tare) the kitchen scale. Only when the user asks.",
        parameters: { type: SchemaType.OBJECT, properties: {} }
    },
    {
        name: "convertMeasurement",
        description: "Convert a cooking amount between units, including volume to weight for an ingredient (cups of flour to grams) and what whole ones weigh (2 medium onions, 3 cloves of garlic). Always use this instead of working it out yourself.",
        parameters: {
            type: SchemaType.OBJECT,
            properties: {
                amount: { type: SchemaType.NUMBER, description: "Amount as a decimal: 1.5 for one and a half" },
                fromUnit: { type: SchemaType.STRING, description: "tsp, tbsp, fl oz, cup, pint, quart, ml, l, g, kg, oz, lb, stick (of butter), or for whole ones piece, small, medium, large, clove, slice, stalk" },
                toUnit: { type: SchemaType.STRING, description: "Unit to convert to, same choices" },
                ingredient: { type: SchemaType.STRING, description: "The ingredient, e.g. 'brown sugar'. Needed between volume and weight." }
            },
            required: ["amount", "fromUnit", "toUnit"]
        }
    }
];

/**
 * Get all tool definitions combined for full functionality
 */
export function getAllToolDefinitions() {
    return [
        {
            functionDeclarations: [
                ...contextToolDefinitions,
                ...stockToolDefinitions,
                ...shoppingListToolDefinitions,
                ...recipeToolDefinitions,
                ...mealPlanToolDefinitions,
                ...timerToolDefinitions,
                ...abbreviationToolDefinitions,
                ...otherToolDefinitions,
                ...chatContextToolDefinitions,
                ...kitchenToolDefinitions,
                // Discovered at runtime from the home-audio MCP bridge. Empty
                // when the bridge is unreachable, so chat degrades to pantry
                // capabilities rather than failing.
                ...getAudioToolDefinitions()
            ]
        }
    ];
}

/**
 * Get streaming tool definitions (read-only/lightweight subset)
 */
export function getStreamingToolDefinitions() {
    return [
        {
            functionDeclarations: [
                ...contextToolDefinitions,
                // Include shopping list read tools
                {
                    name: "getShoppingList",
                    description: "Get the current shopping list items.",
                    parameters: { type: SchemaType.OBJECT, properties: {} }
                },
                // Include recipe search
                {
                    name: "searchRecipes",
                    description: "Search recipes by name.",
                    parameters: {
                        type: SchemaType.OBJECT,
                        properties: { query: { type: SchemaType.STRING } }
                    }
                },
                {
                    name: "getRecipeDetails",
                    description: "Get full recipe details.",
                    parameters: {
                        type: SchemaType.OBJECT,
                        properties: { recipeId: { type: SchemaType.INTEGER } },
                        required: ["recipeId"]
                    }
                },
                // Chat context tools for summarized conversations
                ...chatContextToolDefinitions
            ]
        }
    ];
}
