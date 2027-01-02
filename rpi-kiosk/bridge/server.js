const express = require('express');
const { io } = require('socket.io-client');
const cors = require('cors');
const { exec } = require('child_process');

const app = express();
app.use(cors());
app.use(express.json());

let socket = null;
// Store the token and backend URL in memory
let state = {
    token: null,
    backendUrl: process.env.BACKEND_URL || 'http://localhost:4300'
};

const packageJson = require('./package.json');
const ScaleService = require('./scale_service');

const scale = new ScaleService();

// API to check health
app.get('/health', (req, res) => {
    const scaleList = scale.device ? [{
        model: scale.device.model,
        firmware: scale.device.firmware,
        status: 'ONLINE'
    }] : [];

    res.json({
        status: 'ok',
        connected: !!(socket && socket.connected),
        device: 'Brother QL-600', // Hardcoded support for now
        version: packageJson.version,
        scales: scaleList
    });
});

// API to connect to backend
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = '/data';
const useDataDir = fs.existsSync(DATA_DIR);

const KIOSK_CONFIG_FILE = useDataDir ? path.join(DATA_DIR, 'kiosk_config.json') : 'kiosk_config.json';
const DEVICE_SETTINGS_FILE = useDataDir ? path.join(DATA_DIR, 'device_settings.json') : 'device_settings.json';
const SIP_CONFIG_FILE = useDataDir ? path.join(DATA_DIR, 'sip_config.json') : 'sip_config.json';

// ============================
// PRINT QUEUE
// ============================
// Serializes print jobs so only one subprocess accesses the USB printer at a time.
// Each queue entry: { cmd, tmpFile, requestId, type, onComplete }
const printQueue = [];
let printQueueProcessing = false;

function enqueuePrintJob(job) {
    printQueue.push(job);
    console.log(`[PrintQueue] Enqueued job ${job.requestId || 'unknown'} (${job.type}). Queue depth: ${printQueue.length}`);
    processPrintQueue();
}

function processPrintQueue() {
    if (printQueueProcessing || printQueue.length === 0) return;
    printQueueProcessing = true;

    const job = printQueue.shift();
    const jobId = job.requestId ? job.requestId.slice(0, 8) : 'unknown';
    const jobStart = Date.now();
    console.log(`[PrintQueue] Processing job ${jobId} (${job.type}). Remaining in queue: ${printQueue.length}`);

    exec(job.cmd, { timeout: job.timeout || 30000 }, (err, stdout, stderr) => {
        let success = true;
        let message = job.successMessage || 'Print successful';
        const elapsed = Date.now() - jobStart;

        if (err) {
            console.error(`[PrintQueue] ERROR for job ${jobId} (${job.type}) after ${elapsed}ms:`);
            console.error(`[PrintQueue]   exit code: ${err.code}, signal: ${err.signal}`);
            console.error(`[PrintQueue]   killed: ${err.killed}`);
            if (stderr) {
                console.error(`[PrintQueue]   stderr: ${stderr.trim()}`);
            }
            success = false;
            message = stderr.match(/^PROBLEM: (.*)$/m)?.[1] || stderr || err.message || 'Unknown print error';
            if (err.signal === 'SIGTERM') {
                message = 'Printer script timed out (hung). Check hardware connection.';
                console.error(`[PrintQueue]   Note: Script timed out after ${elapsed}ms. USB device may be locked or printer offline.`);
            }
            // Check for common USB errors
            if (stderr && stderr.includes('USB')) {
                console.error(`[PrintQueue]   Note: USB error detected. Printer may be disconnected or locked by another process.`);
            }
            if (stderr && (stderr.includes('Permission denied') || stderr.includes('Access denied'))) {
                console.error(`[PrintQueue]   Note: Permission error. Check udev rules for USB access.`);
            }
        } else {
            console.log(`[PrintQueue] Job ${jobId} (${job.type}) completed in ${elapsed}ms`);
            if (stdout) console.log(`[PrintQueue]   stdout: ${stdout.trim()}`);
            if (stderr && !stderr.includes('WARNING')) console.warn(`[PrintQueue]   stderr: ${stderr.trim()}`);
        }

        // Report result
        if (job.requestId && job.onComplete) {
            job.onComplete({ requestId: job.requestId, success, message });
        }

        // Clean up temp file
        if (job.tmpFile) {
            try { fs.unlinkSync(job.tmpFile); } catch (e) {
                console.error(`[PrintQueue] Failed to clean up temp file ${job.tmpFile}:`, e.message);
            }
        }

        // Small delay between jobs to let the USB interface fully release
        setTimeout(() => {
            printQueueProcessing = false;
            processPrintQueue();
        }, 200);
    });
}

