import { CommonModule } from '@angular/common';
import { Component, ElementRef, EventEmitter, Input, Output, ViewChild } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { Recipe, RecipeQuickAction } from '../../types/recipe';
import { shortUnit } from './unit';

export type CookAction = 'back' | 'ask' | 'timers' | 'weigh' | 'print' | 'leftovers' | 'freeze';

/** A recipe to cook from: ingredients beside one large step at a time. */
@Component({
    selector: 'app-kiosk-cook',
    standalone: true,
    imports: [CommonModule, MatIconModule],
    templateUrl: './kiosk-cook.component.html',
    styleUrls: ['./kiosk-cook.component.css']
})
export class KioskCookComponent {
    private _recipe!: Recipe;
    @Input({ required: true }) set recipe(recipe: Recipe) {
        this._recipe = recipe;
        this.ingredients = (recipe.ingredients || []).map(i => {
            const { unit, note } = shortUnit(i.unit);
            return {
                amount: [this.amount(i.amount), unit].filter(Boolean).join(' '),
                equivalent: i.amount && i.equivalent || '',
                name: [i.name, note].filter(Boolean).join(' ')
            };
        });
        // Some recipes were saved with Markdown in their steps.
        this.steps = (recipe.steps || []).map(s => s.description.replace(/\*\*|^#+\s*/g, ''));
    }
    get recipe(): Recipe { return this._recipe; }

    private _step = 0;
    @Input() set step(step: number) {
        this._step = step;
        if (this.stepText) this.stepText.nativeElement.scrollTop = 0;
    }
    get step(): number { return this._step; }
    @Output() stepChange = new EventEmitter<number>();

    /** Running timers, soonest first. */
    @Input() timers: { name: string, remainingSeconds: number }[] = [];
    /** The Ask panel (projected) covers the step buttons while it is open. */
    @Input() asking = false;
    /** Amounts to weigh out for this recipe; null while not choosing one. */
    @Input() weighChoices: RecipeQuickAction[] | null = null;
    @Output() weigh = new EventEmitter<RecipeQuickAction | null>();
    @Output() closeWeigh = new EventEmitter<void>();
    @Output() action = new EventEmitter<CookAction>();

    @ViewChild('stepText') private stepText?: ElementRef<HTMLElement>;

    ingredients: { amount: string, equivalent: string, name: string }[] = [];
    steps: string[] = [];

    get isLast(): boolean { return this.step >= this.steps.length - 1; }

    next(): void { this.stepChange.emit(this.isLast ? 0 : this.step + 1); }
    previous(): void { this.stepChange.emit(Math.max(0, this.step - 1)); }

    /** Weights are saved in grams, often without saying so. */
    weighAmount(value: string): string {
        return /^[\d.\s-]+$/.test(value) ? `${value.trim()} g` : value;
    }

    time(seconds: number): string {
        const h = Math.floor(seconds / 3600);
        const m = Math.floor(seconds / 60) % 60;
        const s = String(seconds % 60).padStart(2, '0');
        return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
    }

    /** 0.5 as ½: how a recipe writes it, and quicker to read at a distance. */
    private amount(value?: number | null): string {
        if (!value) return '';
        const whole = Math.floor(value);
        const part = value - whole;
        const fractions: [number, string][] = [[1 / 8, '⅛'], [1 / 4, '¼'], [1 / 3, '⅓'], [1 / 2, '½'], [2 / 3, '⅔'], [3 / 4, '¾']];
        const match = fractions.find(([f]) => Math.abs(part - f) < 0.01);
        if (match) return `${whole || ''}${match[1]}`;
        return String(Math.round(value * 100) / 100);
    }
}
