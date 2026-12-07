"""Client for decompile-bridge.mjs (one long-lived Node process per batch)."""
from __future__ import annotations

import json
import os
import select
import subprocess
import threading
import time
from pathlib import Path

from . import toolchain as tc

BRIDGE = tc.TOOL_ROOT / "decompile-bridge.mjs"
DEFAULT_WASM = tc.REPO_ROOT / "wasm" / "hex_engine.wasm"


class Decompiler:
    def __init__(self, wasm: Path | None = None, timeout=60):
        if timeout <= 0:
            raise ValueError("bridge timeout must be positive")
        self.wasm = Path(wasm or DEFAULT_WASM)
        self.timeout = timeout
        self.lock = threading.Lock()
        self.pending = bytearray()
        self.proc = subprocess.Popen(["node", str(BRIDGE), "--wasm", str(self.wasm)],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0)
        try:
            os.set_blocking(self.proc.stdin.fileno(), False)
            os.set_blocking(self.proc.stdout.fileno(), False)
            hello = self._read(time.monotonic() + timeout)
            if hello.get("hello") != "hex-iv-bridge/v1":
                raise RuntimeError(f"unexpected bridge hello: {hello}")
            self.wasm_sha256 = hello["wasmSha256"]
            if self.wasm_sha256 != tc.file_sha256(self.wasm):
                raise RuntimeError("bridge WASM hash mismatch")
        except BaseException:
            self.close()
            raise

    def _read(self, deadline):
        fd = self.proc.stdout.fileno()
        while True:
            end = self.pending.find(b"\n")
            if end >= 0:
                line = bytes(self.pending[:end])
                del self.pending[:end + 1]
                return json.loads(line)
            if len(self.pending) > 64 * 1024 * 1024:
                raise RuntimeError("bridge response exceeds size limit")
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([fd], [], [], remaining)[0]:
                raise TimeoutError("decompile bridge response deadline")
            data = os.read(fd, 65536)
            if not data:
                raise RuntimeError("decompile bridge exited")
            self.pending.extend(data)

    def decompile(self, sid: str, words: list, base: int, name: str, flags: int = 0) -> dict:
        req = {"id": sid, "words": words, "base": hex(base), "name": name, "flags": flags}
        with self.lock:
            try:
                data = memoryview((json.dumps(req) + "\n").encode())
                fd = self.proc.stdin.fileno()
                deadline = time.monotonic() + self.timeout
                while data:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or not select.select([], [fd], [], remaining)[1]:
                        raise TimeoutError("decompile bridge request deadline")
                    data = data[os.write(fd, data[:65536]):]
                result = self._read(deadline)
                if result.get("id") != sid:
                    raise RuntimeError("bridge response ID mismatch")
                return result
            except BaseException:
                self.close()
                raise

    def close(self):
        try:
            self.proc.stdin.close()
            self.proc.wait(timeout=2)
        except Exception:
            self.proc.kill()
            self.proc.wait()
        finally:
            self.proc.stdout.close()
