import { objcIvarRangeWithinInstance } from './objc-ivar-layout.js';

/*
 * 検索件数の上限。件数は primitive な正の safe integer だけが authority。
 * 文字列・配列・boolean を Number() で昇格させたり、0.5件のような
 * fractional 上限を採用したりしない (#5260)。省略時は既定値。
 */
function resultLimit(limit, fallback) {
  if (limit == null) return fallback;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1) {
    throw new TypeError('result limit must be a positive safe integer');
  }
  return limit;
}

/*
 * フィールド（ivar）の索引 — 「x0 + 0x20」を「self の hp」に変える層。
 *
 * このツールでいちばん効く一手。逆アセンブルの中でいちばん多いのは
 *
 *     ldr w8, [x0, #0x20]
 *
 * の形だが、これを「x0 が指す場所の 0x20 バイト目を読む」と説明しても、
 * 初心者には何のことか分からない。ところが Objective-C のクラス表には
 * メンバ変数の**名前と位置**が残っているので、
 *
 *     -[BattleManager applyDamage:] の中の [x0, #0x20]  →  self._hp（4 バイトの整数）
 *
 * まで戻せる。こうなると「HP を読んでいる」と言える。
 *
 * ここは索引と照合だけを担当する。日本語は作らない（narrate.js の仕事）。
 * 分からないものは null を返す。名前をでっち上げない。
 */

/** 名前の頭の下線とアンダースコアを落として、人が読む形にする。 */
export function plainFieldName(name) {
  return String(name || '').replace(/^_+/, '');
}

/** 同一クラス内で plainFieldName が衝突する ivar を判別し、衝突時は元の名前を保持する。 */
export function ivarDisplayName(ivars, iv) {
  const raw = String(iv?.name || '');
  const plain = plainFieldName(raw);
  if (!plain) return raw;
  if (!Array.isArray(ivars) || ivars.length < 2) return plain;
  let count = 0;
  for (const item of ivars) {
    if (plainFieldName(item?.name) === plain) {
      count++;
      if (count > 1) return raw || plain;
    }
  }
  return plain;
}

function normalizeAddressKey(value) {
  if (value == null) return null;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value).toString() : null;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    const m = /^([+-]?)(0[xX][0-9a-fA-F]+|\d+)$/.exec(text);
    if (!m) return null;
    try {
      const mag = BigInt(m[2]);
      return (m[1] === '-' ? -mag : mag).toString();
    } catch {
      return null;
    }
  }
  return null;
}

function isValidNumericKey(value) {
  if (value == null) return false;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'bigint') return true;
  if (typeof value === 'string') {
    const text = value.trim();
    return text.length > 0 && /^[+-]?(?:0[xX][0-9a-fA-F]+|\d+)$/.test(text);
  }
  return false;
}

function effectiveFieldType(field) {
  if (!field) return null;
  if (field.type && field.type.kind !== 'unknown') return field.type;
  return field.declaredType || field.type || null;
}

