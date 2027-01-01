import { Component, HostListener, OnDestroy, OnInit, NgZone, ViewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterModule, Router } from '@angular/router';
import { MatIconModule } from '@angular/material/icon';
import { LabelService } from '../services/label.service';
import { KioskService } from '../services/kiosk.service';
import { MAT_SNACK_BAR_DEFAULT_OPTIONS, MatSnackBar, MatSnackBarModule } from '@angular/material/snack-bar';
import { HttpClient } from '@angular/common/http';
import { EnvironmentService } from '../services/environment.service';
import { HardwareBarcodeScannerService } from '../hardware-barcode-scanner.service';
import { ProductListService } from '../components/product-list/product-list.service';
import { TagsService } from '../tags.service';
import { Product, ProductTags, StockItem } from '../types/product';
import { finalize, firstValueFrom, interval, Subscription } from 'rxjs';

import { Recipe, RecipeQuickAction } from '../types/recipe';

import { SocketService } from '../services/socket.service';
import { KioskVoiceComponent } from './kiosk-voice/kiosk-voice.component';
import { KioskHomeComponent, HomeTarget } from './kiosk-home/kiosk-home.component';
import { KioskShoppingComponent } from './kiosk-shopping/kiosk-shopping.component';
import { KioskKeypadComponent } from './kiosk-keypad/kiosk-keypad.component';
import { KioskCookComponent, CookAction } from './kiosk-cook/kiosk-cook.component';
import { SipService, SipConfig, SipCallState, SipIncomingCall } from '../services/sip.service';
import { SettingsService } from '../settings/settings.service';
import { HardwareService } from '../services/hardware.service';
import { SpeechPlaybackService } from '../services/speech-playback.service';
import { AppUpdateService } from '../services/app-update.service';
import { toDateString } from '../services/calendar-date';

type ViewState = 'MAIN' | 'INVENTORY_MENU' | 'UTILITIES' | 'SCALE' | 'COOK' | 'TIMERS' | 'LABELS' | 'SHOPPING' | 'PHONE' | 'VOICE';

interface DateChoice { label: string; date: Date; }

type Panel = { title: string } & (
    | { kind: 'count', save: (count: number) => void }
    | { kind: 'weight', save: (grams: number) => void }
    | { kind: 'date', save: (date: Date) => void }
    | { kind: 'expires', choices: DateChoice[], save: (date: Date | null) => void }
);

@Component({
    selector: 'app-kiosk-page',
    standalone: true,
    imports: [
        CommonModule,
        RouterModule,
        MatIconModule,
        MatSnackBarModule,
        KioskVoiceComponent,
        KioskHomeComponent,
        KioskCookComponent,
        KioskKeypadComponent,
        KioskShoppingComponent
    ],
    providers: [
        // At the top: the buttons people press next are along the bottom.
        { provide: MAT_SNACK_BAR_DEFAULT_OPTIONS, useValue: { verticalPosition: 'top', panelClass: 'kiosk-message' } },
        MatSnackBar
    ],
    templateUrl: './kiosk-page.component.html',
    styleUrls: ['./kiosk-page.component.css']
})
export class KioskPageComponent implements OnInit, OnDestroy {
    @ViewChild(KioskShoppingComponent) private shopping?: KioskShoppingComponent;

    /** The Ask panel is open over the recipe. */
    askingInCook = false;
    /** Which step of the recipe is showing, from 0. */
    cookStep = 0;
    private voiceAnsweredAt = 0;

    // Status Section
    readonly scanPrompt = 'Scan Barcode...'; // status while waiting for a scan
    status: string = 'Ready';
    statusSubtext: string = '';
    activeMode: 'NONE' | 'RESTOCK' | 'CONSUME' | 'CHECK_STATUS' = 'NONE';

    // Check Status State
    checkStatusProduct: Product | null = null;
    checkStatusStockItem: StockItem | null = null;
    checkStatusStockItems: StockItem[] = [];
    checkStatusIsStockScan: boolean = false;

    // Add food
    pendingProduct: Product | null = null;
    pendingExpiration: Date | null = null;
    /** How many, or grams; 0 while it still has to be weighed. */
    pendingQuantity = 1;
    addedCount = 0;

    // Use up: an item kept by weight, waiting to hear how much is left
    consumeProduct: Product | null = null;
    consumeTargetItem: StockItem | null = null;

    /** Leftovers or a frozen batch being put away from the open recipe. */
    store: { kind: 'leftovers' | 'freeze', count: number, grams: number, expires: Date | null } | null = null;

    /** A question asked over the current screen. */
    panel: Panel | null = null;
    panelDigits = '';

    /** Something is being saved or printed; a second tap would do it twice. */
    saving = false;

    isOnline: boolean = false;

    // View State
    viewState: ViewState = 'MAIN';

    // Info Footer
    appVersion = '';
    currentDate: Date = new Date();
    timezone: string = Intl.DateTimeFormat().resolvedOptions().timeZone;
    private timer: any;

    // Printer logic
    labelSizeCode: string = 'continuous';

    labelKinds = ['Prepared', 'Opened', 'Thawed', 'Frozen', 'Best by'];
    labelKind = 'Prepared';
    /** null for today, whatever day that is when it prints. */
    labelDay: Date | null = null;
    labelCopies = 1;

    scannerClaimedBy: string | null = null;
    amIClaiming: boolean = false;

    // SIP Logic
    pbxConfig: SipConfig | null = null;
    callState: SipCallState | null = null;
    incomingCall: SipIncomingCall | null = null;
    dialNumber: string = '';

    // COOK Logic
    selectedRecipe: Recipe | null = null;
    availableInstructions: Recipe[] = [];
    activeTimers: any[] = [];
    keypadMinutes: string = '';
    expiredTimer: any = null;
    private alarmInterval: any = null;
    private alarmContext: AudioContext | null = null;
    targetWeight: number | null = null;
    targetName = '';
    activeMealPlanId: number | null | undefined = null;

    upcomingMeals: any[] = [];
    private timersSub: Subscription | null = null;

    // Hardware Test Logic
    micStream: MediaStream | null = null;
    micVolume: number = 0;
    audioContext: AudioContext | null = null;
    analyser: AnalyserNode | null = null;
    micFrameId: number | null = null;
    /** The program on the kiosk that runs the scale, scanner and printer; null if it doesn't answer. */
    bridge: { version: string, scales?: unknown[] } | null = null;
    bridgeText = '';

    constructor(
        private router: Router,
        private labelService: LabelService,
        private kioskService: KioskService,
        private snackBar: MatSnackBar,
        private env: EnvironmentService,
        private hardwareScanner: HardwareBarcodeScannerService,
        private http: HttpClient,
        private socketService: SocketService,
        private productService: ProductListService,
        private tagsService: TagsService,
        private ngZone: NgZone,
        private sipService: SipService,
        private settingsService: SettingsService,
        private hardwareService: HardwareService,
        private speechPlayback: SpeechPlaybackService,
        private appUpdate: AppUpdateService
    ) { }

    ngOnInit(): void {
        this.appUpdate.busy = () => this.inUse;
        this.appVersion = this.env.appVersion;

        // Load Timezone
        this.settingsService.getSettings().subscribe(res => {
            if (res.data && res.data['system_timezone']) {
                this.timezone = res.data['system_timezone'];
            }
        });

        // The assistant turning to another step of the recipe
        this.socketService.on('recipe_step', (data, reply) => {
            this.ngZone.run(() => reply?.(this.turnStepForAssistant(data)));
        });

        // The assistant opening a recipe on this screen
        this.socketService.on('open_recipe', (data, reply) => {
            this.ngZone.run(() => reply?.(this.openRecipeForAssistant(data?.recipeId)));
        });

        this.connectedSub = this.socketService.connected$.subscribe(connected => {
            this.isOnline = connected;
            this.reportedScreen = undefined; // The server forgets it on disconnect
            if (connected) {
                const kIdStr = localStorage.getItem('kiosk_id');
                if (kIdStr) {
                    this.socketService.emit('bind_to_kiosk', parseInt(kIdStr));
                }
            }
        });

        // Timer for date update
        this.timer = setInterval(() => {
            this.ngZone.run(() => {
                this.currentDate = new Date();
            });
        }, 5000);

        // Detect printer (reused logic)
        this.detectPrinterMedia();

        // BLOCK default barcode behavior by default on this page
        // Create a handler for main menu scans
        this.hardwareScanner.setCustomHandler(this.handleMainBarcode.bind(this));

        const kIdStr = localStorage.getItem('kiosk_id');
        if (kIdStr) {
            const kioskId = parseInt(kIdStr);
            this.hardwareScanner.claimScanner(kioskId);
        }

        this.hardwareScanner.claimedBy$.subscribe(claimer => {
            this.scannerClaimedBy = claimer;
            this.amIClaiming = claimer === 'Me';
        });

        // SIP Init
        if (kIdStr) {
            const kioskId = parseInt(kIdStr);
            this.sipService.getConfig(kioskId);

            this.sipService.config$.subscribe(cfg => {
                this.pbxConfig = cfg;
            });

            this.sipService.callState$.subscribe(state => {
                this.ngZone.run(() => {
                    this.callState = state;
                    if (state && state.state === 'CONFIRMED') {
                        // In call
                    }
                });
            });

            this.sipService.incomingCall$.subscribe(call => {
                this.ngZone.run(() => {
                    this.incomingCall = call;
                    if (call) {
                        // Auto answer or show overlay?
                        // User requirement: "automatically put it on speaker and display... overlay"
                        // This implies answering.
                        // But we wait for user to confirm? No "automatically put it on speaker".
                        // Wait, if we answer, we are CONNECTED.
                        // Does "put on speaker" mean answer? Usually yes.
                        // I will trigger answer.

                        // But if I auto-answer, I should probably wait a split second?
                        // Actually, let's implement the overlay first.
                        // If I answer immediately, the overlay shows "Connected" with "Hangup".
                        // I'll auto-answer if not already active.
                        if (!this.callState || this.callState.state === 'DISCONNECTED') {
                            console.log("Auto answering call on speaker");
                            // this.answerCall(); // Uncomment to enable auto-answer
                        }
                    }
                });
            });
        }

        // Timer Polling - Replaced with WebSockets
        this.fetchTimers();
        this.timersSub = this.socketService.fromEvent('timers_updated').subscribe(() => {
            this.fetchTimers();
        });

        // Global interval to fetch timers periodically (backup for socket)
        this.pollTimer = setInterval(() => this.fetchTimers(), 10000);

        this.screenTimer = setInterval(() => this.reportScreen(), 500);

        this.tickTimer = setInterval(() => {
            // Local decrement for smoothness based on calculated end time if available
            const now = Date.now();
            this.activeTimers.forEach(t => {
                const prevRemaining = t.remainingSeconds;
                if (t.endTimestamp) {
                    const remaining = Math.max(0, Math.floor((t.endTimestamp - now) / 1000));
                    t.remainingSeconds = remaining;
                } else if (t.remainingSeconds > 0) {
                    t.remainingSeconds--;
                }
                // Detect timer just expired (was > 0, now === 0)
                if (prevRemaining > 0 && t.remainingSeconds === 0 && !this.expiredTimer) {
                    this.triggerTimerExpired(t);
                }
            });
        }, 1000);
    }
    ngOnDestroy(): void {
        if (this.timer) clearInterval(this.timer);
        clearInterval(this.pollTimer);
        clearInterval(this.tickTimer);
        this.appUpdate.busy = null;
        this.stopScaleRead();
        this.stopMicTest();
        this.hardwareScanner.setCustomHandler(null);
        if (this.timersSub) this.timersSub.unsubscribe();
        if (this.screenTimer) clearInterval(this.screenTimer);
        this.connectedSub?.unsubscribe();
        this.pendingOpen?.unsubscribe();
        this.socketService.removeListener('open_recipe');
        this.socketService.removeListener('recipe_step');
        this.socketService.emit('kiosk_screen', { recipeId: null });
        this.stopAlarm();
    }

