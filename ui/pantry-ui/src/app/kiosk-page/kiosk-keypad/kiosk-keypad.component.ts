import { CommonModule } from '@angular/common';
import { Component, EventEmitter, Input, Output } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';

/** Large number keys. Colours come from the screen it is on. */
@Component({
    selector: 'app-kiosk-keypad',
    standalone: true,
    imports: [CommonModule, MatIconModule],
    template: `
        <button *ngFor="let key of digits" (click)="press(key)">{{ key }}</button>
        <ng-container *ngIf="!phone">
            <button class="edit" (click)="valueChange.emit('')">Clear</button>
            <button (click)="press('0')">0</button>
            <button class="edit" (click)="valueChange.emit(value.slice(0, -1))" aria-label="Delete last digit"><mat-icon>backspace</mat-icon></button>
        </ng-container>
        <ng-container *ngIf="phone">
            <button *ngFor="let key of ['*', '0', '#']" (click)="press(key)">{{ key }}</button>
        </ng-container>`,
    styles: [`
        :host {
            flex: 1;
            min-height: 0;
            display: grid;
            grid-template-columns: repeat(3, 1fr);
            grid-template-rows: repeat(4, 1fr);
            gap: calc(12 * var(--u));
        }
        button {
            border: 0;
            border-radius: calc(20 * var(--u));
            display: grid;
            place-items: center;
            background: var(--block);
            color: inherit;
            font: inherit;
            font-size: calc(64 * var(--u));
            cursor: pointer;
        }
        button:active { filter: brightness(0.9); }
        .edit { background: var(--ground); font-size: calc(44 * var(--u)); }
        mat-icon { width: 1em; height: 1em; font-size: calc(56 * var(--u)); line-height: 1; }
    `]
})
export class KioskKeypadComponent {
    @Input() value = '';
    @Input() max = 3;
    /** For dates and phone numbers; an amount never starts with 0. */
    @Input() leadingZero = false;
    /** * and # in place of Clear and Delete. */
    @Input() phone = false;
    @Output() valueChange = new EventEmitter<string>();

    readonly digits = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];

    press(key: string): void {
        if (this.value.length >= this.max || (key === '0' && !this.value && !this.leadingZero)) return;
        this.valueChange.emit(this.value + key);
    }
}
