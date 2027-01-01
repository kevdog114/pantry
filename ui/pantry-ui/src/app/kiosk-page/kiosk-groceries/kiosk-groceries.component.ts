import { CommonModule } from '@angular/common';
import { Component, EventEmitter, Input, OnDestroy, OnInit, Output } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { MatSnackBar } from '@angular/material/snack-bar';
import { catchError, debounceTime, of, Subject, Subscription, switchMap } from 'rxjs';
import { ProductListService } from '../../components/product-list/product-list.service';
import { toDateString } from '../../services/calendar-date';
import { Entry, IntakeService, Outcome, Wanted } from '../../services/intake.service';
import { LabelService } from '../../services/label.service';
import { VoiceCaptureService } from '../../services/voice-capture.service';
import { Product } from '../../types/product';
import { KioskKeyboardComponent } from '../kiosk-keyboard/kiosk-keyboard.component';
import { DateChoice, Panel, Scale } from '../kiosk-panel';
import { Place, Spoken, understand } from './spoken';

/**
 * Something that was scanned, as it should be. What the server has is in
 * `entry`; whenever the two differ, `save` brings the server up to date.
 */
interface Row {
    key: number;
    barcode?: string;
    title: string;
    /** looking: not added yet. weigh: needs a weight first. unknown: needs a name first. */
    state: 'looking' | 'added' | 'weigh' | 'unknown';
    count: number;
    /** null until it is known, as is the date. */
    place: Place | null;
    /** undefined for the estimate, null for never. */
    date?: string | null;
    undone?: boolean;
    productId?: number;
    weighed?: boolean;
    /** New to the pantry, so its name can still be changed. */
    created?: boolean;
    entry?: Entry;
    /** The estimates it had before it was taken back out. */
    dates?: Entry['dates'];
    /** Ask whether it is this other product. */
    same?: { id: number, title: string };
    label?: 'due' | 'printing' | 'printed' | 'old';
    saving?: boolean;
}

const LATER = 'kiosk_groceries_to_check';
const LISTEN_MS = 5000;
const LABEL_DELAY_MS = 6000;
const STEADY_MS = 1200;
const LEFT_ALONE_MS = 10 * 60_000;

/** Putting groceries away: each scan is added at once, and then fixed if it was wrong. */
@Component({
    selector: 'app-kiosk-groceries',
    standalone: true,
    imports: [CommonModule, MatIconModule, KioskKeyboardComponent],
    templateUrl: './kiosk-groceries.component.html',
    styleUrls: ['../kiosk-page.component.css', '../kiosk-typing.css', './kiosk-groceries.component.css']
})
export class KioskGroceriesComponent implements OnInit, OnDestroy {
    @Input({ required: true }) scale!: Scale;
    @Output() closed = new EventEmitter<void>();
    /** Ask how many or which date. */
    @Output() ask = new EventEmitter<Panel>();
    /** A photo of something that has none. */
    @Output() photo = new EventEmitter<number>();
    @Output() sound = new EventEmitter<'good' | 'bad'>();

    readonly places: { id: Place, name: string }[] = [{ id: 'fridge', name: 'Fridge' }, { id: 'freezer', name: 'Freezer' }, { id: 'pantry', name: 'Pantry' }];

    /** Newest first; the first one is the one on the left, unless another was tapped. */
    rows: Row[] = [];
    private chosen: Row | null = null;
    /** Everything goes here until this is turned off. */
    allTo: Place | null = null;

    /** Going through what it wasn't sure about. */
    checking: Row | null = null;
    /** Typing a name: for this row, or for something new. */
    naming: { row?: Row } | null = null;
    text = '';
    found: Product[] = [];
    busy = false;

    voiceOn = localStorage.getItem('kiosk_groceries_voice') !== 'off';
    listening = false;
    talking = false;
    /** What was said, and what came of it. */
    heard: { said: string, result: string } | null = null;

    private nextKey = 1;
    private subs = new Subscription();
    private typed = new Subject<string>();
    private listenRow: Row | null = null;
    private listenTapped = false;
    private timers: Record<string, any> = {};
    private weighTimer: any;
    private steadySince = 0;
    private steadyAt = 0;
    /** What was weighed last, while it may still be on the scale. */
    private stillOn: number | null = null;
    private lastUsed = Date.now();