export class FieldIndex {
  /**
   * @param {object} model buildObjcModel の返り値
   */
  constructor(model) {
    this.classes = new Map();      // クラス名 -> {name, instanceSize, ivars, byOffset}
    this.methodOwner = new Map();  // 実装アドレス(string) -> owner[]（同一IMP共有を保持）
    // #8855: per-insert (address, class, selector, kind) identity index. The
    // shared-IMP list may hold thousands of owners; scanning the growing array
    // for every insertion is Θ(M²) and a valid 60 000-method Objective-C image
    // blocks the analysis loop for seconds. Insertion order and the exact
    // duplicate identity (className, sel, kind) stay unchanged.
    const ownerIdentities = new Set();
    const AMBIGUOUS = Symbol('ambiguous');
    const addUnique = (map, key, iv) => {
      const existing = map.get(key);
      if (existing === undefined) map.set(key, iv);
      else if (existing !== iv) map.set(key, AMBIGUOUS);
    };
    this.classOfName = new Map();  // クラス名 -> クラス情報（別名）
    /*
     * 「位置が書いてある場所」→ フィールド。
     * いまのコンパイラは `ldr x0, [x0, x8]` と書き、+0x20 は x8 に読み込む。
     * その x8 の出どころ（_OBJC_IVAR_$_Class._field）が分かれば、
     * ずらし幅が命令に出ていなくてもフィールドを名指しできる。
     */
    this.byOffsetVar = new Map();  // アドレス(string) -> {className, field}
    this.fieldCount = 0;

    const list = (model && model.classes) || [];
    for (const c of list) {
      if (!c || !c.name) continue;
      const byOffset = new Map();
      const sizedIvars = [];
      let minOwnOffset = Infinity;
      const ivars = (c.ivars || []).filter((iv) =>
        objcIvarRangeWithinInstance(iv?.offset, iv?.size ?? null, c.instanceSize));
      for (const iv of ivars) {
        if (iv.offset != null) {
          const ivOff = Number(iv.offset);
          if (Number.isFinite(ivOff)) {
            byOffset.set(ivOff, iv);
            if (ivOff < minOwnOffset) minOwnOffset = ivOff;
          }
        }
        if (iv.offsetVar != null) {
          const offsetKey = normalizeAddressKey(iv.offsetVar);
          if (offsetKey != null) this.byOffsetVar.set(offsetKey, { className: c.name, field: iv });
        }
        this.fieldCount++;
      }
      /*
       * 宣言されたプロパティを ivar に結びつける。
       * 属性の V に裏の ivar 名が入っているので、`hp` ⇄ `_hp` の対応がそのまま取れる。
       * これで「表に書いてある名前」が 2 通りになり、片方が潰されていても拾える。
       */
      const propByIvar = new Map();
      for (const p of c.properties || []) {
        if (!p) continue;
        const key = (typeof p.ivar === 'string' && p.ivar)
          ? p.ivar
          : (typeof p.name === 'string' && p.name ? '_' + p.name : null);
        if (key && !propByIvar.has(key)) propByIvar.set(key, p);
      }
      const customBySel = new Map();
      const defaultGetterByPlain = new Map();
      const defaultSetterBySel = new Map();
      for (const iv of ivars) {
        const p = propByIvar.get(iv.name);
        if (p) {
          iv.property = p;
          // 宣言された型の方が具体的なら、そちらも持っておく（上書きはしない）
          if (p.type && (!iv.type || iv.type.kind === 'unknown')) iv.declaredType = p.type;
        }
        if (iv.offset != null && Number.isFinite(Number(iv.offset))) {
          const size = iv.size || (iv.type && iv.type.bytes) || 0;
          if (size > 0) sizedIvars.push(iv);
        }
        if (typeof iv.property?.getter === 'string' && iv.property.getter.length > 0) {
          addUnique(customBySel, iv.property.getter, iv);
        }
        if (typeof iv.property?.setter === 'string' && iv.property.setter.length > 0) {
          addUnique(customBySel, iv.property.setter, iv);
        }
        if (typeof iv.name === 'string' && iv.name.length > 0) {
          const plain = plainFieldName(iv.name);
          if (plain) {
            addUnique(defaultGetterByPlain, plain, iv);
            addUnique(defaultSetterBySel, `set${plain[0].toUpperCase()}${plain.slice(1)}:`, iv);
          }
        }
        if (typeof iv.property?.name === 'string' && iv.property.name.length > 0) {
          const plain = plainFieldName(iv.property.name);
          if (plain) {
            addUnique(defaultGetterByPlain, plain, iv);
            addUnique(defaultSetterBySel, `set${plain[0].toUpperCase()}${plain.slice(1)}:`, iv);
          }
        }
      }

      const instanceSize = c.instanceSize || 0;
      const entry = {
        name: c.name,
        superName: c.superName || null,
        instanceSize,
        firstOwnOffset: Number.isFinite(minOwnOffset) ? minOwnOffset : instanceSize,
        ivars,
        sizedIvars,
        properties: c.properties || [],
        propertyByIvar: propByIvar,
        byOffset,
        methods: c.methods || [],
        classMethods: c.classMethods || [],
        protocols: Array.isArray(c.protocols) ? c.protocols : [],
        addr: c.addr,
      };
      this.classes.set(c.name, entry);
      this.classOfName.set(c.name, entry);
      /* If an Objective-C selector is exactly a declared ivar/property accessor,
         retain that relationship on the method owner. The implementation may
         delegate through KVO/lazy-init helpers and never directly touch the ivar,
         but the runtime metadata still states what `foo` / `setFoo:` means. */
      const accessorField = (sel) => {
        const text = String(sel || '');
        if (!text) return null;
        const customHit = customBySel.get(text);
        if (customHit === AMBIGUOUS) return null;
        const setter = /^set([^:]+):$/.test(text);
        const hasColon = text.includes(':');
        let defaultHit;
        if (setter || !hasColon) {
          defaultHit = setter
            ? defaultSetterBySel.get(text)
            : defaultGetterByPlain.get(text);
        }
        if (defaultHit === AMBIGUOUS) return null;
        if (customHit && defaultHit && customHit !== defaultHit) return null;
        return customHit || defaultHit || null;
      };
      const addMethodOwner = (m, defaultKind, allowInstanceAccessor) => {
        if (m.addr == null) return;
        const key = normalizeAddressKey(m.addr);
        if (key == null) return;
        const owner = {
          className: c.name, sel: m.sel || null, kind: m.kind || defaultKind,
          accessorField: allowInstanceAccessor ? accessorField(m.sel) : null,
        };
        const identity = `${key}\u0000${owner.className}\u0000${owner.sel ?? ''}\u0000${owner.kind ?? ''}`;
        if (ownerIdentities.has(identity)) return;
        ownerIdentities.add(identity);
        const owners = this.methodOwner.get(key) || [];
        owners.push(owner);
        this.methodOwner.set(key, owners);
      };
      for (const m of c.methods || []) addMethodOwner(m, '-', true);
      for (const m of c.classMethods || []) addMethodOwner(m, '+', false);
    }
  }

