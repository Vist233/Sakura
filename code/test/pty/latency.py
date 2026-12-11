"""Measures the terminal program in a pseudo-terminal: time to the first screen, how long a key takes to show (idle and while a long answer is being drawn), and the memory.

usage: latency.py ROWS COLUMNS CWD -- COMMAND [ARGS...]      prints one JSON line
Keys are typed with a pause between them; the answer to measure while drawing is the one the program was given by its script (SAKURACODE_FAUX_SCRIPT).
"""
import fcntl
import json
import os
import pty
import select
import struct
import subprocess
import sys
import termios
import time


def main():
    rows, columns, cwd = sys.argv[1:4]
    command = sys.argv[sys.argv.index("--") + 1:]
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(cwd)
        os.execvpe(command[0], command, os.environ)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", int(rows), int(columns), 0, 0))
    buffer = bytearray()

    def pump(seconds):
        end = time.time() + seconds
        while time.time() < end:
            ready, _, _ = select.select([fd], [], [], 0.002)
            if ready:
                try:
                    buffer.extend(os.read(fd, 65536))
                except OSError:
                    return

    def echo_ms(key):
        mark = len(buffer)
        start = time.time()
        os.write(fd, key)
        while time.time() - start < 3 and key not in bytes(buffer[mark:]):
            pump(0.002)
        return (time.time() - start) * 1000

    def rss_mb():
        out = subprocess.run(["ps", "-o", "rss=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
        return int(out) / 1024 if out else 0

    started = time.time()
    while time.time() - started < 20 and b"sakuracode" not in bytes(buffer):
        pump(0.01)
    first_screen = (time.time() - started) * 1000
    pump(1.0)
    idle = []
    for _ in range(40):
        idle.append(echo_ms(b"z"))
        pump(0.1)
    rss_idle = rss_mb()
    idle.sort()
    # a long answer being drawn: the prompt that is typed starts the scripted reply
    os.write(fd, b"\x15go\r")
    drawing = []
    t0 = time.time()
    while time.time() - t0 < 8:
        drawing.append(echo_ms(b"q"))
        pump(0.05)
    drawing.sort()
    rss_after = rss_mb()
    os.write(fd, b"\x15/exit\r")
    pump(1.0)
    print(json.dumps({
        "first_screen_ms": round(first_screen),
        "idle_echo_ms": {"median": round(idle[len(idle) // 2]), "p90": round(idle[int(len(idle) * 0.9)]), "max": round(idle[-1])},
        "drawing_echo_ms": {"median": round(drawing[len(drawing) // 2]), "p90": round(drawing[int(len(drawing) * 0.9)]), "max": round(drawing[-1]), "samples": len(drawing)},
        "rss_idle_mb": round(rss_idle), "rss_after_mb": round(rss_after),
    }))


main()