    constructor(
        private intake: IntakeService,
        private labels: LabelService,
        private products: ProductListService,
        private voice: VoiceCaptureService,
        private snackBar: MatSnackBar
    ) { }

    ngOnInit(): void {
        this.rows = this.readLater();
        this.subs.add(this.typed.pipe(
            debounceTime(200),
            switchMap(text => text.trim().length < 2 ? of([]) : this.products.searchProducts(text.trim()).pipe(catchError(() => of([])))),
        ).subscribe(products => {
            const text = this.text.trim().toLowerCase();
            const starts = (p: Product) => p.title.toLowerCase().startsWith(text) ? 0 : 1;
            this.found = text.length < 2 ? [] : products.sort((a, b) => starts(a) - starts(b) || a.title.length - b.title.length).slice(0, 3);
        }));
        this.subs.add(this.voice.heard$.subscribe(heard => this.onTalking(heard)));
        this.subs.add(this.voice.final$.subscribe(text => this.onSpeech(text)));
        this.subs.add(this.voice.listening$.subscribe(on => { if (!on && this.listening && !this.talking) this.listening = false; }));
        this.subs.add(this.voice.error$.subscribe(message => this.onVoiceError(message)));
        this.timers['away'] = setInterval(() => {
            if (Date.now() - this.lastUsed > LEFT_ALONE_MS && !this.working) this.leave();
        }, 15000);
        void this.listen(8000);
    }

    ngOnDestroy(): void {
        this.printDueLabels();
        this.subs.unsubscribe();
        this.voice.cancel();
        this.stopWeighing();
        clearInterval(this.timers['away']);
        Object.values(this.timers).forEach(t => clearTimeout(t));
        this.keepForLater();
    }

    // WHAT THE SCREEN SHOWS

    get current(): Row | null {
        return this.chosen || this.rows.find(r => !this.fromBefore.has(r.key)) || null;
    }

    get others(): Row[] { return this.rows.filter(r => r !== this.current); }

    get added(): number {
        return this.rows.filter(r => !this.fromBefore.has(r.key) && r.entry && !r.undone).reduce((n, r) => n + (r.weighed ? 1 : r.count), 0);
    }

    get toCheck(): Row[] { return this.rows.filter(r => !r.undone && (r.same || r.state === 'weigh' || r.state === 'unknown')); }

    /** Still being added, changed or printed. */
    get working(): boolean { return this.busy || this.rows.some(r => r.saving || r.state === 'looking'); }

    gotPhoto(productId: number): void {
        for (const row of this.rows) if (row.entry?.productId === productId) row.entry.hasPhoto = true;
    }

    askPhoto(row: Row): void {
        this.voice.cancel();
        this.listening = this.talking = false;
        this.photo.emit(row.entry!.productId);
    }

    byKey(_: number, row: Row): number { return row.key; }

    get headline(): string {
        const row = this.current!;
        if (row.undone) return 'Taken back out';
        switch (row.state) {
            case 'looking': return 'Looking it up, keep scanning';
            case 'unknown': return 'Not added yet';
            case 'weigh': return this.stillOn !== null ? 'Take the last one off the scale' : 'Set it on the scale';
            default: return row.place ? `${row.saving ? 'Adding' : 'Added'} to the ${row.place}` : 'Added';
        }
    }

    /** The date for a row, as text. */
    until(row: Row): string {
        const date = this.dateOf(row);
        if (date === undefined) return '…';
        if (date === null) return 'Never';
        const d = new Date(date + 'T00:00:00');
        const far = d.getTime() - Date.now() > 300 * 86400000;
        return d.toLocaleDateString('en-US', far ? { month: 'short', year: 'numeric' } : { month: 'short', day: 'numeric' });
    }

    private dateOf(row: Row): string | null | undefined {
        const dates = row.entry?.dates || row.dates;
        return row.date !== undefined ? row.date : row.place && dates ? dates[row.place] : undefined;
    }

    note(row: Row): string {
        if (row.undone) return 'Taken back out';
        if (row.same) return 'Check at the end';
        switch (row.state) {
            case 'looking': return 'Looking it up';
            case 'weigh': return 'Still to weigh';
            case 'unknown': return 'Needs a name';
        }
        const amount = row.weighed ? `${row.count} g in ` : row.count > 1 ? `${row.count} in ` : '';
        const place = amount ? amount + row.place : row.place![0].toUpperCase() + row.place!.slice(1);
        return `${place}, ${row.date === undefined && !row.weighed ? 'about ' : ''}${this.until(row)}`;
    }

