import { CommonModule } from '@angular/common';
import { Component, EventEmitter, Input, Output } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';

const LETTERS = ['QWERTYUIOP', 'ASDFGHJKL', 'ZXCVBNM'];
const SYMBOLS = ['1234567890', '-/%&().,', '\'"+:#'];

/** Large letter keys; the button that finishes goes inside. Colours come from the screen it is on. */
@Component({
    selector: 'app-kiosk-keyboard',
    standalone: true,
    imports: [CommonModule, MatIconModule],
    template: `
        <div *ngFor="let row of symbols ? symbolRows : letterRows; let last = last">
            <button *ngFor="let key of row" (click)="press(key)">{{ key }}</button>
            <button *ngIf="last" class="wide" (click)="valueChange.emit(value.slice(0, -1))" aria-label="Delete last letter"><mat-icon>backspace</mat-icon></button>
        </div>
        <div>
            <button class="wide" (click)="symbols = !symbols">{{ symbols ? 'ABC' : '123' }}</button>
            <button class="space" (click)="press(' ')">space</button>
            <ng-content></ng-content>
        </div>`,
    styles: [`
        :host { flex: 1; min-height: 0; display: grid; grid-template-rows: repeat(4, 1fr); gap: calc(12 * var(--u)); }
        div { min-height: 0; display: flex; justify-content: center; gap: calc(12 * var(--u)); }
        button {
            flex: none;
            width: calc((100% - 108 * var(--u)) / 10);
            border: 0;
            border-radius: calc(20 * var(--u));
            padding: 0;
            display: grid;
            place-items: center;
            background: var(--block);
            color: inherit;
            font: inherit;
            font-size: calc(60 * var(--u));
            cursor: pointer;
        }
        button:active { filter: brightness(0.9); }
        .wide { width: calc((100% - 108 * var(--u)) / 10 * 1.5); font-size: calc(46 * var(--u)); }
        .space { flex: 1; font-size: calc(42 * var(--u)); }
        mat-icon { width: 1em; height: 1em; font-size: calc(56 * var(--u)); line-height: 1; }
    `]
})
export class KioskKeyboardComponent {
    @Input() value = '';
    @Input() max = 60;
    @Output() valueChange = new EventEmitter<string>();

    readonly letterRows = LETTERS.map(row => [...row]);
    readonly symbolRows = SYMBOLS.map(row => [...row]);
    symbols = false;

    press(key: string): void {
        if (this.value.length >= this.max || (key === ' ' && (!this.value || this.value.endsWith(' ')))) return;
        this.valueChange.emit(this.value + (this.value ? key.toLowerCase() : key));
        if (key === ' ') this.symbols = false; // "2% milk"
    }
}
