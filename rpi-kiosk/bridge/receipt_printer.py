
import sys
import json
import argparse
import logging
import re
import unicodedata
import usb.core
import usb.util
import subprocess
import textwrap

# Configure logging
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

BROTHER_VENDOR_ID = 0x04f9
BROTHER_PRODUCT_ID = 0x20c0 # QL-600

def get_lsusb_info():
    """Returns a list of dicts with VID, PID, Bus, Address, Name from lsusb."""
    devices = []
    try:
        output = subprocess.check_output(['lsusb'], text=True)
        for line in output.splitlines():
             # Bus 001 Device 005: ID 04b8:0202 EPSON TM-T88V
             parts = line.strip().split()
             
             if len(parts) >= 6 and parts[0] == 'Bus' and parts[2] == 'Device' and 'ID' in parts:
                 try:
                     bus = int(parts[1])
                     dev_addr = int(parts[3].rstrip(':'))
                     
                     id_idx = parts.index('ID')
                     vid_pid = parts[id_idx+1].split(':')
                     if len(vid_pid) == 2:
                         vid = int(vid_pid[0], 16)
                         pid = int(vid_pid[1], 16)
                         
                         name = 'Generic USB Device'
                         if len(parts) > id_idx + 2:
                             name = ' '.join(parts[id_idx+2:])
                             
                         devices.append({
                             'vendor_id': vid,
                             'product_id': pid,
                             'bus': bus,
                             'address': dev_addr,
                             'name': name
                         })
                 except Exception:
                     pass
    except Exception as e:
        logger.error(f"lsusb failed: {e}")
    return devices

def get_usb_printers():
    """Find all USB printers using both usb.core (Class 7) and lsusb keywords."""
    printers = []
    seen_ids = set()

    # 1. Try usb.core for Class 7 (Printer)
    try:
        all_devs = usb.core.find(find_all=True)
        if all_devs:
            for dev in all_devs:
                try:
                    # Exclude Brother QL (handled separately)
                    if dev.idVendor == BROTHER_VENDOR_ID and dev.idProduct == BROTHER_PRODUCT_ID:
                        continue
                        
                    is_printer = False
                    # Check interfaces for Printer Class (7)
                    if dev.bDeviceClass == 7:
                        is_printer = True
                    else:
                        for cfg in dev:
                            for intf in cfg:
                                if intf.bInterfaceClass == 7:
                                    is_printer = True
                                    break
                            if is_printer: break
                    
                    if is_printer:
                        vid = dev.idVendor
                        pid = dev.idProduct
                        printers.append({
                            'vendor_id': vid,
                            'product_id': pid,
                            'bus': dev.bus,
                            'address': dev.address,
                            'source': 'usb_class'
                        })
                        seen_ids.add((vid, pid))
                except Exception as e:
                    # Ignore per-device errors
                    pass
    except Exception as e:
        logger.error(f"Error scanning with usb.core: {e}")

    # 2. Try lsusb for keywords (Fallback/Augment)
    # This helps if permissions blocked reading config/interfaces in step 1 but lsusb allows listing
    lsusb_devs = get_lsusb_info()
    
    # Keywords to identify printers if class detection failed
    keywords = ['epson', 'printer', 'receipt', 'tm-t', 'star micr']
    
    for dev in lsusb_devs:
        # Exclude Brother QL
        if dev['vendor_id'] == BROTHER_VENDOR_ID and dev['product_id'] == BROTHER_PRODUCT_ID:
            continue

        # If already found via class, just update name if missing
        if (dev['vendor_id'], dev['product_id']) in seen_ids:
            continue
            
        # Check name against keywords
        name_lower = dev['name'].lower()
        if any(k in name_lower for k in keywords):
            printers.append({
                'vendor_id': dev['vendor_id'],
                'product_id': dev['product_id'],
                'bus': dev['bus'],
                'address': dev['address'],
                'name': dev['name'],
                'source': 'lsusb_keyword'
            })
            seen_ids.add((dev['vendor_id'], dev['product_id']))

    return printers, lsusb_devs