    // ASSISTANT — what it knows about, and can do to, this screen

    private screenTimer: any;
    private pollTimer: any;
    private tickTimer: any;
    private connectedSub: Subscription | null = null;
    private pendingOpen: Subscription | null = null;
    /** What the server was last told; undefined when it has to be told again. */
    private reportedScreen: string | undefined;

    private lastUsed = 0;

    @HostListener('document:pointerdown')
    onTouch() { this.lastUsed = Date.now(); }

    /**
     * Whether loading the page again would interrupt something. Screens left
     * open and forgotten stop counting after a while, a recipe never does.
     */
    private get inUse(): boolean {
        if (this.selectedRecipe || this.store || this.panel || this.pendingProduct || this.consumeProduct || this.saving || this.shopping?.text) return true;
        if (this.asking || this.speechPlayback.speaking || this.micStream) return true;
        if (this.incomingCall || (this.callState && this.callState.state !== 'DISCONNECTED')) return true;
        // A timer that ended during the reload would never ring.
        if (this.expiredTimer || this.activeTimers.some(t => t.remainingSeconds < 30)) return true;
        const quietMinutes = this.viewState === 'MAIN' && this.activeMode === 'NONE' ? 1 : 10;
        return Date.now() - this.lastUsed < quietMinutes * 60_000;
    }

    /** Tell the server which recipe is open, so "how much butter?" can be about it. */
    private reportScreen() {
        const recipeId = this.selectedRecipe?.id ?? null;
        const screen = { recipeId, step: recipeId ? this.cookStep + 1 : null };
        if (!this.isOnline || JSON.stringify(screen) === this.reportedScreen) return;
        this.reportedScreen = JSON.stringify(screen);
        this.socketService.emit('kiosk_screen', screen);
    }

    /** "Next step", "go back", "step four". */
    private turnStepForAssistant(data: any): any {
        const steps = this.selectedRecipe?.steps || [];
        if (!this.selectedRecipe) return { success: false, message: 'No recipe is open on the kitchen screen.' };
        if (!steps.length) return { success: false, message: 'This recipe has no steps written down.' };
        const to = data?.step ? data.step - 1 : this.cookStep + (data?.move === 'previous' ? -1 : 1);
        if (!(to >= 0 && to < steps.length)) {
            return { success: false, message: `The screen stays on step ${this.cookStep + 1}; the recipe has steps 1 to ${steps.length}.` };
        }
        this.cookStep = to;
        return { success: true, step: to + 1, of: steps.length, text: steps[to].description };
    }

    /** Open a recipe as if its barcode had been scanned in Cook mode. */
    private openRecipeForAssistant(recipeId: number): { success: boolean, message?: string } {
        if (!recipeId) return { success: false, message: 'No recipe was given.' };
        // Leaving these would throw away what was entered.
        if (this.activeMode !== 'NONE' || this.store || this.panel || this.shopping?.text) {
            return { success: false, message: 'The kitchen screen is in the middle of something else. Finish or close it first.' };
        }

        const open = () => {
            if (this.viewState === 'SCALE') this.closeScale();
            this.openCook();
            this.handleCookBarcode(`R-${recipeId}`);
        };
        this.pendingOpen?.unsubscribe();
        if (!this.asking) {
            open();
            return { success: true };
        }

        // Asked from this screen: leaving the voice panel would cut off the
        // reply, so wait for it to be spoken. The timeout covers silent replies.
        const started = Date.now();
        let spoke = false;
        this.pendingOpen = interval(250).subscribe(() => {
            const speaking = this.speechPlayback.speaking;
            spoke = spoke || speaking;
            const answered = this.voiceAnsweredAt > started;
            const done = spoke ? !speaking : answered && Date.now() - this.voiceAnsweredAt > 2500;
            if (this.asking && !done && Date.now() - started < 30000) return;
            this.pendingOpen?.unsubscribe();
            if (this.asking) open();
        });
        return { success: true };
    }

    // ... (rest of methods)

    openPhone() {
        this.viewState = 'PHONE';
        this.dialNumber = '';
    }

    get callerName(): string {
        const number = this.incomingCall?.remote_uri.match(/sips?:([^@>]+)/)?.[1] || this.incomingCall?.remote_uri || this.dialNumber;
        return this.pbxConfig?.extensions?.find(e => e.number === number)?.name || number;
    }

    dial(number: string) {
        this.dialNumber = number;
        const kIdStr = localStorage.getItem('kiosk_id');
        if (!kIdStr) return;
        this.sipService.dial(parseInt(kIdStr), number);
    }

    hangupCall() {
        const kIdStr = localStorage.getItem('kiosk_id');
        if (!kIdStr) return;
        this.sipService.hangup(parseInt(kIdStr));
    }

    answerCall() {
        const kIdStr = localStorage.getItem('kiosk_id');
        if (!kIdStr) return;
        this.sipService.answer(parseInt(kIdStr));
    }

    detectPrinterMedia() {
        this.kioskService.getKiosks().subscribe(kiosks => {
            let found = false;
            for (const kiosk of kiosks) {
                if (kiosk.devices) {
                    const printer = kiosk.devices.find(d => d.type === 'PRINTER' && (d.status === 'ONLINE' || d.status === 'READY'));
                    if (printer && printer.details) {
                        try {
                            const details = typeof printer.details === 'string' ? JSON.parse(printer.details) : printer.details;
                            if (details.detected_label) {
                                const w = details.detected_label.width;
                                if (w >= 50) {
                                    this.labelSizeCode = 'continuous';
                                } else if (w > 0 && w < 30) {
                                    this.labelSizeCode = '23mm';
                                } else {
                                    this.labelSizeCode = details.media || 'continuous';
                                }
                            }
                            found = true;
                        } catch (e) {
                            console.error("Error parsing printer details", e);
                        }
                    }
                }
                if (found) break;
            }
        });
    }

    // Session State
    sessionLog: { title: string, status: string, time: Date, type: 'success' | 'error' | 'info' }[] = [];
    lastScan: { title: string, status: string, type: 'success' | 'error' | 'info' } | null = null;

    private addToLog(title: string, status: string, type: 'success' | 'error' | 'info' = 'success') {
        this.lastScan = { title, status, type };
        this.lastUsed = Date.now();
        this.sessionLog.unshift({ title, status, time: new Date(), type });
        // Keep log size manageable
        if (this.sessionLog.length > 50) this.sessionLog.pop();
    }

    // Actions
    setMode(mode: 'RESTOCK' | 'CONSUME' | 'CHECK_STATUS') {
        this.activeMode = mode;
        this.status = 'Scan Barcode...';
        this.statusSubtext = '';
        this.sessionLog = [];
        this.lastScan = null;

        this.pendingProduct = null;
        this.addedCount = 0;
        this.consumeProduct = null;
        this.consumeTargetItem = null;
        this.checkStatusProduct = null;
        this.checkStatusStockItem = null;
        this.checkStatusStockItems = [];
        this.checkStatusIsStockScan = false;

        if (mode === 'RESTOCK') {
            this.hardwareScanner.setCustomHandler(this.handleRestockBarcode.bind(this));
        } else if (mode === 'CONSUME') {
            this.hardwareScanner.setCustomHandler(this.handleConsumeBarcode.bind(this));
        } else if (mode === 'CHECK_STATUS') {
            this.hardwareScanner.setCustomHandler(this.handleCheckStatusBarcode.bind(this));
        }
    }

    openInventoryMenu() {
        this.viewState = 'INVENTORY_MENU';
        this.status = 'Inventory';
        this.statusSubtext = '';
        this.activeMode = 'NONE';
        this.hardwareScanner.setCustomHandler(() => { });
    }