    size(title: string): string { return title.length > 44 ? 'longest' : title.length > 24 ? 'long' : ''; }

    // SCANNING

    scan(barcode: string): void {
        this.use();
        if (!barcode || /^ha:/i.test(barcode)) return; // The server passes those on
        if (/^(r|e)-/i.test(barcode)) return this.say('That isn’t food. Scan something to put away.', 'bad');

        if (this.naming?.row && !this.naming.row.entry && this.text) return this.say('Finish the name first', 'bad');
        this.stopNaming();
        this.checking = null;
        this.printDueLabels();
        this.forgetUndone();

        const again = this.rows.find(r => r.barcode === barcode && !r.weighed && r.state !== 'weigh' && !this.fromBefore.has(r.key)
            && (!this.allTo || r.place === this.allTo || r.state === 'looking'));
        if (again) {
            again.count++;
            this.toTop(again);
            this.sound.emit('good');
            void this.save(again);
        } else {
            const row = this.newRow({ barcode, title: 'Looking it up' });
            void this.lookUp(row);
        }
        this.listen();
    }

    private newRow(what: Partial<Row>): Row {
        const row: Row = { key: this.nextKey++, title: '', state: 'looking', count: 1, place: this.allTo, ...what };
        this.toTop(row);
        return row;
    }

    private toTop(row: Row): void {
        this.rows = [row, ...this.rows.filter(r => r !== row)];
        this.show(row);
    }

    /** Tapped in the list, or just scanned. */
    show(row: Row): void {
        this.use();
        this.chosen = row;
        this.checkScale();
    }

    private async lookUp(row: Row): Promise<void> {
        try {
            let outcome = await this.intake.scan(row.barcode!, this.wanted(row));
            if (outcome.unknown && /^s[k2]-/i.test(row.barcode!)) {
                this.drop(row);
                return this.say('That label isn’t in the pantry. It was probably used up.', 'bad');
            }
            if (outcome.unknown) {
                row.title = 'New barcode';
                this.sound.emit('good');
                outcome = await this.intake.identify(row.barcode!, this.wanted(row));
            } else {
                this.sound.emit('good');
            }
            this.settle(row, outcome);
        } catch (e) {
            this.drop(row);
            this.say('That wasn’t added. Scan it again.', 'bad', e);
        }
    }

    /** The server answered: the row may have been changed since it was asked. */
    private settle(row: Row, outcome: Outcome): void {
        if (outcome.unknown) {
            row.state = 'unknown';
            row.title = 'New barcode';
            return;
        }
        row.same = outcome.same;
        row.created = outcome.created;
        const product = (outcome.entry || outcome.weigh)!;
        row.title = product.title;
        row.productId = product.productId;
        if (outcome.weigh) {
            row.state = 'weigh';
            row.weighed = true;
            row.place ??= outcome.weigh.place;
            // Scanned more than once before it turned out to be weighed: one each.
            for (; row.count > 1; row.count--) this.rows.splice(this.rows.indexOf(row) + 1, 0, { ...row, key: this.nextKey++, count: 1 });
            this.checkScale();
        } else {
            row.state = 'added';
            row.entry = outcome.entry;
            row.weighed = outcome.entry!.weighed;
            const placeWasKnown = !!row.place;
            row.place ??= outcome.entry!.place;
            if (outcome.entry!.needsDetails) void this.fillIn(row, placeWasKnown);
            void this.save(row);
        }
        if (product.needsDetails && outcome.weigh) void this.intake.details(product.productId).catch(() => undefined);
    }

    /** How long it keeps wasn't known. Find out, and correct the guess unless someone already did. */
    private async fillIn(row: Row, placeWasKnown: boolean): Promise<void> {
        const guessed = row.place;
        try {
            const { place } = await this.intake.details(row.productId!, placeWasKnown ? guessed! : undefined);
            if (!row.entry || row.undone) return;
            if (!placeWasKnown && row.place === guessed) row.place = place;
            row.entry.needsDetails = false;
            await this.save(row, true);
        } catch (e) {
            console.warn('No details for', row.title, e); // The guess stands
        }
    }

    // CHANGING

    private wanted(row: Row): Wanted {
        return { quantity: row.count, place: row.place || undefined, expirationDate: row.date };
    }

