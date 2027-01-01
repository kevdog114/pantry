import { Injectable, NgZone, isDevMode } from '@angular/core';
import { MatSnackBar } from '@angular/material/snack-bar';
import { SwUpdate, VersionReadyEvent } from '@angular/service-worker';
import { timer } from 'rxjs';
import { filter } from 'rxjs/operators';

/**
 * Notices new deployments and gets the browser onto them.
 *
 * The service worker downloads a new build in the background, but the open
 * page keeps running the old one until it is loaded again:
 *   - kiosk (no one to ask): reload as soon as the screen is not in use
 *   - everywhere else: offer a Reload button rather than yanking the page
 *     out from under someone mid-sentence
 */
@Injectable({ providedIn: 'root' })
export class AppUpdateService {
    private static readonly FIRST_CHECK_MS = 30_000;
    /** How often to ask the server whether a new build exists. */
    private static readonly CHECK_INTERVAL_MS = 60_000;
    /** How often to look again whether a kiosk in use is free to reload. */
    private static readonly RETRY_MS = 5_000;

    /** Set by the kiosk page: whether a reload now would interrupt something. */
    busy: (() => boolean) | null = null;

    private started = false;
    private reloading = false;

    constructor(
        private updates: SwUpdate,
        private zone: NgZone,
        private snackBar: MatSnackBar
    ) { }

    /** @param isKiosk asked when a build is ready, as the kiosk starts on another page. */
    start(isKiosk: () => boolean): void {
        if (this.started || isDevMode() || !this.updates.isEnabled) return;
        this.started = true;

        this.updates.versionUpdates
            .pipe(filter((e): e is VersionReadyEvent => e.type === 'VERSION_READY'))
            .subscribe(() => this.onVersionReady(isKiosk));

        // A broken build can leave the worker unable to serve the app at all;
        // a hard reload is the only way out of that.
        this.updates.unrecoverable.subscribe(() => {
            this.snackBar.open('Update problem — reloading', '', { duration: 3000 });
            setTimeout(() => document.location.reload(), 1500);
        });

        // On a clock, not on ApplicationRef.isStable: the kiosk page always has
        // a repeating timer running, so it never becomes stable and would never
        // check. Outside the zone, so this timer doesn't do the same to others.
        this.zone.runOutsideAngular(() => {
            timer(AppUpdateService.FIRST_CHECK_MS, AppUpdateService.CHECK_INTERVAL_MS).subscribe(() => {
                this.updates.checkForUpdate().catch(() => undefined);
            });
        });
    }

    private onVersionReady(isKiosk: () => boolean): void {
        if (isKiosk()) {
            this.reloadWhenFree();
            return;
        }
        const ref = this.snackBar.open('A new version is available', 'Reload', { duration: 0 });
        ref.onAction().subscribe(() => this.reload());
    }

    private reloadWhenFree(): void {
        if (this.reloading) return; // Already waiting, for an earlier build
        this.reloading = true;
        this.zone.runOutsideAngular(() => {
            const waiting = setInterval(() => {
                if (this.busy?.()) return;
                clearInterval(waiting);
                this.reload();
            }, AppUpdateService.RETRY_MS);
        });
    }

    private reload(): void {
        // Reload even if activating fails: a fresh load gets the new build too.
        this.updates.activateUpdate().catch(() => undefined).then(() => document.location.reload());
    }
}
