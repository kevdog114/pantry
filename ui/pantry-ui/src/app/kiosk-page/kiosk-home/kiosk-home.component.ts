import { CommonModule } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { Component, EventEmitter, Input, OnDestroy, OnInit, Output } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { EnvironmentService } from '../../services/environment.service';
import { ShoppingListService } from '../../services/shopping-list.service';

export type HomeTarget = 'cook' | 'food' | 'timers' | 'scale' | 'shopping' | 'labels' | 'utilities' | 'ask';

interface UseSoonItem { name: string; days: number; }

/** The kiosk's home screen: colour blocks that can be told apart from across the room. */
@Component({
    selector: 'app-kiosk-home',
    standalone: true,
    imports: [CommonModule, MatIconModule],
    templateUrl: './kiosk-home.component.html',
    styleUrls: ['./kiosk-home.component.css']
})
export class KioskHomeComponent implements OnInit, OnDestroy {
    /** Running timers, soonest first. */
    @Input() timers: { name: string, remainingSeconds: number }[] = [];
    @Input() clock = '';
    @Input() online = true;
    /** Something to say in place of the ask prompt, such as the result of a scan. */
    @Input() message = '';
    @Output() open = new EventEmitter<HomeTarget>();

    useSoon: UseSoonItem[] = [];
    showUseSoon = false;
    /** How many things are on the shopping list; null until known. */
    toBuy: number | null = null;
    private refresh: any;
    private refreshList: any;

    constructor(private http: HttpClient, private env: EnvironmentService, private shopping: ShoppingListService) { }

    ngOnInit(): void {
        this.loadUseSoon();
        this.refresh = setInterval(() => this.loadUseSoon(), 10 * 60 * 1000);
        this.loadShopping();
        this.refreshList = setInterval(() => this.loadShopping(), 30 * 1000);
    }

    ngOnDestroy(): void {
        clearInterval(this.refresh);
        clearInterval(this.refreshList);
    }

    private loadUseSoon(): void {
        this.http.get<UseSoonItem[]>(`${this.env.apiUrl}/stock-items/use-soon`).subscribe({
            next: items => {
                this.useSoon = items;
                if (!items.length) this.showUseSoon = false;
            },
            error: e => console.error('Failed to load food to use soon', e)
        });
    }

    private loadShopping(): void {
        this.shopping.getShoppingList().subscribe({
            next: list => this.toBuy = list.items.filter(i => !i.checked).length,
            error: e => console.error('Failed to load the shopping list', e)
        });
    }

    dayLabel(days: number): string {
        if (days === 0) return 'Today';
        if (days === 1) return 'Tomorrow';
        return `${days} days`;
    }

    time(seconds: number): string {
        const h = Math.floor(seconds / 3600);
        const m = Math.floor(seconds / 60) % 60;
        const s = String(seconds % 60).padStart(2, '0');
        return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
    }
}
