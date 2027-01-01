import { CommonModule } from '@angular/common';
import { Component, ElementRef, EventEmitter, OnDestroy, OnInit, Output, ViewChild } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { MatSnackBar } from '@angular/material/snack-bar';
import { catchError, debounceTime, firstValueFrom, of, Subject, Subscription, switchMap } from 'rxjs';
import { ProductListService } from '../../components/product-list/product-list.service';
import { ShoppingListItem, ShoppingListService } from '../../services/shopping-list.service';
import { Product } from '../../types/product';
import { KioskKeyboardComponent } from '../kiosk-keyboard/kiosk-keyboard.component';

/** The shopping list: check things off, add by typing or scanning, print it. */
@Component({
    selector: 'app-kiosk-shopping',
    standalone: true,
    imports: [CommonModule, MatIconModule, KioskKeyboardComponent],
    templateUrl: './kiosk-shopping.component.html',
    styleUrls: ['../kiosk-page.component.css', '../kiosk-typing.css', './kiosk-shopping.component.css']
})
export class KioskShoppingComponent implements OnInit, OnDestroy {
    @Output() closed = new EventEmitter<void>();
    @Output() print = new EventEmitter<void>();
    @ViewChild('list') private list?: ElementRef<HTMLElement>;

    /** null until it has loaded. */
    items: ShoppingListItem[] | null = null;
    failed = false;
    adding = false;
    text = '';
    /** Products in the pantry with the typed text in their name. */
    found: Product[] = [];
    /** Something is being added or removed; a second tap would do it twice. */
    busy = false;

    private listId = 0;
    private refresh: any;
    private typed = new Subject<string>();
    private search?: Subscription;
    private saving = new Set<number>();
    /** Goes up with every change made here, so a list asked for before it is not shown after it. */
    private changes = 0;

    constructor(private lists: ShoppingListService, private products: ProductListService, private snackBar: MatSnackBar) { }

    ngOnInit(): void {
        this.load();
        // Alexa, a phone and the meal plan change it too.
        this.refresh = setInterval(() => this.load(), 5000);
        this.search = this.typed.pipe(
            debounceTime(200),
            switchMap(text => text.trim().length < 2 ? of([]) : this.products.searchProducts(text.trim()).pipe(catchError(() => of([])))),
        ).subscribe(products => {
            const text = this.text.trim().toLowerCase();
            const starts = (p: Product) => p.title.toLowerCase().startsWith(text) ? 0 : 1;
            this.found = text.length < 2 ? [] : products.sort((a, b) => starts(a) - starts(b) || a.title.length - b.title.length).slice(0, 3);
        });
    }

    ngOnDestroy(): void {
        clearInterval(this.refresh);
        this.search?.unsubscribe();
    }

    get toBuy(): number { return this.items?.filter(i => !i.checked).length || 0; }
    get checked(): number { return this.items?.filter(i => i.checked).length || 0; }

    byId(_: number, item: ShoppingListItem): number { return item.id; }

    amount(item: ShoppingListItem): string {
        return item.quantity === 1 && !item.unit ? '' : [item.quantity, item.unit].filter(Boolean).join(' ');
    }

    private load(): void {
        const asked = this.changes;
        this.lists.getShoppingList().subscribe({
            next: list => {
                this.failed = false;
                if (asked !== this.changes || this.saving.size || this.busy) return;
                this.listId = list.id;
                this.show(list.items);
            },
            error: e => {
                console.error('Failed to load the shopping list', e);
                this.failed = true;
            }
        });
    }

    /** New things go on top; the rest stay where they are, so nothing moves under a finger. */
    private show(items: ShoppingListItem[]): void {
        const place = new Map((this.items || []).map((item, i) => [item.id, i]));
        const order = (i: ShoppingListItem) => place.get(i.id) ?? -1;
        const first = !this.items;
        this.items = [...items].sort((a, b) => first
            ? Number(a.checked) - Number(b.checked) || b.id - a.id
            : order(a) - order(b) || b.id - a.id);
    }

    async toggle(item: ShoppingListItem): Promise<void> {
        if (!this.saving.has(item.id)) await this.setChecked(item, !item.checked);
    }

    private async setChecked(item: ShoppingListItem, checked: boolean): Promise<boolean> {
        this.changes++;
        this.saving.add(item.id);
        item.checked = checked;
        try {
            await firstValueFrom(this.lists.updateItem(item.id, { checked }));
            return true;
        } catch (e) {
            item.checked = !checked;
            this.say('That didn’t save. Try again.', e);
            return false;
        } finally {
            this.saving.delete(item.id);
            this.changes++;
        }
    }

    startAdding(): void {
        this.adding = true;
        this.type('');
    }

    stopAdding(): void {
        this.adding = false;
        this.type('');
    }

    type(text: string): void {
        this.text = text;
        if (!text) this.found = [];
        this.typed.next(text);
    }

    /** Add by name, or by product when it was scanned or picked. True when it is on the list. */
    async add(name: string, productId?: number): Promise<boolean> {
        name = name.trim();
        if (!name || this.busy) return false;
        if (!this.items) {
            this.say('The list hasn’t loaded yet. Try again.');
            return false;
        }
        const same = this.items.filter(i => (productId && i.productId === productId) || i.name.toLowerCase() === name.toLowerCase());
        const waiting = same.find(i => !i.checked);
        if (waiting) {
            this.say(`${waiting.name} is already on the list`);
            this.type('');
            return true;
        }
        this.busy = true;
        try {
            if (same.length) {
                if (!await this.setChecked(same[0], false)) return false;
                this.toTop(same[0]);
            } else {
                this.changes++;
                const item = await firstValueFrom(this.lists.addItem(this.listId, { name, productId, quantity: 1 }));
                this.toTop(item);
            }
            this.say(`${name} added`);
            this.type('');
            return true;
        } catch (e) {
            this.say(`${name} was not added. Try again.`, e);
            return false;
        } finally {
            this.changes++;
            this.busy = false;
        }
    }

    private toTop(item: ShoppingListItem): void {
        this.items = [item, ...this.items!.filter(i => i !== item)];
        this.list?.nativeElement.scrollTo({ top: 0 });
    }

    async removeChecked(): Promise<void> {
        // One at a time, so that only what shows as checked here is removed.
        this.busy = true;
        this.changes++;
        try {
            for (const item of this.items!.filter(i => i.checked)) {
                await firstValueFrom(this.lists.deleteItem(item.id));
                this.items = this.items!.filter(i => i !== item);
            }
        } catch (e) {
            this.say('Some were not removed. Try again.', e);
        } finally {
            this.changes++;
            this.busy = false;
        }
    }

    private say(message: string, error?: unknown): void {
        if (error) console.error(message, error);
        this.snackBar.open(message, 'Close', { duration: 3000 });
    }
}
