
import sys
import json
import threading
import time
import logging
import os
import pexpect
import re
import socket

# Configure logging
logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s', filename='sip_bridge.log')

# Global
child = None
current_config = None
CTRL_PORT = 4444

def log_json(msg_type, data):
    msg = {"type": msg_type, "data": data}
    print(json.dumps(msg))
    sys.stdout.flush()

def create_baresip_config(config):
    # Setup directories
    home_dir = os.path.expanduser("~")
    baresip_dir = os.path.join(home_dir, ".baresip")
    os.makedirs(baresip_dir, exist_ok=True)

    # 1. Accounts
    # Format: <sip:user:password@domain;transport=udp>;regint=3600
    if not config.get('domain') or not config.get('username'):
        return False
        
    user = config['username']
    pwd = config.get('password', '')
    domain = config['domain']
    
    # New format requested by user
    # <sip:user@domain>;auth_user=user;auth_pass=pwd;transport=udp;regint=3600;answermode=manual
    account_line = f"<sip:{user}@{domain}>;auth_user={user};auth_pass={pwd};transport=udp;regint=3600;answermode=manual"

    with open(os.path.join(baresip_dir, "accounts"), "w") as f:
        f.write(account_line + "\n")

    # 2. Config
    # Find module path
    module_path = "/usr/lib/baresip/modules" # Default fallback
    search_paths = [
        "/usr/lib/baresip/modules",
        "/usr/local/lib/baresip/modules",
        "/usr/lib/x86_64-linux-gnu/baresip/modules",
        "/usr/lib/aarch64-linux-gnu/baresip/modules",
        "/usr/lib/arm-linux-gnueabihf/baresip/modules"
    ]
    
    for p in search_paths:
        if os.path.exists(p) and os.path.isdir(p):
            module_path = p
            break
            
    # Ensure audio modules are loaded.
    with open(os.path.join(baresip_dir, "config"), "w") as f:
        f.write(f"module_path\t\t{module_path}\n")
        f.write("poll_method\t\tpoll\n")
        f.write("audio_player\t\talsa,default\n")
        f.write("audio_source\t\talsa,default\n")
        f.write("audio_alert\t\talsa,default\n")
        # Modules
        f.write("module\t\t\tstdio.so\n")
        f.write("module\t\t\talsa.so\n")
        f.write("module\t\t\tg711.so\n")
        f.write("module\t\t\tg722.so\n")
        f.write("module\t\t\topus.so\n")
        f.write("module\t\t\taccount.so\n")
        f.write("module\t\t\tmenu.so\n") # Interactive menu
        f.write("module\t\t\tuuid.so\n")
        f.write("module_app\t\tctrl_tcp.so\n")  # says what happens to calls (monitor_events)
        f.write(f"ctrl_tcp_listen\t\t127.0.0.1:{CTRL_PORT}\n")
        f.write("statmode_default\toff\n")  # a line of call statistics ten times a second otherwise
    
    return True

# regex for ansi codes
ansi_escape = re.compile(r'\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])')

def monitor_baresip():
    global child
    while True:
        try:
            if child is None or not child.isalive():
                time.sleep(1)
                continue
                
            # Read line
            try:
                line = child.readline().decode('utf-8').strip()
                if not line:
                    continue
                
                # Strip ANSI codes
                line = ansi_escape.sub('', line)
                logging.info(f"Baresip: {line}")

            except pexpect.exceptions.TIMEOUT:
                pass
            except Exception as e:
                logging.error(f"Reader error: {e}")
                
        except Exception as outer:
            logging.error(f"Monitor error: {outer}")
            time.sleep(1)

def on_event(event):
    """What the kiosk's screen is told about a call."""
    kind = event.get("type")
    if kind == "CALL_INCOMING":
        uri = event.get("peeruri") or "Unknown"
        log_json("incoming_call", {"remote_uri": uri, "remote_contact": uri})
    elif kind in ("CALL_OUTGOING", "CALL_RINGING", "CALL_PROGRESS"):
        if event.get("direction") == "outgoing":
            log_json("call_state", {"state": "CALLING", "code": 0})
    elif kind == "CALL_ESTABLISHED":
        log_json("call_state", {"state": "CONFIRMED", "code": 200})
    elif kind == "CALL_CLOSED":
        log_json("call_state", {"state": "DISCONNECTED", "code": 0, "reason": event.get("param") or ""})
    elif kind == "REGISTER_OK":
        log_json("reg_state", {"code": 200, "reason": "OK", "active": True})
    elif kind == "REGISTER_FAIL":
        log_json("reg_state", {"code": 401, "reason": event.get("param") or "Failed", "active": False})

