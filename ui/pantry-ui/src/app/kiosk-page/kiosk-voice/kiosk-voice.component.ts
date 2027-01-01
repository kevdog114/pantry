import { Component, EventEmitter, Input, OnDestroy, OnInit, Output, ChangeDetectorRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { MatIconModule } from '@angular/material/icon';
import { MarkdownModule } from 'ngx-markdown';
import { Subscription } from 'rxjs';
import { VoiceCaptureService } from '../../services/voice-capture.service';
import { GeminiService, StreamEvent } from '../../services/gemini.service';
import { SpeechPlaybackService } from '../../services/speech-playback.service';

type VoiceState = 'idle' | 'listening' | 'transcribing' | 'thinking' | 'answer' | 'error';

/**
 * Voice-first panel for the kiosk.
 *
 * Deliberately not a chat transcript: on a wall display the useful things are
 * one big target, what it heard, and the answer. History lives in Smart Chat.
 *
 * The cycle is press -> speak -> silence stops capture -> answer, so the only
 * interaction is the initial press. Shown over a recipe, or on its own.
 */
@Component({
    selector: 'app-kiosk-voice',
    standalone: true,
    imports: [CommonModule, MatIconModule, MarkdownModule],
    templateUrl: './kiosk-voice.component.html',
    styleUrls: ['./kiosk-voice.component.css']
})
export class KioskVoiceComponent implements OnInit, OnDestroy {
    /** So the kiosk status bar can report what is really happening. */
    @Output() stateChange = new EventEmitter<VoiceState>();
    @Output() closed = new EventEmitter<void>();
    /** Ask someone's phone for a photo to talk about, in this chat. */
    @Output() wantPhoto = new EventEmitter<number | undefined>();
    /** Start listening at once: the tap that opened the panel was the press. */
    @Input() autoListen = false;
    @Input() examples = '';

    private _state: VoiceState = 'idle';
    get state(): VoiceState { return this._state; }
    set state(value: VoiceState) {
        if (this._state === value) return;
        this._state = value;
        this.stateChange.emit(value);
    }
    transcript = '';
    /** Live input level 0-100, so a dead or muted microphone is visible. */
    level = 0;
    answer = '';
    errorText = '';
    /** Tool names as they run, so the wait is explained rather than blank. */
    activity: string[] = [];
    /** Whether the reply is spoken as well as shown. Persisted per device. */
    speak = false;
    /** True while audio is playing, so the button can show it. */
    speaking = false;

    private sessionId?: number;
    /** A photo that goes with the next question, and then stays on the screen. */
    photo: { id?: string, url: string } | null = null;
    private subs: Subscription[] = [];
    private streamSub?: Subscription;

    constructor(
        private voice: VoiceCaptureService,
        private gemini: GeminiService,
        private playback: SpeechPlaybackService,
        private cd: ChangeDetectorRef
    ) { }

    ngOnInit(): void {
        this.subs.push(
            this.voice.transcript$.subscribe(t => { this.transcript = t; this.cd.detectChanges(); }),
            this.voice.level$.subscribe(v => { this.level = v; this.cd.detectChanges(); }),
            this.voice.transcribing$.subscribe(on => {
                // Capture has stopped but Whisper is still decoding; say so
                // rather than appearing to have ignored the user.
                if (on && this.state === 'listening') { this.state = 'transcribing'; this.cd.detectChanges(); }
            }),
            this.voice.final$.subscribe(text => this.onSpeechFinished(text)),
            this.playback.enabled$.subscribe(on => { this.speak = on; this.cd.detectChanges(); }),
            this.playback.speaking$.subscribe(on => { this.speaking = on; this.cd.detectChanges(); }),
            this.voice.error$.subscribe(msg => {
                this.state = 'error';
                this.errorText = msg.includes('denied') || msg.includes('NotAllowed')
                    ? 'The microphone is blocked for this page.'
                    : `Microphone unavailable: ${msg}`;
                this.cd.detectChanges();
            })
        );
        // After this pass, as it changes what the panel and its host show.
        if (this.autoListen) setTimeout(() => { if (!this.destroyed) void this.toggle(); });
    }

    private destroyed = false;

    ngOnDestroy(): void {
        this.destroyed = true;
        this.voice.stop();
        this.playback.stop();
        this.streamSub?.unsubscribe();
        this.subs.forEach(s => s.unsubscribe());
    }

    get isListening(): boolean { return this.state === 'listening'; }
    get isBusy(): boolean { return this.state === 'listening' || this.state === 'thinking'; }

    /** The one control: start listening, or stop early if already listening. */
    async toggle(): Promise<void> {
        if (this.state === 'listening') { this.voice.stop(); return; }
        if (this.state === 'thinking') return;

        this.playback.stop(); // or the microphone hears the last reply
        this.transcript = '';
        this.answer = '';
        this.errorText = '';
        this.activity = [];
        this.state = 'listening';
        this.cd.detectChanges();
        await this.voice.start();
    }

    /** Stop listening while the photo is taken. */
    askForPhoto(): void {
        this.voice.cancel();
        this.playback.stop();
        if (this.state === 'listening' || this.state === 'transcribing' || this.state === 'error') this.state = 'idle';
        this.wantPhoto.emit(this.sessionId);
    }

    /** The photo is there: the next question is about it. */
    usePhoto(id: string, url: string): void {
        this.photo = { id, url };
        void this.toggle();
    }

    private onSpeechFinished(text: string): void {
        if (this.state !== 'listening' && this.state !== 'transcribing') return;

        if (!text) {
            // Nothing came back. Say so — silently returning to idle is
            // indistinguishable from the button not having worked.
            this.state = 'error';
            this.errorText = 'I did not catch that. Tap the microphone and try again.';
            this.cd.detectChanges();
            return;
        }

        this.transcript = text;
        this.state = 'thinking';
        this.cd.detectChanges();
        this.ask(text);
    }

    private ask(prompt: string): void {
        this.streamSub?.unsubscribe();
        this.playback.stop();
        const photoId = this.photo?.id;
        if (this.photo) this.photo = { url: this.photo.url }; // It is in the chat from now on
        this.streamSub = this.gemini
            .sendMessageStream(prompt, this.sessionId, undefined, undefined, undefined,
                               this.speak ? 'spoken' : 'text', true, photoId)
            .subscribe({
            next: (event: StreamEvent) => {
                if (event.type === 'session' && event.sessionId) {
                    this.sessionId = event.sessionId;
                } else if (event.type === 'tool_call' && event.toolCall) {
                    const label = (event.toolCall.name || '').replace(/^audio_/, '').replace(/_/g, ' ');
                    if (label) { this.activity = [...this.activity, label]; this.cd.detectChanges(); }
                } else if (event.type === 'done') {
                    // Chunks carry the raw JSON envelope, so wait for the parsed
                    // payload rather than streaming braces onto a kitchen wall.
                    const text = this.extractText(event.data);
                    if (!text) {
                        // A turn that ran tools and produced no words is a
                        // failure. Saying "Done." makes it look like it worked,
                        // which sends you to the logs to find out it didn't.
                        this.fail('That finished without an answer. Try asking again.');
                        return;
                    }
                    this.answer = text;
                    this.state = 'answer';
                    this.cd.detectChanges();
                    // Shown as well as spoken: the screen is right there, and a
                    // summary read aloud is easier to trust with the detail
                    // visible beside it. No-op when the toggle is off.
                    void this.playback.speak(this.answer);
                } else if (event.type === 'error') {
                    this.fail(event.message || 'Something went wrong');
                }
            },
            error: (err) => this.fail(err?.message || 'Connection failed'),
            complete: () => {
                // Reaching completion still in 'thinking' means the done event
                // never arrived — surface it instead of inventing a reply.
                if (this.state === 'thinking') {
                    this.fail('The reply never arrived. Try asking again.');
                }
            }
        });
    }

    /**
     * Turn spoken replies on or off.
     *
     * While it is talking this only stops that reply; the next one is spoken.
     */
    toggleSpeak(): void {
        if (this.speaking) this.playback.stop();
        else this.playback.toggle();
        this.cd.detectChanges();
    }

    private fail(message: string): void {
        this.state = 'error';
        this.errorText = message;
        this.cd.detectChanges();
    }

    /** Pull the readable reply out of the response envelope. */
    private extractText(data: any): string {
        const items = data?.items;
        if (!Array.isArray(items)) return typeof data === 'string' ? data : '';
        return items
            .filter((i: any) => i?.type === 'chat')
            .map((i: any) => i.content ?? i.text ?? '')
            .filter(Boolean)
            .join('\n\n');
    }
}