app.post('/connect', (req, res) => {
    const { token, apiUrl, kioskName, hasKeyboardScanner } = req.body;
    if (!token) return res.status(400).json({ error: 'Token required' });

    console.log('Received connect request', { apiUrl, kioskName, hasKeyboardScanner });

    if (kioskName) {
        try {
            const config = {
                device_name: kioskName,
                device_id: kioskName.toLowerCase().replace(/[^a-z0-9]/g, '_'),
                hasKeyboardScanner: !!hasKeyboardScanner
            };
            fs.writeFileSync(KIOSK_CONFIG_FILE, JSON.stringify(config));
            console.log("Updated kiosk config:", config);
        } catch (e) {
            console.error("Error writing kiosk config:", e);
        }
    }

    state.token = token;
    if (apiUrl) state.backendUrl = apiUrl;

    connectSocket();

    res.json({ success: true });
});

app.post('/display-state', (req, res) => {
    const { state: displayState } = req.body;
    console.log(`Received display state update: ${displayState}`);

    // The scale keeps running so a weight is ready the moment the screen wakes.
    scale.reporting = displayState === 'ON';
    if (scale.reporting) {
        console.log("Display ON: Enabling devices check");
        checkDevices();
    }

    if (socket && socket.connected) {
        socket.emit('display_state', { state: displayState });
        res.json({ success: true });
    } else {
        // Even if socket is down, we processed the local action
        res.json({ success: true, socket: false });
    }
});