    closeInventoryMenu() {
        this.viewState = 'MAIN';
        this.status = 'Ready';
        this.statusSubtext = '';
        this.activeMode = 'NONE';
        this.hardwareScanner.setCustomHandler(this.handleMainBarcode.bind(this));
    }

    /** Back to the Food menu. */
    finishAction() {
        this.activeMode = 'NONE';
        this.pendingProduct = null;
        this.consumeProduct = null;
        this.openInventoryMenu();
    }

    async resolveBarcode(rawBarcode: string): Promise<{ product: Product | null, stockItem: StockItem | null }> {
        const lower = rawBarcode.toLowerCase();

        try {
            if (lower.startsWith('sk-') || lower.startsWith('s2-')) {
                // Stock Item Lookup
                const idStr = rawBarcode.substring(3);
                try {
                    const item = await firstValueFrom(this.http.get<StockItem>(this.env.apiUrl + "/stock-items/" + idStr));
                    if (item && item.productId) {
                        const product = await firstValueFrom(this.productService.Get(item.productId));
                        return { product, stockItem: item };
                    }
                } catch (e) {
                    // Stock item not found
                    return { product: null, stockItem: null };
                }
            } else {
                // Product Barcode Lookup
                try {
                    const product = await firstValueFrom(this.http.get<Product>(this.env.apiUrl + "/barcodes/products?barcode=" + rawBarcode));
                    return { product, stockItem: null };
                } catch (e) {
                    return { product: null, stockItem: null };
                }
            }
        } catch (e) {
            console.error("Error resolving barcode", e);
        }
        return { product: null, stockItem: null };
    }

    async handleMainBarcode(barcode: string) {
        // Only from the home screen, or while checking one item after another.
        if (!barcode || (this.viewState !== 'MAIN' && this.activeMode !== 'CHECK_STATUS')) return;
        this.status = "Analyzing...";

        // HOME ASSISTANT SCAN — handled by backend MQTT, don't process locally
        if (barcode.toLowerCase().startsWith('ha:')) {
            this.status = "Sent to Home Assistant";
            this.statusSubtext = barcode.substring(3);
            this.addToLog("Home Assistant", barcode.substring(3), 'success');
            this.playSuccessSound();
            this.showTempStatus("Sent to Home Assistant", barcode.substring(3), 3000);
            return;
        }

        // RECIPE SCAN
        if (barcode.toLowerCase().startsWith('r-')) {
            this.openCook();
            await this.handleCookBarcode(barcode);
            return;
        }

        // GENERIC / PRODUCT SCAN - Quick Check Status
        await this.handleCheckStatusBarcode(barcode);
        // Auto-navigate into check status view
        if (this.checkStatusProduct) {
            this.activeMode = 'CHECK_STATUS';
            this.viewState = 'INVENTORY_MENU';
        }
    }

    async handleRestockBarcode(barcode: string) {
        if (!barcode) return;

        // HOME ASSISTANT SCAN — handled by backend MQTT
        if (barcode.toLowerCase().startsWith('ha:')) {
            this.addToLog("Home Assistant", barcode.substring(3), 'success');
            this.playSuccessSound();
            this.showTempStatus("Sent to Home Assistant", barcode.substring(3), 3000);
            return;
        }

        // Scanning the next thing adds the one before it.
        this.closePanel();
        if (this.pendingProduct) {
            if (!this.pendingQuantity) {
                this.snackBar.open(`${this.pendingProduct.title} was not added: it still had to be weighed`, 'Close', { duration: 6000 });
            } else if (!await this.saveCurrentPendingItem()) {
                return;
            }
        }
        this.cancelRestockItem();

        this.status = 'Checking the pantry';
        this.lastScan = { title: 'Looking it up', status: '', type: 'info' };

        try {
            const { product, stockItem } = await this.resolveBarcode(barcode);

            if (product) {
                // Default Exp logic with Gemini Enhancement
                let days = product.refrigeratorLifespanDays || product.pantryLifespanDays;

                if (!days) {
                    this.status = `Working out how long ${product.title} keeps`;

                    try {
                        const geminiRes = await firstValueFrom(this.http.post<any>(this.env.apiUrl + "/gemini/product-details", {
                            productTitle: product.title,
                            productId: product.id
                        }));
                        if (geminiRes && geminiRes.data) {
                            // We prefer refrigerator lifespan for fresh items usually
                            const gDays = geminiRes.data.refrigeratorLifespanDays || geminiRes.data.pantryLifespanDays;
                            if (gDays) {
                                days = gDays;
                                // Automatically saved to product on backend if productId was provided
                            }
                        }
                    } catch (e) {
                        console.warn("Gemini expiration lookup failed", e);
                    }
                }

                this.offerToAdd(product, days);
            } else {
                // Not Found
                if (barcode.toLowerCase().startsWith('sk-') || barcode.toLowerCase().startsWith('s2-')) {
                    this.addToLog("That label isn't in the pantry", 'It was probably used up already', 'error');
                    this.playErrorSound();
                    return;
                }
                await this.handleNewProduct(barcode);
            }
        } catch (err) {
            console.error("Scan Error", err);
            this.addToLog("That didn't work", 'Scan it again', 'error');
            this.playErrorSound();
            setTimeout(() => this.status = "Scan Barcode...", 3000);
        }
    }

    async handleConsumeBarcode(barcode: string) {
        if (!barcode) return;

        // HOME ASSISTANT SCAN — handled by backend MQTT
        if (barcode.toLowerCase().startsWith('ha:')) {
            this.addToLog("Home Assistant", barcode.substring(3), 'success');
            this.playSuccessSound();
            this.showTempStatus("Sent to Home Assistant", barcode.substring(3), 3000);
            return;
        }
        this.cancelConsume();
        this.status = 'Checking the pantry';
        this.lastScan = { title: 'Looking it up', status: '', type: 'info' };

        try {
            const { product, stockItem } = await this.resolveBarcode(barcode);

            if (product) {
                // Find stock item
                let targetItem: StockItem | undefined;

                if (stockItem) {
                    targetItem = stockItem;
                } else if (product.stockItems && product.stockItems.length > 0) {
                    // Pick the best one
                    const sorted = product.stockItems.sort((a, b) => {
                        if (a.opened && !b.opened) return -1;
                        if (!a.opened && b.opened) return 1;
                        const da = a.expirationDate ? new Date(a.expirationDate).getTime() : 0;
                        const db = b.expirationDate ? new Date(b.expirationDate).getTime() : 0;
                        return da - db;
                    });
                    targetItem = sorted[0];
                }

                if (targetItem && targetItem.id) {
                    // Check if this is a weight-based item with partial use enabled
                    if (product.trackCountBy === 'weight' && targetItem.canPartialUse !== false) {
                        if (this.activeMode !== 'CONSUME') return; // Left while it was being looked up
                        this.consumeProduct = product;
                        this.consumeTargetItem = targetItem;
                        this.playSuccessSound();
                        return;
                    }

                    // Regular quantity-based consumption
                    if (targetItem.quantity > 1) {
                        await firstValueFrom(this.productService.UpdateStock(targetItem.id, {
                            ...targetItem,
                            quantity: targetItem.quantity - 1
                        }));
                    } else {
                        await firstValueFrom(this.productService.DeleteStock(targetItem.id));
                    }
                    this.addToLog(product.title, '1 used up', 'success');
                    this.playSuccessSound();
                } else {
                    this.addToLog(product.title, 'There was none left in the pantry', 'error');
                    this.playErrorSound();
                }

            } else {
                this.addToLog("That isn't in the pantry", 'Use Add food to add it', 'error');
                this.playErrorSound();
            }
        } catch (err) {
            console.error("Scan Error", err);
            this.addToLog("That didn't work", 'Scan it again', 'error');
            this.playErrorSound();
            setTimeout(() => this.status = "Scan Barcode...", 3000);
        }
    }

    async handleCheckStatusBarcode(barcode: string) {
        if (!barcode) return;

        // HOME ASSISTANT SCAN — handled by backend MQTT
        if (barcode.toLowerCase().startsWith('ha:')) {
            this.addToLog("Home Assistant", barcode.substring(3), 'success');
            this.playSuccessSound();
            this.showTempStatus("Sent to Home Assistant", barcode.substring(3), 3000);
            return;
        }
        this.status = 'Looking it up';
        this.statusSubtext = "";

        // Reset
        this.checkStatusProduct = null;
        this.checkStatusStockItem = null;
        this.checkStatusStockItems = [];
        this.checkStatusIsStockScan = false;

        try {
            const { product, stockItem } = await this.resolveBarcode(barcode);

            if (product) {
                this.checkStatusProduct = product;

                // Sort stock items
                let allItems = product.stockItems || [];
                allItems.sort((a, b) => {
                    const da = a.expirationDate ? new Date(a.expirationDate).getTime() : 9999999999999;
                    const db = b.expirationDate ? new Date(b.expirationDate).getTime() : 9999999999999;
                    return da - db;
                });
                this.checkStatusStockItems = allItems;

                if (stockItem) {
                    this.checkStatusIsStockScan = true;
                    this.checkStatusStockItem = stockItem;
                }

                this.status = "Check Status";
                this.statusSubtext = product.title;
                this.playSuccessSound();
            } else {
                this.status = "That isn't in the pantry";
                this.showTempStatus(this.status, '', 3000);
                this.playErrorSound();
            }
        } catch (err) {
            console.error("Scan Error", err);
            this.status = "Error processing scan.";
            this.playErrorSound();
            setTimeout(() => this.status = "Scan Barcode...", 3000);
        }
    }

