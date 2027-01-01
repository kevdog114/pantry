import { HttpClient } from '@angular/common/http';
import { Injectable } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { EnvironmentService } from './environment.service';
import { Place } from '../kiosk-page/kiosk-groceries/spoken';

/** An amount that was put away. The server needs it back to change or undo it. */
export interface Entry {
    productId: number;
    title: string;
    stockItemId: number;
    quantity: number;
    weighed: boolean;
    place: Place;
    expirationDate: string | null;
    dates: Record<Place, string>;
    needsDetails: boolean;
    hasPhoto: boolean;
    shoppingItemId: number | null;
}

export interface Wanted {
    quantity: number;
    place?: Place;
    /** Left out for the estimate. */
    expirationDate?: string | null;
}

export interface Outcome {
    entry?: Entry;
    weigh?: { productId: number, title: string, place: Place, needsDetails: boolean };
    unknown?: boolean;
    /** The pantry didn't have this product before. */
    created?: boolean;
    /** It may be another brand of this. */
    same?: { id: number, title: string };
}

/** Putting groceries away. */
@Injectable({ providedIn: 'root' })
export class IntakeService {
    constructor(private http: HttpClient, private env: EnvironmentService) { }

    private post<T>(what: string, body: unknown): Promise<T> {
        return firstValueFrom(this.http.post<T>(`${this.env.apiUrl}/intake/${what}`, body));
    }

    scan(barcode: string, wanted: Wanted) { return this.post<Outcome>('scan', { barcode, ...wanted }); }
    identify(barcode: string, wanted: Wanted) { return this.post<Outcome>('identify', { barcode, ...wanted }); }
    add(what: { productId?: number, title?: string, barcode?: string, grams?: boolean }, wanted: Wanted) { return this.post<Outcome>('add', { ...what, ...wanted }); }
    details(productId: number, place?: Place) { return this.post<{ place: Place }>('details', { productId, place }); }
    change(entry: Entry, wanted: Wanted) { return this.post<{ entry: Entry }>('change', { entry, ...wanted }); }
    undo(entry: Entry) { return this.post<unknown>('undo', { entry }); }
    correct(productId: number, to: { title?: string, intoId?: number }) { return this.post<{ productId: number, title: string }>('correct', { productId, ...to }); }
}
