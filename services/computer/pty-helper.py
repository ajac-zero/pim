#!/usr/bin/env python3
"""Runs a program on a pseudo-terminal and relays bytes, for PimOS's Web Terminal (pimos-runtime.ts).

    pty-helper.py COLS ROWS PROGRAM [ARGUMENT...]

Standard input is the program's keyboard and standard output is its screen, both as raw bytes. File
descriptor 3 is the control channel: a line "COLS ROWS" resizes the terminal. When standard input
ends, the program is hung up, which for a tmux client is a detach: the session keeps running. The
helper exits with the program's status once all its output has been written.

It uses only the standard library, so the image needs no native addon. Nothing here blocks on one
direction while the other waits, so a keystroke (Ctrl-C) still reaches a program whose output nobody
is reading yet.
"""
import errno
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios
import time

CONTROL_FD = 3
READ_SIZE = 65536
# Output held for a slow reader before the program is made to wait: it stops being read, so its own writes block.
MAX_PENDING_OUTPUT = 1 << 20
HANGUP_GRACE_SECONDS = 2.0


def set_size(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def clamp(value):
    return max(2, min(500, int(value)))


def main():
    if len(sys.argv) < 4:
        sys.stderr.write("usage: pty-helper.py COLS ROWS PROGRAM [ARGUMENT...]\n")
        return 2
    cols, rows = clamp(sys.argv[1]), clamp(sys.argv[2])
    argv = sys.argv[3:]

    child, master = pty.fork()
    if child == 0:
        try:
            set_size(0, cols, rows)
            os.execvp(argv[0], argv)
        except OSError as error:
            sys.stderr.write("cannot run %s: %s\n" % (argv[0], error.strerror))
        os._exit(127)

    stdin, stdout = 0, 1
    for fd in (stdin, stdout, master):
        os.set_blocking(fd, False)
    try:
        os.set_blocking(CONTROL_FD, False)
        control = True
    except OSError:
        control = False

    to_child = bytearray()
    to_stdout = bytearray()
    control_line = bytearray()
    stdin_open = True
    master_open = True
    status = None
    hangup_at = None

    def hang_up(*_):
        nonlocal hangup_at
        if hangup_at is None:
            hangup_at = time.monotonic()
            try:
                os.kill(child, signal.SIGHUP)
            except ProcessLookupError:
                pass

    signal.signal(signal.SIGTERM, hang_up)
    signal.signal(signal.SIGHUP, hang_up)
    signal.signal(signal.SIGPIPE, signal.SIG_IGN)

    while True:
        if status is None:
            done, result = os.waitpid(child, os.WNOHANG)
            if done:
                status = result
        if hangup_at is not None and status is None and time.monotonic() - hangup_at > HANGUP_GRACE_SECONDS:
            try:
                os.kill(child, signal.SIGKILL)
            except ProcessLookupError:
                pass
        if not master_open and not to_stdout:
            break

        reads, writes = [], []
        if stdin_open and len(to_child) < READ_SIZE:
            reads.append(stdin)
        if control and len(control_line) < 256:
            reads.append(CONTROL_FD)
        if master_open and len(to_stdout) < MAX_PENDING_OUTPUT:
            reads.append(master)
        if to_child and master_open:
            writes.append(master)
        if to_stdout:
            writes.append(stdout)
        try:
            ready_read, ready_write, _ = select.select(reads, writes, [], 0.1)
        except InterruptedError:
            continue

        if CONTROL_FD in ready_read:
            try:
                chunk = os.read(CONTROL_FD, 256)
            except BlockingIOError:
                chunk = None
            except OSError:
                chunk = b""
            if chunk == b"":
                control = False
            elif chunk:
                control_line += chunk
                while b"\n" in control_line:
                    line, _, rest = bytes(control_line).partition(b"\n")
                    control_line = bytearray(rest)
                    try:
                        new_cols, new_rows = line.split()
                        set_size(master, clamp(new_cols), clamp(new_rows))
                    except (ValueError, OSError):
                        pass
        if stdin in ready_read:
            try:
                chunk = os.read(stdin, READ_SIZE)
            except BlockingIOError:
                chunk = None
            except OSError:
                chunk = b""
            if chunk == b"":
                stdin_open = False
                hang_up()
            elif chunk:
                to_child += chunk
        if master in ready_read:
            try:
                chunk = os.read(master, READ_SIZE)
            except BlockingIOError:
                chunk = None
            except OSError:
                # EIO is how a pseudo-terminal reports that its program has gone.
                chunk = b""
            if chunk == b"":
                master_open = False
            elif chunk:
                to_stdout += chunk
        if master in ready_write and to_child:
            try:
                written = os.write(master, to_child)
                del to_child[:written]
            except BlockingIOError:
                pass
            except OSError:
                master_open = False
                to_child.clear()
        if stdout in ready_write and to_stdout:
            try:
                written = os.write(stdout, to_stdout)
                del to_stdout[:written]
            except BlockingIOError:
                pass
            except OSError as error:
                if error.errno == errno.EPIPE:
                    hang_up()
                    to_stdout.clear()
                else:
                    raise

    if status is None:
        try:
            _, status = os.waitpid(child, 0)
        except ChildProcessError:
            status = 0
    if os.WIFEXITED(status):
        return os.WEXITSTATUS(status)
    if os.WIFSIGNALED(status):
        return 128 + os.WTERMSIG(status)
    return 1


if __name__ == "__main__":
    sys.exit(main())