    private differs(row: Row): boolean {
        const e = row.entry;
        if (!e) return false;
        return !!row.undone || row.count !== e.quantity || row.place !== e.place || (row.date !== undefined && row.date !== e.expirationDate)
            || (row.date === undefined && e.expirationDate !== e.dates[e.place]);
    }

    /** Bring the server in line with the row, however often it changes meanwhile. */
    private async save(row: Row, always = false): Promise<void> {
        if (row.saving || !row.entry) return;
        row.saving = true;
        try {
            while (row.entry && (always || this.differs(row))) {
                always = false;
                if (row.undone) {
                    await this.intake.undo(row.entry);
                    row.dates = row.entry.dates;
                    row.entry = undefined;
                } else {
                    row.entry = (await this.intake.change(row.entry, this.wanted(row))).entry;
                }
            }
        } catch (e: any) {
            const gone = e?.status === 409;
            this.say(gone ? `${row.title} was changed somewhere else` : 'That didn’t save. Try again.', 'bad', e);
            if (gone) return this.drop(row);
            row.undone = false;
            row.count = row.entry!.quantity;
            row.place = row.entry!.place;
            row.date = row.entry!.expirationDate === row.entry!.dates[row.entry!.place] ? undefined : row.entry!.expirationDate;
        } finally {
            row.saving = false;
        }
        // It was put back while it was still being taken out.
        if (!row.entry && !row.undone && row.state === 'added') await this.putBack(row);
    }

    private async putBack(row: Row): Promise<void> {
        row.saving = true;
        try {
            row.entry = (await this.intake.add({ productId: row.productId, grams: row.weighed }, this.wanted(row))).entry;
        } catch (e) {
            row.undone = true;
            this.say('That wasn’t put back. Try again.', 'bad', e);
        } finally {
            row.saving = false;
        }
        await this.save(row);
    }

    setPlace(row: Row, place: Place): void {
        this.use();
        if (row.undone) return;
        row.place = place;
        this.changed(row);
    }

    setCount(row: Row, count: number): void {
        this.use();
        if (row.undone || count < 1 || count > 9999) return;
        row.count = count;
        this.changed(row);
    }

    askCount(row: Row): void {
        this.use();
        this.ask.emit({ kind: 'count', title: 'How many?', save: count => this.setCount(row, count) });
    }

    askDate(row: Row): void {
        this.use();
        const after = (days: number, months = 0): Date => {
            const now = new Date();
            const last = new Date(now.getFullYear(), now.getMonth() + months + 1, 0).getDate();
            return new Date(now.getFullYear(), now.getMonth() + months, Math.min(now.getDate(), months ? last : 31) + days);
        };
        const choices: DateChoice[] = row.place === 'freezer' ? [
            { label: '3 months', date: after(0, 3) }, { label: '6 months', date: after(0, 6) },
            { label: '1 year', date: after(0, 12) }, { label: '2 years', date: after(0, 24) }
        ] : [
            { label: '4 days', date: after(4) }, { label: '1 week', date: after(7) }, { label: '2 weeks', date: after(14) },
            { label: '6 months', date: after(0, 6) }, { label: '1 year', date: after(0, 12) }, { label: '2 years', date: after(0, 24) }
        ];
        this.ask.emit({ kind: 'expires', title: 'When does it expire?', choices, save: date => this.setDate(row, date && toDateString(date)) });
    }

    private setDate(row: Row, date: string | null): void {
        this.use();
        if (row.undone) return;
        row.date = date;
        this.changed(row);
    }

    private changed(row: Row): void {
        if (row.label) this.labelLater(row);
        void this.save(row);
    }

    undo(row: Row): void {
        this.use();
        if (row.state !== 'added') return this.drop(row); // Nothing to put back
        row.undone = !row.undone;
        if (row.undone) clearTimeout(this.timers['label' + row.key]);
        if (row.undone && row.label === 'due') row.label = undefined;
        if (row.entry) void this.save(row);
        else if (!row.undone && !row.saving) void this.putBack(row);
    }

    private drop(row: Row): void {
        clearTimeout(this.timers['label' + row.key]);
        this.rows = this.rows.filter(r => r !== row);
        if (this.chosen === row) this.chosen = null;
        if (this.checking === row) this.checking = null;
        this.checkScale();
    }