function connectSocket() {
    if (socket) {
        socket.disconnect();
        socket = null;
    }

    // Extract the origin and path for socket.io
    // Update logic to match frontend app KioskLoginComponent approach

    let origin = '';
    let socketPath = '/socket.io'; // default

    try {
        const url = new URL(state.backendUrl);
        origin = url.origin;

        let pathname = url.pathname;
        if (!pathname.endsWith('/')) {
            pathname += '/';
        }
        // If the URL has a path (like /api), we assume socket.io is served under that path (e.g. /api/socket.io)
        if (pathname !== '/' && pathname.length > 1) {
            socketPath = `${pathname}socket.io`;
        }

        // Ensure socketPath has leading slash (it should from pathname)
        if (!socketPath.startsWith('/')) socketPath = '/' + socketPath;

        // User request: ensure it ends with slash? Not standard, but let's try or just ensure robustness.
        // Actually, if user says "endpoint has to end with a /", maybe they found that out.
        // Let's try appending slash if not present?
        // socket.io usually strips it or adds it. 
        // Let's NOT force it unless I'm sure.
        // BUT, if I am following the user's lead...
        // Let's assume they mean config. 

        // Actually, looking at logs: `Connection error: timeout`.
        // This means it can't reach the handshake. 
        // If I change nothing, it won't work.

        // Let's try forcing the path to be `/api/socket.io/` 
        // if that helps?

        // Actually, let's just use what the Frontend does? 
        // Frontend does NOT add trailing slash to `socketPath`.

        // Maybe the user meant `state.backendUrl` needs a slash? 
        // `https://pantry.klschaefer.com/api/`? 

        // Let's just update the code to handle trailing slash on socketPath appropriately just in case.
        // But I will stick to the plan: Maybe I should use `io(state.backendUrl)` ?

        // Let's just try adding the slash to socketPath as requested.
        // socketPath = `${pathname}socket.io/` ?

        // Re-reading user request: "it looks like the socket.io endpoint has to end with a / ?"
        // I will implement that.

        if (!socketPath.endsWith('/')) {
            socketPath += '/';
        }
    } catch (e) {
        console.error("Invalid URL format", state.backendUrl);
        origin = state.backendUrl;
    }

    console.log(`Socket connecting to origin: ${origin} with path: ${socketPath}`);

    console.log("Socket token", state.token);
    try {
        socket = io(origin, {
            path: socketPath,
            auth: { token: state.token },
            query: { clientType: 'bridge' },
            transports: ['polling', 'websocket'], // Start with polling (curl verified this works)
            reconnection: true,
            reconnectionDelay: 5000
        });
    } catch (e) {
        console.error("Socket connection error", e);
        throw e;
    }

    socket.on('connect', () => {
        console.log('Connected to backend');
        if (printQueue.length > 0) {
            console.warn(`[Print] Reconnected with ${printQueue.length} leftover jobs in queue (will timeout on API side)`);
        }
        checkDevices();
    });

    socket.on('connect_error', (err) => {
        console.error('Connection error:', err.message);
    });

    socket.on('disconnect', () => {
        console.log(`Disconnected from backend. Pending print jobs in queue: ${printQueue.length}`);
        if (printQueue.length > 0) {
            console.error('[Print] WARNING: Socket disconnected with pending print jobs! Jobs will fail when they complete.');
            printQueue.forEach((job, i) => {
                console.error(`[Print]   Lost job ${i + 1}: ${job.type} (id=${job.requestId ? job.requestId.slice(0, 8) : 'unknown'})`);
            });
        }
    });

    socket.on('configure_device', (payload) => {
        console.log('Received configure_device:', payload);
        const { details } = payload;

        if (details && details.config) {
            const fs = require('fs');
            // Save settings locally to be applied to future print jobs
            try {
                let currentSettings = {};
                if (fs.existsSync(DEVICE_SETTINGS_FILE)) {
                    currentSettings = JSON.parse(fs.readFileSync(DEVICE_SETTINGS_FILE, 'utf8'));
                }

                // Merge new config
                const newSettings = { ...currentSettings, ...details.config };
                fs.writeFileSync(DEVICE_SETTINGS_FILE, JSON.stringify(newSettings));
                console.log('Updated local device settings:', newSettings);

                // Apply settings to printer hardware immediately
                const fs2 = require('fs');
                const tmpConfigFile = `/tmp/config_${Date.now()}.json`;
                try {
                    fs2.writeFileSync(tmpConfigFile, JSON.stringify(newSettings));

                    // Call python script with 'configure' command
                    // Assuming we can target the printer. We need the printer identifier?
                    // The payload has `deviceId` but not the identifier string (USB ID).
                    // However, we can look it up in knownPrinters or pass it if available.
                    // For now, let's try to pass the identifier if we have it in the details, or default.

                    let printerIdentifier = null;
                    if (details.identifier) printerIdentifier = details.identifier;
                    else {
                        // Try to find any connected printer or use default
                        // This might be risky if multiple printers, but usually 1 kiosk = 1 printer.
                    }

                    let cmd = `/opt/venv/bin/python3 print_label.py configure "${tmpConfigFile}"`;
                    if (printerIdentifier) {
                        cmd += ` --printer "${printerIdentifier}"`;
                    }

                    console.log('Executing printer configuration...');
                    const { exec } = require('child_process');
                    exec(cmd, (err, stdout, stderr) => {
                        if (err) {
                            console.error('Configuration Error:', err);
                            console.error('Stderr:', stderr);
                        } else {
                            console.log('Configuration Output:', stdout);
                        }
                        try { fs2.unlinkSync(tmpConfigFile); } catch (e) { }
                    });

                } catch (e) {
                    console.error("Error preparing config file:", e);
                }

            } catch (e) {
                console.error("Error saving device settings:", e);
            }
        }
    });

    socket.on('refresh_kiosk_settings', (settings) => {
        console.log('Received refresh_kiosk_settings:', settings);
        try {
            const fs = require('fs');
            let config = {};
            if (fs.existsSync(KIOSK_CONFIG_FILE)) {
                config = JSON.parse(fs.readFileSync(KIOSK_CONFIG_FILE, 'utf8'));
            }

            if (settings.hasKeyboardScanner !== undefined) {
                config.hasKeyboardScanner = !!settings.hasKeyboardScanner;
            }

            if (settings.scaleDebugLogging !== undefined) {
                scale.debug = !!settings.scaleDebugLogging;
                config.scaleDebugLogging = scale.debug;
                console.log(`Scale debug logging ${scale.debug ? 'enabled' : 'disabled'}`);
            }

            fs.writeFileSync(KIOSK_CONFIG_FILE, JSON.stringify(config));
            console.log("Updated kiosk config:", config);
            checkDevices();
        } catch (e) {
            console.error("Error updating kiosk settings:", e);
        }
    });

    socket.on('print_label', (payload) => {
        const requestId = payload.requestId || `auto-${crypto.randomUUID()}`;
        const jobId = requestId.slice(0, 8);
        const printType = payload.type || 'UNKNOWN';
        console.log(`[Print] Received ${printType} print command (id=${jobId}), queue depth: ${printQueue.length}`);

        const emitComplete = (result) => {
            if (socket && socket.connected) {
                socket.emit('print_complete', result);
            } else {
                console.error(`[Print] Cannot emit print_complete for job ${jobId}: socket disconnected`);
            }
        };

        // Handle Receipt Printing
        if (payload.type === 'RECEIPT') {
            const dataObj = payload.data || {};

            // Find a printer
            let printerId = payload.printerId;
            if (!printerId) {
                const keys = Object.keys(knownReceiptPrinters);
                if (keys.length > 0) printerId = keys[0];
            }

            if (!printerId) {
                console.error(`[Print] No receipt printer available for job ${jobId}`);
                emitComplete({ requestId, success: false, message: "No receipt printer available" });
                return;
            }

            const tmpFile = `/tmp/receipt_${requestId}.json`;
            try {
                fs.writeFileSync(tmpFile, JSON.stringify(dataObj));
                enqueuePrintJob({
                    cmd: `/opt/venv/bin/python3 receipt_printer.py print "${tmpFile}" --printer "${printerId}"`,
                    tmpFile,
                    requestId,
                    type: 'RECEIPT',
                    successMessage: 'Receipt Printed',
                    onComplete: emitComplete
                });
            } catch (e) {
                console.error(`[Print] Error processing receipt for job ${jobId}:`, e.message);
                emitComplete({ requestId, success: false, message: "Bridge Error: " + e.message });
            }
            return;
        }

        // Handle Custom QR Receipt Printing
        if (payload.type === 'CUSTOM_QR_RECEIPT') {
            const dataObj = payload.data || {};

            let printerId = payload.printerId;
            if (!printerId) {
                const keys = Object.keys(knownReceiptPrinters);
                if (keys.length > 0) printerId = keys[0];
            }

            if (!printerId) {
                console.error(`[Print] No receipt printer available for custom QR job ${jobId}`);
                emitComplete({ requestId, success: false, message: "No receipt printer available" });
                return;
            }

            const tmpFile = `/tmp/custom_qr_receipt_${requestId}.json`;
            try {
                fs.writeFileSync(tmpFile, JSON.stringify(dataObj));
                enqueuePrintJob({
                    cmd: `/opt/venv/bin/python3 receipt_printer.py print "${tmpFile}" --printer "${printerId}"`,
                    tmpFile,
                    requestId,
                    type: 'CUSTOM_QR_RECEIPT',
                    successMessage: 'Custom QR Receipt Printed',
                    onComplete: emitComplete
                });
            } catch (e) {
                console.error(`[Print] Error processing custom QR receipt for job ${jobId}:`, e.message);
                emitComplete({ requestId, success: false, message: "Bridge Error: " + e.message });
            }
            return;
        }

        // Handle Custom QR Label Printing
        if (payload.type === 'CUSTOM_QR_LABEL') {
            const dataObj = payload.data || {};

            const tmpFile = `/tmp/custom_qr_label_${requestId}.json`;
            try {
                fs.writeFileSync(tmpFile, JSON.stringify(dataObj));
                enqueuePrintJob({
                    cmd: `/opt/venv/bin/python3 print_label.py print ${tmpFile}`,
                    tmpFile,
                    requestId,
                    type: 'CUSTOM_QR_LABEL',
                    successMessage: 'Custom QR Label Printed',
                    onComplete: emitComplete
                });
            } catch (e) {
                console.error(`[Print] Error preparing custom QR label data file for job ${jobId}:`, e.message);
                emitComplete({ requestId, success: false, message: "Failed to prepare print data file: " + e.message });
            }
            return;
        }

        if (payload.type === 'STOCK_LABEL' || payload.type === 'SAMPLE_LABEL' || payload.type === 'MODIFIER_LABEL' || payload.type === 'RECIPE_LABEL' || payload.type === 'QUICK_LABEL' || payload.type === 'ASSET_LABEL') {

            // Start with data from payload
            const dataObj = payload.data || {};

            // Load local overrides/settings
            try {
                if (fs.existsSync(DEVICE_SETTINGS_FILE)) {
                    const settings = JSON.parse(fs.readFileSync(DEVICE_SETTINGS_FILE, 'utf8'));
                    console.log('Applying device settings to print job:', settings);

                    // Apply mapped settings
                    if (settings.autoCut !== undefined) dataObj.cut = settings.autoCut;
                    if (settings.highQuality !== undefined) dataObj.dither = settings.highQuality;
                }
            } catch (e) {
                console.error(`[Print] Error loading device settings for job ${jobId}:`, e.message);
            }

            // Inject detected size if not present
            let detectedSize = null;
            Object.values(knownPrinters).forEach(p => {
                if (p.detected_label && p.detected_label.width > 0 && p.detected_label.width < 30) {
                    detectedSize = '23mm';
                }
            });

            if (detectedSize) {
                console.log(`Injecting detected size: ${detectedSize}`);
                dataObj.size = detectedSize;
            }

            payload.data = dataObj;
            const data = JSON.stringify(dataObj);

            const tmpFile = `/tmp/label_data_${requestId}.json`;
            try {
                fs.writeFileSync(tmpFile, data);
                enqueuePrintJob({
                    cmd: `/opt/venv/bin/python3 print_label.py print ${tmpFile}`,
                    tmpFile,
                    requestId,
                    timeout: 30000 + 3000 * (parseInt(dataObj.copies) || 1),
                    type: payload.type,
                    successMessage: 'Print successful',
                    onComplete: emitComplete
                });
            } catch (e) {
                console.error(`[Print] Error preparing label data file for job ${jobId}:`, e.message);
                emitComplete({ requestId, success: false, message: "Failed to prepare print data file: " + e.message });
            }
        }
    });

    socket.on('read_scale', (payload) => {
        const { requestId } = payload;
        if (requestId) socket.emit('scale_reading', { requestId, ...scale.current() });
    });

    socket.on('get_serial_ports', (payload) => {
        console.log('[DEBUG] Received get_serial_ports request', payload);
        const requestId = payload.requestId;
        const cmd = `/opt/venv/bin/python3 flash_tool.py list`;

        console.log(`[DEBUG] Executing: ${cmd}`);
        const { exec } = require('child_process');
        exec(cmd, { timeout: 5000 }, (err, stdout, stderr) => {
            console.log(`[DEBUG] Exec finished. Err: ${err ? 'Yes' : 'No'}, Stdout len: ${stdout ? stdout.length : 0}, Stderr: ${stderr}`);
            if (err) {
                console.error('List Ports Error:', err);
                if (err.signal === 'SIGTERM') {
                    console.log('[DEBUG] Emitting timeout failure');
                    socket.emit('serial_ports_list', { requestId, success: false, message: "Timeout listing ports. Busy?" });
                } else {
                    console.log('[DEBUG] Emitting error failure');
                    socket.emit('serial_ports_list', { requestId, success: false, message: stderr || err.message });
                }
            } else {
                try {
                    console.log(`[DEBUG] Parsing stdout: ${stdout}`);
                    const ports = JSON.parse(stdout);
                    console.log('[DEBUG] Emitting success');
                    socket.emit('serial_ports_list', { requestId, success: true, ports });
                } catch (e) {
                    console.error('[DEBUG] Parse error:', e);
                    socket.emit('serial_ports_list', { requestId, success: false, message: "Parse error: " + e.message });
                }
            }
        });
    });

    socket.on('flash_firmware', async (payload) => {
        console.log('Received flash_firmware request', payload);
        const requestId = payload.requestId;
        const { port, sketch } = payload;

        const cmd = `/opt/venv/bin/python3 flash_tool.py flash --port "${port}" --sketch "${sketch}"`;

        const { exec } = require('child_process');
        await scale.pause();
        // Longer timeout for compilation and flashing
        exec(cmd, { timeout: 120000 }, (err, stdout, stderr) => {
            scale.resume();
            // stderr contains progress
            if (err) {
                console.error('Flash Error:', err);
                socket.emit('flash_complete', { requestId, success: false, message: stderr || err.message });
            } else {
                try {
                    const res = JSON.parse(stdout);
                    if (res.error) {
                        socket.emit('flash_complete', { requestId, success: false, message: res.error, details: res.details });
                    } else {
                        socket.emit('flash_complete', { requestId, success: true, message: "Flashing Complete" });
                    }
                } catch (e) {
                    // If stdout isn't JSON, maybe it was just text? 
                    // flash_tool prints JSON at end, but maybe mixed output.
                    // Actually flash_tool prints to stderr for progress, stdout for result.
                    socket.emit('flash_complete', { requestId, success: false, message: "Invalid output from flash tool", raw: stdout });
                }
            }
        });
    });

    socket.on('tare_scale', (payload) => {
        console.log('Received tare_scale command:', payload);
        scale.send('tare', payload.requestId);
    });

    socket.on('calibrate_scale', (payload) => {
        console.log('Received calibrate_scale command:', payload);
        scale.send('calibrate', payload.requestId, { weight: payload.weight });
    });

    socket.on('sip_configure', (config) => {
        console.log('Received sip_configure:', config);
        const fs = require('fs');
        try {
            fs.writeFileSync(SIP_CONFIG_FILE, JSON.stringify(config));
            if (sipBridgeProcess) {
                const cmd = JSON.stringify({ cmd: 'configure', config: config }) + "\n";
                sipBridgeProcess.stdin.write(cmd);
            } else {
                startSipBridge();
            }
        } catch (e) {
            console.error("Error saving SIP config:", e);
        }
    });

    socket.on('sip_get_config', () => {
        const fs = require('fs');
        try {
            if (fs.existsSync(SIP_CONFIG_FILE)) {
                const config = JSON.parse(fs.readFileSync(SIP_CONFIG_FILE, 'utf8'));
                socket.emit('sip_config', { config });
            } else {
                socket.emit('sip_config', { config: {} });
            }
        } catch (e) {
            socket.emit('sip_config', { config: {} });
        }
    });

    socket.on('sip_dial', (payload) => {
        if (!sipBridgeProcess) return;
        const cmd = JSON.stringify({ cmd: 'dial', uri: payload.uri }) + "\n";
        sipBridgeProcess.stdin.write(cmd);
    });

    socket.on('sip_hangup', () => {
        if (!sipBridgeProcess) return;
        const cmd = JSON.stringify({ cmd: 'hangup' }) + "\n";
        sipBridgeProcess.stdin.write(cmd);
    });

    socket.on('sip_answer', () => {
        if (!sipBridgeProcess) return;
        const cmd = JSON.stringify({ cmd: 'answer' }) + "\n";
        sipBridgeProcess.stdin.write(cmd);
    });

}