    // Used something kept by weight
    async consumeUseAll() {
        const item = this.consumeTargetItem;
        const product = this.consumeProduct;
        if (!item || !product || this.saving) return;
        const had = this.consumeItemCurrentWeight;
        this.saving = true;
        try {
            await firstValueFrom(this.productService.DeleteStock(item.id!));
            this.cancelConsume();
            this.addToLog(product.title, `All ${had} used up`, 'success');
            this.playSuccessSound();
        } catch (e) {
            this.failed('Could not save that', e);
        } finally {
            this.saving = false;
        }
    }

    openConsumeWeighRemaining() {
        this.openPanel({ kind: 'weight', title: 'Weigh what is left', save: grams => this.saveConsumeRemaining(grams) });
    }

    private async saveConsumeRemaining(weight: number) {
        const item = this.consumeTargetItem;
        const product = this.consumeProduct;
        if (!item || !product) return;

        // More left than there was: take it as fully consumed.
        if (weight >= item.quantity) return this.consumeUseAll();
        this.saving = true;
        try {
            await firstValueFrom(this.productService.UpdateStock(item.id!, { ...item, quantity: weight }));
            this.cancelConsume();
            this.addToLog(product.title, `${Math.round(item.quantity - weight)} g used, ${weight} g left`, 'success');
            this.playSuccessSound();
        } catch (e) {
            this.failed('Could not save that', e);
        } finally {
            this.saving = false;
        }
    }

    cancelConsume() {
        this.closePanel();
        this.consumeProduct = null;
        this.consumeTargetItem = null;
        this.status = this.scanPrompt;
        this.statusSubtext = '';
    }

    private failed(message: string, error: unknown) {
        console.error(message, error);
        this.snackBar.open(message, 'Close', { duration: 4000 });
        this.playErrorSound();
    }

    get consumeItemCurrentWeight(): string {
        if (!this.consumeTargetItem) return '';
        const qty = this.consumeTargetItem.quantity;
        if (qty >= 1000) {
            return `${(qty / 1000).toFixed(2)} kg`;
        }
        return `${Math.round(qty)} g`;
    }

    get checkStatusTotalQty(): number {
        return this.checkStatusStockItems.reduce((acc, item) => acc + item.quantity, 0);
    }

    get checkStatusSourceRecipeId(): number | undefined {
        return this.checkStatusProduct?.prepRecipeId || this.checkStatusProduct?.leftoverRecipeId;
    }

    async viewRecipeFromCheckStatus(recipeId: number) {
        try {
            const recipe = await firstValueFrom(this.http.get<Recipe>(`${this.env.apiUrl}/recipes/${recipeId}`));
            if (recipe) {
                this.checkStatusProduct = null;
                this.checkStatusStockItem = null;
                this.checkStatusStockItems = [];
                this.checkStatusIsStockScan = false;

                this.viewState = 'COOK';
                this.activeMode = 'NONE';
                this.hardwareScanner.setCustomHandler(this.handleCookBarcode.bind(this));

                this.selectInstruction(recipe);
            }
        } catch (e) {
            console.error("Failed to load recipe", e);
            this.showTempStatus("The recipe did not open", "", 3000);
        }
    }

    get relevantExpDate(): Date | null {
        const item = this.checkStatusIsStockScan ? this.checkStatusStockItem : this.checkStatusStockItems[0];
        return item?.expirationDate ? new Date(item.expirationDate) : null;
    }

    isExpiringSoon(): boolean {
        const date = this.relevantExpDate;
        return !!date && date.getTime() - Date.now() <= 7 * 24 * 60 * 60 * 1000;
    }

    isExpired(): boolean {
        // Good through the end of the day on the label.
        const date = this.relevantExpDate;
        return !!date && toDateString(date) < toDateString(new Date());
    }

    // WORDS AND SIZES

    /** Today, Tomorrow, January 14; with the year once that could be misread. */
    dayName(date: Date | null, short = false): string {
        if (!date) return short ? 'No date' : 'Never';
        const tomorrow = new Date();
        tomorrow.setDate(tomorrow.getDate() + 1);
        if (toDateString(date) === toDateString(new Date())) return 'Today';
        if (toDateString(date) === toDateString(tomorrow)) return 'Tomorrow';
        const far = Math.abs(date.getTime() - Date.now()) > 300 * 24 * 60 * 60 * 1000;
        return date.toLocaleDateString('en-US', { month: short || far ? 'short' : 'long', day: 'numeric', year: far ? 'numeric' : undefined });
    }

    /** Long names get smaller type, so they fit without being cut. */
    nameSize(name = ''): string {
        return name.length > 60 ? 'longest' : name.length > 28 ? 'long' : '';
    }

    async handleNewProduct(barcode: string) {
        this.status = 'Not seen before, looking up the product';

        // OFF Lookup
        let offProductName: string = '';
        let offBrand: string = '';
        try {
            const offRes = await firstValueFrom(this.http.get<any>("https://world.openfoodfacts.org/api/v2/product/" + barcode));
            if (offRes && offRes.product) {
                offProductName = offRes.product.product_name || '';
                offBrand = offRes.product.brands || '';
            }
        } catch (e) { console.warn("OFF lookup failed"); }

        // Even without OFF data, proceed — Gemini may still identify 
        // the product from the barcode number alone.
        const productName = offProductName || `Barcode ${barcode}`;
        const brand = offBrand;

        this.status = 'Seeing if it is something we already keep';

        // Gemini Match Check — try to link to an existing product
        let matchId: number | null = null;
        // Only attempt match if we have a real product name from OFF
        if (offProductName) {
            try {
                const matchRes = await firstValueFrom(this.http.post<any>(`${this.env.apiUrl}/gemini/product-match`, {
                    productName,
                    brand
                }));
                matchId = matchRes.matchId || null;

                if (matchId) {
                    // LINK to existing
                    try {
                        const existingProduct = await firstValueFrom(this.productService.Get(matchId));

                        // Add barcode to product
                        const updatedBarcodes = existingProduct.barcodes || [];
                        updatedBarcodes.push({
                            barcode: barcode,
                            brand: brand,
                            description: "Added via Kiosk",
                            tags: [],
                            ProductId: existingProduct.id,
                            id: 0,
                            quantity: 1
                        });

                        const updatePayload = {
                            ...existingProduct,
                            barcodes: updatedBarcodes
                        };

                        await firstValueFrom(this.productService.Update(updatePayload));

                        this.offerToAdd(existingProduct, existingProduct.refrigeratorLifespanDays);
                        return;
                    } catch (linkErr) {
                        console.error("Failed to link to existing product", linkErr);
                        // Fall through to create new
                        matchId = null;
                    }
                }
            } catch (matchErr) {
                console.warn("Gemini product-match failed, will create new product", matchErr);
            }
        }

        // CREATE NEW — attempt with Gemini barcode-details, with OFF fallback
        let details: any = null;
        try {
            this.status = 'Filling in the details';
            const detailsRes = await firstValueFrom(this.http.post<any>(`${this.env.apiUrl}/gemini/barcode-details`, {
                productName,
                brand,
                existingProductTitle: ""
            }));
            details = detailsRes.data;
        } catch (e) {
            console.warn("Gemini barcode-details failed, will use OFF data if available", e);
        }

        // Determine the best title: prefer Gemini, fall back to OFF
        const geminiTitle = details?.title;
        const isGenericTitle = !geminiTitle || geminiTitle === 'Unknown Product' || geminiTitle === 'New Product' || geminiTitle === `Barcode ${barcode}`;
        const candidateTitle = isGenericTitle ? offProductName : geminiTitle;

        // If we have NO usable title at all (no OFF data, no Gemini), give up
        if (!candidateTitle) {
            this.addToLog("I don't know that one", 'Add it from a phone or computer first', 'error');
            this.playErrorSound();
            setTimeout(() => this.status = "Scan Barcode...", 3000);
            return;
        }

        // Resolve Tags (wrapped in its own try-catch so failures don't block creation)
        const tagIds: number[] = [];
        try {
            if (details?.tags && Array.isArray(details.tags)) {
                const allTags = await firstValueFrom(this.tagsService.GetAll());
                for (const tagName of details.tags) {
                    const existing = allTags.find(t => t.name.toLowerCase() === tagName.toLowerCase());
                    if (existing) {
                        tagIds.push(existing.id);
                    } else {
                        try {
                            const newTag = await firstValueFrom(this.tagsService.Create({ name: tagName, group: 'General' } as any));
                            tagIds.push(newTag.id);
                        } catch (e) { console.warn("Tag create failed", e); }
                    }
                }
            }
        } catch (e) {
            console.warn("Tag resolution failed, creating product without tags", e);
        }

        // Create Product
        try {
            const newProductPayload: any = {
                title: candidateTitle,
                tagIds: tagIds,
                barcodes: [{
                    barcode: barcode,
                    brand: details?.brand || brand || "",
                    description: details?.description || "",
                    tags: [],
                    quantity: 1
                }],
                refrigeratorLifespanDays: details?.refrigeratorLifespanDays,
                freezerLifespanDays: details?.freezerLifespanDays,
                openedLifespanDays: details?.openedLifespanDays,
                trackCountBy: details?.trackCountBy || 'quantity',
                autoPrintLabel: details?.autoPrintLabel || false,
            };

            const createdProduct = await firstValueFrom(this.productService.Create(newProductPayload));

            this.offerToAdd(createdProduct, createdProduct.refrigeratorLifespanDays);
            return;

        } catch (e) {
            console.error("Product creation failed", e);
            this.addToLog(candidateTitle, 'Could not be saved. Scan it again', 'error');
            this.playErrorSound();
            setTimeout(() => this.status = "Scan Barcode...", 3000);
        }
    }

