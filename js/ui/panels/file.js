import { Sheet, el, list, groupRow, kvRow, tapRow, noteBox, para, toast } from "../../ui.js";
import { addrHex, sizeText } from "../../format.js";
import { t, isJa, pick, plainWarningText } from "../../i18n.js";
import { productDescriptor } from "../../platform/product-descriptor.js";
import { isUnmappedFileRegion } from "../../binary/region-lookup.js";
import { functionCountLabel, functionScopeText, getCanonicalCounts } from "../canonical-counts.js";
import { unknownResult } from "../unknown-result-display.js";
import { metadataRow } from "./file-metadata.js";
import { cocosEntry, cocosRow } from "./cocos2d.js";

export function showFileInfo(app) {
  const info = app.store.get("fileInfo");
  if (!info) return;
  const counts = getCanonicalCounts(app);
  const sheet = new Sheet(t("file.title"));
  const ul = list();

  ul.append(groupRow(t("file.group.file")));
  ul.append(kvRow(t("file.name"), info.name));
  if (counts.bytes.file != null) {
    ul.append(kvRow(t("l5.counts.fileSize"), sizeText(counts.bytes.file) + " (" + counts.bytes.file.toString() + " bytes)"));
  }
  if (counts.bytes.slice != null) {
    ul.append(kvRow(t("l5.counts.sliceSize"), sizeText(counts.bytes.slice) + " (" + counts.bytes.slice.toString() + " bytes)"));
  }
  if (counts.bytes.executable != null) {
    ul.append(kvRow(t("l5.counts.executableSize"), sizeText(counts.bytes.executable) + " (" + counts.bytes.executable.toString() + " bytes)"));
  }
  ul.append(kvRow(t("file.format"), info.format));
  // REG-COCOS-ENTRY: the engine belongs to what the file is, not after its symbols.
  const engine = cocosEntry(app);
  if (engine) ul.append(tapRow(engine.title, { sub: engine.subtitle, onTap: engine.open }));

  const slice = app.currentSlice();
  if (slice && slice.info) {
    const m = slice.info;
    const descriptor = productDescriptor(info, slice);
    if (descriptor.formatId === "macho") {
      ul.append(groupRow(t("file.group.macho")));
      ul.append(kvRow(t("file.type"), m.filetypeName + (m.filetypeName === "MH_EXECUTE"
      ? pick("（アプリ本体）", " (an application)")
      : m.filetypeName === "MH_DYLIB" ? pick("（ライブラリ）", " (a library)") : "")));
    ul.append(kvRow(t("file.cpu"), m.cpu));
    ul.append(kvRow(t("file.cpuSub"), m.cpuSub));
    ul.append(kvRow(t("file.magic"), m.magic));
    ul.append(kvRow(t("file.flags"), "0x" + (typeof m.flags === "bigint" ? (m.flags & 0xffffffffn) : ((Number(m.flags) || 0) >>> 0)).toString(16).toUpperCase()));
    if (m.platform) ul.append(kvRow(t("file.platform"), m.platform + (m.minos ? " " + m.minos : ""), m.sdk ? "SDK " + m.sdk : null));
    if (m.uuid) ul.append(kvRow(t("file.uuid"), m.uuid));
    ul.append(kvRow(t("file.loadCommands"), String(m.ncmds) + " (" + sizeText(m.sizeofcmds) + ")"));
      ul.append(kvRow(t("file.codeSignature"), m.hasCodeSignature ? t("file.present") : t("file.none")));
      if (m.hasCodeSignature) ul.append(metadataRow(app, slice, "entitlements"));
      if (slice.offset > 0n) ul.append(kvRow(t("file.sliceOffset"), addrHex(slice.offset)));
    } else {
      const fm = descriptor.formatMetadata || {};
      ul.append(groupRow(pick("バイナリ形式", "Binary format")));
      if (fm.arch || m.cpu) ul.append(kvRow(t("file.cpu"), String(fm.arch || m.cpu)));
      if (fm.bits != null) ul.append(kvRow(pick("ビット幅", "Bits"), String(fm.bits)));
      if (fm.endian) ul.append(kvRow(pick("エンディアン", "Endianness"), String(fm.endian)));
      if (fm.platform) ul.append(kvRow(t("file.platform"), String(fm.platform)));
    }

    const entry = descriptor.formatMetadata?.entrypoint ?? m.entry;
    if (entry != null) {
      ul.append(tapRow(t("file.entry"), {
        sub: pick("プログラムの実行開始位置（エントリポイント）です。", "where execution begins"),
        right: addrHex(entry),
        onTap: () => { sheet.close(); app.goToAddress(entry, { announce: true }); },
      }));
    }
    if (descriptor.formatId === "macho" && m.encryption) {
      ul.append(kvRow(t("file.encryption"),
        m.encrypted ? "cryptid " + m.encryption.cryptid + pick("（暗号化されている）", " (encrypted)") : "cryptid 0"));
      if (m.encrypted) {
        const li = el("li");
        li.append(el("span", "sub warn", pick(
          "この範囲（ファイル内 " + addrHex(m.encryption.cryptoff) + " 〜 " +
            addrHex(m.encryption.cryptoff + m.encryption.cryptsize) + "）は暗号化されています。復号されたバイナリを開くまで、正しい命令として逆アセンブルできません。",
          "This range is still encrypted and will not disassemble into meaningful code.")));
        ul.append(li);
      }
    }

    /* 名前の情報 */
    const sym = app.symbols;
    // PR #10239 (issue-bainary-L5-evidence-tab.test.mjs): a truncated
    // table can yield usable names but no total, even after indexing ends.
    const symCount = sym?.symbolTruth?.complete === false ? null : counts.functions.symbolTable;
    ul.append(groupRow(t("file.group.symbols")));
    // REG-RESULT-HARDENED: the compatibility counters default to zero.
    // Positive counts during indexing represent progress, not final totals.
    const countRow = (label, count, certainty, suffix = "") => {
      const value = certainty === "confirmed" ? count.toLocaleString() + suffix
        : count > 0 ? count.toLocaleString() + suffix + pick("（総件数は不明）", " (Total: Unknown)")
        : unknownResult();
      const row = kvRow(t(label), value);
      row.dataset.certainty = certainty;
      ul.append(row);
    };
    countRow("l5.counts.symbolTableFunctions", symCount, counts.functions.symbolTableCertainty);
    const stateLabel = functionCountLabel(counts.functions.countState, pick);
    const fnSuffix = (sym?.guessed ? pick("（推定）", " (inferred)") : "")
      + (counts.functions.inProgress ? t("l5.counts.inProgressSuffix") : stateLabel && counts.functions.countState !== "partial" ? ` · ${stateLabel}` : "");
    countRow("l5.counts.discoveredFunctions", counts.functions.discovered, counts.functions.certainty, fnSuffix);
    const scope = functionScopeText(counts.functions, pick);
    if (scope) {
      const li = el("li");
      li.append(el("span", "sub", scope));
      ul.append(li);
    }
    if (counts.functions.callGraph != null) {
      countRow("l5.counts.callGraphFunctions", counts.functions.callGraph, counts.functions.callGraphCertainty,
        counts.functions.callGraphInProgress ? t("l5.counts.inProgressSuffix") : "");
    }
    if (counts.functions.symbolTableCertainty === "confirmed" && symCount === 0) {
      const li = el("li");
      li.append(el("span", "sub", t("functions.hintNoSymbols")));
      ul.append(li);
    }

    if (["macho", "elf", "pe"].includes(descriptor.formatId)) ul.append(metadataRow(app, slice, "unreal"), ...(engine ? [] : [cocosRow(app, slice)]));

    /* リンクしているライブラリ */
    if (descriptor.dependencies.length) {
      ul.append(groupRow(t("file.dylibs") + "  (" + descriptor.dependencies.length + ")"));
      const li0 = el("li");
      li0.append(el("span", "sub", pick(
        "このバイナリが依存する外部ライブラリです。通信・暗号・位置情報などの機能を探る手がかりになります。",
        "The external components this binary borrows.")));
      ul.append(li0);
      for (const d of descriptor.dependencies) {
        const short = d.split("/").pop();
        ul.append(kvRow(short, "", d));
      }
    }

    const codeRegions = (app.store.get("regions") || []).filter((r) => r.exec && r.size > 0n);
    if (codeRegions.length) {
      ul.append(groupRow(t("file.group.code")));
      for (const r of codeRegions) {
        ul.append(tapRow(r.name, {
          sub: addrHex(r.vmAddr) + " – " + addrHex(r.vmAddr + r.size) + "  ·  " + sizeText(r.size),
          onTap: () => { sheet.close(); app.selectRegion(r); },
        }));
      }
    }
  } else {
    const li = el("li");
    li.append(el("span", "sub", t("file.rawOnly")));
    ul.append(li);
  }

  if (info.warnings && info.warnings.length) {
    ul.append(groupRow(t("file.group.notes")));
    for (const w of info.warnings) {
      const li = el("li");
      const message = plainWarningText(w);
      li.append(el("span", "sub warn", message));
      // #10247: segment 4 coverage and pointer-chain decoding can produce
      // the same budget summary. Keep each original diagnostic accessible
      // in File Info (tests/issue-bainary-L5-canonical-counts.test.mjs).
      const original = String(w ?? "");
      if (original && message !== original) {
        const details = el("details", "sub");
        details.append(el("summary", "", pick("警告の原文", "Original warning")), el("code", "", original));
        li.append(details);
      }
      ul.append(li);
    }
  }

  sheet.body.append(ul);
}