// Check devices
const knownPrinters = {};
const knownReceiptPrinters = {};

function checkDevices() {
    startSipBridge();

    const pythonCmd = '/opt/venv/bin/python3 print_label.py';
    const fs = require('fs');

    // Register Bridge Itself
    if (socket && socket.connected) {
        socket.emit('device_register', {
            name: 'Kiosk Bridge',
            type: 'BRIDGE',
            status: 'ONLINE',
            details: JSON.stringify({
                version: packageJson.version,
                startTime: new Date().toISOString()
            })
        });
    }

    // Check for Keyboard Scanner Config
    try {
        if (fs.existsSync(KIOSK_CONFIG_FILE)) {
            const config = JSON.parse(fs.readFileSync(KIOSK_CONFIG_FILE, 'utf8'));
            if (config.hasKeyboardScanner && socket && socket.connected) {
                console.log('Reporting Keyboard Scanner to backend...');
                socket.emit('device_register', {
                    name: 'Kitchen Kiosk Barcode Scanner', // Use fixed name as requested or derived
                    type: 'SCANNER',
                    status: 'ONLINE',
                    details: JSON.stringify({
                        identifier: 'keyboard_scanner',
                        description: 'USB Keyboard Barcode Scanner',
                        config: {}
                    })
                });
            }
        }
    } catch (e) {
        console.error("Error checking kiosk config for scanner:", e);
    }

    exec(`${pythonCmd} discover`, (err, stdout) => {
        if (err) {
            console.error('Discover error:', err);
            // Don't return, allow other checks
        } else { // Proceed if no error
            try {
                const devices = JSON.parse(stdout);
                console.log("Discovered devices:", devices);

                if (devices.length > 0) {
                    // Check status for each found device
                    devices.forEach(device => {
                        exec(`${pythonCmd} status --printer "${device.identifier}"`, (err, stdout, stderr) => {
                            let statusInfo = { status: 'ONLINE', media: 'Unknown', errors: [] };

                            if (stderr) {
                                console.error(`Status stderr for ${device.identifier}:`, stderr);
                            }

                            if (!err) {
                                try {
                                    statusInfo = JSON.parse(stdout);

                                    // Cache status globally
                                    knownPrinters[device.identifier] = statusInfo;

                                } catch (e) {
                                    console.error("Error parsing status output", e);
                                    console.error("Stdout was:", stdout);
                                }
                            } else {
                                console.error("Status check error:", err);
                            }

                            if (socket && socket.connected) {
                                console.log('Emitting device_register for', device.identifier);
                                socket.emit('device_register', {
                                    name: 'Brother QL-600', // Hardcode name as requested or derived
                                    type: 'PRINTER',
                                    status: statusInfo.status,
                                    details: JSON.stringify({
                                        identifier: device.identifier,
                                        media: statusInfo.media,
                                        detected_label: statusInfo.detected_label,
                                        config: statusInfo.config,
                                        errors: statusInfo.errors
                                    })
                                });
                            }
                        });
                    });
                } else {
                    // No devices found
                    console.log("No devices found via discovery.");
                }
            } catch (e) {
                console.error("Error parsing discover output:", e, stdout);
            }
        } // End else
    });

    // Check for Receipt Printers
    const receiptCmd = '/opt/venv/bin/python3 receipt_printer.py';
    exec(`${receiptCmd} discover`, (err, stdout) => {
        if (err) {
            // Only log valid errors, ignore if script missing or failing silently
            if (!err.message.includes('No such file'))
                console.error('Receipt Discover warning:', err.message);
            return;
        }

        try {
            const devices = JSON.parse(stdout);
            if (devices.length > 0) {
                devices.forEach(device => {
                    // Cache
                    knownReceiptPrinters[device.identifier] = device;

                    if (socket && socket.connected) {
                        socket.emit('device_register', {
                            name: device.model || 'Receipt Printer',
                            type: 'RECEIPT_PRINTER',
                            status: device.connected ? 'ONLINE' : 'OFFLINE',
                            details: JSON.stringify({
                                identifier: device.identifier,
                                description: device.model,
                                vendorId: device.vendorId,
                                productId: device.productId
                            })
                        });
                    }
                });
            }
        } catch (e) {
            console.error("Error parsing receipt discover output:", e);
        }
    });



    scale.check();

}

