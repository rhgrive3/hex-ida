# ロードマップ v3 §0 の指摘は今も正しいか（2026-12-05 の確認）

- 対象: `docs/HEX_ROADMAP_V3.md` の §0.1〜§0.4 にある指摘ぜんぶ。
- 確認したコード: main @ `9714513d0e369ad7bb192add0bd77b5bbe4ff5fd`（2026-12-05）。
- やり方: 今のコードを読み、道具を実行し、数を測った。推測はしない。CI の結果は `gh run` で読んだ（run ID を書いた）。
- 状態の意味: **FIXED** = 直った。**STILL OPEN** = 今も同じ問題がある。**PARTIAL** = 一部だけ直った。**CANNOT VERIFY** = ここでは確かめられない（理由を書いた）。
- 数: FIXED 16、PARTIAL 9、STILL OPEN 6、CANNOT VERIFY 6（全部で 37）。

デコンパイラの出力（A5〜A13）は、次の方法で調べた。小さな ARM64 のコードを `llvm-mc -triple=aarch64-linux-gnu` で機械語にする。それを、コミット済みの `wasm/hex_engine.wasm`（`js/core/hex-engine-wasm.js` 経由。最後に作り直したのは #9988 `089e621`）の `hex_engine_decompile_arm64(..., emit_flags=1)` に渡す。`hex_engine_decompile_get_loss_flags()` も読んだ。注意: #9994（`5bae035`）の C++ の変更（user_context）は、この wasm にまだ入っていない。

