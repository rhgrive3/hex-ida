"""Client for decompile-bridge.mjs (one long-lived Node process per batch)."""
from __future__ import annotations

import json
import subprocess
import threading
from pathlib import Path

from . import toolchain as tc

BRIDGE = tc.TOOL_ROOT / "decompile-bridge.mjs"
DEFAULT_WASM = tc.REPO_ROOT / "wasm" / "hex_engine.wasm"


class Decompiler:
    def __init__(self, wasm: Path | None = None):
        self.wasm = Path(wasm or DEFAULT_WASM)
        self.proc = subprocess.Popen(["node", str(BRIDGE), "--wasm", str(self.wasm)],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1)
        hello = json.loads(self.proc.stdout.readline())
        if hello.get("hello") != "hex-iv-bridge/v1":
            raise RuntimeError(f"unexpected bridge hello: {hello}")
        self.wasm_sha256 = hello["wasmSha256"]
        if self.wasm_sha256 != tc.file_sha256(self.wasm):
            self.close()
            raise RuntimeError("bridge WASM hash mismatch")
        self.lock = threading.Lock()

    def decompile(self, sid: str, words: list, base: int, name: str, flags: int = 0) -> dict:
        req = {"id": sid, "words": words, "base": hex(base), "name": name, "flags": flags}
        with self.lock:
            self.proc.stdin.write(json.dumps(req) + "\n")
            self.proc.stdin.flush()
            line = self.proc.stdout.readline()
        if not line:
            raise RuntimeError("decompile bridge exited")
        result = json.loads(line)
        if result.get("id") != sid:
            raise RuntimeError("bridge response ID mismatch")
        return result

    def close(self):
        try:
            self.proc.stdin.close()
            self.proc.wait(timeout=10)
        except Exception:  # noqa: BLE001
            self.proc.kill()