def read_netstrings(buffer):
    """Take the whole "length:content," messages off the front of the buffer."""
    messages = []
    while b":" in buffer:
        length, rest = buffer.split(b":", 1)
        size = int(length)
        if len(rest) < size + 1:
            break
        messages.append(rest[:size])
        buffer = rest[size + 1:]
    return messages, buffer

def monitor_events():
    """Follow baresip's own events. What it prints for people differs from one way of ending a call to the next."""
    in_call = False
    while True:
        try:
            with socket.create_connection(("127.0.0.1", CTRL_PORT), timeout=5) as conn:
                conn.settimeout(None)
                logging.info("Following baresip's events")
                buffer = b""
                while True:
                    data = conn.recv(4096)
                    if not data:
                        break
                    messages, buffer = read_netstrings(buffer + data)
                    for message in messages:
                        event = json.loads(message.decode("utf-8", "replace"))
                        if not event.get("event"):
                            continue
                        logging.info(f"Event: {event.get('type')} {event.get('peeruri', '')} {event.get('param', '')}")
                        if event.get("type") in ("CALL_INCOMING", "CALL_OUTGOING", "CALL_ESTABLISHED"):
                            in_call = True
                        elif event.get("type") == "CALL_CLOSED":
                            in_call = False
                        on_event(event)
        except OSError:
            pass
        except Exception as e:
            logging.error(f"Event error: {e}")
        if in_call:  # baresip went, and the call with it
            in_call = False
            log_json("call_state", {"state": "DISCONNECTED", "code": 0})
        time.sleep(1)

def handle_command(line):
    global child
    try:
        cmd_obj = json.loads(line)
        cmd = cmd_obj.get("cmd")
        
        if cmd == "configure":
            config = cmd_obj.get("config", {})
            if create_baresip_config(config):
                # Start or Restart Baresip
                if child and child.isalive():
                    child.close()
                
                # Start baresip
                # Force config path to ~/.baresip just to be explicit/safe
                home_dir = os.path.expanduser("~")
                baresip_dir = os.path.join(home_dir, ".baresip")
                
                logging.info(f"Starting baresip with config from {baresip_dir}")
                child = pexpect.spawn(f'baresip -f "{baresip_dir}"', timeout=0.1)
                log_json("configured", {"success": True})
            else:
                 log_json("error", {"message": "Invalid config"})
                
        if cmd == "dial":
            if child and child.isalive():
                uri = cmd_obj.get("uri")
                if uri:
                    # 'd' triggers "Dial: " prompt
                    child.send("d")
                    # Wait a tiny bit for prompt?
                    time.sleep(0.1)
                    child.sendline(uri)
                    log_json("dialing", {"uri": uri})
            else:
                log_json("error", {"message": "Baresip not running"})

        elif cmd == "hangup":
            if child and child.isalive():
                child.send("b") 
                
        elif cmd == "answer":
            if child and child.isalive():
                child.send("a")
                log_json("answered", {})

        elif cmd == "quit":
            if child:
                child.close()
            sys.exit(0)

    except Exception as e:
        log_json("error", {"message": f"Command processing error: {str(e)}"})
        logging.error(f"Error: {e}")

def main():
    # Start monitor thread
    t = threading.Thread(target=monitor_baresip)
    t.daemon = True
    t.start()
    threading.Thread(target=monitor_events, daemon=True).start()
    
    log_json("ready", {})
    
    while True:
        try:
            line = sys.stdin.readline()
            if not line:
                break
            handle_command(line.strip())
        except KeyboardInterrupt:
            break
        except Exception as e:
            logging.error(f"Main loop error: {e}")
            
    if child:
        child.close()

if __name__ == "__main__":
    main()
