// Beginner-facing ABI role hints. This is presentation metadata, not the ABI
// semantic call-classification implementation.

/** 汎用レジスタ番号 → 役割。ARM64 の呼び出し規約 (AAPCS64) より。 */
export function registerRole(num, isSp = false, isZr = false) {
  if (isSp === true) return { id: "sp", ja: "スタックポインタです。現在のスタック使用位置を指します。", en: "stack pointer" };
  if (isZr === true) return { id: "zr", ja: "常に 0 を保持するレジスタです。書き込んだ値は破棄されます。", en: "always zero" };
  if (!Number.isInteger(num) || num < 0 || num > 31) return { id: "gp", ja: "汎用レジスタ", en: "general-purpose register" };
  if (num <= 7) return { id: "arg", ja: "関数の引数と戻り値に使用するレジスタです（" + (num + 1) + " 番目の引数）。", en: "argument / return value register" };
  if (num === 8) return { id: "x8", ja: "大きな戻り値の格納先アドレスを渡すレジスタです。", en: "indirect result register" };
  if (num <= 15) return { id: "temp", ja: "自由に使える一時レジスタです。関数呼び出しをまたぐと値が失われます。", en: "caller-saved scratch register" };
  if (num <= 17) return { id: "ip", ja: "リンカや OS のベニア／スタブ等で使用される一時レジスタです。", en: "linker scratch register (IP0/IP1)" };
  if (num === 18) return { id: "x18", ja: "プラットフォーム依存のレジスタです。予約する ABI では専用用途、それ以外では呼び出し元で退避する一時レジスタとして使われます。", en: "platform-specific register; reserved by some platform ABIs (e.g. iOS), otherwise an additional caller-saved register" };
  if (num <= 28) return { id: "saved", ja: "関数呼び出しをまたいで値が保持されるレジスタです（使用前に退避・復元する規約）。", en: "callee-saved register" };
  if (num === 29) return { id: "fp", ja: "フレームポインタです。現在の関数のスタックフレームの基準位置を指します。", en: "frame pointer" };
  if (num === 30) return { id: "lr", ja: "戻り先アドレス（リンクレジスタ）です。関数の終了後にこのアドレスへ戻ります。", en: "link register — the return address" };
  if (num === 31) return { id: "sp_or_zr", ja: "スタックポインタまたはゼロレジスタです（命令の文脈に応じて SP / XZR / WZR）。", en: "stack pointer or zero register (SP / XZR / WZR depending on instruction)" };
  return { id: "gp", ja: "汎用レジスタ", en: "general-purpose register" };
}
