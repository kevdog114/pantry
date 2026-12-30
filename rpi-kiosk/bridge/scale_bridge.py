"""
Talks to the Arduino scale and turns raw HX711 readings into grams.

`monitor` runs for as long as the scale is plugged in and is the only process
that may have the port open: a second reader takes bytes meant for the first,
and half a number is still a valid number. It writes one JSON object per line:

    {"type": "connected", "firmware": "SCALE_FW_0.2"}
    {"type": "weight", "grams": 412.3, "stable": true}
    {"type": "fault", "message": "..."}
    {"type": "tare_complete" | "calibration_complete", "requestId": ..., "success": ...}

and reads commands from stdin:

    {"cmd": "tare", "requestId": ...}
    {"cmd": "calibrate", "weight": 500, "requestId": ...}
"""
import argparse
import json
import os
import queue
import re
import sys
import threading
import time
from collections import deque

CONFIG_FILE = "/data/scale_config.json" if os.path.isdir("/data") else "scale_config.json"
DEFAULT_CONFIG = {"tare_offset": 0, "calibration_factor": 420.0}

COMMAND_BAUD = 9600
STREAM_BAUD = 115200

# The HX711 pins its output at these when overloaded or when a wire is loose.
RAW_MAX = 0x7FFFFF
RAW_MIN = -0x800000

AUTO_ZERO_G = 0.4       # An empty scale reading within this of zero...
AUTO_ZERO_S = 30.0      # ...for this long is re-zeroed, to follow slow drift.
SETTLE_TIMEOUT_S = 5.0  # How long a tare or calibration waits for a steady load


class ScaleFault(Exception):
    """The scale is connected but can't give a usable reading."""


class WeightFilter:
    """
    Follows a changing load immediately and averages only while it is steady.

    A fixed-length average has to choose between slow and noisy. Here a reading
    away from the current average means the load moved, so the old readings are
    dropped and the new value shows at once. Once readings agree for SETTLED_S
    the weight is locked and reported as stable.

    Works in raw counts, so taring and calibrating don't disturb it.
    """
    MOVED_G = 1.0       # Further than this from the average: the load changed
    SPREAD_G = 1.0      # Most a settled set of readings may differ by
    DRIFT_G = 0.4       # Most the later half may differ from the earlier half
    HOLD_G = 0.25       # A locked weight only changes by more than this
    WINDOW_S = 1.0      # Longest average
    SETTLED_S = 0.25    # Readings must agree for at least this long
    BLOCK_S = 0.035     # At 80 readings a second, average to about 25 first

    def __init__(self):
        self.window = deque()   # (time, raw, conversions)
        self.block = []
        self.block_at = None
        self.locked = None

    def add(self, t, raw, counts_per_gram, conversions=1):
        """Take a reading. Returns True when there is a new value to report."""
        self.block.append(raw)
        if self.block_at is not None and t - self.block_at < self.BLOCK_S:
            return False
        self.block_at = t
        value = sum(self.block) / len(self.block)
        conversions *= len(self.block)
        self.block = []

        gram = abs(counts_per_gram)
        if self.window and abs(value - self.mean()) > self.MOVED_G * gram:
            self.window.clear()
        self.window.append((t, value, conversions))
        while t - self.window[0][0] > self.WINDOW_S:
            self.window.popleft()

        if self.locked is not None and abs(self.mean() - self.locked) > self.HOLD_G * gram:
            self.locked = None
        if self.locked is None and self._settled(gram):
            self.locked = self.mean()
        return True

    def _settled(self, gram):
        # The HX711's own filter takes 4 conversions to reach a new value, so
        # fewer than that can agree with each other and still be wrong.
        if len(self.window) < 2 or sum(w[2] for w in self.window) < 4 or self.span() < self.SETTLED_S:
            return False
        values = [w[1] for w in self.window]
        half = len(values) // 2
        drift = sum(values[half:]) / (len(values) - half) - sum(values[:half]) / half
        return max(values) - min(values) <= self.SPREAD_G * gram and abs(drift) <= self.DRIFT_G * gram

    def mean(self):
        return sum(w[1] for w in self.window) / len(self.window)

    def span(self):
        return self.window[-1][0] - self.window[0][0] if self.window else 0.0

    @property
    def stable(self):
        return self.locked is not None

    @property
    def raw(self):
        return self.locked if self.stable else self.mean()

    def reset(self):
        self.__init__()


# --- Saved tare and calibration ---------------------------------------------

def load_config():
    try:
        with open(CONFIG_FILE) as f:
            return json.load(f)
    except FileNotFoundError:
        return {}
    except ValueError as e:
        print(f"Ignoring unreadable {CONFIG_FILE}: {e}", file=sys.stderr)
        return {}