    private forgetUndone(): void {
        this.rows = this.rows.filter(r => !r.undone || r.saving);
        if (this.chosen && !this.rows.includes(this.chosen)) this.chosen = null;
    }

    stopAllTo(): void {
        this.use();
        this.allTo = null;
    }

    // WEIGHING

    private get weighing(): Row | null {
        const row = this.current;
        return row?.state === 'weigh' && !this.naming && !this.checking ? row : null;
    }

    /** Read the scale while something has to be weighed, and only then. */
    private checkScale(): void {
        if (!this.weighing) return this.stopWeighing();
        if (this.weighTimer) return;
        this.steadySince = 0;
        this.scale.startScaleRead();
        this.weighTimer = setInterval(() => this.watchScale(), 100);
    }

    private stopWeighing(): void {
        if (!this.weighTimer) return;
        clearInterval(this.weighTimer);
        this.weighTimer = null;
        this.scale.stopScaleRead();
    }

    /** Take the weight once it has been still for a moment. */
    private watchScale(): void {
        const row = this.weighing;
        if (!row) return this.stopWeighing();
        const grams = this.scale.weightInGrams;
        if (this.stillOn !== null && this.scale.scaleStable && Math.abs(grams - this.stillOn) > Math.max(5, this.stillOn * 0.03)) this.stillOn = null;
        if (!this.scale.scaleStable || grams < 5 || this.stillOn !== null || Math.abs(grams - this.steadyAt) > 2) {
            this.steadyAt = grams;
            this.steadySince = Date.now();
        } else if (this.steadySince && Date.now() - this.steadySince >= STEADY_MS) {
            this.useWeight();
        }
    }

    useWeight(): void {
        this.use();
        const row = this.weighing;
        const grams = this.scale.weightInGrams;
        if (!row || row.saving || grams < 1) return;
        this.stillOn = grams;
        row.count = grams;
        row.state = 'looking';
        this.stopWeighing();
        void this.addWeighed(row);
    }

    private async addWeighed(row: Row): Promise<void> {
        try {
            const { entry } = await this.intake.add({ productId: row.productId, grams: true }, this.wanted(row));
            row.entry = entry;
            row.state = 'added';
            this.sound.emit('good');
            this.labelLater(row);
            void this.save(row);
            this.listen();
        } catch (e) {
            row.state = 'weigh';
            this.stillOn = null;
            this.checkScale();
            this.say('That wasn’t added. Try again.', 'bad', e);
        }
    }

    // LABELS — after a moment, as the place and the date are on them

    private labelLater(row: Row): void {
        clearTimeout(this.timers['label' + row.key]);
        if (row.label === 'printed' || row.label === 'printing' || row.label === 'old') {
            row.label = 'old';
            return;
        }
        row.label = 'due';
        this.timers['label' + row.key] = setTimeout(() => this.printLabel(row), LABEL_DELAY_MS);
    }

    private printDueLabels(): void {
        for (const row of this.rows) if (row.label === 'due') void this.printLabel(row);
    }

    async printLabel(row: Row): Promise<void> {
        clearTimeout(this.timers['label' + row.key]);
        if (row.label === 'printing') return;
        row.label = 'printing';
        for (let i = 0; i < 50 && row.saving; i++) await new Promise(resolve => setTimeout(resolve, 100));
        if (!row.entry || row.undone) { row.label = undefined; return; }
        this.labels.printStockLabel(row.entry.stockItemId, 'auto').subscribe({
            next: () => { if (row.label === 'printing') row.label = 'printed'; },
            error: e => {
                row.label = 'old';
                this.say(`The label for ${row.title} did not print`, 'bad', e);
            }
        });
    }

    labelText(row: Row): string {
        return row.label === 'printing' ? 'Printing' : row.label === 'due' ? 'Label soon' : row.label === 'printed' ? 'Print again' : 'Print a label';
    }

    // DONE, AND WHAT IT WASN'T SURE ABOUT

    done(): void {
        this.use();
        this.voice.cancel();
        this.printDueLabels();
        const next = this.toCheck[0];
        if (!next) return this.leave();
        if (next.state === 'weigh') {
            this.checking = null;
            return this.show(next);
        }
        this.checking = next;
        this.checkScale();
    }

    /** Leave it as it is, and ask again next time. */
    leave(): void { this.closed.emit(); }