  get classCount() { return this.classes.size; }

  /** この関数はどのクラスのメソッドか。共有IMPなら曖昧さを明示する。 */
  ownerOf(funcAddr) {
    const owners = this.ownersOf(funcAddr);
    if (!owners.length) return null;
    if (owners.length === 1) return owners[0];
    return { className: null, sel: null, kind: null, accessorField: null, ambiguous: true, owners };
  }

  /** 同じIMPを共有する全owner。呼び出し側が文脈で絞り込めるよう保持する。 */
  ownersOf(funcAddr) {
    const key = normalizeAddressKey(funcAddr);
    if (key == null) return [];
    return (this.methodOwner.get(key) || []).slice();
  }

  /** クラスの情報。 */
  classInfo(name) { return this.classes.get(name) || null; }

  /**
   * そのクラスの、その位置にあるフィールド。
   * ちょうど一致しなければ、その位置を含むフィールドを探す（構造体の途中を触る形）。
   */
  fieldAt(className, offset) {
    if (!isValidNumericKey(offset)) return null;
    const normalizedKey = typeof offset === 'string' ? normalizeAddressKey(offset) : null;
    const offBig = normalizedKey != null ? BigInt(normalizedKey) : (typeof offset === 'bigint' ? offset : null);
    if (offBig != null && (offBig < BigInt(Number.MIN_SAFE_INTEGER) || offBig > BigInt(Number.MAX_SAFE_INTEGER))) return null;
    const off = offBig != null ? Number(offBig) : Number(offset);
    if (!Number.isSafeInteger(off)) return null;
    const visited = new Set();
    let currentName = className;
    let depth = 0;
    while (currentName && depth++ < 256) {
      if (visited.has(currentName)) return null;
      visited.add(currentName);
      const c = this.classes.get(currentName);
      if (!c) return null;
      const exact = c.byOffset.get(off);
      if (exact) return { field: exact, className: currentName, exact: true, delta: 0 };
      for (const iv of c.sizedIvars) {
        const ivOffset = Number(iv.offset);
        const size = iv.size || (iv.type && iv.type.bytes) || 0;
        if (size > 0 && off > ivOffset && off < ivOffset + size) {
          return { field: iv, className: currentName, exact: false, delta: off - ivOffset };
        }
      }
      if (!c.superName || !(off < c.firstOwnOffset)) return null;
      currentName = c.superName;
    }
    return null;
  }