    async addStock(product: Product, quantity: number, explicitExpiration?: Date | null): Promise<StockItem | null> {
        // Create stock item
        const today = new Date();

        let expDate: Date | null | undefined = explicitExpiration;

        // If explicitExpiration is not provided, use default calculation
        if (expDate === undefined) {
            // Default expiration?
            const days = product.refrigeratorLifespanDays || 365;
            const d = new Date();
            d.setDate(today.getDate() + days);
            d.setHours(0, 0, 0, 0);
            expDate = d;
        }

        // If expDate is null (meaning 'None'), we should probably set it to null in payload
        // The API/Type expects Date | null.

        return await firstValueFrom(this.productService.CreateStock({
            productId: product.id,
            quantity: quantity,
            canPartialUse: product.trackCountBy === 'weight',
            expirationDate: expDate as any,
            productBarcodeId: product.barcodes?.[0]?.id || 0,
            opened: false,
            frozen: false,
            expirationExtensionAfterThaw: 0,
            unit: product.trackCountBy === 'weight' ? 'g' : 'unit'
        }), { defaultValue: null });
    }

    /** Ask how many and when it expires, before adding it. */
    private offerToAdd(product: Product, days?: number | null) {
        if (this.activeMode !== 'RESTOCK') return; // Left while it was being looked up
        this.pendingProduct = product;
        this.pendingQuantity = product.trackCountBy === 'weight' ? 0 : 1;
        this.pendingExpiration = this.daysFromToday(days || 365);
        this.lastScan = null;
        this.playSuccessSound();
    }

    private daysFromToday(days: number): Date {
        const date = new Date();
        date.setHours(0, 0, 0, 0);
        date.setDate(date.getDate() + days);
        return date;
    }

    private monthsFromToday(months: number): Date {
        const date = this.daysFromToday(0);
        const day = date.getDate();
        date.setMonth(date.getMonth() + months);
        if (date.getDate() !== day) date.setDate(0); // August 31 and 6 months is the end of February
        return date;
    }

    openRestockWeigh() {
        this.openPanel({ kind: 'weight', title: 'Weigh it', save: grams => this.pendingQuantity = grams });
    }

    openRestockQuantity() {
        this.openPanel({ kind: 'count', title: 'How many?', save: count => this.pendingQuantity = count });
    }

    openRestockExpiration() {
        this.openPanel({
            kind: 'expires', title: 'When does it expire?', save: date => this.pendingExpiration = date,
            choices: [
                { label: '4 days', date: this.daysFromToday(4) },
                { label: '1 week', date: this.daysFromToday(7) },
                { label: '2 weeks', date: this.daysFromToday(14) },
                { label: '6 months', date: this.monthsFromToday(6) },
                { label: '1 year', date: this.monthsFromToday(12) },
                { label: '2 years', date: this.monthsFromToday(24) }
            ]
        });
    }

    cancelRestockItem() {
        this.closePanel();
        this.pendingProduct = null;
        this.status = this.scanPrompt;
        this.statusSubtext = '';
    }

    private async saveCurrentPendingItem(): Promise<boolean> {
        const product = this.pendingProduct;
        if (!product || !this.pendingQuantity || this.saving) return false;
        this.saving = true;
        try {
            await this.addStock(product, this.pendingQuantity, this.pendingExpiration);
            this.addedCount++;
            const amount = product.trackCountBy === 'weight' ? `${this.pendingQuantity} g` : this.pendingQuantity;
            const until = this.pendingExpiration ? `, good until ${this.dayName(this.pendingExpiration)}` : '';
            this.addToLog(product.title, `${amount} added${until}`, 'success');
            return true;
        } catch (e) {
            this.failed(`${product.title} could not be added. Try again`, e);
            return false;
        } finally {
            this.saving = false;
        }
    }

    async confirmRestockItem() {
        if (await this.saveCurrentPendingItem()) {
            this.playSuccessSound();
            this.cancelRestockItem();
        }
    }

    async finishRestockSession() {
        if (await this.saveCurrentPendingItem()) {
            this.playSuccessSound();
            this.finishAction();
        }
    }

    // PANELS — how many, how heavy, which date

    openPanel(panel: Panel) {
        this.panelDigits = '';
        this.panel = panel;
        if (panel.kind === 'weight') this.startScaleRead();
    }

    closePanel() {
        if (this.panel?.kind === 'weight') this.stopScaleRead();
        this.panel = null;
    }

    async savePanel() {
        const panel = this.panel;
        if (panel?.kind === 'count') {
            const count = parseInt(this.panelDigits, 10);
            if (!count) return;
            this.closePanel();
            panel.save(count);
        } else if (panel?.kind === 'weight') {
            const grams = await this.settledWeight();
            if (grams === null || this.panel !== panel) return;
            this.closePanel();
            panel.save(grams);
        } else if (panel?.kind === 'date') {
            const date = this.typedDate;
            if (!date) return;
            this.closePanel();
            panel.save(date);
        }
    }

    chooseDate(date: Date | null) {
        const panel = this.panel;
        if (panel?.kind !== 'expires') return;
        this.closePanel();
        panel.save(date);
    }

    typeExpiration() {
        const panel = this.panel;
        if (panel?.kind === 'expires') this.openPanel({ kind: 'date', title: panel.title, save: panel.save });
    }

    /** What has been typed so far, as mm/dd/yyyy. */
    get typedDateText(): string {
        const d = this.panelDigits.padEnd(8, '–');
        return `${d.slice(0, 2)}/${d.slice(2, 4)}/${d.slice(4)}`;
    }

    get typedDate(): Date | null {
        const [, mm, dd, yyyy] = this.panelDigits.match(/^(\d\d)(\d\d)(20\d\d)$/)?.map(Number) || [];
        const date = new Date(yyyy, mm - 1, dd);
        return date.getMonth() === mm - 1 && date.getDate() === dd ? date : null;
    }

    playSuccessSound() {
        try {
            const ctx = new (window.AudioContext || (window as any).webkitAudioContext)();
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();

            osc.connect(gain);
            gain.connect(ctx.destination);

            osc.type = 'sine';
            osc.frequency.setValueAtTime(523.25, ctx.currentTime); // C5
            osc.frequency.setValueAtTime(659.25, ctx.currentTime + 0.1); // E5

            gain.gain.setValueAtTime(0.3, ctx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.3);

            osc.start();
            osc.stop(ctx.currentTime + 0.3);

            // Cleanup provided by GC largely, but context persists. 
            // Ideally reuse context but for simple one-off:
            setTimeout(() => ctx.close(), 500);
        } catch (e) { }
    }

    playErrorSound() {
        try {
            const ctx = new (window.AudioContext || (window as any).webkitAudioContext)();
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();

            osc.connect(gain);
            gain.connect(ctx.destination);

            osc.type = 'sawtooth';
            osc.frequency.setValueAtTime(150, ctx.currentTime);
            osc.frequency.linearRampToValueAtTime(100, ctx.currentTime + 0.3);

            gain.gain.setValueAtTime(0.3, ctx.currentTime);
            gain.gain.linearRampToValueAtTime(0.01, ctx.currentTime + 0.3);

            osc.start();
            osc.stop(ctx.currentTime + 0.3);

            setTimeout(() => ctx.close(), 500);
        } catch (e) { }
    }

    formatDateMeal(date: Date): string {
        return date.toLocaleDateString('en-US', { timeZone: this.timezone, weekday: 'short', month: 'numeric', day: 'numeric' });
    }

    showTempStatus(msg: string, subtext: string, duration: number) {
        this.status = msg;
        this.statusSubtext = subtext;

        setTimeout(() => {
            if (this.activeMode === 'RESTOCK' || this.activeMode === 'CONSUME' || this.activeMode === 'CHECK_STATUS') {
                this.status = "Scan Barcode...";
                this.statusSubtext = "";
            } else if (this.viewState === 'MAIN') {
                this.status = 'Ready';
                this.statusSubtext = '';
            } else if (this.viewState === 'COOK' && !this.selectedRecipe && !this.availableInstructions.length) {
                this.status = this.cookPrompt;
                this.statusSubtext = '';
            }
        }, duration);
    }

    openUtilities() {
        this.viewState = 'UTILITIES';
        this.activeMode = 'NONE';
        this.hardwareScanner.setCustomHandler(() => { });

        this.bridge = null;
        this.bridgeText = 'Checking';
        this.hardwareService.checkBridge().subscribe(bridge => {
            this.bridge = bridge;
            this.bridgeText = 'Not answering';
        });
    }

    closeUtilities() {
        this.stopMicTest();
        this.viewState = 'MAIN';
        this.status = 'Ready';
        this.statusSubtext = '';
        this.hardwareScanner.setCustomHandler(this.handleMainBarcode.bind(this));
    }

    // LABELS
    openLabels() {
        this.viewState = 'LABELS';
        this.labelKind = 'Prepared';
        this.labelDay = null;
        this.labelCopies = 1;
    }

    get labelDate(): Date {
        return this.labelDay || this.currentDate;
    }

    openLabelDay() {
        this.openPanel({ kind: 'date', title: 'Which day?', save: date => this.labelDay = date });
    }

    printLabel() {
        if (this.saving) return;
        const copies = this.labelCopies;
        this.saving = true;
        this.labelService.printQuickLabel(this.labelKind, this.labelDay || new Date(), this.labelSizeCode, copies)
            .pipe(finalize(() => this.saving = false))
            .subscribe({
                next: () => this.snackBar.open(copies === 1 ? 'Label printed' : `${copies} labels printed`, 'Close', { duration: 2000 }),
                error: e => this.failed('The label did not print', e)
            });
    }

    closeLabels() {
        this.viewState = 'MAIN';
        this.status = 'Ready';
        this.statusSubtext = '';
    }

    // State for Cook Mode Scale Menu
    showScaleOptions: boolean = false;

    scaleAction() {
        if (this.selectedRecipe && this.viewState === 'COOK') {
            this.showScaleOptions = true;
        } else {
            this.openFreeScale();
        }
    }