def discover_cmd(args):
    printers, lsusb_devs = get_usb_printers()
    
    # Create lookup for names from lsusb
    lsusb_map = {(d['bus'], d['address']): d['name'] for d in lsusb_devs}
    
    output = []
    
    for p in printers:
        vid = f"0x{p['vendor_id']:04x}"
        pid = f"0x{p['product_id']:04x}"
        identifier = f"usb:{vid}:{pid}"
        
        # Determine best name
        name = p.get('name')
        if not name:
            name = lsusb_map.get((p['bus'], p['address']), 'Generic Receipt Printer')
        
        output.append({
            'identifier': identifier,
            'model': name,
            'connected': True,
            'vendorId': vid,
            'productId': pid
        })
        
    print(json.dumps(output))

LINE_WIDTH = 42        # Characters per line, font A on 80 mm paper
SMALL_LINE_WIDTH = 56  # Same, font B

# The printer only gets ASCII. Anything not listed here is reduced to its base
# letter or dropped, so every character that carries meaning needs an entry:
# dropping the dash turned "6–10 min" into "610 min".
ASCII_EQUIVALENTS = {
    '\u2010': '-', '\u2011': '-', '\u2012': '-', '\u2013': '-', '\u2014': '-', '\u2015': '-', '\u2212': '-',
    '\u2018': "'", '\u2019': "'", '\u201a': "'", '\u2032': "'",
    '\u201c': '"', '\u201d': '"', '\u201e': '"', '\u2033': '"',
    '\u2044': '/', '\u00d7': 'x', '\u00f7': '/', '\u2022': '*', '\u00b7': '*',
    '\u2248': '~', '\u2264': '<=', '\u2265': '>=', '\u00b1': '+/-', '\u2192': '->',
    '\u00b5': 'u', '\u00e6': 'ae', '\u00c6': 'AE', '\u0153': 'oe', '\u0152': 'OE', '\u00f8': 'o', '\u00d8': 'O',
    '\u00df': 'ss',
}


def sanitize_text(text):
    """Reduce text to ASCII without losing numbers, ranges or fractions."""
    if text is None:
        return ""
    text = str(text)
    # 350°F -> 350F; a degree sign with no unit still needs a word.
    text = re.sub(r'\s*\u00b0\s*([FC])\b', r'\1', text)
    text = text.replace('\u00b0', ' deg')
    # 1½ -> 1 1/2, not 11/2. NFKD below turns the fraction itself into 1/2.
    text = re.sub(r'(?<=\d)(?=[\u00bc-\u00be\u2150-\u215e])', ' ', text)
    text = unicodedata.normalize('NFKD', text)
    text = ''.join(ASCII_EQUIVALENTS.get(ch, ch) for ch in text)
    return text.encode('ascii', 'ignore').decode()


def item_lines(name, quantity='', width=LINE_WIDTH):
    """
    A two-column row: name on the left, quantity right-aligned on the first line.

    Long names wrap under themselves instead of being cut, because the end of
    an ingredient is where "finely diced" and "or soy sauce" live.
    """
    name = sanitize_text(name).strip()
    quantity = sanitize_text(quantity).strip()
    name_width = width - len(quantity) - 2 if quantity else width
    if name_width < 16:
        # Quantity too long to share a line with the name.
        return textwrap.wrap(f"{quantity} {name}", width=width, subsequent_indent='  ')
    lines = textwrap.wrap(name, width=name_width, subsequent_indent='  ') or ['']
    if quantity:
        lines[0] = f"{lines[0]:<{name_width}}  {quantity}"
    return lines


def print_receipt_cmd(args):
    try:
        from escpos.printer import Usb
    except ImportError:
        logger.error("python-escpos library not found")
        sys.exit(1)

    try:
        with open(args.input_file, 'r') as f:
            data = json.load(f)
            logger.info(f"Receipt Data: {data}")
    except Exception as e:
        logger.error(f"Failed to load input file: {e}")
        return

    # Parse identifier
    # Format: usb:0x1234:0x5678
    try:
        parts = args.printer.split(':')
        if len(parts) >= 3:
            vid = int(parts[1], 16)
            pid = int(parts[2], 16)
        else:
            # Fallback or error
            logger.error("Invalid printer identifier format. Expected 'usb:0xVID:0xPID'")
            return
    except ValueError:
        logger.error(f"Invalid VID/PID in identifier: {args.printer}")
        return

    try:
        # Initialize printer
        # profile="default" might work for most
        p = Usb(vid, pid, profile="default")
        render_receipt(p, data)
        print("Done.")

    except Exception as e:
        logger.error(f"Print failed: {e}")
        print(f"CRITICAL ERROR: {e}") 
        sys.exit(1)