  /**
   * 名前でフィールドを探す。「HP を探したい」の受け口。
   * @param {RegExp|string} query
   * @returns {Array<{className:string, field:object}>}
   */
  findFields(query, limit = 200) {
    const re = query instanceof RegExp
      ? (query.global || query.sticky ? new RegExp(query.source, query.flags) : query)
      : new RegExp(escapeRe(String(query)), 'i');
    const out = [];
    const maxResults = resultLimit(limit, 200);
    if (maxResults <= 0) return out;
    for (const c of this.classes.values()) {
      for (const iv of c.ivars) {
        let matched = false;
        if (typeof iv.name === 'string') {
          re.lastIndex = 0;
          matched = re.test(iv.name);
        }
        if (!matched && typeof iv.property?.name === 'string') {
          re.lastIndex = 0;
          matched = re.test(iv.property.name);
        }
        if (!matched) continue;
        out.push({ className: c.name, field: iv });
        if (out.length >= maxResults) return out;
      }
    }
    return out;
  }

  /** クラスを名前で探す。 */
  findClasses(query, limit = 200) {
    const re = query instanceof RegExp
      ? (query.global || query.sticky ? new RegExp(query.source, query.flags) : query)
      : new RegExp(escapeRe(String(query)), 'i');
    const out = [];
    const maxResults = resultLimit(limit, 200);
    if (maxResults <= 0) return out;
    for (const c of this.classes.values()) {
      re.lastIndex = 0;
      if (re.test(c.name)) out.push(c);
      if (out.length >= maxResults) break;
    }
    return out;
  }

  /**
   * 命令 1 つのメモリアクセスを、フィールドとして解決する。
   *
   * self（x0）を経由したアクセスだけを対象にする。
   * ほかのレジスタは何を指しているか分からないので、**推測で当てはめない**。
   *
   * @param {object} access {base:'x0', disp:BigInt}
   * @param {string} className この関数が属するクラス
   */
  /**
   * 「位置が書いてある場所」からフィールドを引く。
   * `adrp/ldr` で _OBJC_IVAR_$_… を読んだアドレスをそのまま渡す。
   */
  fieldAtOffsetVar(addr) {
    const key = normalizeAddressKey(addr);
    if (key == null) return null;
    return this.byOffsetVar.get(key) || null;
  }

  resolveAccess(access, className) {
    if (!access || access.self === false) return null;
    /*
     * 位置変数ごしのアクセス（いまの Objective-C の普通の形）。
     * ここはクラス名が分からなくても解ける — 変数そのものがクラスを名乗っている。
     */
    if (access.indexAddr != null) {
      const via = this.fieldAtOffsetVar(access.indexAddr);
      if (via) {
        return {
          className: via.className,
          name: via.field.name,
          plain: plainFieldName(via.field.name),
          offset: via.field.offset,
          size: via.field.size,
          type: effectiveFieldType(via.field),
          exact: true,
          certain: access.self === true,
          viaRegister: access.base,
          viaOffsetVar: true,
        };
      }
    }
    if (!className) return null;
    /*
     * self がどのレジスタに載っているかは、呼ぶ側が dataflow で追ってから渡す。
     * それが無いときだけ、よく使われる 3 本を当てにする（推測なので certain は付けない）。
     */
    if (access.self !== true &&
        access.base !== 'x0' && access.base !== 'x19' && access.base !== 'x20') return null;
    if (access.disp == null) return null;
    const hit = this.fieldAt(className, access.disp);
    if (!hit) return null;
    return {
      className: hit.className,
      name: hit.field.name,
      plain: plainFieldName(hit.field.name),
      offset: hit.field.offset,
      size: hit.field.size,
      type: effectiveFieldType(hit.field),
      exact: hit.exact,
      // A physical x0 name is not provenance: a call or definition may have replaced entry self.
      certain: access.self === true,
      viaRegister: access.base,
    };
  }
}

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

export const EMPTY_FIELDS = new FieldIndex(null);