    openFreeScale() {
        this.viewState = 'SCALE';
        this.status = 'Scale';
        this.startScaleRead();
    }

    /** Grams still to add: 0 once it is close enough, below 0 when over. */
    get targetLeft(): number | null {
        if (!this.targetWeight) return null;
        const left = Math.round(this.targetWeight - this.currentWeight);
        return Math.abs(left) <= Math.max(1, this.targetWeight * 0.01) ? 0 : left;
    }

    get targetText(): string {
        const left = this.targetLeft || 0;
        return left > 0 ? `${left} g to go` : left < 0 ? `${-left} g too much` : 'That’s enough';
    }

    closeScale() {
        this.stopScaleRead();
        this.targetWeight = null;
        if (this.selectedRecipe) {
            this.viewState = 'COOK';
            this.status = this.selectedRecipe.title;
            this.showScaleOptions = false;
        } else {
            this.viewState = 'MAIN';
            this.status = 'Ready';
        }
    }

    // TIMERS
    openTimers() {
        this.viewState = 'TIMERS';
        this.keypadMinutes = '';
    }

    // VOICE — the assistant as a kiosk view, so the kiosk shell is never left.
    openVoice() {
        if (this.viewState === 'COOK' && this.selectedRecipe) {
            this.showScaleOptions = false;
            this.askingInCook = true;
        } else {
            this.viewState = 'VOICE';
        }
    }

    get asking(): boolean {
        return this.viewState === 'VOICE' || (this.viewState === 'COOK' && this.askingInCook);
    }

    /** When the last answer arrived; opening a recipe waits for it to be spoken. */
    onVoiceState(state: string) {
        if (state === 'answer' || state === 'error') this.voiceAnsweredAt = Date.now();
    }

    closeVoice() {
        this.askingInCook = false;
        if (this.viewState !== 'VOICE') return;
        this.hardwareScanner.setCustomHandler(this.handleMainBarcode.bind(this)); // It may have been opened from Cook
        this.viewState = 'MAIN';
        this.status = 'Ready';
        this.statusSubtext = '';
    }

    // HOME AND COOK — screens that draw everything themselves

    get clock(): string {
        return this.currentDate.toLocaleTimeString('en-US', { timeZone: this.timezone, hour: 'numeric', minute: '2-digit' })
            .replace(/\s?[AP]M$/, '');
    }

    /** What the home screen says when a scan there has a result. */
    get homeMessage(): string {
        return this.status === 'Ready' ? '' : [this.status, this.statusSubtext].filter(Boolean).join(': ');
    }

    openFromHome(target: HomeTarget) {
        switch (target) {
            case 'cook': return this.openCook();
            case 'food': return this.openInventoryMenu();
            case 'timers': return this.openTimers();
            case 'scale': return this.openFreeScale();
            case 'shopping': return this.openShopping();
            case 'labels': return this.openLabels();
            case 'utilities': return this.openUtilities();
            case 'ask': return this.openVoice();
        }
    }

    onCookAction(action: CookAction) {
        if (action !== 'ask') this.askingInCook = false;
        if (action !== 'weigh') this.showScaleOptions = false;
        switch (action) {
            case 'back': return this.closeCook();
            case 'ask': return this.openVoice();
            case 'timers': return this.openTimers();
            case 'weigh': return this.recipeScaleActions.length ? this.scaleAction() : this.openFreeScale();
            case 'print': return this.printRecipeReceipt();
            case 'leftovers': return this.openStore('leftovers');
            case 'freeze': return this.openStore('freeze');
        }
    }

    weighForRecipe(action: RecipeQuickAction | null) {
        if (action) this.startQuickAction(action);
        else this.openFreeScale();
    }

    get recipeTimerActions(): RecipeQuickAction[] {
        return this.selectedRecipe?.quickActions?.filter(a => a.type === 'timer') || [];
    }

    get recipeScaleActions(): RecipeQuickAction[] {
        return this.selectedRecipe?.quickActions?.filter(a => a.type === 'weigh' || a.type === 'scale') || [];
    }

    closeTimers() {
        if (this.selectedRecipe) {
            this.viewState = 'COOK';
            this.status = this.selectedRecipe.title;
        } else {
            this.viewState = 'MAIN';
            this.status = 'Ready';
        }
    }

    createTimer(minutes: number, name?: string) {
        const duration = minutes * 60;
        this.http.post(`${this.env.apiUrl}/timers`, {
            name: name || `${minutes} Minutes`,
            duration: duration
        }).subscribe({
            next: () => this.fetchTimers(),
            error: e => this.failed('The timer did not start', e)
        });
    }

    keypadStartTimer() {
        const minutes = parseInt(this.keypadMinutes, 10);
        if (!minutes) return;
        this.createTimer(minutes);
        this.keypadMinutes = '';
    }

    /** The recipe's timers that aren't running yet. */
    get idleRecipeTimers(): RecipeQuickAction[] {
        return this.recipeTimerActions.filter(a => !this.activeTimers.some(t => t.name === a.name));
    }

    /** Recipes save timers in minutes, often without saying so. */
    minutesText(value: string): string {
        return /^[\d\s-]+$/.test(value) ? `${value.trim()} min` : value;
    }

    byId(_: number, item: { id: number }): number { return item.id; }

    removeTimer(id: number) {
        this.http.delete(`${this.env.apiUrl}/timers/${id}`).subscribe(() => {
            this.fetchTimers();
        });
    }

    fetchTimers() {
        this.http.get<any[]>(`${this.env.apiUrl}/timers`).subscribe({
            next: (response: any) => {
                const timers = response.data || [];
                const now = new Date().getTime();
                this.activeTimers = timers.map((t: any) => {
                    const start = new Date(t.startedAt).getTime();
                    const end = start + (t.duration * 1000);
                    const remaining = Math.max(0, Math.floor((end - now) / 1000));
                    return {
                        id: t.id,
                        name: t.name,
                        remainingSeconds: remaining,
                        totalSeconds: t.duration,
                        endTimestamp: end // Store end time for local calc
                    };
                }).filter((t: any) => t.remainingSeconds > 0 || (t.remainingSeconds === 0 && this.expiredTimer?.id === t.id));
            },
            error: (e) => console.error("Failed to fetch timers", e)
        });
    }

    // Scale Logic
    scaleStreamSub: any = null;
    currentWeight: number = 0;
    scaleStable: boolean = false;   // False while the load is still moving
    scaleProblem: string = '';      // Why there is no weight, if there isn't
    isCapturing: boolean = false;   // CAPTURE was pressed and is waiting for a steady weight

    get scaleStatus(): string {
        if (this.scaleProblem) return this.scaleProblem;
        return this.scaleStable ? 'Steady' : 'Settling';
    }

    /**
     * The weight in whole grams once the scale has settled, so CAPTURE can be
     * pressed while the item is still landing. Null if it doesn't settle (the
     * user is told), or if the weigh screen was left while waiting.
     */
    private async settledWeight(): Promise<number | null> {
        if (this.isCapturing) return null;
        this.isCapturing = true;
        const session = this.scaleStreamSub;
        const deadline = Date.now() + 3000;
        try {
            while (!this.scaleStable && Date.now() < deadline) {
                await new Promise(resolve => setTimeout(resolve, 50));
                if (this.scaleStreamSub !== session) return null;
            }
        } finally {
            this.isCapturing = false;
        }

        const weight = Math.round(this.currentWeight);
        if (!this.scaleStable) {
            this.snackBar.open(this.scaleProblem || "The scale hasn't settled. Keep it still and try again.", "Close", { duration: 3000 });
            return null;
        }
        if (weight <= 0) {
            this.snackBar.open("Weight must be > 0", "Close", { duration: 1500 });
            return null;
        }
        return weight;
    }

    /** The scale drifts a little below zero when it is empty. */
    get weightInGrams(): number {
        return Math.round(this.currentWeight) || 0;
    }

    /** How full the screen is, in percent. */
    get progressValue(): number {
        return this.targetWeight ? Math.min(Math.max(this.currentWeight / this.targetWeight * 100, 0), 100) : 0;
    }

    get weightInLbsOz(): string {
        const totalOz = this.currentWeight * 0.035274;
        const lbs = Math.floor(totalOz / 16);
        const remainingOz = totalOz % 16;
        if (lbs > 0) {
            return `${lbs} lb ${remainingOz.toFixed(1)} oz`;
        }
        return `${remainingOz.toFixed(1)} oz`;
    }

    startScaleRead() {
        // Assume kiosk ID is known or current context
        // KioskPage usually runs on a "Kiosk" which might not know its ID easily unless stored?
        // KioskService usually stores 'kiosk_id' in localStorage
        const kIdStr = localStorage.getItem('kiosk_id');
        if (!kIdStr) {
            this.snackBar.open("Kiosk ID not found", "Close");
            return;
        }
        const kioskId = parseInt(kIdStr);

        this.stopScaleRead();
        // Don't let the last item's weight stand in for this one's
        this.currentWeight = 0;
        this.scaleStable = false;
        this.scaleProblem = '';

        // Join room
        this.socketService.emit('bind_to_kiosk', kioskId);
        // Start polling
        this.socketService.emit('read_scale', { kioskId, requestId: 'init' });

        const handler = (data: any) => {
            this.ngZone.run(() => {
                if (data.success && data.data) {
                    // Always grams. Bridges that don't report 'stable' are taken as steady.
                    this.currentWeight = data.data.weight;
                    this.scaleStable = data.data.stable !== false;
                    this.scaleProblem = '';
                } else {
                    this.currentWeight = 0;
                    this.scaleStable = false;
                    this.scaleProblem = data.message || 'No reading from the scale';
                }
            });
        };

        this.socketService.on('scale_reading', handler);
        this.scaleStreamSub = handler;
    }