// Scale: pass what the scale service reports on to the backend
try {
    if (fs.existsSync(KIOSK_CONFIG_FILE)) {
        scale.debug = !!JSON.parse(fs.readFileSync(KIOSK_CONFIG_FILE, 'utf8')).scaleDebugLogging;
    }
} catch (e) { /* ignore */ }

scale.on('device', (device) => {
    if (socket && socket.connected) {
        socket.emit('device_register', {
            name: device.model || 'Kitchen Scale',
            type: 'SCALE',
            status: device.connected ? 'ONLINE' : 'OFFLINE',
            details: JSON.stringify(device)
        });
    }
});

scale.on('reading', (reading) => {
    if (socket && socket.connected) socket.emit('scale_reading', { requestId: 'poll', ...reading });
});

scale.on('reply', (type, reply) => {
    if (socket && socket.connected) socket.emit(type, reply);
});

// SIP / PBX Bridge Management
let sipBridgeProcess = null;

function startSipBridge() {
    if (sipBridgeProcess) return;

    const fs = require('fs');
    if (!fs.existsSync(SIP_CONFIG_FILE)) {
        console.log("No sip_config.json found, skipping SIP bridge startup.");
        return;
    }

    console.log("Starting SIP Bridge...");
    const { spawn } = require('child_process');

    // Using system python since we used apt to install python3-pjsua
    sipBridgeProcess = spawn('/usr/bin/python3', ['sip_bridge.py'], {
        cwd: __dirname
    });

    sipBridgeProcess.stdout.on('data', (data) => {
        const lines = data.toString().split('\n');
        lines.forEach(line => {
            line = line.trim();
            if (!line) return;
            try {
                const msg = JSON.parse(line);
                handleSipMessage(msg);
            } catch (e) {
                // Ignore
            }
        });
    });

    sipBridgeProcess.stderr.on('data', (data) => {
        console.error(`SIP Error: ${data}`);
    });

    sipBridgeProcess.on('close', (code) => {
        console.log(`SIP Bridge exited with code ${code}`);
        sipBridgeProcess = null;
        if (code !== 0) {
            setTimeout(startSipBridge, 10000);
        }
    });

    try {
        const config = JSON.parse(fs.readFileSync(SIP_CONFIG_FILE, 'utf8'));
        if (config.enabled) {
            const cmd = JSON.stringify({ cmd: 'configure', config: config }) + "\n";
            sipBridgeProcess.stdin.write(cmd);
        } else {
            console.log("SIP config exists but disabled.");
            if (sipBridgeProcess) {
                sipBridgeProcess.kill();
                sipBridgeProcess = null;
            }
        }
    } catch (e) {
        console.error("Error loading SIP config:", e);
    }
}