| # | 指摘（§） | 今の証拠 | 状態 | 直した PR |
|---|---|---|---|---|
| A1 | 6a で golden 45 件が全部変わり、記録を書き換えた。「45/45 shadow parity」は自分との一致（§0.1） | 過去の PR の事実なので、今のコードでは測れない。再発を防ぐ `golden-rebaseline-gate.mjs`（G-GOLDEN）は `pr-fast-gate.yml:95` で動く。 | CANNOT VERIFY（過去の事実） | 防止: #9930 |
| A2 | 6b で型のない 250 行の「SSA → C」だけになった（§0.1） | 本番は型つきの `decompile_arm64_ir_v2` に切り替わった（`arm64_ir_pipeline.cpp:390`、485 行）。`ldr x0,[x0,#8]` → `*(uint64_t*)((uint8_t*)a1 + 8)`。 | FIXED | #9912 |
| A3 | 実バイナリで、大きい関数ほど失敗する（513〜8192 語は 0%）（§0.1） | `decompiler-quality.yml` run 47459735211（main `5bae035`、corpus-v1 の 5,000 関数。監査の 1,077 関数とは別の集合）: 成功 43.5%。1〜16 語 99.0%、17〜64 語 60.5%、65〜512 語 21.0%、513〜2048 語 7.7%、2049〜8192 語 17.3%。失敗の多くは status 4（UNSUPPORTED）2,822 件。 | STILL OPEN | — |
| A4 | `clang -fsyntax-only` が通るのは 3.5%。宣言のない名前が多い（§0.1） | 同じ run: 成功した 2,176 関数のうち 38.0%（827）が通る（全体の 16.5%）。宣言のない名前 2,198 個（成功 1 件あたり 1.01）。前（99.7%）には遠い。 | PARTIAL | #9935, #9917 |
| A5 | PHI の代入を出さない。ループが空になる（`sum_to`）（§0.1 の 1） | `sum_to` → `while ((int32_t)v1 <= (int32_t)a1) { v3 = v2 + v1; v4 = v1 + 1; v1 = v4; v2 = v3; } return v2;`。`if/else` の合流も正しい。 | FIXED | #9935（E1）, #9946 |
| A6 | `csel` / `cset` / `cneg` の引数の取り違え（§0.1 の 2） | `cmp w0,w1; csel w0,w2,w3,lt` → `(int32_t)a1 < (int32_t)a2 ? a3 : a4`。`cset eq` → `a1 != a2 ? 0 : 1`。`cneg lt` → `a1 >= 0 ? a1 : -a1`。どれも正しい。 | FIXED | #9935（E2） |
| A7 | 扱えない命令が宣言のない名前になる（§0.1 の 3） | ROR・EXTR はシフトになる。CLZ・RBIT・REV・BFM は `__hex_*` の関数になる。FP の FMADD・FSQRT・FABS は `fma`・`sqrt`・`fabs`。**新しい誤り**: アトミック（LDADDAL・SWPAL・CASAL）が `__hex_pac_op(0x0, a1, a2)` になる。原因は `ir_c_backend.cpp:1213-1224` で、`OP_ATOMIC_RMW` / `OP_ATOMIC_CAS` が PAC の case に入る（1231-1232 行の `__hex_atomic_*` には届かない）。LDXR/STXR のループと PACIA は status 4。 | PARTIAL | #9935（E3） |
| A8 | 浮動小数点が消える。`fmov d0,#1.0` が 0 になる（§0.1 の 4） | `fadd d0,d1,d2` → `return fa2 + fa3;`。`fmov d0,#1.0` → `return 1.0;`。ただし宣言が `double f(double fa2, double fa3)` になり、d0 の位置の引数が消える（引数の順番がずれる）。整数（`add x0,x1,x2`）は `a1, a2, a3` で正しい。 | PARTIAL | #9935（E4） |
| A9 | 呼び出しの引数は x0〜x2 だけ（§0.1 の 5） | x0〜x4 を設定して呼ぶと `sub_10000011C(1, 2, 3)`（3 個）。今は `loss_flags = 2`（UNKNOWN_CALL_ARGS）が立つ。 | STILL OPEN | — |
| A10 | スタックポインタが引数 `a1` / `a2` になる（§0.1 の 6） | `sub sp` / `str [sp,#12]` / `ldr` の関数と、フレームを作って呼ぶ関数は、どちらも `(void)` になる。 | FIXED | #9912, #9917 |
| A11 | 符号と幅が消える。`void` の関数が値を返す（§0.1 の 7） | `sdiv` → `uint32_t sdiv(int32_t a1, int32_t a2)`、`udiv` → `(uint32_t a1, uint32_t a2)`。値を返さない NEON の関数は `void`。 | FIXED | #9935, #9917 |
| A12 | `loss_flags` は成功時いつも 0（§0.1 の 8） | 引数が不明な呼び出しでは 2 になる。しかし A7 のアトミックの誤りと、NEON の結果を捨てる場合（`add v0.4s,...; ret` → `void f(a1){ return; }`）は 0 のまま。 | PARTIAL | #9940（E8） |
| A13 | 呼び出しの多いコードは 96〜448 語で失敗し、黙って JS に切り替わる（§0.1 の 9） | 呼び出しと分岐の合成コードは 125・365・725・1,805・3,605 語で成功。7,805 語は status 2（HEX_ERR_OOM）。切り替えの理由は今は表示される（`js/ui/limitations-panel.js:116` の `fallbackReason`）。実バイナリの 65〜512 語は A3 のとおり 21.0%。 | PARTIAL | 理由の表示: #9987 |
| A14 | ObjC メソッドが既定で JS に回る。`symbolFor` と rodata が効かない（§0.1 の 10） | 実際の Mach-O の ObjC メソッドが手元に無いので、確かめられない。`product-base.js:3507` は監査の時も今も `allowGeneralObjcWasm: true`。rodata は間接分岐があるときだけ渡す（`hex-engine-bridge.js:6467`）。 | CANNOT VERIFY（実バイナリが無い） | 関連: #9994 |
| B1 | main の CI が赤（UI regression、Invariant Gates、Cross-binary accuracy）（§0.2・§0.4 最後） | Invariant Gates: HEAD `9714513` で成功（run 47503302326）。UI regression: main の最後の run が成功（`089e621`、run 47353585005）。userscript-host: 成功（`0e8bd14`、run 47485907429）。Cross-binary accuracy: まだ失敗（`5bae035`、run 47459735483）。TsumTsum pinpoint は 1.0 で通ったが、BattleCats refs 0.99945・expr 0.778、TsumTsum refs、YWP refs が下限を下回る。 | PARTIAL | #9916, #9944, #9989 ほか |
| B2 | `golden-snapshot --verify` が main で失敗（2 関数）。CI に無い（§0.2） | `node tools/decompiler/golden-snapshot.mjs --verify` → 45 関数**すべて**不一致（失敗 111 件）。決定性は 45/45。テストは登録されたが known-failing（`tests/decompiler/ir-shadow-gate.test.mjs`、期限 2026-12-17）。 | STILL OPEN（悪化） | — |
| B3 | `tests/*.test.mjs` 718 件のうち 568 件がどこからも呼ばれない（§0.2） | `node tools/validation/test-registry-check.mjs` → discovered=4,943、registered=4,943、unregistered=0。`test-registry.yml` の main run 47503302326 は成功。ただし known-failing が 267 件ある（期限 2026-12-17 が 119 件、2026-12-31 が 148 件）。 | FIXED | #9920 |
| B4 | #9903 で general emitter のテストが 536 件から 16 件に減った。22 分でマージ（§0.2） | 過去の PR の事実。今は assert を弱める変更を `assert-strength.mjs`（G-STRENGTH、`pr-fast-gate.yml:82`）が止める。 | CANNOT VERIFY（過去の事実） | 防止: #9918 |
| B5 | 設計の順番（W0〜W7 → P6）が守られなかった（§0.2） | 過去の事実。今は `phase-order.mjs`（G-ORDER、`pr-fast-gate.yml:83`）が順番を確かめる。 | CANNOT VERIFY（過去の事実） | 防止: #9918 |
| B6 | 台帳が CI の結果と食い違う。#9905 の「exact SHA で PASS」「13 pass, 2 skipped」は根拠が無い（§0.2・§0.4） | 台帳は `docs/ledger/phases.json` に移った。`GH_TOKEN=... node tools/validation/ledger-evidence.mjs` → `PASS (online): verified 18 evidence record(s)`。G-EVIDENCE は `pr-fast-gate.yml` で動く。 | FIXED | #9918 |
| C1 | `js/decompiler/` が約 89,000 → 約 103,000 行。`ida-style.js` 7,861 → 18,089 行（§0.3） | `js/decompiler/` の .js/.mjs（99 ファイル）: 監査時 `67115b1b1` は 102,768 行。廃止直前の比較元 `ef0cf456` の基準 JSON には 103,340 行（監査時比 +572）、`ida-style.js` は 18,146 行と記録されている。これは当時の基準値であり、現在の実測値ではない。監査時の行数制限（G-JSDECOMP、#9930）は 2026-12-07 の D-5 改定で廃止し、以後は意味論・性能・保守性で評価する。 | STILL OPEN | 防止策（#9930）は廃止済み |
| C2 | `allCallersOf` / `indirectCallersOf` に推測の辺が区別なく混ざる（§0.3） | `program.js:727` の `callersOf` は、既定で確かな辺（direct・indirect-resolved・tail）だけを返す。推測の辺は `include` で頼んだときだけ。`allCallersOf` / `indirectCallersOf` は非推奨の包み（`program.js:1079-1097`）で、既定は確かな辺だけ。 | FIXED | #9933 |
| C3 | Pinpoint の `fn-callee-match` で 2 つの分岐が同じ値（`location-function.js:854`）（§0.3） | 今は `location-function.js:889`: 確かな経路だけ `fn-callee-match`、それ以外は `fn-callee-candidate`。強さも確かな辺の log-odds で上限をかける。 | FIXED | #9933, #9922 |
| C4 | 黙って捨てる `catch` が約 1,011 個。数える道具が CI に無く、main で +13（§0.3） | `node tools/validation/no-silent-catch.mjs` → 683 個（226 ファイル、基準 693 から -10、PASS）。持ち主ごとの G-SILENT（`silent-catch-owners.mjs`）が `pr-fast-gate.yml:94` で動く。数はまだ多い。 | PARTIAL | #9923, #9920 |
| C5 | 時間（`Date.now` など）で結果が変わる所が約 60 か所（§0.3） | `node tools/validation/no-clock-decisions.mjs`（G-CLOCK）→ 「結果を決める」読み取り 415 個（wo1=24、wo2=273、wo3=25、wo4=38、wo5=55。分からないものも「決める」に数える）。G-CLOCK は `npm run check` だけで、`pr-fast-gate.yml` には無い。`js/analysis/query/app-adapter.js:583` の `maxElapsedMs ?? 15000` も残る。 | STILL OPEN | — |
| C6 | 解析は同期で、止められない（§0.3） | `js/platform/work-budget.js`（WorkBudget）はあり、17 ファイルが使う。`engine-worker-abort.js` もある。しかし台帳の WO4-A は in_progress で、CI の証拠は 0 件。 | PARTIAL | WO4-A（途中） |
| C7 | 170 MB のバイナリで 36〜48 秒、メモリはファイルの約 15 倍（§0.3） | 170 MB の実バイナリが手元に無い。`docs/work-orders/state/wo5-memory-baseline.md` の 170 MiB は合成の Mach-O（最初の画面 13.1 ms）で、比べられない。同じ表で YWP（60.5 MiB）は B1（メモリ上限）が FAIL。 | CANNOT VERIFY（実バイナリが無い） | — |
| D1 | #9906 の修正 41 件の判定（本物 31・誤り 1・後退 3）。測り方（`CAST_RE` など）の変更とテストの正規表現の緩和（§0.4） | 過去の PR の読み取り結果なので、今のコードでは測り直せない。後退と誤りの個別の行は D2〜D4 を見る。 | CANNOT VERIFY（過去の事実） | — |
| D2 | `memoryssa/build.js` の `stackDerivedValueIds` が循環で指数的になる。bench が 120 秒でタイムアウト（§0.4 の 1） | `build.js:597-605` は O(V+E) の単調な不動点に変わった。`ida-supremacy-bench` run 47072014860（`3b97ecdcb`、#9910 を含む）で、codefuse の 10 シャードはすべて 2〜5 分で成功。 | FIXED | #9910 |
| D3 | Darwin ARM64 のスタック上の構造体（A03-03）が逆。ベクタも実装から作り直した（§0.4 の 2） | `node tools/abi/gen-darwin-oracle.mjs` → `PASS (clang=true): offsets=[0,8,16] === oracle=[0,8,16]`。C++（`arm64_abi_classifier.cpp`）と JS（`darwin-arm64.js`）を直し、`tests/fixtures/abi-vectors/arm64-darwin.json` を clang の結果に合わせた。 | FIXED | #9937, #9939 |
| D4 | `/api/jev/systemone` が `x-hex-ai-capability` を必須にしたが、`jev-advisory.js` は送らない（§0.4 の 3） | `jev-advisory.js:89-101` の `buildJevRequestHeaders` が、同じ origin の中継にだけヘッダを付ける（外の `api.openjev.sh` には付けない）。`createJevMemberClient` は `getAuthContext()` からも能力を取る（74-83 行）。コードを読んで確認。実行はしていない。 | FIXED | #9987 |
| D5 | `loader.js` の `isAllowedEmbedFrame()` が、親の origin が分からないと `true`（§0.4 の 4） | `js/userscript/loader.js:58-65`: 親が別 origin で確かめられないときは `false`。最後も `return false`。 | FIXED | #9916 |
| D6 | `ida-style.js` の `const sig` に代入して `userscript:build` が失敗（§0.4） | `npm run userscript:build` → PASS（36.9 秒）。`ida-style.js:4029` は `let sig`。 | FIXED | #9898 |
| D7 | ユーザースクリプトの実行部が上限 32 MiB を超えた（34,625,583 B、`chatgpt-sandbox-host.js:27`）（§0.4） | 上限を 64 MiB に上げた（`chatgpt-sandbox-host.js:28`）。今のビルド: 平文 40,492,566 B（64 MiB の 60.3%）、暗号文 12,282,412 B（32 MiB の 36.6%）。`embed-browser` の失敗は消えた。しかし中身は 34.6 MB → 40.5 MB に増えた。CI（`pr-fast-gate.yml:79`）は暗号文だけを見て、平文は `--runtime-bytes` を渡したときだけ見る。 | PARTIAL | #9913, #9916 |
| D8 | c2 / c3 / c5 / c6 を満たした証拠の run が無い。再コンパイルできない出力が 1,085 件（§0.4） | 最後の `ida-supremacy-bench` run 47072014860（`3b97ecdcb`）: c2=false、c3=true、c5=false、c6=false。`uncompilable_hex 795 > 5`、`mismatch_count 471 > 0` で GATE FAILED。2026-12-03 より後の run は無い。 | STILL OPEN | — |
| D9 | 作業用のディレクトリ `.tmp-lane1-cpp-L3Q1V4/` がコミットされたまま（§0.4） | `git ls-files` で 0 件。`.gitignore` に入った。 | FIXED | #9916 |
| D10 | `tests/audit-fix-lane02..10.test.mjs` がどこからも呼ばれない（§0.4） | 全部 `tests/registry/common.json` にある: 02〜08 は pr-full、09 は pr-fast、10 は nightly。known-failing は 0 件。`test-registry.yml` が pr-full を main の push ごとに動かす。 | FIXED | #9920 |