    stopScaleRead() {
        if (this.scaleStreamSub) {
            this.socketService.removeListener('scale_reading');
            this.scaleStreamSub = null;
        }
    }

    tareScale() {
        const kIdStr = localStorage.getItem('kiosk_id');
        if (!kIdStr) return;
        const kioskId = parseInt(kIdStr);
        const requestId = `tare_kiosk_${Date.now()}`;

        this.snackBar.open('Setting to zero', 'Close', { duration: 2000 });

        const handler = (data: any) => {
            if (data.requestId === requestId) {
                this.socketService.removeListener('tare_complete');
                if (data.success) {
                    this.snackBar.open('Set to zero', 'Close', { duration: 3000 });
                } else {
                    this.snackBar.open('The scale could not be set to zero: ' + data.message, 'Close', { duration: 3000 });
                }
            }
        };
        this.socketService.on('tare_complete', handler);
        this.socketService.emit('tare_scale', { kioskId, requestId });
    }

    // SHOPPING LIST
    openShopping() {
        this.viewState = 'SHOPPING';
        this.activeMode = 'NONE';
        this.hardwareScanner.setCustomHandler(this.handleShoppingBarcode.bind(this));
    }

    closeShopping() {
        this.viewState = 'MAIN';
        this.status = 'Ready';
        this.statusSubtext = '';
        this.hardwareScanner.setCustomHandler(this.handleMainBarcode.bind(this));
    }

    /** An empty package: put it on the list. */
    async handleShoppingBarcode(barcode: string) {
        if (!barcode || barcode.toLowerCase().startsWith('ha:')) return; // Those go to Home Assistant
        this.lastUsed = Date.now();
        if (barcode.toLowerCase().startsWith('r-')) {
            this.failed('That is a recipe card. Scan something to buy.', barcode);
            return;
        }
        const { product } = await this.resolveBarcode(barcode);
        if (!this.shopping) return; // Left the screen meanwhile
        if (!product) {
            this.failed('That isn’t in the pantry yet. Type its name instead.', barcode);
            return;
        }
        if (await this.shopping.add(product.title, product.id)) this.playSuccessSound();
        else this.playErrorSound();
    }

    printShoppingList() {
        this.snackBar.open('Printing shopping list...', 'Close', { duration: 2000 });
        this.labelService.printShoppingList().subscribe({
            next: () => {
                this.snackBar.open('Shopping list sent to printer!', 'Close', { duration: 2000 });
            },
            error: (err) => {
                console.error('Failed to print shopping list', err);
                const msg = err?.error?.message || 'Failed to print shopping list';
                this.snackBar.open(msg, 'Close', { duration: 3000 });
            }
        });
    }

    // COOK METHODS
    private readonly cookPrompt = 'Scan a recipe card';

    openCook() {
        this.viewState = 'COOK';
        this.askingInCook = false;
        this.showScaleOptions = false;
        this.status = this.cookPrompt;
        this.statusSubtext = '';
        this.selectedRecipe = null;
        this.availableInstructions = [];
        this.activeMode = 'NONE';

        // Refresh timers when entering Cook
        this.fetchTimers();

        // Handler for Recipe Barcodes
        this.hardwareScanner.setCustomHandler(this.handleCookBarcode.bind(this));

        this.fetchUpcomingMeals();
    }

    closeCook() {
        this.viewState = 'MAIN';
        this.status = 'Ready';
        this.statusSubtext = '';
        this.selectedRecipe = null;
        this.availableInstructions = [];
        // Clean timers
        // Clean timers
        // this.activeTimers.forEach(t => clearInterval(t.interval));
        // this.activeTimers = []; // DO NOT CLEAR - PERSIST GLOBALLY
        this.hardwareScanner.setCustomHandler(this.handleMainBarcode.bind(this));
        this.fetchTimers();
    }

    async handleCookBarcode(barcode: string) {
        if (!barcode) return;
        if (this.store) {
            this.snackBar.open('Finish putting this away first', 'Close', { duration: 3000 });
            return;
        }

        // Expected format R-<ID> or recipe:<ID>
        const lower = barcode.toLowerCase();
        let recipeId: number | null = null;

        if (lower.startsWith('r-')) {
            recipeId = parseInt(barcode.substring(2));
        } else if (lower.startsWith('recipe:')) {
            recipeId = parseInt(barcode.substring(7));
        }

        if (recipeId) {
            this.status = 'Opening the recipe';
            try {
                const recipe = await firstValueFrom(this.http.get<Recipe>(`${this.env.apiUrl}/recipes/${recipeId}`));
                if (recipe) {
                    this.selectInstruction(recipe);
                } else {
                    this.showTempStatus("That recipe isn't there any more", "", 3000);
                }
            } catch (e) {
                console.error("Failed to load recipe", e);
                this.showTempStatus("The recipe did not open", "", 3000);
            }
        } else {
            // Try Product Lookup
            this.status = 'Looking it up';
            const { product } = await this.resolveBarcode(barcode);

            if (product) {
                // Check if this is a meal prep or leftover item with a source recipe
                const sourceRecipeId = product.prepRecipeId || product.leftoverRecipeId;
                if (sourceRecipeId) {
                    this.status = 'Opening the recipe';
                    try {
                        const recipe = await firstValueFrom(this.http.get<Recipe>(`${this.env.apiUrl}/recipes/${sourceRecipeId}`));
                        if (recipe) {
                            this.selectInstruction(recipe);
                        } else {
                            this.showTempStatus("That recipe isn't there any more", "", 3000);
                        }
                    } catch (e) {
                        console.error("Failed to load source recipe", e);
                        this.showTempStatus("The recipe did not open", "", 3000);
                    }
                } else if (product.cookingInstructions && product.cookingInstructions.length > 0) {
                    // Start logic for selecting instruction
                    this.status = product.title;
                    this.statusSubtext = "Select Instruction";
                    this.availableInstructions = product.cookingInstructions as any[]; // Cast if needed or ensure Type matches

                    // If only one, auto-select
                    if (this.availableInstructions.length === 1) {
                        this.selectInstruction(this.availableInstructions[0]);
                    }
                } else {
                    this.showTempStatus("No recipe for that", product.title, 3000);
                }
            } else {
                this.showTempStatus("I don't know that one", "", 3000);
            }
        }
    }

    async selectInstruction(recipe: Recipe, mealPlanId?: number) {
        this.activeMealPlanId = mealPlanId || null;
        this.availableInstructions = [];
        this.cookStep = 0;
        // Optimistically set partial data
        this.selectedRecipe = recipe;
        this.status = recipe.title || 'Loading...';

        // Fetch full details (steps, quickActions)
        if (recipe.id) {
            try {
                const fullRecipe = await firstValueFrom(this.http.get<Recipe>(`${this.env.apiUrl}/recipes/${recipe.id}`));
                this.selectedRecipe = fullRecipe;
            } catch (e) {
                console.error("Failed to load full recipe details", e);
            }
        }

        this.status = this.selectedRecipe?.title || 'Cook Mode';
        this.statusSubtext = "Ready to Cook";
    }

    printRecipeReceipt() {
        if (!this.selectedRecipe) return;

        this.snackBar.open("Printing Receipt...", "Close", { duration: 2000 });
        this.http.post<any>(`${this.env.apiUrl}/labels/receipt/${this.selectedRecipe.id}`, {}).subscribe({
            next: (res) => {
                this.snackBar.open("Receipt Sent!", "Close", { duration: 2000 });
            },
            error: (err) => {
                console.error(err);
                this.snackBar.open("Print Failed", "Close", { duration: 3000 });
            }
        });
    }

    startQuickAction(action: RecipeQuickAction) {
        if (action.type === 'timer') {
            let minutes = 0;
            if (action.value.includes('-')) {
                const parts = action.value.split('-');
                minutes = parseInt(parts[0]);
            } else {
                minutes = parseInt(action.value);
            }

            if (isNaN(minutes)) return;

            this.createTimer(minutes, action.name);
        } else if (action.type === 'weigh') {
            const valStr = action.value.replace(/[^0-9.-]/g, '');
            let weight = 0;
            if (valStr.includes('-')) {
                const parts = valStr.split('-');
                weight = parseFloat(parts[0]);
            } else {
                weight = parseFloat(valStr);
            }

            if (!isNaN(weight) && weight > 0) {
                this.targetWeight = weight;
                this.targetName = action.name;
            }

            this.viewState = 'SCALE';
            this.status = action.name;
            this.startScaleRead();
        }
    }

    formatTimer(seconds: number): string {
        const h = Math.floor(seconds / 3600);
        const m = Math.floor(seconds / 60) % 60;
        const s = String(seconds % 60).padStart(2, '0');
        return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
    }

    triggerTimerExpired(timer: any) {
        this.expiredTimer = { ...timer };
        this.startAlarm();
    }

    dismissExpiredTimer() {
        if (this.expiredTimer) {
            const id = this.expiredTimer.id;
            this.expiredTimer = null;
            this.stopAlarm();
            // Delete the expired timer from the server
            this.http.delete(`${this.env.apiUrl}/timers/${id}`).subscribe(() => {
                this.fetchTimers();
            });
        }
    }

    startAlarm() {
        // Play alarm sound immediately, then repeat every 2 seconds
        this.playAlarmBeep();
        this.alarmInterval = setInterval(() => {
            this.playAlarmBeep();
        }, 2000);
    }

    stopAlarm() {
        if (this.alarmInterval) {
            clearInterval(this.alarmInterval);
            this.alarmInterval = null;
        }
        if (this.alarmContext) {
            try { this.alarmContext.close(); } catch (e) { }
            this.alarmContext = null;
        }
    }

