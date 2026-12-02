#!/usr/bin/env python3
"""The input devices of a Wayland display, which a headless sway does not have, kept for as long as this runs.

A headless sway has no keyboard or pointer. A seat with no pointer tells its clients it has none, so they never ask for one and a click
made with `swaymsg seat seat0 cursor press` reaches nobody; and a keyboard made by `wtype` for each run brings a keymap of its own each time,
which GTK's key bindings (Backspace, Ctrl+A, the arrows in an entry) do not survive. So this holds, through the virtual keyboard and virtual
pointer protocols, one keyboard with one fixed US keymap and one pointer, and types and presses keys on request.

    wayland-input.py --socket /run/pim/displays/ID/input.sock       in the environment of the display (XDG_RUNTIME_DIR, WAYLAND_DISPLAY)

Requests are one JSON object on a line, to the socket; the answer is one line, `{"ok": true}` or `{"error": "..."}`:

    {"op": "key", "keysym": "c", "modifiers": ["ctrl"]}      a key, pressed and let go with the modifiers (shift, ctrl, alt, logo) held
    {"op": "text", "text": "héllo"}                          text, typed key by key; what the keymap has no key for is typed with wtype

Keys go in as evdev keycodes, as a keyboard's do, so a modifier is held by pressing its key.
"""
import ctypes
import ctypes.util
import json
import os
import selectors
import socket
import struct
import subprocess
import sys
import time

# evdev's keycodes of the modifiers.
MODIFIER_KEYS = {"shift": 42, "ctrl": 29, "alt": 56, "logo": 125}
SETTLE = 0.004


class Wire:
    """The little of the Wayland wire protocol that this takes: requests with integer, string and new-id arguments, and the events it needs."""

    def __init__(self, path):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.connect(path)
        self.buffer = b""
        self.last_id = 1

    def new_id(self):
        self.last_id += 1
        return self.last_id

    @staticmethod
    def _arg(value):
        if isinstance(value, int):
            return struct.pack("<I", value)
        raw = value.encode() + b"\0"
        return struct.pack("<I", len(raw)) + raw + b"\0" * (-len(raw) % 4)

    def request(self, obj, opcode, *args, fd=None):
        body = b"".join(self._arg(a) for a in args)
        data = struct.pack("<II", obj, ((8 + len(body)) << 16) | opcode) + body
        if fd is None:
            self.sock.sendall(data)
        else:
            socket.send_fds(self.sock, [data], [fd])

    def events(self):
        """Reads what has arrived; the events in it: (object, opcode, body)."""
        chunk = self.sock.recv(65536)
        if not chunk:
            raise ConnectionError("the compositor went away")
        self.buffer += chunk
        found = []
        while len(self.buffer) >= 8:
            obj, word = struct.unpack_from("<II", self.buffer)
            size = word >> 16
            if size < 8 or len(self.buffer) < size:
                break
            found.append((obj, word & 0xFFFF, self.buffer[8:size]))
            self.buffer = self.buffer[size:]
        for obj, opcode, body in found:
            if obj == 1 and opcode == 0:  # wl_display.error: the object, the code and the message
                length = struct.unpack_from("<I", body, 8)[0]
                raise RuntimeError("the compositor refused: " + body[12 : 12 + length - 1].decode(errors="replace"))
        return found