    back(): void {
        if (this.naming) this.stopNaming();
        else if (this.checking) { this.checking = null; this.checkScale(); }
        else this.done();
    }

    keepSeparate(row: Row): void {
        row.same = undefined;
        this.done();
    }

    forget(row: Row): void {
        this.drop(row);
        this.done();
    }

    /** Count it together with what was already there. */
    async combine(row: Row): Promise<void> {
        await this.correct(row, { intoId: row.same!.id });
    }

    private async correct(row: Row, to: { title?: string, intoId?: number }): Promise<void> {
        if (this.busy || !row.productId) return;
        this.busy = true;
        try {
            const was = row.productId;
            const { productId, title } = await this.intake.correct(was, to);
            for (const r of this.rows.filter(r => r.productId === was)) {
                r.productId = productId;
                r.title = title;
                r.same = undefined;
                if (r.entry) Object.assign(r.entry, { productId, title });
            }
            this.stopNaming();
            if (this.checking) this.done();
        } catch (e: any) {
            this.say(e?.status === 400 ? e.error.message : 'That didn’t save. Try again.', 'bad', e);
        } finally {
            this.busy = false;
        }
    }

    private fromBefore = new Set<number>();

    private keepForLater(): void {
        const later = this.toCheck.filter(r => !r.saving).map(({ barcode, title, state, count, place, date, productId, weighed, created, entry, same }) =>
            ({ barcode, title, state, count, place, date, productId, weighed, created, entry, same }));
        localStorage.setItem(LATER, JSON.stringify(later));
    }

    private readLater(): Row[] {
        try {
            const rows = (JSON.parse(localStorage.getItem(LATER) || '[]') as Row[]).map(r => ({ ...r, key: this.nextKey++ }));
            rows.forEach(r => this.fromBefore.add(r.key));
            return rows;
        } catch {
            return [];
        }
    }

    // NAMES

    startNaming(row?: Row): void {
        this.use();
        this.voice.cancel();
        this.naming = { row };
        this.type('');
        this.stopWeighing();
    }

    stopNaming(): void {
        this.naming = null;
        this.type('');
        this.checkScale();
    }

    type(text: string): void {
        this.use();
        this.text = text;
        if (!text) this.found = [];
        this.typed.next(text);
    }

    /** Its name was wrong. Only for something new: anything else has a history under that name. */
    private rename(row: Row, name: string): string {
        if (row.state === 'unknown') void this.addNamed(row, { title: name, barcode: row.barcode });
        else if (row.created && row.productId) void this.correct(row, { title: name });
        else return '';
        return `Changing it to ${name}`;
    }

    async saveName(title: string, productId?: number): Promise<void> {
        title = title.trim();
        const row = this.naming?.row;
        if (!title || this.busy) return;
        if (row?.entry) return this.correct(row, productId ? { intoId: productId } : { title });
        this.stopNaming();
        if (row) {
            await this.addNamed(row, { title, productId, barcode: row.barcode });
            if (this.checking === row) this.done();
        } else {
            void this.addNamed(this.newRow({ title }), { title, productId });
            this.listen();
        }
    }

    private async addNamed(row: Row, what: { title: string, productId?: number, barcode?: string, grams?: boolean }): Promise<void> {
        const before = row.state;
        row.state = 'looking';
        row.title = what.title;
        try {
            const outcome = await this.intake.add(what, this.wanted(row));
            if (outcome.entry) row.count = outcome.entry.quantity;
            this.sound.emit('good');
            this.settle(row, outcome);
            if (row.weighed && row.entry) this.labelLater(row);
        } catch (e) {
            if (before === 'unknown') { row.state = before; row.title = 'New barcode'; } else this.drop(row);
            this.say(`${what.title} wasn’t added. Try again.`, 'bad', e);
        }
    }

    // VOICE — a few seconds after each scan, for a fixed set of short commands

    private async listen(ms = LISTEN_MS, tapped = false): Promise<void> {
        if (!this.voiceOn || this.naming || this.checking) return;
        if (this.listening && this.talking) return; // Mid-sentence: that is about the one before
        this.voice.cancel();
        clearTimeout(this.timers['listen']);
        this.listenRow = this.current;
        this.listenTapped = tapped;
        this.talking = false;
        const row = this.listenRow;
        // After the beep, or that is what it hears.
        await new Promise(resolve => this.timers['beep'] = setTimeout(resolve, 400));
        if (this.listenRow !== row || this.naming || this.checking) return;
        this.listening = true;
        void this.voice.start();
        this.timers['listen'] = setTimeout(() => this.stopListening(), ms);
    }