    playAlarmBeep() {
        try {
            const ctx = new (window.AudioContext || (window as any).webkitAudioContext)();

            // Create a loud, attention-grabbing alarm sequence
            const now = ctx.currentTime;

            // First beep (high)
            const osc1 = ctx.createOscillator();
            const gain1 = ctx.createGain();
            osc1.connect(gain1);
            gain1.connect(ctx.destination);
            osc1.type = 'square';
            osc1.frequency.setValueAtTime(880, now); // A5
            gain1.gain.setValueAtTime(0.5, now);
            gain1.gain.setValueAtTime(0, now + 0.15);
            osc1.start(now);
            osc1.stop(now + 0.15);

            // Second beep (higher)
            const osc2 = ctx.createOscillator();
            const gain2 = ctx.createGain();
            osc2.connect(gain2);
            gain2.connect(ctx.destination);
            osc2.type = 'square';
            osc2.frequency.setValueAtTime(1108.73, now + 0.2); // C#6
            gain2.gain.setValueAtTime(0, now);
            gain2.gain.setValueAtTime(0.5, now + 0.2);
            gain2.gain.setValueAtTime(0, now + 0.35);
            osc2.start(now + 0.2);
            osc2.stop(now + 0.35);

            // Third beep (highest, sustained)
            const osc3 = ctx.createOscillator();
            const gain3 = ctx.createGain();
            osc3.connect(gain3);
            gain3.connect(ctx.destination);
            osc3.type = 'square';
            osc3.frequency.setValueAtTime(1318.51, now + 0.4); // E6
            gain3.gain.setValueAtTime(0, now);
            gain3.gain.setValueAtTime(0.5, now + 0.4);
            gain3.gain.exponentialRampToValueAtTime(0.01, now + 1.0);
            osc3.start(now + 0.4);
            osc3.stop(now + 1.0);

            setTimeout(() => ctx.close(), 1500);
        } catch (e) {
            console.error('Failed to play alarm sound', e);
        }
    }

    get sortedSidebarTimers(): any[] {
        return this.activeTimers
            .filter(t => t.remainingSeconds > 0)
            .sort((a, b) => a.remainingSeconds - b.remainingSeconds);
    }

    fetchUpcomingMeals() {
        const start = new Date();
        const end = new Date();
        end.setDate(end.getDate() + 7);

        const sStr = toDateString(start);
        const eStr = toDateString(end);

        this.http.get<any[]>(`${this.env.apiUrl}/meal-plan?startDate=${sStr}&endDate=${eStr}`).subscribe({
            next: (meals) => {
                // Filter out meals without recipes OR products with instructions
                this.upcomingMeals = meals.filter(m => {
                    const hasRecipe = !!m.recipe;
                    const hasProductInst = m.product && m.product.cookingInstructions && m.product.cookingInstructions.length > 0;
                    return hasRecipe || hasProductInst;
                }).map(m => {
                    // Normalize title
                    m.displayTitle = m.recipe ? m.recipe.title : m.product.title;
                    return m;
                }).sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
            },
            error: (e) => console.error("Failed to fetch upcoming meals", e)
        });
    }

    selectUpcomingMeal(meal: any) {
        if (meal.recipe) {
            this.selectInstruction(meal.recipe, meal.id);
        } else if (meal.product && meal.product.cookingInstructions) {
            if (meal.product.cookingInstructions.length === 1) {
                this.selectInstruction(meal.product.cookingInstructions[0], meal.id);
            } else if (meal.product.cookingInstructions.length > 1) {
                // Show choice
                this.activeMealPlanId = meal.id;
                this.availableInstructions = meal.product.cookingInstructions;
                this.selectedRecipe = null;
            }
        }
    }

    getMealDateLabel(dateStr: string): string {
        const date = new Date(dateStr);
        const today = new Date();
        const tomorrow = new Date();
        tomorrow.setDate(today.getDate() + 1);

        if (date.toDateString() === today.toDateString()) return 'Today';
        if (date.toDateString() === tomorrow.toDateString()) return 'Tomorrow';

        return this.formatDateMeal(date);
    }

    exitKiosk() {
        this.router.navigate(['/']);
    }

    testSpeaker() {
        try {
            const ctx = new (window.AudioContext || (window as any).webkitAudioContext)();
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();

            osc.connect(gain);
            gain.connect(ctx.destination);

            osc.type = 'sine';
            osc.frequency.setValueAtTime(440, ctx.currentTime);
            osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.1);

            gain.gain.setValueAtTime(0.5, ctx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.5);

            osc.start();
            osc.stop(ctx.currentTime + 0.5);

            this.snackBar.open("Playing Sound...", "Close", { duration: 1000 });
        } catch (e) {
            console.error("Audio Play Error", e);
            this.snackBar.open("Audio Error", "Close");
        }
    }

    async toggleMicTest() {
        if (this.micStream) {
            this.stopMicTest();
        } else {
            await this.startMicTest();
        }
    }

    async startMicTest() {
        // Create context immediately on user gesture if possible, or recycle
        if (!this.audioContext) {
            this.audioContext = new (window.AudioContext || (window as any).webkitAudioContext)();
        }

        try {
            this.micStream = await navigator.mediaDevices.getUserMedia({ audio: true });

            this.ngZone.run(() => {
                if (this.audioContext?.state === 'suspended') {
                    this.audioContext.resume();
                }

                if (this.audioContext) {
                    const source = this.audioContext.createMediaStreamSource(this.micStream!);
                    this.analyser = this.audioContext.createAnalyser();
                    this.analyser.fftSize = 256;
                    this.analyser.smoothingTimeConstant = 0.3; // More responsive

                    source.connect(this.analyser);

                    console.log("Mic Monitor Started");
                    this.updateMicLevel();
                }
            });
        } catch (e) {
            console.error("Mic Error", e);
            this.snackBar.open("Microphone Access Denied", "Close");
        }
    }

    updateMicLevel() {
        if (!this.analyser || !this.micStream) return;

        const bufferLength = this.analyser.frequencyBinCount;
        const dataArray = new Uint8Array(bufferLength);
        this.analyser.getByteFrequencyData(dataArray);

        let sum = 0;
        for (let i = 0; i < bufferLength; i++) {
            sum += dataArray[i];
        }
        const avg = sum / bufferLength;

        this.ngZone.run(() => {
            // Enhanced sensitivity: map 0-50 range to 0-100%
            // Most speech is in lower range of FFT
            let val = (avg / 50) * 100;
            if (val < 5) val = 0; // noise gate

            this.micVolume = Math.min(val, 100);
        });

        this.micFrameId = requestAnimationFrame(this.updateMicLevel.bind(this));
    }

    stopMicTest() {
        if (this.micFrameId) {
            cancelAnimationFrame(this.micFrameId);
            this.micFrameId = null;
        }
        if (this.micStream) {
            this.micStream.getTracks().forEach(t => t.stop());
            this.micStream = null;
        }
        if (this.audioContext) {
            this.audioContext.close();
            this.audioContext = null;
        }
        this.analyser = null;
        this.micVolume = 0;
    }

    // LEFTOVERS AND FREEZING
    openStore(kind: 'leftovers' | 'freeze') {
        if (!this.selectedRecipe) return;
        this.store = { kind, count: 1, grams: 0, expires: kind === 'leftovers' ? this.daysFromToday(4) : this.monthsFromToday(3) };
    }

    openStoreCount() {
        if (this.store?.grams) this.store.grams = 0;
        else this.openPanel({ kind: 'count', title: 'How many?', save: count => this.store!.count = count });
    }

    openStoreWeigh() {
        this.openPanel({ kind: 'weight', title: 'Weigh it', save: grams => this.store!.grams = grams });
    }

    openStoreExpiration() {
        this.openPanel({
            kind: 'expires', title: 'When does it expire?', save: date => this.store!.expires = date,
            choices: this.store?.kind === 'leftovers' ? [
                { label: '4 days', date: this.daysFromToday(4) },
                { label: '1 week', date: this.daysFromToday(7) },
                { label: '2 weeks', date: this.daysFromToday(14) },
                { label: '6 months', date: this.monthsFromToday(6) }
            ] : [
                { label: '3 months', date: this.monthsFromToday(3) },
                { label: '6 months', date: this.monthsFromToday(6) },
                { label: '1 year', date: this.monthsFromToday(12) },
                { label: '2 years', date: this.monthsFromToday(24) }
            ]
        });
    }

    async saveStore(labels: number) {
        const store = this.store;
        const recipe = this.selectedRecipe;
        if (!store || !recipe || this.saving) return;

        const quantity = store.grams || store.count;
        const payload: any = { trackBy: store.grams ? 'weight' : 'quantity', quantity };
        if (store.grams) payload.unit = 'g';
        if (store.expires) payload.customExpirationDate = toDateString(store.expires);

        this.saving = true;
        try {
            const endpoint = store.kind === 'leftovers' ? 'leftover' : 'prep';
            const { stockItem } = await firstValueFrom(this.http.post<any>(`${this.env.apiUrl}/recipes/${recipe.id}/${endpoint}`, payload));
            this.store = null;
            this.playSuccessSound();
            this.snackBar.open(store.kind === 'leftovers' ? 'Leftovers saved' : 'Saved to the freezer', 'Close', { duration: 3000 });

            if (labels && stockItem) {
                this.labelService.printStockLabel(stockItem.id, this.labelSizeCode, labels).subscribe({
                    error: e => this.failed('Saved, but the label did not print', e)
                });
            }
            if (store.kind === 'leftovers' && this.activeMealPlanId) {
                this.http.put(`${this.env.apiUrl}/meal-plan/${this.activeMealPlanId}`, { actualYield: quantity })
                    .subscribe({ error: e => console.warn('Failed to update meal plan yield', e) });
            }
        } catch (e) {
            this.failed('That could not be saved. Try again', e);
        } finally {
            this.saving = false;
        }
    }
}
