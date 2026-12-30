const { spawn, exec } = require('child_process');
const EventEmitter = require('events');
const path = require('path');
const readline = require('readline');

const HEARTBEAT_MS = 10000;         // Repeat an unchanged weight this often
const STALE_MS = 3000;              // Older than this is not the current weight

// Stored on its side the scale reads well below zero; stop reporting that.
const STORAGE_MODE_THRESHOLD = -50; // grams
const STORAGE_MODE_DELAY = 5 * 60 * 1000;

/**
 * Finds the scale and keeps one scale_bridge.py process reading it.
 *
 * That process is the only thing allowed to open the port. Looking for scales
 * opens every port, so it only happens while no scale is being read.
 *
 * Events:
 *   'device'  ({ identifier, model, firmware, connected })
 *   'reading' ({ success, message?, data?: { weight, unit, stable } })
 *   'reply'   (type, { requestId, success, message, data })  for tare/calibrate
 */
class ScaleService extends EventEmitter {
    constructor({ python = '/opt/venv/bin/python3', script = path.join(__dirname, 'scale_bridge.py') } = {}) {
        super();
        this.python = python;
        this.script = script;
        this.process = null;
        this.device = null;
        this.searching = false;
        this.paused = false;        // Port is in use by the firmware flasher
        this.debug = false;
        this.reporting = true;      // Off while the display is off
        this.last = null;           // { weight, stable, at }
        this.sentAt = 0;
        this.fault = null;
        this.belowZeroSince = null;
        this.inStorage = false;
    }

    /** Look for a scale, or re-announce the one being read. Safe to call often. */
    check() {
        if (this.process) {
            if (this.device) this.emit('device', this.device);
            return;
        }
        if (this.searching || this.paused) return;
        this.searching = true;
        exec(`${this.python} "${this.script}" discover`, (err, stdout) => {
            this.searching = false;
            this.emit('searched');
            if (err || this.paused) return;
            let found = [];
            try {
                found = JSON.parse(stdout);
            } catch (e) {
                console.error('Error parsing scale discover output:', e);
            }
            if (found.length > 0) this._start(found[0]);
        });
    }

    _start(device) {
        console.log(`Starting scale monitor on ${device.identifier}`);
        const child = spawn(this.python, [this.script, 'monitor', '--port', device.identifier]);
        this.process = child;
        this.device = device;

        readline.createInterface({ input: child.stdout }).on('line', line => {
            let msg;
            try {
                msg = JSON.parse(line);
            } catch (e) {
                return;
            }
            this._onMessage(msg);
        });
        child.stderr.on('data', data => console.error(`[Scale] ${String(data).trim()}`));
        child.stdin.on('error', () => { }); // Reported through 'close'

        child.on('close', code => {
            console.log(`Scale monitor exited with code ${code}`);
            this.process = null;
            this.last = null;
            this.emit('device', { ...this.device, connected: false });
            this.emit('reading', { success: false, message: 'Scale disconnected' });
            this.device = null;
            // It may only have dropped off USB for a moment, maybe under a new name.
            setTimeout(() => this.check(), 2000);
        });
    }

    _onMessage(msg) {
        if (msg.type === 'weight') {
            this._onWeight(msg.grams, msg.stable);
        } else if (msg.type === 'fault') {
            this.last = null;
            if (this.fault !== msg.message) {
                this.fault = msg.message;
                console.error(`[Scale] ${msg.message}`);
                this.emit('reading', { success: false, message: msg.message });
            }
        } else if (msg.type === 'connected') {
            this.device = { ...this.device, firmware: msg.firmware };
            console.log(`Scale ready: ${msg.firmware}, ${msg.streaming ? 'streaming' : 'polling (older firmware, flash it for faster weights)'}`);
            this.emit('device', this.device);
        } else if (msg.type === 'tare_complete' || msg.type === 'calibration_complete') {
            const { type, ...reply } = msg;
            this.emit('reply', type, reply);
        }
    }

    _onWeight(weight, stable) {
        const now = Date.now();
        const changed = !this.last || this.last.weight !== weight || this.last.stable !== stable;
        this.last = { weight, stable, at: now };
        this.fault = null;
        this._trackStorageMode(weight, now);

        if (!changed && now - this.sentAt < HEARTBEAT_MS) return;
        if (this.debug) {
            console.log(`Scale: ${weight}g${stable ? '' : ' (moving)'}${this.inStorage ? ' (storage mode - not sent)' : ''}`);
        }
        if (this.inStorage || !this.reporting) return;
        this.sentAt = now;
        this.emit('reading', this.current());
    }

    _trackStorageMode(weight, now) {
        if (weight >= STORAGE_MODE_THRESHOLD) {
            if (this.inStorage) console.log(`Scale back in use (${weight}g)`);
            this.belowZeroSince = null;
            this.inStorage = false;
            return;
        }
        this.belowZeroSince = this.belowZeroSince || now;
        if (!this.inStorage && now - this.belowZeroSince >= STORAGE_MODE_DELAY) {
            this.inStorage = true;
            console.log(`Scale put away (${weight}g for 5 min). Not reporting until it is back in use.`);
        }
    }

    /** The current weight, or why there isn't one. */
    current() {
        if (this.last && Date.now() - this.last.at < STALE_MS) {
            return { success: true, data: { weight: this.last.weight, unit: 'g', stable: this.last.stable } };
        }
        return { success: false, message: this.fault || (this.process ? 'Scale starting...' : 'No scale found') };
    }

    /** Tare or calibrate. The answer arrives as a 'reply' event. */
    send(cmd, requestId, extra = {}) {
        if (this.process) {
            this.process.stdin.write(JSON.stringify({ cmd, requestId, ...extra }) + '\n');
            return;
        }
        this.emit('reply', cmd === 'tare' ? 'tare_complete' : 'calibration_complete',
            { requestId, success: false, message: 'No scale found' });
    }

    /** Let go of the port so it can be flashed. Resolves once it is free. */
    async pause() {
        this.paused = true;
        if (this.searching) await EventEmitter.once(this, 'searched');
        if (!this.process) return;
        const closed = EventEmitter.once(this.process, 'close');
        this.process.kill();
        await closed;
    }

    resume() {
        this.paused = false;
        this.check();
    }
}

module.exports = ScaleService;