def render_receipt(p, data):
    """Draw a receipt on an open python-escpos printer."""
    # Basic Receipt Formatting
    p.hw("INIT")
    
    # Header
    if 'title' in data:
        print("Printing Title...")
        p.set(align='center', double_height=True, double_width=True)
        safe_title = sanitize_text(data['title'])
        wrapped_title = textwrap.fill(safe_title, width=20)
        p.text(f"{wrapped_title}\n")
        p.text("\n")
        
    # Reset to normal text (Force Clear)
    p._raw(b'\x1b!\x00') # ESC ! 0 (Normal Font)
    p._raw(b'\x1d!\x00') # GS ! 0 (Normal Size)
    p.set(align='left', font='a')

    # Date/Time
    if 'date' in data:
        p.set(align='center')
        p.text(f"{sanitize_text(data['date'])}\n")
        if data.get('yield'):
            p.text(f"Yield: {sanitize_text(data['yield'])}\n")
        p.text("\n")
        p.set(align='left')
    
    # Body Text
    if 'text' in data:
        print("Printing Text Body...")
        safe_text = sanitize_text(data['text'])
        for line in safe_text.splitlines():
            if line:
                wrapped_text = textwrap.fill(line, width=LINE_WIDTH)
                p.text(f"{wrapped_text}\n")
            else:
                p.text("\n")
        
    # Key-Value pairs if provided
    if isinstance(data.get('items'), list) and data['items']:
        print("Printing Items...")
        p.text("-" * LINE_WIDTH + "\n")
        heading = sanitize_text(data.get('itemsHeading', 'INGREDIENTS:'))
        if heading:
            p.text(f"{heading}\n")
        for item in data['items']:
            if isinstance(item, dict):
                lines = item_lines(item.get('name', ''), item.get('quantity', ''))
            else:
                lines = item_lines(item)
            for line in lines:
                p.text(f"{line}\n")
        p.text("-" * LINE_WIDTH + "\n")

    # Recipe Steps
    if isinstance(data.get('steps'), list) and data['steps']:
        print(f"Printing {len(data['steps'])} steps...")
        p.text("INSTRUCTIONS:\n")
        for i, step in enumerate(data['steps']):
            print(f"Printing step {i+1}...")
            # Step object: action, text, note
            if not isinstance(step, dict):
                step = {'text': step}
            action = sanitize_text(step.get('action') or '').upper()
            text = step.get('text') or ''
            note = step.get('note') or ''

            # Sanitize text
            safe_text = sanitize_text(text)
            paragraphs = safe_text.splitlines()

            # If we have an action but no text, we still need to print the action
            if action and not paragraphs:
                 p.set(bold=True)
                 p.text(f"{action}\n")
                 p.set(bold=False)

            for i, paragraph in enumerate(paragraphs):
                # For the very first paragraph, if we have an action, incorporate it
                if action and i == 0:
                    indent = f"{action} "
                    # Wrap with the action as indentation for the first line
                    lines = textwrap.wrap(paragraph, width=LINE_WIDTH, initial_indent=indent)
                    
                    # Print first line carefully to bold the action
                    if lines:
                        first_line = lines[0]
                        # Just to be safe, ensure it starts with what we expect
                        if first_line.startswith(indent):
                            p.set(bold=True)
                            p.text(f"{action} ")
                            p.set(bold=False)
                            p.text(f"{first_line[len(indent):]}\n")
                        else:
                            # Fallback if textwrap did something unexpected
                            p.text(f"{first_line}\n")
                            
                        # Print remaining lines
                        for line in lines[1:]:
                            p.text(f"{line}\n")
                else:
                    # Subsequent paragraphs or no action
                    if paragraph:
                        lines = textwrap.wrap(paragraph, width=LINE_WIDTH)
                        for line in lines:
                            p.text(f"{line}\n")
                    else:
                        p.text("\n")
            
            if note:
                p.set(font='b')
                safe_note = sanitize_text(note)
                
                paragraphs = safe_note.splitlines()
                prefix = "  Note: "

                for i, para in enumerate(paragraphs):
                    if i == 0:
                        if para:
                            lines = textwrap.wrap(para, width=SMALL_LINE_WIDTH, initial_indent=prefix, subsequent_indent=" " * len(prefix))
                            for line in lines:
                                p.text(f"{line}\n")
                        else:
                            p.text(f"{prefix}\n")
                    else:
                        if para:
                            indent = " " * len(prefix)
                            lines = textwrap.wrap(para, width=SMALL_LINE_WIDTH, initial_indent=indent, subsequent_indent=indent)
                            for line in lines:
                                p.text(f"{line}\n")
                        else:
                            p.text("\n")
                
                p.set(font='a')
            
            p.text("\n")
        p.text("-" * LINE_WIDTH + "\n")

    # Safe Temps
    if isinstance(data.get('safeTemps'), list) and data['safeTemps']:
        print("Printing Safe Temps...")
        p.text("SAFE COOKING TEMPS:\n")
        for item in data['safeTemps']:
            for line in item_lines(item.get('item', ''), item.get('temperature', '')):
                p.text(f"{line}\n")
        p.text("-" * LINE_WIDTH + "\n")

    # QR Code
    if 'qrData' in data:
        print("Printing QR...")
        p.set(align='center')
        try:
            p.qr(data['qrData'], size=8)
        except Exception as qr_err:
             print(f"QR Error: {qr_err}")
        p.text("\n")

    # Footer
    print("Printing Footer...")
    p.text("\n")
    p.set(align='center')
    p.text(f"{sanitize_text(data.get('footer', 'Pantry Kiosk'))}\n")
    
    # Cut
    print("Cutting...")
    p.cut()