export const SECTION_HINTS = {
  __text: ["機械語のコード領域です。", "the machine code itself"],
  __stubs: ["外部ライブラリ関数へのスタブ（中継コード）です。", "jump pads into external libraries"],
  __auth_stubs: ["外部ライブラリ関数へのスタブ（認証コード署名付き）です。", "authenticated jump pads"],
  __cstring: ["文字列（\"Hello\" など）", "string literals"],
  __const: ["書き換わらない定数", "read-only constants"],
  __data: ["書き換わる変数", "writable variables"],
  __bss: ["ゼロ初期化される未初期化データ領域（BSS）です。ファイル上の実体はありません。", "zero-initialised variables"],
  __common: ["0 で始まる共有変数", "zero-initialised common variables"],
  __got: ["外部関数のアドレステーブル（GOT 等）", "addresses of external functions"],
  __la_symbol_ptr: ["外部関数のアドレス（遅延解決）", "lazily bound external addresses"],
  __nl_symbol_ptr: ["外部関数のアドレス（起動時に解決）", "eagerly bound external addresses"],
  __objc_methname: ["Objective-C のメソッド名", "Objective-C method names"],
  __objc_classname: ["Objective-C のクラス名", "Objective-C class names"],
  __objc_selrefs: ["呼ばれるメソッド名への参照", "references to selectors"],
  __objc_classlist: ["クラスの一覧", "the list of classes"],
  __objc_const: ["Objective-C のクラス定義", "Objective-C class definitions"],
  __swift5_types: ["Swift の型情報", "Swift type metadata"],
  __cfstring: ["NSString / CFString の文字列", "Foundation string objects"],
  __unwind_info: ["例外処理のための表", "exception unwinding tables"],
  __eh_frame: ["例外処理のための表", "exception handling frames"],
};

