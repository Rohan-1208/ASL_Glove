"""Use the gloves over USB instead of Wi-Fi.

    python usb_bridge.py        then open http://localhost:8000

Reads every plugged-in glove's serial port (each glove prints one JSON reading per line, including
its name "left"/"right"), serves the web page from data/, and streams each glove to the page at
/<glove>/events, the same as the glove's own /events over Wi-Fi. Needs pyserial (installed with
PlatformIO, or: pip install pyserial).
"""
import json
import sys
import threading
import time
from collections import deque
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import serial
from serial.tools import list_ports

PORT = 8000
DATA = Path(__file__).parent / 'data'
# USB-serial chips used on ESP32 boards: CP210x, CH340, FTDI, Espressif native USB
ESP32_VIDS = {0x10C4, 0x1A86, 0x0403, 0x303A}

latest = {}  # glove name -> (sequence number, JSON line, time received)
# Through the ESP-NOW hub both gloves share one port, so a glove that switches off never "unplugs":
# a glove silent for this long counts as disconnected until it sends again.
SILENT_S = 2
ports = {}  # glove name -> open serial port, for commands like reset
open_ports = set()
lock = threading.Lock()
logs = deque(maxlen=500)  # (sequence number, text): serial messages that aren't readings
log_seq = 0


def log(text):
    """Print and keep a message for the dashboard terminal (/log)."""
    global log_seq
    print(text)
    with lock:
        log_seq += 1
        logs.append((log_seq, text))


def read_glove(device):
    """Forward JSON lines from one serial port until it is unplugged."""
    names = set()
    try:
        ser = serial.Serial()
        ser.port, ser.baudrate, ser.timeout = device, 115200, 1
        ser.dtr = ser.rts = False  # don't hold the ESP32 in reset
        ser.open()
        log(f'{device}: opened')
        while True:
            line = ser.readline().decode('utf-8', 'ignore').strip()
            if not line.startswith('{'):
                if line:
                    log(f'{device}: {line}')  # boot and debug messages
                continue
            try:
                name = json.loads(line)['glove']
            except (ValueError, KeyError):
                continue
            if name not in names:
                log(f'{device}: {name} glove streaming')
                names.add(name)
            with lock:
                seq = latest.get(name, (0,))[0] + 1
                latest[name] = (seq, line, time.time())
                ports[name] = ser
    except serial.SerialException as e:
        log(f'{device}: closed ({e.__class__.__name__})')
    finally:
        with lock:
            for name in names:
                latest.pop(name, None)
                ports.pop(name, None)
            open_ports.discard(device)


def watch_ports():
    """Open new gloves as they are plugged in."""
    while True:
        for p in list_ports.comports():
            if p.vid in ESP32_VIDS and p.device not in open_ports:
                with lock:
                    open_ports.add(p.device)
                threading.Thread(target=read_glove, args=(p.device,), daemon=True).start()
        time.sleep(2)


class Handler(SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path == '/':
            # Point the page's left/right glove streams at this bridge
            self.send_response(302)
            self.send_header('Location', f'/?left=localhost:{PORT}/left&right=localhost:{PORT}/right')
            self.end_headers()
            return
        if self.path == '/log':
            return self.stream_log()
        parts = self.path.split('?')[0].strip('/').split('/')
        if len(parts) == 2 and parts[1] == 'events':
            return self.stream(parts[0])
        if len(parts) == 2 and parts[1] in ('predict', 'reset'):
            ser = ports.get(parts[0])
            if parts[1] == 'reset' and ser:
                try:
                    ser.write(b'r')  # firmware zeroes its rotation
                    log(f'{parts[0]}: rotation reset')
                except serial.SerialException:
                    pass
            self.send_response(200)
            self.end_headers()
            return
        super().do_GET()

    def stream(self, name):
        # Hold the request until that glove is sending, so the page shows "Searching", not "Connected"
        while not self.live(name):
            time.sleep(0.2)
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Cache-Control', 'no-cache')
        self.end_headers()
        sent = 0
        try:
            while True:
                if not self.live(name):
                    return  # unplugged or silent: closing makes the page show "Not found" and retry
                with lock:
                    seq, line, _ = latest.get(name, (None, None, None))
                if seq is None:
                    return
                if seq != sent:
                    self.wfile.write(f'event: flex_sensor\ndata: {line}\n\n'.encode())
                    self.wfile.flush()
                    sent = seq
                time.sleep(0.02)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass  # page closed

    @staticmethod
    def live(name):
        with lock:
            reading = latest.get(name)
        return reading is not None and time.time() - reading[2] < SILENT_S

    def stream_log(self):
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Cache-Control', 'no-cache')
        self.end_headers()
        sent = 0
        try:
            while True:
                with lock:
                    new = [(n, t) for n, t in logs if n > sent]
                for n, text in new:
                    self.wfile.write(f'event: log\ndata: {json.dumps(text)}\n\n'.encode())
                    sent = n
                if new:
                    self.wfile.flush()
                time.sleep(0.1)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def end_headers(self):
        # Page files change while you work on them: never let the browser run a stale copy
        if not self.path.split('?')[0].endswith('/events'):
            self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def log_message(self, *args):
        pass


class Server(ThreadingHTTPServer):
    daemon_threads = True  # waiting streams don't block Ctrl+C

    def handle_error(self, request, client_address):
        # A browser tab closing mid-stream is normal; only print real errors
        if not isinstance(sys.exc_info()[1], ConnectionError):
            super().handle_error(request, client_address)


if __name__ == '__main__':
    threading.Thread(target=watch_ports, daemon=True).start()
    print(f'Open http://localhost:{PORT}  (Ctrl+C to stop)')
    server = Server(('127.0.0.1', PORT), partial(Handler, directory=str(DATA)))
    server.serve_forever()
