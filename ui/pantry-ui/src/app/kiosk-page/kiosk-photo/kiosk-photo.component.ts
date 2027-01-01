import { CommonModule } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, EventEmitter, Input, OnDestroy, OnInit, Output } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import * as QRCode from 'qrcode';
import { Person, PhotoRequest, PhotoService, PhotoWish } from '../../services/photo.service';
import { SpeechPlaybackService } from '../../services/speech-playback.service';

const LOOK_MS = 1200;
/** A finished screen goes away by itself; an answer stays long enough to read. */
const DONE_MS = 8000;
const ANSWER_MS = 3 * 60_000;

/**
 * Asks someone's phone for a photo and shows what came of it. The code on the
 * screen does the same as the notification, for a phone that didn't get one.
 */
@Component({
    selector: 'app-kiosk-photo',
    standalone: true,
    imports: [CommonModule, MatIconModule],
    templateUrl: './kiosk-photo.component.html',
    styleUrls: ['../kiosk-page.component.css', './kiosk-photo.component.css']
})
export class KioskPhotoComponent implements OnInit, OnDestroy {
    /** What to ask for, or what the assistant asked for already. */
    @Input({ required: true }) wish!: PhotoWish | PhotoRequest;
    /** With the request when there is a photo, without when it was called off. */
    @Output() closed = new EventEmitter<PhotoRequest | undefined>();

    request: PhotoRequest | null = null;
    people: Person[] = [];
    code = '';
    /** Shown in place of everything else. */
    broken = '';
    busy = false;
    private choosing = false;
    private timer: any;
    private leaving: any;
    private gone = false;

    constructor(private photos: PhotoService, private playback: SpeechPlaybackService) { }

    async ngOnInit(): Promise<void> {
        void this.photos.people().then(people => this.people = people, () => undefined);
        try {
            const request = 'id' in this.wish ? this.wish : await this.photos.create(this.wish);
            if (this.gone) { void this.photos.close(request.id).catch(() => undefined); return; }
            this.request = request;
            this.code = await QRCode.toDataURL(`homebase://photo/${request.id}`, { margin: 2, scale: 12 });
            this.lookLater();
        } catch (e) {
            this.broken = this.words(e, 'The pantry could not be reached.');
        }
    }

    ngOnDestroy(): void {
        this.gone = true;
        clearTimeout(this.timer);
        clearTimeout(this.leaving);
    }

    get heading(): string {
        switch (this.request?.kind ?? this.wish.kind) {
            case 'product': return 'Add a photo';
            case 'instructions': return 'Instructions from the package';
            case 'question': return 'Show me';
        }
    }

    /** Whose phone is next: nobody was asked yet, or someone else should be. */
    get picking(): boolean { return this.request?.state === 'asked' && (!this.request.to || this.choosing); }

    get methodNames(): string { return (this.request?.methods || []).map(m => m.method).join(', '); }

    get picture(): string {
        const r = this.request;
        return r?.fileId ? this.photos.picture(r.fileId) : r?.photo ? this.photos.questionPhoto(r.photo) : '';
    }

    answerSize(text = ''): string { return text.length > 420 ? 'longest' : text.length > 200 ? 'long' : ''; }

    async send(person: Person): Promise<void> {
        if (!this.request || this.busy) return;
        this.busy = true;
        try {
            this.request = await this.photos.send(this.request.id, person.id);
            this.choosing = false;
        } catch (e) {
            this.request = { ...this.request, problem: this.words(e, 'That did not work. Scan the code instead.') };
        } finally {
            this.busy = false;
        }
    }

    someoneElse(): void { this.choosing = true; }

    /** Nothing more will happen, or nobody wants it any more. */
    close(): void {
        const request = this.request;
        const got = !!request && (request.state === 'ready' || request.state === 'done');
        this.playback.stop();
        // Instructions still being read or checked can be saved from the phone without this screen.
        if (request && (request.state === 'asked' || request.state === 'failed')) void this.photos.close(request.id).catch(() => undefined);
        this.closed.emit(got ? request : undefined);
    }

    private lookLater(): void {
        this.timer = setTimeout(() => void this.look(), LOOK_MS);
    }

    private async look(): Promise<void> {
        const before = this.request!;
        try {
            const now = await this.photos.get(before.id);
            if (this.gone) return;
            this.request = now;
            if (now.state !== before.state) this.changed(now);
            if (now.state === 'ready' || now.state === 'done') return;
        } catch (e) {
            if (this.gone) return;
            if (e instanceof HttpErrorResponse && e.status === 409) {
                this.broken = 'That took too long. Start again when the phone is ready.';
                return;
            }
            // Not reaching the server for a moment: look again
        }
        this.lookLater();
    }

    private changed(now: PhotoRequest): void {
        if (now.state === 'ready') return this.close();
        if (now.state !== 'done') return;
        if (now.answer && now.spoken) void this.playback.speak(now.answer, true);
        this.leaving = setTimeout(() => this.close(), now.answer ? ANSWER_MS : DONE_MS);
    }

    private words(e: unknown, otherwise: string): string {
        return e instanceof HttpErrorResponse && typeof e.error?.message === 'string' && e.status < 500 ? e.error.message : otherwise;
    }
}