export function sectionHint(name) {
  const h = Object.hasOwn(SECTION_HINTS, name) ? SECTION_HINTS[name] : null;
  return h ? pick(h[0], h[1]) : "";
}

export function showSections(app, { openRegion = (region) => app.selectRegion(region) } = {}) {
  const info = app.store.get("fileInfo");
  if (!info) return;
  const sheet = new Sheet(t("sections.title"));
  const ul = list();
  const current = app.store.get("currentRegion");

  const hint = el("li");
  hint.append(el("span", "sub", t("sections.hint")));
  ul.append(hint);

  if (Array.isArray(info.slices) && info.slices.length > 1) {
    ul.append(groupRow(t("sections.arch")));
    info.slices.forEach((s, i) => {
      ul.append(tapRow(s.name, {
        sub: s.error ? s.error : sizeText(s.size) + " at " + addrHex(s.offset),
        right: i === app.store.get("sliceIndex") ? "✓" : "",
        disabled: !!s.error,
        // REG-SLICE-PICKER (tests/fe-sweep-r4-track-04.test.mjs): tapping
        // checked arm64 must not ask selectSlice to reset notes and indexes.
        onTap: () => { sheet.close(); if (i !== app.store.get("sliceIndex")) app.selectSlice(i); },
      }));
    });
  }

  const slice = app.currentSlice();
  if (slice) {
    const descriptor = productDescriptor(info, slice);
    const grouped = new Map();
    for (const region of descriptor.regions || []) {
      const key = region.segment || pick("セクション", "Sections");
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(region);
    }
    for (const [group, rows] of grouped) {
      ul.append(groupRow(group));
      for (const region of rows) {
        // REG-SECTION-DETAIL: the file length is zero for a real mapped
        // BSS range. Display its declared VM length, but do not open fake bytes.
        const disabled = region.zerofill === true || !(region.size > 0n);
        const extra = [];
        if (isUnmappedFileRegion(region)) {
          extra.push(pick("ファイル位置", "File offset") + ": " + addrHex(region.fileOffset));
        } else {
          const span = region.zerofill && region.declaredSize > 0n ? region.declaredSize : region.size;
          extra.push(addrHex(region.vmAddr) + " – " + addrHex(region.vmAddr + span));
        }
        extra.push(pick("ファイル", "File") + ": " + sizeText(region.size));
        if (!isUnmappedFileRegion(region) && region.declaredSize != null && region.declaredSize !== region.size) {
          extra.push(pick("メモリ", "VM") + ": " + sizeText(region.declaredSize));
        }
        if (region.zerofill) extra.push(t("sections.zerofill"));
        if (region.truncated) extra.push(t("sections.truncated"));
        const hintText = sectionHint(region.section || region.name);
        ul.append(tapRow(region.section || region.name, {
          indent: true,
          sub: (hintText ? hintText + "\n" : "") + extra.join("  ·  "),
          tag: region.exec ? t("sections.tagCode") : (region.zerofill ? "bss" : ""),
          tagClass: region.exec ? "exec" : "",
          right: current && current.id === region.id ? "✓" : "",
          disabled,
          onTap: () => { sheet.close(); openRegion(region); },
        }));
      }
    }
  }

  ul.append(groupRow(t("sections.raw")));
  ul.append(tapRow(t("sections.wholeFile"), {
    sub: pick("ファイルの先頭から末尾まで、そのままのバイト列", "every byte of the file, unstructured") +
      "\n0 – " + addrHex(info.size) + "  ·  " + sizeText(info.size),
    right: current && current.id === "raw" ? "✓" : "",
    onTap: () => { sheet.close(); openRegion(info.raw); },
  }));

  sheet.body.append(ul);
}