def get_device_config(port):
    saved = load_config()
    if port not in saved and len(saved) == 1:
        # Same scale, new name: ttyUSB0 can come back as ttyUSB1 after a USB
        # drop, and the default calibration would be wrong without any sign.
        return dict(next(iter(saved.values())))
    return dict(saved.get(port, DEFAULT_CONFIG))


def save_device_config(port, config):
    # Written to the side and swapped in, so losing power can't leave half a file.
    tmp = CONFIG_FILE + ".tmp"
    with open(tmp, "w") as f:
        json.dump({port: config}, f, indent=2)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, CONFIG_FILE)


# --- Serial link --------------------------------------------------------------

def parse_stream_line(line):
    """The raw reading from "W<raw>*<check>", or None if the line is damaged."""
    match = re.fullmatch(r"W(-?\d+)\*([0-9A-F]{2})", line)
    if not match:
        return None
    check = 0
    for ch in match.group(1):
        check ^= ord(ch)
    return int(match.group(1)) if check == int(match.group(2), 16) else None


class ScaleLink:
    """An open scale. Streams if the firmware can, otherwise asks for each reading."""

    def __init__(self, port):
        import serial
        self.ser = serial.Serial(port, COMMAND_BAUD, timeout=0.25)
        self.streaming = False
        self.firmware = self._identify()

    def _identify(self):
        # Opening the port restarts most boards. Wait for them to say they are up
        # rather than sending to the bootloader.
        if not self._wait_for("BOOT_OK", 2.5):
            # It didn't restart, so it may still be streaming from last time.
            self._set_baud(STREAM_BAUD)
            self.ser.write(b"X")
            self.ser.flush()
            time.sleep(0.05)
            self._set_baud(COMMAND_BAUD)
        for _ in range(3):
            self.ser.write(b"V")
            line = self._wait_for("SCALE_FW", 0.75)
            if line:
                return line
        return None

    def _set_baud(self, baud):
        self.ser.baudrate = baud
        self.ser.reset_input_buffer()

    def _readline(self):
        return self.ser.readline().decode("ascii", "replace").strip()

    def _wait_for(self, text, timeout):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            line = self._readline()
            if text in line:
                return line[line.index(text):]
        return None

    def start(self):
        """Switch to streaming. Older firmware ignores this and is polled instead."""
        self.ser.write(b"S")
        if self._wait_for("STREAM", 0.5):
            self.streaming = True
            self._set_baud(STREAM_BAUD)
        self.ser.timeout = 2.0

    def read(self):
        """The next (raw, conversions). None if a line was damaged. Raises ScaleFault."""
        if not self.streaming:
            self.ser.write(b"R")
        line = self._readline()
        if not line:
            self.ser.reset_input_buffer()   # A late answer would belong to this request
            raise ScaleFault("No answer from the scale")
        if "ERR_TIMEOUT" in line:
            raise ScaleFault("The load cell amplifier isn't answering")
        if self.streaming:
            raw, conversions = parse_stream_line(line), 1
        else:
            raw, conversions = (int(line) if re.fullmatch(r"-?\d+", line) else None), 5
        if raw is None:
            return None
        # Older firmware reports a failed read as 0.
        if raw == 0 or raw >= RAW_MAX or raw <= RAW_MIN:
            raise ScaleFault("Reading out of range. Check the load and the wiring")
        return raw, conversions

    def close(self):
        self.ser.close()


# --- Commands -------------------------------------------------------------------

def emit(message):
    print(json.dumps(message), flush=True)


def to_grams(raw, config):
    return (raw - config["tare_offset"]) / (config["calibration_factor"] or 1)


def apply_command(request, raw, port, config):
    """Tare or calibrate from a settled raw reading. Returns the reply."""
    reply = {"requestId": request.get("requestId"), "success": True}
    if request["cmd"] == "tare":
        config["tare_offset"] = round(raw)
        reply.update(type="tare_complete", data={"value": config["tare_offset"]})
    else:
        factor = (raw - config["tare_offset"]) / request["weight"]
        # A real load cell gives hundreds of counts per gram. Near zero means
        # nothing was on the scale, and saving it would ruin every later weight.
        if abs(factor) < 1:
            return dict(reply, type="calibration_complete", success=False,
                        message="Put the known weight on the scale first")
        config["calibration_factor"] = factor
        reply.update(type="calibration_complete", data={"factor": factor})
    save_device_config(port, config)
    return reply


