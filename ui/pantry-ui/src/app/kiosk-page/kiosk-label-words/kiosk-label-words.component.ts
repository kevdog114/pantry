import { CommonModule } from '@angular/common';
import { Component, EventEmitter, Input, OnDestroy, OnInit, Output } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { Subscription } from 'rxjs';
import { VoiceCaptureService } from '../../services/voice-capture.service';
import { KioskKeyboardComponent } from '../kiosk-keyboard/kiosk-keyboard.component';
import { labelWords } from './fit-words';

/** What a label should say, typed or spoken. */
@Component({
    selector: 'app-kiosk-label-words',
    standalone: true,
    imports: [CommonModule, MatIconModule, KioskKeyboardComponent],
    template: `
        <section class="screen grey">
            <header>
                <button class="back" (click)="closed.emit()" aria-label="Back to labels"><mat-icon>arrow_back</mat-icon></button>
                <h1 class="text" [class.hint]="!text"><span>{{ text || 'What should it say?' }}</span><i></i></h1>
            </header>
            <div class="body typing">
                <div class="found say">
                    <button (click)="toggleMic()" [disabled]="state === 'reading'"><mat-icon>mic</mat-icon>{{ state === 'listening' ? 'Listening' : state === 'reading' ? 'One moment' : 'Say it' }}</button>
                    <p>{{ problem || (state === 'listening' ? 'Say the words for the label' : 'Or type it') }}</p>
                </div>
                <app-kiosk-keyboard [value]="text" (valueChange)="type($event)">
                    <button class="main" (click)="done.emit(text.trim())" [disabled]="!text.trim()"><mat-icon>check</mat-icon>Done</button>
                </app-kiosk-keyboard>
            </div>
        </section>`,
    styleUrls: ['../kiosk-page.component.css', '../kiosk-typing.css'],
    styles: [`
        .say button { display: flex; align-items: center; justify-content: center; gap: calc(18 * var(--u)); font-size: calc(48 * var(--u)); }
        .say p { grid-column: 2 / -1; }
    `]
})
export class KioskLabelWordsComponent implements OnInit, OnDestroy {
    @Input() text = '';
    @Output() done = new EventEmitter<string>();
    @Output() closed = new EventEmitter<void>();

    state: 'idle' | 'listening' | 'reading' = 'idle';
    problem = '';
    private subs = new Subscription();

    constructor(private voice: VoiceCaptureService) { }

    ngOnInit(): void {
        this.subs.add(this.voice.listening$.subscribe(on => {
            if (!on && this.state === 'listening') this.state = 'reading';
        }));
        this.subs.add(this.voice.final$.subscribe(said => {
            if (this.state === 'idle') return;
            this.state = 'idle';
            const words = labelWords(said || '').slice(0, 60);
            if (words) this.text = words; else this.problem = 'I didn’t hear anything. Try again, or type it.';
        }));
        this.subs.add(this.voice.error$.subscribe(() => {
            this.state = 'idle';
            this.problem = 'The microphone isn’t available. You can type it.';
        }));
    }

    ngOnDestroy(): void {
        this.subs.unsubscribe();
        this.voice.cancel();
    }

    type(text: string): void {
        if (this.state !== 'idle') { this.state = 'idle'; this.voice.cancel(); }
        this.problem = '';
        this.text = text;
    }

    async toggleMic(): Promise<void> {
        this.problem = '';
        if (this.state === 'listening') return this.voice.stop();
        await this.voice.start();
        if (this.voice.isListening) this.state = 'listening';
    }
}
