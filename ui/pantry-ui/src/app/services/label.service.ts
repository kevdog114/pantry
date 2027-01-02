import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { EnvironmentService } from './environment.service';
import { toDateString } from './calendar-date';

@Injectable({
  providedIn: 'root'
})
export class LabelService {
  private apiUrl: string;

  constructor(private http: HttpClient, private env: EnvironmentService) {
    this.apiUrl = this.env.apiUrl;
  }

  printStockLabel(stockId: number, size: string = 'standard', copies: number = 1): Observable<any> {
    return this.http.post(`${this.apiUrl}/labels/stock/${stockId}`, { size, copies });
  }

  printQuickLabel(type: string, date: Date, size: string, copies: number = 1): Observable<any> {
    return this.http.post(`${this.apiUrl}/labels/quick-print`, {
      type,
      date: toDateString(date),
      size,
      copies
    });
  }

  /** Somebody's own words; with a date, "Prepared" and that date under them. */
  printWords(words: string, prepared: Date | null, size: string, copies: number): Observable<any> {
    return this.http.post(`${this.apiUrl}/labels/quick-print`, {
      words,
      ...(prepared && { type: 'Prepared', date: toDateString(prepared) }),
      size,
      copies
    });
  }

  printModifierLabel(action: string, date: string, expiration: string, copies: number = 1, size: string = 'continuous'): Observable<any> {
    return this.http.post(`${this.apiUrl}/labels/modifier`, { action, date, expiration, copies, size });
  }

  printRecipeLabel(recipeId: number, size: string): Observable<any> {
    return this.http.post(`${this.apiUrl}/labels/recipe/${recipeId}`, { size });
  }

  printReceipt(recipeId: number): Observable<any> {
    return this.http.post(`${this.apiUrl}/labels/receipt/${recipeId}`, {});
  }

  printShoppingList(): Observable<any> {
    return this.http.post(`${this.apiUrl}/labels/shopping-list`, {});
  }
}
