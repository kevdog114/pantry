import { HttpClient } from '@angular/common/http';
import { Injectable } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { EnvironmentService } from './environment.service';

export interface Person { id: number; name: string; }

/** What a photo is wanted of. */
export interface PhotoWish { kind: 'product' | 'instructions' | 'question'; productId?: number; sessionId?: number; }

/** A photo someone's phone was asked for. See PhotoRequests.ts in the server. */
export interface PhotoRequest extends PhotoWish {
    id: string;
    state: 'asked' | 'working' | 'review' | 'ready' | 'done' | 'failed';
    title: string;
    question?: string;
    spoken?: boolean;
    to?: Person;
    problem?: string;
    fileId?: number;
    photo?: string;
    methods?: { method: string, steps: string[] }[];
    answer?: string;
}

/** Asking someone's phone for a photo. */
@Injectable({ providedIn: 'root' })
export class PhotoService {
    constructor(private http: HttpClient, private env: EnvironmentService) { }

    private get url(): string { return `${this.env.apiUrl}/photo-requests`; }

    people() { return firstValueFrom(this.http.get<Person[]>(`${this.url}/people`)); }
    create(wish: PhotoWish) { return firstValueFrom(this.http.post<PhotoRequest>(this.url, wish)); }
    get(id: string) { return firstValueFrom(this.http.get<PhotoRequest>(`${this.url}/${id}`)); }
    send(id: string, to: number) { return firstValueFrom(this.http.post<PhotoRequest>(`${this.url}/${id}/send`, { to })); }
    close(id: string) { return firstValueFrom(this.http.delete(`${this.url}/${id}`)); }
    makeMain(productId: number, fileId: number) { return firstValueFrom(this.http.put(`${this.env.apiUrl}/products/${productId}/main-photo`, { fileId })); }

    picture(fileId: number): string { return `${this.env.apiUrl}/files/${fileId}`; }
    questionPhoto(name: string): string { return `${this.env.apiUrl}/uploads/${name}`; }
}