function handleSipMessage(msg) {
    if (!socket || !socket.connected) return;

    if (msg.type === 'incoming_call') {
        socket.emit('sip_incoming_call', msg.data);
    } else if (msg.type === 'call_state') {
        socket.emit('sip_call_state', msg.data);
    } else if (msg.type === 'reg_state') {
        socket.emit('sip_reg_state', msg.data);
    }
}

// Poll devices every 30 seconds
setInterval(checkDevices, 30000);


// Run initial check
checkDevices();

// Initialize Hardware Scanner Service
try {
    const ScannerService = require('./scanner_service');
    const scanner = new ScannerService();

    scanner.on('scan', (barcode) => {
        console.log('Hardware Scanner Scan:', barcode);

        // Log to bridge.log
        const fs = require('fs');
        const logEntry = `${new Date().toISOString()} - ${barcode}\n`;

        fs.appendFile('bridge.log', logEntry, (err) => {
            if (err) console.error('Error writing to bridge.log:', err);
        });

        // Emit to backend
        if (socket && socket.connected) {
            console.log('Emitting barcode to backend');
            socket.emit('barcode_scan', { barcode });
        } else {
            console.log('Socket not connected, generic barcode scan not sent');
        }
    });
} catch (e) {
    console.error('Failed to initialize ScannerService:', e);
}

const PORT = 8080;
app.listen(PORT, () => {
    console.log(`Bridge running on port ${PORT}`);
});