def monitor(port):
    commands = queue.Queue()

    def read_commands():
        for line in sys.stdin:
            try:
                commands.put(json.loads(line))
            except ValueError as e:
                print(f"Ignoring command: {e}", file=sys.stderr)
        os._exit(0)     # The kiosk service is gone; free the port.

    link = ScaleLink(port)
    if not link.firmware:
        sys.exit("Not a scale")
    link.start()
    emit({"type": "connected", "firmware": link.firmware, "streaming": link.streaming})
    threading.Thread(target=read_commands, daemon=True).start()

    config = get_device_config(port)
    saved_tare = config["tare_offset"]
    readings = WeightFilter()
    pending = None
    zero_since = None

    while True:
        now = time.monotonic()
        if pending is None and not commands.empty():
            request = commands.get()
            weight = request.get("weight")
            if request.get("cmd") == "calibrate" and not (isinstance(weight, (int, float)) and weight > 0):
                emit({"type": "calibration_complete", "requestId": request.get("requestId"),
                      "success": False, "message": "Invalid weight"})
            elif request.get("cmd") in ("tare", "calibrate"):
                pending = dict(request, deadline=now + SETTLE_TIMEOUT_S)

        try:
            reading = link.read()
        except ScaleFault as e:
            readings.reset()
            zero_since = None
            emit({"type": "fault", "message": str(e)})
            reading = None

        fresh = False
        if reading:
            now = time.monotonic()
            fresh = readings.add(now, reading[0], config["calibration_factor"], reading[1])

        if pending:
            # Calibration sets the accuracy of every later weight: use a full average.
            wait_for = 0.8 if pending["cmd"] == "calibrate" else 0
            if readings.stable and readings.span() >= wait_for:
                emit(apply_command(pending, readings.mean(), port, config))
                saved_tare = config["tare_offset"]
                readings.locked = readings.mean()
                pending, fresh = None, True
            elif now > pending["deadline"]:
                kind = "tare" if pending["cmd"] == "tare" else "calibration"
                emit({"type": f"{kind}_complete", "requestId": pending.get("requestId"),
                      "success": False, "message": "The scale didn't settle. Keep it still and try again"})
                pending = None

        if not fresh:
            continue

        grams = to_grams(readings.raw, config)
        if readings.stable and abs(grams) <= AUTO_ZERO_G:
            zero_since = zero_since or now
            if now - zero_since >= AUTO_ZERO_S:
                config["tare_offset"] = round(readings.mean())
                zero_since = None
                # Drift is tiny and constant; don't wear out the SD card over it.
                if abs(config["tare_offset"] - saved_tare) > 0.5 * abs(config["calibration_factor"]):
                    save_device_config(port, config)
                    saved_tare = config["tare_offset"]
        else:
            zero_since = None

        emit({"type": "weight", "grams": round(grams, 1) + 0.0, "stable": readings.stable})


def discover():
    import serial.tools.list_ports
    devices = []
    for p in serial.tools.list_ports.comports():
        try:
            link = ScaleLink(p.device)
            link.close()
        except Exception as e:
            print(f"Skipping {p.device}: {e}", file=sys.stderr)
            continue
        if link.firmware:
            devices.append({
                "identifier": p.device,
                "model": "Arduino Scale",
                "firmware": link.firmware,
                "type": "SCALE",
                "connected": True
            })
    print(json.dumps(devices))


def once(command, port, weight):
    """Read, tare or calibrate from the command line. Stop the kiosk service first."""
    link = ScaleLink(port)
    link.start()
    config = get_device_config(port)
    readings = WeightFilter()
    deadline = time.monotonic() + SETTLE_TIMEOUT_S
    while not (readings.stable and readings.span() >= 0.8):
        if time.monotonic() > deadline:
            sys.exit("The scale didn't settle")
        reading = link.read()
        if reading:
            readings.add(time.monotonic(), reading[0], config["calibration_factor"], reading[1])
    if command == "read":
        print(json.dumps({"weight": round(to_grams(readings.mean(), config), 2), "unit": "g",
                          "raw": round(readings.mean()), **config}))
    else:
        print(json.dumps(apply_command({"cmd": command, "weight": weight}, readings.mean(), port, config)))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["discover", "monitor", "read", "tare", "calibrate"])
    parser.add_argument("--port", help="Serial port")
    parser.add_argument("--weight", help="Known weight in grams, for calibrate", type=float)
    args = parser.parse_args()

    if args.command != "discover" and not args.port:
        parser.error("--port is required")
    if args.command == "calibrate" and not (args.weight or 0) > 0:
        parser.error("--weight must be more than 0")

    if args.command == "discover":
        discover()
    elif args.command == "monitor":
        try:
            monitor(args.port)
        except OSError as e:    # serial.SerialException is one: unplugged
            sys.exit(f"Lost the scale: {e}")
    else:
        once(args.command, args.port, args.weight)
