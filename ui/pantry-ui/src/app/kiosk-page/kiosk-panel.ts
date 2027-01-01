export interface DateChoice { label: string; date: Date; }

/** A question asked over the current screen: how many, how heavy, which date. */
export type Panel = { title: string } & (
    | { kind: 'count', save: (count: number) => void }
    | { kind: 'weight', save: (grams: number) => void }
    | { kind: 'date', save: (date: Date) => void }
    | { kind: 'expires', choices: DateChoice[], save: (date: Date | null) => void }
);

/** The kiosk's scale, for a screen that weighs things. */
export interface Scale {
    readonly weightInGrams: number;
    readonly weightInLbsOz: string;
    readonly scaleStable: boolean;
    readonly scaleProblem: string;
    startScaleRead(): void;
    stopScaleRead(): void;
    tareScale(): void;
}