export function showStructure(app) {
  const info = app.store.get("fileInfo");
  if (!info) { toast(t("err.openFirst")); return; }
  const slice = app.currentSlice();
  const sheet = new Sheet(t("struct.title"));
  const body = sheet.body;

  body.append(para(t("struct.hint")));

  const desc = productDescriptor(info, slice);
  if (!slice || !slice.info || (desc && desc.formatId && desc.formatId !== 'macho') || !slice.info.ncmds) {
    const isUnsupported = desc && desc.formatId && desc.formatId !== 'macho';
    body.append(noteBox(isUnsupported
      ? pick('ファイル構造は Mach-O 形式のロードコマンドを表示します。ELF / PE 形式のヘッダ・セクション構造は「ファイル情報」および「セクション」画面で確認できます。',
             'File Structure displays Mach-O load command layout. ELF and PE headers and sections can be inspected via File Info and Sections.')
      : t("file.rawOnly")));
    return;
  }
  const m = slice.info;
  const base = typeof slice.offset === 'bigint' ? slice.offset : BigInt(slice.offset ?? 0);
  const ul = list();

  /* ヘッダ */
  ul.append(groupRow("1. " + t("struct.header")));
  const headLi = el("li");
  headLi.append(el("span", "sub", t("struct.headerSub")));
  ul.append(headLi);
  const fields = [
    ["magic", 0, 4, m.magic, t("struct.field.magic")],
    ["cputype", 4, 4, m.cpu, t("struct.field.cputype")],
    ["filetype", 12, 4, m.filetypeName, t("struct.field.filetype")],
    ["ncmds", 16, 4, String(m.ncmds), t("struct.field.ncmds")],
    ["sizeofcmds", 20, 4, sizeText(m.sizeofcmds), t("struct.field.sizeofcmds")],
    ["flags", 24, 4, "0x" + (typeof m.flags === "bigint" ? (m.flags & 0xffffffffn) : ((Number(m.flags) || 0) >>> 0)).toString(16).toUpperCase(), t("struct.field.flags")],
  ];
  for (const [name, off, len, value, note] of fields) {
    ul.append(tapRow(name, {
      indent: true,
      sub: note + "\n" + t("struct.at", { offset: addrHex(base + BigInt(off)) }) +
           "  ·  " + t("struct.bytes", { n: len }),
      right: value,
      onTap: () => { sheet.close(); app.goToFileOffset(base + BigInt(off)); },
    }));
  }

  /* ロードコマンド */
  ul.append(groupRow("2. " + t("struct.commands")));
  const cmdLi = el("li");
  cmdLi.append(el("span", "sub", t("struct.commandsSub", { n: m.ncmds })));
  ul.append(cmdLi);
  const counts = new Map();
  for (const c of m.commands || []) counts.set(c.name, (counts.get(c.name) || 0) + 1);
  for (const [name, n] of counts) {
    ul.append(kvRow(name, n > 1 ? "× " + n : "1", commandHint(name)));
  }

  /* セグメント */
  ul.append(groupRow("3. " + t("struct.segments")));
  for (const seg of m.segments || []) {
    const prot = protText(seg.initprot);
    const vmaddr = typeof seg.vmaddr === 'bigint' ? seg.vmaddr : BigInt(seg.vmaddr ?? 0);
    const vmsize = typeof seg.vmsize === 'bigint' ? seg.vmsize : BigInt(seg.vmsize ?? 0);
    const fileoff = typeof seg.fileoff === 'bigint' ? seg.fileoff : BigInt(seg.fileoff ?? 0);
    const sections = Array.isArray(seg.sections) ? seg.sections : [];
    ul.append(tapRow(seg.name, {
      sub: prot + "\n" + addrHex(vmaddr) + " – " + addrHex(vmaddr + vmsize) +
        "  ·  " + sizeText(vmsize) +
        pick("  ·  ファイル内 ", "  ·  file ") + addrHex(base + fileoff),
      right: sections.length ? sections.length + (isJa() ? " 区画" : " sections") : "",
      onTap: () => { sheet.close(); app.goToAddress(vmaddr, { announce: true }); },
    }));
  }

  sheet.body.append(ul);
}