    private stopListening(): void {
        clearTimeout(this.timers['listen']);
        this.voice.cancel();
        this.listening = this.talking = false;
    }

    private onTalking(heard: boolean): void {
        if (!heard || !this.listening || this.talking) return;
        this.talking = true;
        // Long enough for any command; a fan or the radio would go on forever.
        clearTimeout(this.timers['listen']);
        this.timers['listen'] = setTimeout(() => {
            this.voice.stop();
            this.timers['listen'] = setTimeout(() => this.stopListening(), 5000);
        }, 7000);
    }

    toggleVoice(): void {
        this.use();
        if (this.listening) {
            this.voiceOn = false;
            this.stopListening();
        } else {
            this.voiceOn = true;
            void this.listen(8000, true);
        }
        localStorage.setItem('kiosk_groceries_voice', this.voiceOn ? 'on' : 'off');
    }

    private onVoiceError(message: string): void {
        console.warn('Microphone', message);
        this.listening = this.talking = false;
        if (this.listenTapped) this.say('The microphone isn’t available', 'bad');
    }

    private onSpeech(said: string): void {
        if (!this.listening) return;
        clearTimeout(this.timers['listen']);
        this.listening = this.talking = false;
        const commands = said ? understand(said) : null;
        const result = commands && this.obey(commands, this.listenRow);
        if (result) {
            this.use();
            this.showHeard(said, result);
            void this.listen();
            return;
        }
        if (said && this.listenTapped) {
            this.showHeard(said, 'Try “freezer”, “three of them” or “add bananas”');
        }
        if (this.current !== this.listenRow) void this.listen(); // Scanned while that was being said
    }

    private showHeard(said: string, result: string): void {
        this.heard = { said: said.replace(/[.\s]+$/, ''), result };
        clearTimeout(this.timers['heard']);
        this.timers['heard'] = setTimeout(() => this.heard = null, 5000);
    }

    /** Do all of it, and say what changed; '' when there is nothing to change. */
    private obey(commands: Spoken[], row: Row | null): string {
        const usable = row && this.rows.includes(row) && !row.undone ? row : null;
        let fixed = false;
        let result = '';
        for (const c of commands) {
            switch (c.kind) {
                case 'all':
                    this.allTo = c.place;
                    if (usable) { this.setPlace(usable, c.place); fixed = true; }
                    result = `Everything goes to the ${c.place} until you turn it off`;
                    break;
                case 'place': if (usable) { this.setPlace(usable, c.place); fixed = true; } break;
                case 'count': if (usable && !usable.weighed) { this.setCount(usable, c.count); fixed = true; } break;
                case 'more': if (usable && !usable.weighed) { this.setCount(usable, usable.count + c.count); fixed = true; } break;
                case 'date': if (usable) { this.setDate(usable, c.date); fixed = true; } break;
                case 'undo': if (usable) { this.undo(usable); return `${usable.title} was taken back out`; } break;
                case 'name': return (usable && this.rename(usable, c.name[0].toUpperCase() + c.name.slice(1))) || 'Only something new can get another name here';
                case 'done': setTimeout(() => this.done()); return 'Done';
                case 'add': {
                    const name = c.name[0].toUpperCase() + c.name.slice(1);
                    this.printDueLabels();
                    this.forgetUndone();
                    const added = this.newRow({ title: name, count: c.grams || c.count, weighed: !!c.grams, place: c.place || this.allTo });
                    void this.addNamed(added, { title: name, grams: !!c.grams });
                    return `Adding ${name}`;
                }
            }
        }
        if (result) return result;
        if (!fixed) return '';
        const where = usable!.place ? ` in the ${usable!.place}` : '';
        return `${usable!.weighed ? '' : `${usable!.count} `}${usable!.title}${where}${usable!.date ? `, until ${this.until(usable!)}` : ''}`;
    }

    private use(): void { this.lastUsed = Date.now(); }

    private say(message: string, sound?: 'good' | 'bad', error?: unknown): void {
        if (error) console.error(message, error);
        if (sound) this.sound.emit(sound);
        this.snackBar.open(message, 'Close', { duration: 4000 });
    }
}