def status_cmd(args):
    # Just check if we can find it via USB scanning
    # python-escpos doesn't easily give status without claiming interface, 
    # and even then, standard status commands vary.
    # For now, we report ONLINE if USB device is present.
    
    try:
        parts = args.printer.split(':')
        if len(parts) >= 3:
            target_vid = int(parts[1], 16)
            target_pid = int(parts[2], 16)
            
            printers, _ = get_usb_printers()
            found = False
            for p in printers:
                if p['vendor_id'] == target_vid and p['product_id'] == target_pid:
                    found = True
                    break
            
            if found:
                print(json.dumps({
                    'status': 'ONLINE',
                    'connected': True,
                    'media': '80mm', # Assumption
                    'errors': []
                }))
            else:
                print(json.dumps({
                    'status': 'OFFLINE',
                    'connected': False,
                    'errors': ['Device disconnected']
                }))
        else:
             print(json.dumps({'status': 'ERROR', 'errors': ['Invalid Identifier']}))
             
    except Exception as e:
        print(json.dumps({'status': 'ERROR', 'errors': [str(e)]}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description='Generic Receipt Printer Tool')
    subparsers = parser.add_subparsers(dest='command', help='Command to run')
    
    # Discover
    discover_parser = subparsers.add_parser('discover', help='Discover printers')
    
    # Print
    print_parser = subparsers.add_parser('print', help='Print a receipt')
    print_parser.add_argument('input_file', help='Path to JSON data file')
    print_parser.add_argument('--printer', required=True, help='Printer Identifier (usb:0xVID:0xPID)')

    # Status
    status_parser = subparsers.add_parser('status', help='Get printer status')
    status_parser.add_argument('--printer', required=True, help='Printer Identifier')

    args = parser.parse_args()
    
    if args.command == 'discover':
        discover_cmd(args)
    elif args.command == 'print':
        print_receipt_cmd(args)
    elif args.command == 'status':
        status_cmd(args)
    else:
        parser.print_help()