function protText(p) {
  const parts = [];
  if (p & 1) parts.push(pick("読める", "read"));
  if (p & 2) parts.push(pick("書ける", "write"));
  if (p & 4) parts.push(pick("実行できる", "execute"));
  if (!parts.length) return pick("権限なし（保護用ガードページなど）", "no access (deliberately empty)");
  return parts.join(pick("・", " / "));
}

const CMD_HINTS = {
  LC_SEGMENT_64: ["セグメントをメモリに配置", "map this block into memory"],
  LC_SYMTAB: ["シンボル表の位置", "where the symbol table lives"],
  LC_DYSYMTAB: ["動的シンボル情報", "dynamic symbol bookkeeping"],
  LC_LOAD_DYLIB: ["動的ライブラリを読み込む", "link against this library"],
  LC_LOAD_DYLINKER: ["動的リンカ（インタプリタ）", "which program sets everything up"],
  LC_MAIN: ["エントリポイント", "start executing here"],
  LC_UUID: ["ビルド識別子（UUID）", "a unique id for this build"],
  LC_CODE_SIGNATURE: ["コード署名データの位置（署名はここでは検証しません）", "location of code-signature data; this view does not verify the signature"],
  LC_FUNCTION_STARTS: ["関数境界テーブル", "where each function begins"],
  LC_BUILD_VERSION: ["対象 OS・最小バージョン", "which OS this was built for"],
  LC_ENCRYPTION_INFO_64: ["暗号化されている範囲", "which part is encrypted"],
  LC_DYLD_CHAINED_FIXUPS: ["起動時に適用するアドレス修正情報", "addresses dyld fills in at launch"],
  LC_DYLD_EXPORTS_TRIE: ["エクスポートシンボル表", "names this image exports"],
  LC_RPATH: ["ライブラリ検索パス（RPATH）", "where to look for libraries"],
};
function commandHint(name) {
  const h = Object.hasOwn(CMD_HINTS, name) ? CMD_HINTS[name] : null;
  return h ? pick(h[0], h[1]) : null;
}
