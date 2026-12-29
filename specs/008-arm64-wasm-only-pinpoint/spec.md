# Specification: ARM64 automatic analysis and Pinpoint without a JavaScript fallback

**Feature**: `008-arm64-wasm-only-pinpoint` · **Base**: #10227 (`1874caef6`) merged with `main` (#10228)

## User-visible outcomes

| # | Outcome | Acceptance |
|---|---|---|
| R1 | A large app analyses inside one memory limit | Every module declares 80 MiB (1,280 pages), and the constants, loader and documents agree |
| R2 | A crash inside the engine does not spoil later results | After any trap, stack exhaustion included, the instance is retired and the next call gets a fresh one |
| R3 | Opening a 44 MB app stays responsive | Pointer resolution crosses the worker boundary per block, not per word. One abort listener per signal |
| R4 | A typed or preset question on ARM64 is answered by the engine | With each engine export broken in turn, the question ends in `AUTO_WASM_REQUIRED`. With a healthy engine no fallback is counted |
| R5 | Strings, functions, references and the program index of an ARM64 file come from the engine | `AUTO_WASM_REQUIRED`, or an incomplete answer with a named reason; never a JavaScript producer |
| R6 | An answer names the value and the instruction that writes it | `answer.offset` together with a write site wherever the analysis proves one. A value that the program saves under a matching name gives the place, the exact bytes and the instruction. It is never called confirmed, and only a candidate when the question names somebody else's value, a bound, or a second place fits as well |
| R7 | References find the users of a text that is only reached through data | Class names, selectors, `@"text"`, type strings and Swift names lead to their slots, and to the code where one proven pointer is enough |
| R8 | Pseudo-C of an ARM64 function comes from the engine | A function that it rejects shows `arm64-display-rejected` and Assembly. The JavaScript renderer needs a press of its own button |

## Edge cases that must hold

- A query against an address that is not word aligned (every text) is a real search, not an empty complete answer.
- A stack slot created below the entry SP cannot alias an argument. One above it can.
- An abort of one waiter never cancels a producer that another waiter still uses.
- `autoWasm:false` from a caller cannot opt an ARM64 request of the product app out of the engine.

## What JavaScript still computes for an ARM64 file

These are display steps. None of them decides an answer, and each is listed so that nobody takes it for part of the engine.

- `classifyFunction` / `discoverSubsystems`: the kind and area labels of the function screen.
- The last touches of a pseudo-C line on the screen: names the user gave, strings and data symbols in place of addresses, folding of the compile prelude. The statements and their layout come from the engine. A body that the engine leaves unstyled is shown as it is, with the reason.
- The optional re-ranking with an outside model, which needs a press.