class Keymap:
    """A fixed US keymap, and where in it each keysym is."""

    def __init__(self):
        lib = ctypes.CDLL(ctypes.util.find_library("xkbcommon") or "libxkbcommon.so.0")
        self.lib = lib
        u32, ptr, sz = ctypes.c_uint32, ctypes.c_void_p, ctypes.c_size_t

        class Names(ctypes.Structure):
            _fields_ = [(name, ctypes.c_char_p) for name in ("rules", "model", "layout", "variant", "options")]

        for name, restype, argtypes in [
            ("xkb_context_new", ptr, [ctypes.c_int]),
            ("xkb_keymap_new_from_names", ptr, [ptr, ctypes.POINTER(Names), ctypes.c_int]),
            ("xkb_keymap_get_as_string", ptr, [ptr, ctypes.c_int]),
            ("xkb_keymap_min_keycode", u32, [ptr]),
            ("xkb_keymap_max_keycode", u32, [ptr]),
            ("xkb_keymap_num_levels_for_key", u32, [ptr, u32, u32]),
            ("xkb_keymap_key_get_syms_by_level", ctypes.c_int, [ptr, u32, u32, u32, ctypes.POINTER(ctypes.POINTER(u32))]),
            ("xkb_keymap_key_get_mods_for_level", sz, [ptr, u32, u32, u32, ctypes.POINTER(u32), sz]),
            ("xkb_keymap_mod_get_index", u32, [ptr, ctypes.c_char_p]),
            ("xkb_keysym_from_name", u32, [ctypes.c_char_p, ctypes.c_int]),
            ("xkb_utf32_to_keysym", u32, [u32]),
        ]:
            fn = getattr(lib, name)
            fn.restype, fn.argtypes = restype, argtypes
        context = lib.xkb_context_new(0)
        names = Names(None, None, b"us", None, None)
        keymap = lib.xkb_keymap_new_from_names(context, ctypes.byref(names), 0)
        if not keymap:
            raise RuntimeError("no US keymap")
        text = ctypes.string_at(lib.xkb_keymap_get_as_string(keymap, 1))
        self.text = text + b"\0"
        #: The modifier names to their masks in the keymap, which the compositor is told as it is held.
        self.masks = {name: 1 << lib.xkb_keymap_mod_get_index(keymap, real) for name, real in (("shift", b"Shift"), ("ctrl", b"Control"), ("alt", b"Mod1"), ("logo", b"Mod4"))}
        shift = self.masks["shift"]
        #: keysym -> (evdev keycode, whether Shift is held to get it), for the keys at their first two levels.
        self.keys = {}
        for key in range(lib.xkb_keymap_min_keycode(keymap), lib.xkb_keymap_max_keycode(keymap) + 1):
            for level in range(min(2, lib.xkb_keymap_num_levels_for_key(keymap, key, 0))):
                syms = ctypes.POINTER(u32)()
                if lib.xkb_keymap_key_get_syms_by_level(keymap, key, 0, level, ctypes.byref(syms)) != 1:
                    continue
                masks = (u32 * 4)()
                mask = masks[0] if lib.xkb_keymap_key_get_mods_for_level(keymap, key, 0, level, masks, 4) else 0
                if mask not in (0, shift):
                    continue
                self.keys.setdefault(syms[0], (key - 8, mask != 0))

    def keysym(self, name):
        """A keysym by its name (`BackSpace`, `c`, `U00e9`), or 0 where there is none."""
        return self.lib.xkb_keysym_from_name(name.encode(), 0) or self.lib.xkb_keysym_from_name(name.encode(), 1)

    def character(self, char):
        return {"\n": self.keysym("Return"), "\t": self.keysym("Tab")}.get(char) or self.lib.xkb_utf32_to_keysym(ord(char))


class Devices:
    def __init__(self, path):
        self.wire = Wire(path)
        self.keymap = Keymap()
        wire = self.wire
        registry = wire.new_id()
        wire.request(1, 1, registry)  # wl_display.get_registry
        callback = wire.new_id()
        wire.request(1, 0, callback)  # wl_display.sync
        globals_ = {}
        done = False
        while not done:
            for obj, opcode, body in wire.events():
                if obj == registry and opcode == 0:
                    length = struct.unpack_from("<I", body, 4)[0]
                    name = body[8 : 8 + length - 1].decode()
                    version = struct.unpack_from("<I", body, 8 + ((length + 3) & ~3))[0]
                    globals_[name] = (struct.unpack_from("<I", body)[0], version)
                elif obj == callback and opcode == 0:
                    done = True

        def bind(interface, version):
            if interface not in globals_:
                raise RuntimeError(f"the compositor has no {interface}")
            number, offered = globals_[interface]
            new = wire.new_id()
            wire.request(registry, 0, number, interface, min(version, offered), new)
            return new

        seat = bind("wl_seat", 5)
        keyboards = bind("zwp_virtual_keyboard_manager_v1", 1)
        pointers = bind("zwlr_virtual_pointer_manager_v1", 1)
        self.keyboard = wire.new_id()
        wire.request(keyboards, 0, seat, self.keyboard)  # create_virtual_keyboard
        fd = os.memfd_create("pim-keymap")
        os.write(fd, self.keymap.text)
        wire.request(self.keyboard, 0, 1, len(self.keymap.text), fd=fd)  # keymap, in xkb v1 text format
        os.close(fd)
        pointer = wire.new_id()
        wire.request(pointers, 0, seat, pointer)  # create_virtual_pointer: this is all the seat needs of a pointer
        self.start = time.monotonic()

    def now(self):
        return int((time.monotonic() - self.start) * 1000) & 0xFFFFFFFF

    def press(self, code, down):
        self.wire.request(self.keyboard, 1, self.now(), code, 1 if down else 0)

    def hold(self, names):
        """Presses the modifiers' keys, and tells the compositor they are down: a virtual keyboard's modifiers are the client's to say."""
        for name in names:
            self.press(MODIFIER_KEYS[name], True)
        self.wire.request(self.keyboard, 2, sum(self.keymap.masks[name] for name in names), 0, 0, 0)

    def release(self, names):
        for name in reversed(names):
            self.press(MODIFIER_KEYS[name], False)
        self.wire.request(self.keyboard, 2, 0, 0, 0, 0)

    def key(self, keysym, modifiers):
        found = self.keymap.keys.get(self.keymap.keysym(keysym))
        if found is None:
            raise ValueError(f"no key for {keysym}")
        code, shifted = found
        held = [m for m in ("shift", "ctrl", "alt", "logo") if m in modifiers or (m == "shift" and shifted)]
        self.hold(held)
        time.sleep(SETTLE)
        self.press(code, True)
        time.sleep(SETTLE)
        self.press(code, False)
        self.release(held)
        time.sleep(SETTLE)

    def text(self, text):
        elsewhere = ""
        for char in text:
            found = self.keymap.keys.get(self.keymap.character(char))
            if found is None:
                elsewhere += char
                continue
            if elsewhere:
                self.elsewhere(elsewhere)
                elsewhere = ""
            code, shifted = found
            if shifted:
                self.hold(["shift"])
            self.press(code, True)
            self.press(code, False)
            if shifted:
                self.release(["shift"])
            time.sleep(SETTLE / 2)
        if elsewhere:
            self.elsewhere(elsewhere)

    def elsewhere(self, text):
        """Characters the US keymap has no key for (accents, other scripts) are typed by wtype, whose keyboard has a keymap that does."""
        subprocess.run(["wtype", "-s", "30", "--", text], check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def handle(self, request):
        op = request.get("op")
        if op == "key" and isinstance(request.get("keysym"), str):
            self.key(request["keysym"], [m for m in request.get("modifiers", []) if m in MODIFIER_KEYS])
        elif op == "text" and isinstance(request.get("text"), str):
            self.text(request["text"])
        else:
            raise ValueError("unknown request")


def main():
    argv = sys.argv[1:]
    path = argv[argv.index("--socket") + 1] if "--socket" in argv else None
    runtime, display = os.environ.get("XDG_RUNTIME_DIR"), os.environ.get("WAYLAND_DISPLAY")
    if not (path and runtime and display):
        print("usage: wayland-input.py --socket PATH, with XDG_RUNTIME_DIR and WAYLAND_DISPLAY set", file=sys.stderr)
        return 2
    devices = Devices(os.path.join(runtime, display))
    if os.path.exists(path):
        os.unlink(path)
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(path)
    os.chmod(path, 0o600)
    server.listen(8)
    selector = selectors.DefaultSelector()
    selector.register(server, selectors.EVENT_READ)
    selector.register(devices.wire.sock, selectors.EVENT_READ)
    print("ready", flush=True)
    while True:
        for key, _ in selector.select():
            if key.fileobj is devices.wire.sock:
                devices.wire.events()
                continue
            connection, _ = server.accept()
            with connection:
                try:
                    line = connection.makefile("rb").readline()
                    devices.handle(json.loads(line))
                    answer = {"ok": True}
                except Exception as error:  # the caller is told why
                    answer = {"error": str(error) or type(error).__name__}
                connection.sendall(json.dumps(answer).encode() + b"\n")


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ConnectionError, RuntimeError) as error:
        print(f"wayland-input: {error}", file=sys.stderr)
        sys.exit(1)
