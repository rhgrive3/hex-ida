#pragma once

#include <hex_core/hex_core.hpp>
#include "decompiler/known_call_sigs_table.hpp"
#include "ir_objc_swift.hpp"
#include "arm64_decode.hpp"

namespace hex::decompiler::ir {

// REG-MACHO-DELETE-BIND (wasm-first-migration.test.mjs). Stripped images can
// have empty nlist names. Follow the actual ARM64 stub to a chained bind,
// never a nearby name, a caller's register mask or an unchained pointer.
// The host copies only the requested file ranges. Reparse on each pass.
class MachoDisplayImports {
 public:
  struct Range { uint32_t offset, size; };
  struct Row {
    uint64_t target;
    uint32_t offset, length;
    const char* selector;
    char format_arg;
    uint64_t veneer = 0;
    uint8_t class_argc = 0, instance_argc = 0;
    bool strong_objc = false, plain_nullary = false;
    uint8_t objc_ret_kind = 0, objc_proto_flags = 0;
    uint8_t objc_arg_kinds[HEX_USER_CTX_MAX_CALL_PROTO_ARGS]{};
    uint64_t arc_helper_va = 0;
  };
  struct Caller { const uint32_t* words; uint32_t count; uint64_t base; };
  struct DirectDispatchProto {
    uint64_t pc;
    uint64_t target;
    bool is_super2;
    bool is_verified_nslog;
    uint8_t argc;
    uint8_t ret_kind;
    uint8_t proto_flags;
    uint8_t arg_kinds[HEX_USER_CTX_MAX_CALL_PROTO_ARGS];
  };
  static constexpr uint32_t header_limit = 65536, payload_limit = 1024 * 1024;
  static constexpr uint32_t batch = 32, max_targets = 4 * batch;
  static constexpr uint32_t max_direct_dispatch_sites = 64u;
  enum Part { Stubs, Pointers, Fixups, Symbols, Indirect, Strings, Parts };

  // REG-MACHO-BR-IMPORTS: collect the entire set before selecting only
  // direct stubs. No indirect dispatch labels, inferred veneers or prefix
  // of a too-large set may enter this restricted path.
  uint32_t direct_stubs(const uint8_t* head, uint32_t size, const uint64_t* targets,
                        uint32_t count, Row* rows) {
    if (!head || size < 32 || !targets || !rows || !parse(head, size)) return 0;
    uint32_t n = 0;
    for (uint32_t i = 0; i < count; ++i) {
      if (!stub(targets[i])) continue;
      if (n == max_targets) return 0;
      rows[n++] = Row{targets[i], 0, 0, nullptr, 0};
    }
    return n;
  }

  // REG-MACHO-GOT-CHKSTK-BLR (arm64-args/06):
  // Collect PCs of exact adjacent ADRP x16 / LDR x16, [x16, #off] / BLR x16
  // sequences whose GOT slot inside __DATA_CONST.__got is a strong (non-weak)
  // chained bind to ___chkstk_darwin exported directly by /usr/lib/libSystem.B.dylib.
  // Fails closed on weak binds, addends, non-System dylibs, or non-__got slots.
  uint64_t tlv_vars_va() const { return tlv_vars_va_; }
  uint64_t image_base() const { return image_; }
  uint64_t tlv_vars_size() const { return tlv_vars_size_; }

  uint32_t collect_got_chkstk_blr(Caller caller, uint64_t* out_pcs, uint32_t max_out) const {
    if (!caller.words || caller.count < 3u || !out_pcs || !max_out) return 0u;
    if (!part_[Pointers] || !part_[Fixups] || !got_ || got_end_ <= got_ || got_ < data_) return 0u;
    const auto* fixes = part_[Fixups];
    uint32_t found = 0u;
    for (uint32_t i = 2u; i < caller.count && found < max_out; ++i) {
      const uint32_t w0 = caller.words[i - 2u];
      const uint32_t w1 = caller.words[i - 1u];
      const uint32_t w2 = caller.words[i];
      if ((w0 & 0x9f00001fu) != 0x90000010u ||  // ADRP x16, #page
          (w1 & 0xffc003ffu) != 0xf9400210u ||  // LDR  x16, [x16, #uimm]
          w2 != 0xd63f0200u) {                  // BLR  x16
        continue;
      }
      const uint64_t pc0 = caller.base + uint64_t(i - 2u) * 4u;
      const int64_t imm = int64_t((((w0 >> 5) & 0x7ffffu) << 2) | ((w0 >> 29) & 3u));
      const int64_t page_delta = ((imm & 0x100000ll) ? (imm - 0x200000ll) : imm) << 12;
      const uint64_t slot_va = (pc0 & ~0xfffull) + uint64_t(page_delta) +
                               uint64_t((w1 >> 10) & 0xfffu) * 8u;
      if (slot_va < got_ || slot_va >= got_end_ || ((slot_va - got_) & 7u)) continue;
      const uint64_t rel = slot_va - data_;
      if (rel > uint64_t(UINT32_MAX) || rel + 8u > ranges_[Pointers].size) continue;
      const auto offset = uint32_t(rel);
      if (!bound(got_chain_, part_[Pointers], 0u, offset)) continue;
      const uint64_t word = u64(part_[Pointers] + offset);
      const uint32_t index = uint32_t(word & 0xffffffu);
      if (!(word >> 63) || (word & 0x0007ffffff000000ull) || index >= count_) continue;
      const uint32_t bind = u32(fixes + imports_ + index * 4u);
      const uint32_t ordinal = bind & 0xffu;
      const uint32_t start = names_ + (bind >> 9);
      if ((bind & 0x100u) || !ordinal || ordinal > 0xf0u ||
          libraries_[ordinal] != System || !direct_library_[ordinal] ||
          start >= ranges_[Fixups].size) {
        continue;
      }
      if (text(fixes + start, ranges_[Fixups].size - start) != "___chkstk_darwin") continue;
      out_pcs[found++] = caller.base + uint64_t(i) * 4u;
    }
    return found;
  }

  // Returns true if caller contains an exact adjacent ADRP x16 / LDR x16, [x16, #off] / BLR x16
  // sequence whose target slot lies inside __DATA_CONST.__got (8-byte aligned).
  bool has_got_blr_candidate(Caller caller) const {
    if (!caller.words || caller.count < 3u || !got_ || got_end_ <= got_ || got_ < data_) return false;
    for (uint32_t i = 2u; i < caller.count; ++i) {
      const uint32_t w0 = caller.words[i - 2u];
      const uint32_t w1 = caller.words[i - 1u];
      const uint32_t w2 = caller.words[i];
      if ((w0 & 0x9f00001fu) != 0x90000010u ||  // ADRP x16, #page
          (w1 & 0xffc003ffu) != 0xf9400210u ||  // LDR  x16, [x16, #uimm]
          w2 != 0xd63f0200u) {                  // BLR  x16
        continue;
      }
      const uint64_t pc0 = caller.base + uint64_t(i - 2u) * 4u;
      const int64_t imm = int64_t((((w0 >> 5) & 0x7ffffu) << 2) | ((w0 >> 29) & 3u));
      const int64_t page_delta = ((imm & 0x100000ll) ? (imm - 0x200000ll) : imm) << 12;
      const uint64_t slot_va = (pc0 & ~0xfffull) + uint64_t(page_delta) +
                               uint64_t((w1 >> 10) & 0xfffu) * 8u;
      if (slot_va >= got_ && slot_va < got_end_ && !((slot_va - got_) & 7u)) return true;
    }
    return false;
  }

  static constexpr uint32_t max_callee_const = 16u;
  struct CalleeConstRegion {
    const uint32_t* words = nullptr;
    uint32_t count = 0u;
    uint64_t va = 0u;
  };
  struct CalleeConstSlice {
    uint64_t va = 0u;
    const uint8_t* bytes = nullptr;
    uint32_t size = 0u;
  };
  struct CalleeConstRequest {
    const CalleeConstRegion* regions = nullptr;
    uint32_t region_count = 0u;
    CalleeConstSlice* out_slices = nullptr;
    uint32_t max_slices = 0u;
    uint32_t* out_slice_count = nullptr;
  };

  uint32_t callee_const_step(const CalleeConstRequest* req, const uint8_t* tail,
                             uint32_t tail_len, uint32_t tail_cap, Range* extra) const {
    if (req && req->out_slice_count) *req->out_slice_count = 0u;
    if (!req || !req->regions || !req->region_count ||
        !constants_.size || constants_.offset == UINT32_MAX) return 0u;
    const uint64_t c_start = image_ + constants_.offset;
    const uint64_t c_end = c_start + constants_.size;
    Range slices[max_callee_const]{};
    uint64_t slice_vas[max_callee_const]{};
    uint32_t slice_n = 0u;
    const uint32_t cap = (req->max_slices && req->max_slices < max_callee_const)
                         ? req->max_slices : max_callee_const;
    uint32_t jt_bytes = 0u;
    for (uint32_t ri = 0u; ri < req->region_count && slice_n < cap; ++ri) {
      const auto& reg = req->regions[ri];
      if (!reg.words || reg.count < 4u) continue;
      // Collect base registers Rn of indexed loads preceding any BR in this region.
      // Handles both local (ADRP+ADD right before LDR+BR) and hoisted (callee-saved X19..X28
      // loaded before a switch loop) jump-table base pointers while excluding non-table constants.
      uint32_t jt_base_regs = 0u;
      for (uint32_t wi = 0u; wi < reg.count; ++wi) {
        if ((reg.words[wi] & 0xFFFFFC1Fu) != 0xD61F0000u) continue;
        const uint32_t lo = wi > 12u ? wi - 12u : 0u;
        for (uint32_t bi = wi; bi > lo; --bi) {
          const uint32_t wk = reg.words[bi - 1u];
          // Indexed register-offset load: LDRB/LDRH/LDRSW/LDR Wt/Xt, [Xn, Xm/Wm, ...]
          if ((wk & 0x3B200C00u) == 0x38200800u && ((wk >> 22u) & 3u) != 0u) {
            const uint32_t rn = (wk >> 5u) & 31u;
            if (rn < 31u) jt_base_regs |= (1u << rn);
          }
        }
      }
      if (!jt_base_regs) continue;
      for (uint32_t wi = 0u; wi + 1u < reg.count && slice_n < cap; ++wi) {
        const uint32_t w0 = reg.words[wi];
        if ((w0 & 0x9F000000u) != 0x90000000u) continue;  // ADRP Xd, #page
        const uint32_t rd = w0 & 31u;
        if (rd >= 31u || ((jt_base_regs >> rd) & 1u) == 0u) continue;
        const uint64_t pc0 = reg.va + static_cast<uint64_t>(wi) * 4u;
        const uint32_t immlo = (w0 >> 29u) & 3u;
        const uint32_t immhi = (w0 >> 5u) & 0x7FFFFu;
        const int32_t imm21 = static_cast<int32_t>(((immhi << 2u) | immlo) << 11u) >> 11;
        const uint64_t page = (pc0 & ~0xFFFULL) + (static_cast<uint64_t>(static_cast<int64_t>(imm21)) << 12u);
        for (uint32_t j = 1u; j <= 4u && wi + j < reg.count; ++j) {
          const uint32_t w1 = reg.words[wi + j];
          if ((w1 & 0xFF800000u) == 0x91000000u && (w1 & 31u) == rd && ((w1 >> 5u) & 31u) == rd) {
            const uint32_t imm12 = (w1 >> 10u) & 0xFFFu;
            const uint32_t sh = (w1 >> 22u) & 1u;
            const uint64_t va = page + (sh ? (imm12 << 12u) : imm12);
            if (va >= c_start && va < c_end) {
              bool dup = false;
              for (uint32_t si = 0u; si < slice_n; ++si) {
                if (slice_vas[si] == va) { dup = true; break; }
              }
              if (!dup) {
                const uint64_t avail = c_end - va;
                const uint32_t sz = avail > 256u ? 256u : static_cast<uint32_t>(avail);
                if (sz <= tail_cap - jt_bytes) {
                  slice_vas[slice_n] = va;
                  slices[slice_n] = Range{static_cast<uint32_t>(va - image_), sz};
                  ++slice_n;
                  jt_bytes += sz;
                }
              }
            }
            break;
          }
          if ((w1 & 0x9F000000u) == 0x90000000u && (w1 & 31u) == rd) break;
        }
      }
    }
    if (!slice_n || !jt_bytes) return 0u;
    if (extra) {
      if (tail_len != 0u) return 0u;
      for (uint32_t i = 0u; i < slice_n; ++i) extra[i] = slices[i];
      return jt_bytes;
    }
    if (tail_len != jt_bytes) return 0u;
    if (req->out_slices && req->out_slice_count) {
      uint32_t off = 0u;
      for (uint32_t i = 0u; i < slice_n; ++i) {
        req->out_slices[i] = CalleeConstSlice{slice_vas[i], tail + off, slices[i].size};
        off += slices[i].size;
      }
      *req->out_slice_count = slice_n;
    }
    return jt_bytes;
  }

  // Fallback payload planner/loader for callers with a __DATA_CONST.__got BLR x16 candidate
  // but no resolved direct stubs. Keeps the exact 6-Range payload ABI.
  uint32_t run_got_only(const uint8_t* head, uint32_t size, Range* request,
                        const uint8_t* bytes, uint32_t length, Caller caller,
                        Range* extra = nullptr, CalleeConstRequest* callee_const = nullptr) {
    *this = {};
    if (!head || size < 32 || !request || !caller.words || caller.count < 3u ||
        !parse(head, size) || (!has_got_blr_candidate(caller) && !tlv_vars_size_)) return 0;
    uint32_t total = 0;
    for (uint32_t i = 0; i < Parts; ++i) {
      const Range r = ranges_[i];
      if (r.size > payload_limit - total) return 0;
      if (bytes && total + r.size <= length) part_[i] = bytes + total;
      total += r.size;
      request[i] = r;
    }
    if (!bytes) return total;
    if (length < total || length > payload_limit || !parse_chains()) return 0;
    if (extra) {
      return callee_const_step(callee_const, bytes + total, length - total, payload_limit - total, extra);
    }
    const uint32_t jt_added = callee_const_step(callee_const, bytes + total, length - total, payload_limit - total, nullptr);
    if (length != total + jt_added) return 0;
    return length;
  }

  uint32_t run(const uint8_t* head, uint32_t size, Row* rows, uint32_t count,
               Range* request, const uint8_t* bytes, uint32_t length, Range* extra = nullptr,
               Caller caller = {nullptr, 0, 0},
               DirectDispatchProto* out_direct = nullptr, uint32_t max_direct = 0,
               uint32_t* out_direct_count = nullptr,
               CalleeConstRequest* callee_const = nullptr,
               bool callee_only = false) {
    *this = {};
    if (out_direct_count) *out_direct_count = 0;
    if (!head || !rows || !count || count > max_targets || !request || size < 32 ||
        !parse(head, size)) return 0;

    // REG-MACHO-MIXED-CALL (wasm-first-migration, idx 621): BL local;
    // B __ZdlPv. Only the second target is a stub. Validate each import
    // separately, keeping the image and chain checks common to all rows.
    bool has_stub = false;
    for (uint32_t i = 0; i < count; ++i) {
      rows[i].offset = rows[i].length = 0;
      rows[i].selector = nullptr;
      rows[i].format_arg = 0;
      rows[i].class_argc = rows[i].instance_argc = 0;
      rows[i].strong_objc = rows[i].plain_nullary = false;
      rows[i].objc_ret_kind = rows[i].objc_proto_flags = 0;
      for (uint8_t& k : rows[i].objc_arg_kinds) k = 0;
      rows[i].arc_helper_va = 0;
      if (rows[i].target < code_start_ || rows[i].target >= code_end_ ||
          !stub(rows[i].veneer)) rows[i].veneer = 0;
      has_stub |= stub(rows[i].target) || selector_stub(rows[i].target) || rows[i].veneer;
    }
    if (!has_stub) return 0;
    uint32_t total = 0;
    for (uint32_t i = 0; i < Parts; ++i) {
      const Range r = ranges_[i];
      if (r.size > payload_limit - total) return 0;
      if (bytes && total + r.size <= length) part_[i] = bytes + total;
      total += r.size;
      request[i] = r;
    }
    if (!bytes) return total;
    if (length < total || length > payload_limit || !parse_chains()) return 0;
    Row* format = nullptr;
    Row* nslog = nullptr;
    bool has_selector = false, has_direct_objc = false, duplicate = false, nslog_dup = false, resolved = false;
    for (uint32_t i = 0; i < count; ++i) {
      auto& row = rows[i];
      has_selector |= selector_stub(row.target);
      // REG-MACHO-DISPOSE-VENEER (wasm-first-migration): a bare B
      // preserves every argument and LR. Reuse the full verified binding
      // only for fixed, unary disposal functions, never a variadic name.
      if (row.veneer) {
        Row imported{};
        imported.target = row.veneer;
        resolve(imported);
        if (imported.length && (symbol(imported) == "_free" || symbol(imported) == "__ZdlPv")) {
          row.offset = imported.offset;
          row.length = imported.length;
          resolved = true;
        }
        continue;
      }
      if (!stub(row.target)) continue;
      bool is_super2 = false;
      if (resolve_objc_dispatch_stub(row.target, &is_super2)) {
        has_direct_objc = true;
        continue;
      }
      resolve(row);
      if (!row.length) continue;
      if (callee_only) {
        row.length = 0;
        resolved = true;
      } else if (symbol(row) == "_printf") {
        duplicate |= format != nullptr;
        format = &row;
        row.length = 0;  // A variadic name alone never proves its arguments.
      } else if (symbol(row) == "_NSLog") {
        nslog_dup |= nslog != nullptr;
        nslog = &row;
        row.length = 0;  // Variadic NSLog requires static __cfstring format proof.
      } else if (symbol(row) == "_sscanf" || symbol(row) == "_snprintf" ||
                 symbol(row) == "_fprintf" || symbol(row) == "_sprintf" ||
                 symbol(row) == "_asprintf") {
        row.length = 0;  // Variadic C I/O requires format proof for top-level callers.
      } else resolved = true;
    }
    uint32_t added = 0;
    uint32_t sel_consumed = 0;
    const bool want_nslog = (nslog && !nslog_dup && cfstrings_.size != 0 && literals_.size != 0);
    const bool allow_callee_const =
        callee_const && !want_nslog && !(format && !duplicate);
    const bool need_sel_consumed = has_direct_objc || want_nslog || allow_callee_const;
    if (has_selector) {
      added = selectors(rows, count, caller, bytes + total, length - total, payload_limit - total, extra,
                        need_sel_consumed ? &sel_consumed : nullptr,
                        want_nslog && !has_direct_objc && caller.count <= 256u,
                        !has_direct_objc && !want_nslog);
      if (extra && added) return added;
    } else if (format && !duplicate && !has_direct_objc && !want_nslog) {
      added = printf_inputs(*format, caller, bytes + total, length - total, payload_limit - total, extra);
      if (extra) return added;
    }
    uint32_t direct_added = 0;
    uint32_t direct_consumed = 0;
    const bool need_direct_consumed = want_nslog || allow_callee_const;
    if (has_direct_objc && !(format && !duplicate)) {
      const uint32_t sel_off = extra ? sel_consumed : added;
      const uint8_t* pre_selrefs = nullptr;
      uint32_t pre_selrefs_first = 0u, pre_selrefs_size = 0u;
      if (has_selector && refs_.size) {
        Chain sinfo{};
        if (chain(ref_index_, ref_segment_, sinfo)) {
          const uint32_t roff = uint32_t(ref_va_ - ref_segment_);
          const uint32_t rskip = roff % sinfo.page_size;
          const uint32_t rspan = rskip + refs_.size;
          if (sel_off >= rspan && total + rspan <= length) {
            pre_selrefs = bytes + total;
            pre_selrefs_first = refs_.offset - rskip;
            pre_selrefs_size = rspan;
          }
        }
      }
      direct_added = direct_objc_dispatch(rows, count, caller,
          bytes + total + sel_off, length - total - sel_off, payload_limit - total - sel_off,
          extra, out_direct, max_direct, out_direct_count, need_direct_consumed ? &direct_consumed : nullptr,
          pre_selrefs, pre_selrefs_first, pre_selrefs_size);
      if (extra && direct_added) return direct_added;
      added += direct_added;
    }
    uint32_t nslog_added = 0;
    uint32_t nslog_consumed = 0;
    if (want_nslog && !(format && !duplicate)) {
      const uint32_t prev_off = extra ? (sel_consumed + direct_consumed) : added;
      nslog_added = nslog_inputs(*nslog, caller,
          bytes + total + prev_off, length - total - prev_off, payload_limit - total - prev_off,
          extra, out_direct, max_direct, out_direct_count);
      if (extra && nslog_added) return nslog_added;
      if (extra) nslog_consumed = length - total - prev_off;
      else added += nslog_added;
    }
    if (extra) {
      if (added) return added;
      if (allow_callee_const) {
        const uint32_t prev_off = sel_consumed + direct_consumed;
        if (total + prev_off <= length && total + prev_off <= payload_limit) {
          return callee_const_step(callee_const, bytes + total + prev_off,
                                   length - total - prev_off, payload_limit - total - prev_off, extra);
        }
      }
      return 0;
    }
    if (allow_callee_const && total + added <= length) {
      added += callee_const_step(callee_const, bytes + total + added,
                                 length - total - added, payload_limit - total - added, nullptr);
    }
    if (length != total + added) return 0;
    resolved |= (has_selector && added != 0) || (has_direct_objc && direct_added != 0) ||
                (want_nslog && nslog_added != 0) || (format && format->length);
    return resolved ? length : 0;
  }

  // REG-OBJC-SDK-INSTANCE (test_objc_dispatch_display_native). Foundation
  // NSArray.h declares +arrayWithCapacity: as instancetype and -addObject:
  // as void(id). NSNotification.h gives +defaultCenter a typed object
  // result and its three-argument post a void result. Never propagate an
  // id result, an unverified ARC name or a partial set of BL sites.
  void instance_methods(Row* rows, uint32_t count, Caller c, const bool* trusted) const {
    if (count > batch || !c.words || !c.count || c.count > 256) return;
    struct Rule { const char* sel; uint8_t argc; uint32_t req_args; const char* factory; uint8_t factory_argc; };
    static constexpr Rule rules[] = {
      {"addObject:", 3, 4u, "arrayWithCapacity:", 3},
      {"addObject:", 3, 4u, "array", 2},
      {"setObject:forKey:", 4, 12u, "dictionaryWithCapacity:", 3},
      {"setObject:forKey:", 4, 12u, "dictionary", 2},
      {"setObject:forKeyedSubscript:", 4, 12u, "dictionaryWithCapacity:", 3},
      {"setObject:forKeyedSubscript:", 4, 12u, "dictionary", 2},
      {"removeObjectForKey:", 3, 4u, "dictionaryWithCapacity:", 3},
      {"removeObjectForKey:", 3, 4u, "dictionary", 2},
      {"postNotificationName:object:userInfo:", 5, 28u, "defaultCenter", 2},
    };
    for (uint32_t i = 0; i < count; ++i) {
      auto& row = rows[i];
      if (!trusted[i] || !row.selector || !row.strong_objc) continue;
      const StringView sel(row.selector, row.length);
      for (const auto& rule : rules) {
        if (sel != rule.sel) continue;
        for (uint32_t f = 0; f < count; ++f) {
          if (!trusted[f] || !rows[f].selector || !rows[f].strong_objc ||
              rows[f].class_argc != rule.factory_argc ||
              StringView(rows[f].selector, rows[f].length) != rule.factory) continue;
          if (instance_receiver(rows, count, trusted, c, f, i, rule.req_args)) {
            row.instance_argc = rule.argc;
            break;
          }
        }
        if (row.instance_argc) break;
      }
    }
  }

  StringView symbol(const Row& row) const {
    return {reinterpret_cast<const char*>(part_[Fixups] + (row.offset - ranges_[Fixups].offset)), row.length};
  }

  uint64_t stubs_va() const { return stubs_; }
  uint32_t stubs_size() const { return ranges_[Stubs].size; }

  bool resolve_stub_symbol(uint64_t target, StringView* out_sym) const {
    if (!stub(target)) return false;
    Row row{target, 0, 0, nullptr, 0};
    resolve(row);
    if (!row.length) return false;
    if (out_sym) *out_sym = symbol(row);
    return true;
  }

  bool resolve_objc_dispatch_stub(uint64_t target, bool* is_super2, Row* out_row = nullptr) const {
    if (!stub(target) || !part_[Stubs] || !part_[Pointers] || !part_[Fixups]) return false;
    const auto delta = uint32_t(target - stubs_);
    const auto* p = part_[Stubs] + delta;
    if (u32(p + 8) != 0xd61f0200u) return false;
    const uint64_t addr = load(target, p, 16);
    if (addr < got_ || addr >= got_end_) return false;
    const auto offset = uint32_t(addr - data_);
    if (!bound(got_chain_, part_[Pointers], 0, offset)) return false;
    const auto word = u64(part_[Pointers] + offset);
    const auto index = uint32_t(word & 0xffffffu);
    if (!(word >> 63) || (word & 0x0007ffffff000000ull) || index >= count_) return false;
    const auto* fixes = part_[Fixups];
    const auto bind = u32(fixes + imports_ + index * 4u);
    const auto start = names_ + (bind >> 9);
    if ((bind & 0x100u) || start >= ranges_[Fixups].size) return false;
    const auto name = text(fixes + start, ranges_[Fixups].size - start);
    const bool sup2 = (name == "_objc_msgSendSuper2");
    if (!sup2 && name != "_objc_msgSend") return false;
    const uint32_t ordinal = bind & 0xffu;
    if (!direct_library_[ordinal] ||
        !corroborated(delta / 12u, uint32_t((addr - got_) / 8u), Objc, name, ordinal)) {
      return false;
    }
    if (is_super2) *is_super2 = sup2;
    if (out_row) {
      out_row->target = target;
      out_row->offset = ranges_[Fixups].offset + start;
      out_row->length = uint32_t(name.size());
      out_row->strong_objc = true;
    }
    return true;
  }

 private:
  enum Library : uint8_t { Other, Cxx, Objc, System, Swift, OpenAL, Foundation, CoreFoundation, QuartzCore, Security, SwiftFoundation, OpenGLES, CoreVideo, SwiftConcurrency, UIKit, SwiftDispatch, SwiftOs, CoreGraphics, SwiftNetwork, SwiftObjectiveC, CryptoKit };
  Library libraries_[254]{};
  bool direct_library_[254]{};
  Range ranges_[Parts]{};
  const uint8_t* part_[Parts]{};
  uint64_t code_start_ = 0, code_end_ = 0;
  uint64_t image_ = 0, stubs_ = 0, data_ = 0, got_ = 0, got_end_ = 0;
  uint32_t stub_index_ = 0, got_index_ = 0, data_index_ = 0, segments_ = 0;
  struct Chain { uint32_t page_size, pages, starts; };
  Chain got_chain_{};
  uint32_t imports_ = 0, names_ = 0, count_ = 0;
  // REG-OBJC-LOCAL-CLASS (sdk_class_methods): keep local, on-disk class
  // metadata separate from imported SDK declarations. Restrict it to
  // direct image offsets, plain class records and relative method lists.
  Range lists_{}, cats_{}, nlCats_{}, objects_{}, ro_{}, classNames_{}, methodLists_{}, types_{};
  bool local_invalid_ = false, have_local_data_ = false;
  bool local_sections() const {
    return !local_invalid_ && ref_va_ >= image_ && ref_va_ - image_ == refs_.offset &&
           class_va_ >= image_ && class_va_ - image_ == classes_.offset &&
           lists_.size && objects_.size && ro_.size && classNames_.size &&
           methodLists_.size && types_.size && lists_.size <= 32768 && cats_.size <= 512 &&
           nlCats_.size <= 512;
  }

  // A failed optional lookup must leave independently established SDK
  // declarations intact. Recompute the same immutable plan on each pass.
  struct Pages {
    const uint8_t* bytes;
    uint32_t length, limit;
    Range* extra;
    static constexpr uint32_t kMaxPlan = 256u;
    Range plan[kMaxPlan]{};
    uint32_t num = 0, end = 0, used = 0, start = 0, request = 0;
    bool add(uint32_t pos, uint32_t size) {
      for (unsigned i = 0; i < num; ++i)
        if (plan[i].offset == pos && plan[i].size == size) return true;
      if (!size || num >= kMaxPlan || num - start >= batch + 1 || size > limit - end) return false;
      plan[num++] = {pos, size};
      end += size;
      return true;
    }
    bool ready() {
      if (length < end) {
        if (extra && length == used) {
          hex::mem_copy(extra, plan + start, (num - start) * sizeof(Range));
          request = end - used;
        }
        return false;
      }
      start = num;
      used = end;
      return true;
    }
    const uint8_t* at(uint32_t pos, uint32_t width = 1) const {
      uint32_t cursor = 0;
      for (unsigned i = 0; i < start; ++i) {
        if (pos >= plan[i].offset && fits(pos - plan[i].offset, width, plan[i].size))
          return bytes + cursor + (pos - plan[i].offset);
        cursor += plan[i].size;
      }
      return nullptr;
    }
  };
  Range classes_{}, supers_{}, cfstrings_{}, ivars_{};
  uint64_t class_va_ = 0, class_segment_ = 0;
  uint64_t super_va_ = 0, super_segment_ = 0;
  uint64_t cfstring_va_ = 0;
  uint64_t tlv_vars_va_ = 0;
  uint64_t tlv_vars_size_ = 0;
  Range sends_{}, refs_{}, methods_{}, literals_{}, constants_{};
  uint64_t send_va_ = 0, ref_va_ = 0, method_va_ = 0, ref_segment_ = 0;
  uint32_t ref_index_ = 0;
  bool selector_stub(uint64_t va) const {
    return refs_.size && methods_.size && va >= send_va_ &&
           va - send_va_ < sends_.size && (va - send_va_) % 32 == 0;
  }

  static uint32_t u16(const uint8_t* p) { return p[0] | (uint32_t(p[1]) << 8); }
  static uint32_t u32(const uint8_t* p) { return u16(p) | (u16(p + 2) << 16); }
  static uint64_t u64(const uint8_t* p) { return u32(p) | (uint64_t(u32(p + 4)) << 32); }
  static StringView text(const uint8_t* p, uint32_t n) {
    for (uint32_t i = 0; i < n && i < 256; ++i)
      if (!p[i]) return {reinterpret_cast<const char*>(p), i};
    return {};
  }
  static bool fits(uint64_t off, uint64_t size, uint64_t end) {
    return off <= end && size <= end - off;
  }
  bool stub(uint64_t va) const {
    return va >= stubs_ && va - stubs_ < ranges_[Stubs].size && (va - stubs_) % 12 == 0;
  }

  bool parse(const uint8_t* h, uint32_t size) {
    const uint32_t type = u32(h + 12), commands = u32(h + 16);
    if (u32(h) != 0xfeedfacf || u32(h + 4) != 0x0100000c ||
        (type != 2 && type != 6 && type != 8) || !(u32(h + 24) & 0x80) ||
        u32(h + 20) > header_limit - 32 || u32(h + 20) > size - 32) return false;
    const uint32_t end = 32 + u32(h + 20);
    uint32_t off = 32, ordinal = 0;
    uint64_t link = 0, link_end = 0, prev_va = 0, prev_file = 0;
    bool have_text = false, have_data = false;
    for (uint32_t i = 0; i < commands; ++i) {
      if (end - off < 8) return false;
      const auto* c = h + off;
      const uint32_t cmd = u32(c), len = u32(c + 4);
      if (len < 8 || (len & 7) || len > end - off) return false;
      off += len;
      if (cmd == 0x19) {  // LC_SEGMENT_64, require unique ordered mappings
        if (len < 72 || u32(c + 64) * 80ull != len - 72) return false;
        const uint64_t va = u64(c + 24), mem = u64(c + 32), file = u64(c + 40), bytes = u64(c + 48);
        if (va < prev_va || !fits(va, mem, UINT64_MAX) || bytes > mem ||
            !fits(file, bytes, size) || (bytes && file < prev_file)) return false;
        prev_va = va + mem;
        if (bytes) prev_file = file + bytes;
        const auto seg = text(c + 8, 16);
        if (seg == "__TEXT") {
          if (have_text || file || bytes < end || u32(c + 60) != 5) return false;
          have_text = true;
          image_ = va;
        } else if (seg == "__DATA_CONST") {
          if (have_data || u32(c + 60) != 3 || !(u32(c + 68) & 0x10)) return false;
          have_data = true;
          data_ = va;
          data_index_ = segments_;
        } else if (seg == "__LINKEDIT") {
          if (link || !file || u32(c + 60) != 1) return false;
          link = file;
          link_end = file + bytes;
        }
        if (seg == "__DATA") {
          local_invalid_ |= have_local_data_ || u32(c + 60) != 3;
          have_local_data_ = true;
        }
        ++segments_;
        if (seg != "__TEXT" && seg != "__DATA_CONST" && seg != "__DATA") continue;
        uint64_t previous = va;
        for (uint32_t j = 72; j < len; j += 80) {
          const auto* s = c + j;
          const uint64_t addr = u64(s + 32), n = u64(s + 40);
          if (text(s + 16, 16) != seg || addr < previous || !fits(addr, n, va + mem)) return false;
          previous = addr + n;
          const auto name = text(s, 16);
          // Full-width section names such as __objc_classlist are not NUL terminated.
          const auto section = name.empty() ? StringView(reinterpret_cast<const char*>(s), 16) : name;
          if (section == "__objc_catlist2") local_invalid_ = true;
          Range* r = section == "__objc_classlist" ? &lists_ :
                     section == "__objc_catlist" ? &cats_ : section == "__objc_nlcatlist" ? &nlCats_ :
                     section == "__objc_data" ? &objects_ : section == "__objc_const" ? &ro_ :
                     section == "__objc_classname" ? &classNames_ :
                     section == "__objc_methlist" ? &methodLists_ : section == "__objc_methtype" ? &types_ : nullptr;
          if (r) {
            const bool table = r == &lists_ || r == &cats_ || r == &nlCats_;
            const bool records = r == &objects_ || r == &ro_;
            const uint32_t flags = table ? 0x10000000u : records || r == &methodLists_ ? 0u : 2u;
            if (r->size || !n || !have_text || !fits(addr - va, n, bytes) || addr < image_ ||
                file + (addr - va) != u32(s + 48) || addr - image_ != u32(s + 48) || u32(s+48) < end ||
                u32(s+56) || u32(s+60) || u32(s+64) != flags ||
                ((table || records) && ((addr | n) & 7)) ||
                seg != (table ? "__DATA_CONST" : records ? "__DATA" : "__TEXT"))
              local_invalid_ = true;
            else *r = {u32(s+48), uint32_t(n)};
            continue;
          }

          if (seg == "__TEXT" && name == "__text") {
            if (code_start_ || !n || ((addr | n) & 3) || !fits(addr - va, n, bytes) ||
                addr - va != u32(s + 48) || u32(s + 48) < end || u32(s + 56) ||
                u32(s + 60) || u32(s + 64) != 0x80000400u) {
              code_start_ = UINT64_MAX;
              code_end_ = 0;
            } else {
              code_start_ = addr;
              code_end_ = addr + n;
            }
            continue;
          }
          if (seg == "__TEXT" && (name == "__cstring" || name == "__const")) {
            auto& r = name == "__cstring" ? literals_ : constants_;
            const auto pos = u32(s + 48);
            if (r.offset || !n || !fits(addr - va, n, bytes) || addr - va != pos || pos < end ||
                u32(s + 56) || u32(s + 60) || u32(s + 64) != (name == "__cstring" ? 2u : 0u))
              r = {UINT32_MAX, 0};
            else r = {pos, uint32_t(n)};
            continue;
          }
          if (StringView(reinterpret_cast<const char*>(s), 16) == "__objc_classrefs") {
            if (classes_.offset || seg != "__DATA" || u32(c + 60) != 3 || !n || ((addr | n) & 7) ||
                !fits(addr - va, n, bytes) || file + (addr - va) != u32(s + 48) ||
                u32(s + 56) || u32(s + 60) || u32(s + 64) != 0x10000000) {
              classes_ = {UINT32_MAX, 0};
            } else {
              classes_ = {u32(s + 48), uint32_t(n)};
              class_va_ = addr;
              class_segment_ = va;
            }
            continue;
          }
          if (StringView(reinterpret_cast<const char*>(s), 16) == "__objc_superrefs") {
            if (supers_.offset || seg != "__DATA" || u32(c + 60) != 3 || !n || ((addr | n) & 7) ||
                !fits(addr - va, n, bytes) || file + (addr - va) != u32(s + 48) ||
                u32(s + 56) || u32(s + 60) || u32(s + 64) != 0x10000000) {
              supers_ = {UINT32_MAX, 0};
            } else {
              supers_ = {u32(s + 48), uint32_t(n)};
              super_va_ = addr;
              super_segment_ = va;
            }
            continue;
          }
          if (seg == "__DATA_CONST" && name == "__cfstring") {
            if (!cfstrings_.size && n && !(n & 31) && fits(addr - va, n, bytes) &&
                file + (addr - va) == u32(s + 48) && !u32(s + 56) && !u32(s + 60)) {
              cfstrings_ = {u32(s + 48), uint32_t(n)};
              cfstring_va_ = addr;
            }
            continue;
          }
          if (seg == "__DATA" && name == "__objc_ivar") {
            if (!ivars_.size && n && !((addr | n) & 3) && fits(addr - va, n, bytes) &&
                file + (addr - va) == u32(s + 48) && !u32(s + 56) && !u32(s + 60) && !u32(s + 64)) {
              ivars_ = {u32(s + 48), uint32_t(n)};
            }
            continue;
          }
          if (seg == "__DATA" && name == "__thread_vars") {
            if (!tlv_vars_size_ && n && (n % 24u) == 0u && !(addr & 7u) &&
                fits(addr - va, n, bytes) && file + (addr - va) == u32(s + 48) &&
                !u32(s + 56) && !u32(s + 60) && (u32(s + 64) & 0xffu) == 0x13u) {
              tlv_vars_va_ = addr;
              tlv_vars_size_ = n;
            }
            continue;
          }
          if (name != "__stubs" && name != "__got" && name != "__objc_selrefs" &&
              name != "__objc_methname" && name != "__objc_stubs") continue;
          if (!n || !fits(addr - va, n, bytes) || file + (addr - va) != u32(s + 48) ||
              u32(s + 56) || u32(s + 60)) return false;
          if (name == "__stubs") {
            if (stubs_ || seg != "__TEXT" || (addr & 3) || n % 12 || u32(s + 72) != 12 ||
                (u32(s + 64) & 0x800000ffu) != 0x80000008u || u32(s + 48) < end) return false;
            stubs_ = addr;
            stub_index_ = u32(s + 68);
            ranges_[Stubs] = {u32(s + 48), uint32_t(n)};
          } else if (name == "__objc_stubs") {
            if (sends_.size || seg != "__TEXT" || (addr & 3) || n % 32 ||
                u32(s + 64) != 0x80000400 || u32(s + 48) < end) return false;
            sends_ = {u32(s + 48), uint32_t(n)};
            send_va_ = addr;
          } else if (name == "__objc_methname") {
            if (methods_.size || seg != "__TEXT" || u32(s + 64) != 2 || u32(s + 48) < end) return false;
            methods_ = {u32(s + 48), uint32_t(n)};
            method_va_ = addr;
          } else if (name == "__objc_selrefs") {
            if (refs_.size || seg != "__DATA" || u32(c + 60) != 3 || ((addr | n) & 7) ||
                u32(s + 64) != 0x10000005) return false;
            refs_ = {u32(s + 48), uint32_t(n)};
            ref_va_ = addr;
            ref_segment_ = va;
            ref_index_ = segments_ - 1;
          } else {
            if (got_ || seg != "__DATA_CONST" || ((addr | n) & 7) || u32(s + 64) != 6) return false;
            got_ = addr;
            got_end_ = addr + n;
            got_index_ = u32(s + 68);
            // Include fixups earlier on the page, before the first GOT slot.
            ranges_[Pointers] = {uint32_t(file), uint32_t(got_end_ - va)};
          }
        }
      } else if (cmd == 0x80000034u) {
        if (len != 16 || ranges_[Fixups].size || u32(c + 12) < 28) return false;
        ranges_[Fixups] = {u32(c + 8), u32(c + 12)};
      } else if (cmd == 2) {
        if (len != 24 || ranges_[Symbols].size || !u32(c + 12) || u32(c + 12) > size / 16) return false;
        ranges_[Symbols] = {u32(c + 8), u32(c + 12) * 16};
        ranges_[Strings] = {u32(c + 16), u32(c + 20)};
      } else if (cmd == 11) {
        if (len != 80 || ranges_[Indirect].size || !u32(c + 60) || u32(c + 60) > size / 4) return false;
        ranges_[Indirect] = {u32(c + 56), u32(c + 60) * 4};
      } else if (cmd == 12 || cmd == 0x80000018u || cmd == 0x8000001fu ||
                 cmd == 0x80000023u || cmd == 0x20) {
        if (len < 24 || ++ordinal > 253 || u32(c + 8) < 24 || u32(c + 8) >= len) return false;
        direct_library_[ordinal] = cmd == 12;  // LC_LOAD_DYLIB, not a weak or re-exported class
        const auto lib = text(c + u32(c + 8), len - u32(c + 8));
        if (lib == "/usr/lib/libc++.1.dylib") libraries_[ordinal] = Cxx;
        if (lib == "/usr/lib/libobjc.A.dylib") libraries_[ordinal] = Objc;
        if (lib == "/usr/lib/libSystem.B.dylib") libraries_[ordinal] = System;
        if (lib == "/usr/lib/swift/libswift_Concurrency.dylib") libraries_[ordinal] = SwiftConcurrency;
        if (lib == "/usr/lib/swift/libswiftCore.dylib") libraries_[ordinal] = Swift;
        if (lib == "/usr/lib/swift/libswiftDispatch.dylib") libraries_[ordinal] = SwiftDispatch;
        if (lib == "/usr/lib/swift/libswiftFoundation.dylib") libraries_[ordinal] = SwiftFoundation;
        if (lib == "/usr/lib/swift/libswiftos.dylib") libraries_[ordinal] = SwiftOs;
        if (lib == "/System/Library/Frameworks/OpenGLES.framework/OpenGLES") libraries_[ordinal] = OpenGLES;
        if (lib == "/System/Library/Frameworks/CoreVideo.framework/CoreVideo") libraries_[ordinal] = CoreVideo;
        if (lib == "/System/Library/Frameworks/OpenAL.framework/OpenAL") libraries_[ordinal] = OpenAL;
        if (lib == "/System/Library/Frameworks/Foundation.framework/Foundation") libraries_[ordinal] = Foundation;
        if (lib == "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation") libraries_[ordinal] = CoreFoundation;
        if (lib == "/System/Library/Frameworks/QuartzCore.framework/QuartzCore") libraries_[ordinal] = QuartzCore;
        if (lib == "/System/Library/Frameworks/Security.framework/Security") libraries_[ordinal] = Security;
        if (lib == "/System/Library/Frameworks/UIKit.framework/UIKit") libraries_[ordinal] = UIKit;
        if (lib == "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics") libraries_[ordinal] = CoreGraphics;
        if (lib == "/usr/lib/swift/libswiftNetwork.dylib") libraries_[ordinal] = SwiftNetwork;
        if (lib == "/usr/lib/swift/libswiftObjectiveC.dylib") libraries_[ordinal] = SwiftObjectiveC;
        if (lib == "/System/Library/Frameworks/CryptoKit.framework/CryptoKit") libraries_[ordinal] = CryptoKit;
      }
    }
    if (off != end || !stubs_ || !got_ || !link || !ranges_[Fixups].size ||
        (!!ranges_[Symbols].size != !!ranges_[Indirect].size) ||
        (!!ranges_[Symbols].size != !!ranges_[Strings].size)) return false;
    for (unsigned i = Fixups; i < Parts; ++i) {
      const auto r = ranges_[i];
      if (!r.size) continue;
      if (r.offset < link || !fits(r.offset, r.size, link_end)) return false;
      for (unsigned j = Fixups; j < i; ++j)
        if (r.offset < ranges_[j].offset + ranges_[j].size &&
            ranges_[j].offset < r.offset + r.size) return false;
    }
    return true;
  }

  bool parse_chains() {
    const auto* f = part_[Fixups];
    const auto n = ranges_[Fixups].size;
    const uint32_t start = u32(f + 4);
    imports_ = u32(f + 8);
    names_ = u32(f + 12);
    count_ = u32(f + 16);
    // Version 0, DYLD_CHAINED_IMPORT, uncompressed symbols. Addends,
    // authenticated pointers and multiple chains per page are not assumed.
    if (u32(f) || u32(f + 20) != 1 || u32(f + 24) || names_ >= n ||
        !fits(imports_, 4ull * count_, names_) || start < 28 ||
        !fits(start, 4ull + 4ull * segments_, imports_) || u32(f + start) != segments_) return false;
    return chain(data_index_, data_, got_chain_);
  }

  bool chain(uint32_t index, uint64_t va, Chain& info) const {
    const auto* f = part_[Fixups];
    const uint32_t start = u32(f + 4);
    const uint32_t rel = u32(f + start + 4 + 4 * index);
    if (rel < 4 + 4 * segments_ || !fits(start + uint64_t(rel), 22, imports_)) return false;
    const auto* seg = f + start + rel;
    const uint32_t size = u32(seg);
    info.page_size = u16(seg + 4);
    info.pages = u16(seg + 20);
    info.starts = start + rel + 22;
    return (info.page_size == 4096 || info.page_size == 16384) && u16(seg + 6) == 6 &&
           va >= image_ && u64(seg + 8) == va - image_ && !u32(seg + 16) &&
           size >= 22 + 2 * info.pages && fits(start + rel, size, imports_);
  }

  bool bound(const Chain& info, const uint8_t* data, uint32_t first, uint32_t offset) const {
    const auto page = offset / info.page_size;
    if (page >= info.pages) return false;
    uint32_t at = u16(part_[Fixups] + info.starts + 2 * page);
    const auto slot = offset % info.page_size;
    if (page * info.page_size < first) return false;
    const auto* p = data + (page * info.page_size - first);
    // REG-MACHO-DELETE-BIND: identical bind bits in an unvisited GOT word
    // are inert. Walk the actual chain using its four-byte stride.
    while (at <= slot && !(at & 7)) {
      const auto next = uint32_t((u64(p + at) >> 51) & 0xfff) * 4;
      if (next && (next % 8 || at + next > info.page_size - 8)) return false;
      if (at == slot) return true;
      if (!next) break;
      at += next;
    }
    return false;
  }

  static bool replaceable_operator(StringView name) {
    return name == "__ZdlPv" || name == "__ZdaPv" || name == "__Znwm" ||
           name == "__ZnwmSt11align_val_t" ||
           name == "__Znam" || name == "__ZdlPvm" || name == "__ZdlPvmSt11align_val_t";
  }

  static bool allowed_weak_import(StringView name) {
    return name == "_swift_task_dealloc" ||
           name == "_swift_task_switch" ||
           name == "_connectx" ||
           name == "__availability_version_check";
  }

  static Library provider(StringView name) {
    if (name == "_swift_task_isCurrentExecutor" ||
        name == "_swift_task_reportUnexpectedExecutor" ||
        name == "_swift_task_dealloc") return SwiftConcurrency;
    if (name == "_pthread_self" || name == "_pthread_setspecific" ||
        name == "_pthread_getspecific" || name == "_srand") return System;
    if (name == "_glDeleteFramebuffers" || name == "_glDeleteRenderbuffers") return OpenGLES;
    if (name == "_CVPixelBufferGetWidth" || name == "_CVPixelBufferGetHeight") return CoreVideo;
    if (name == "__Unwind_GetIP" || name == "_strerror_r" ||
        name == "_CC_SHA1" || name == "_CC_SHA256" ||
        name == "_CCRandomGenerateBytes" || name == "__availability_version_check" ||
        name == "_sched_yield" || name == "_reallocf" ||
        name == "_strpbrk" || name == "_frexp" ||
        name == "_puts" || name == "_vsnprintf" ||
        name == "_pthread_cond_init" || name == "_localtime") return System;
    if (name == "__ZNSt13runtime_errorC1EPKc" ||
        name == "__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE9push_backEc") return Cxx;
    if (name == "_glClearColor" || name == "_glClear" ||
        name == "_glGetIntegerv" || name == "_glBindFramebuffer" ||
        name == "_glGetFloatv" || name == "_glDisable") return OpenGLES;
    if (name == "__ZNSt3__119__thread_local_dataEv") return Cxx;
    if (name == "__ZNKSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE7compareEmmPKcm") return Cxx;
    if (name == "__ZNSt3__14stoiERKNS_12basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEEEPmi") return Cxx;
    // REG-DARWIN-MATH-CXX-IMPORTS (test_verified_macho_imports): standard
    // libm/POSIX/Itanium C++ ABI/libc++ symbols with fixed LP64/AAPCS64 ABIs.
    // D2 destructors of classes with virtual bases (ostream/iostream) and
    // sret-returning overloads (to_string) are intentionally excluded.
    if (name == "_log10" || name == "_ldexp" || name == "_expf" || name == "_exp2f" || name == "_powf" ||
        name == "_atan2f" || name == "__exit" || name == "_exit" || name == "_signal" ||
        name == "_arc4random" || name == "_arc4random_buf" || name == "_arc4random_uniform" ||
        name == "_pthread_mutex_lock" || name == "_pthread_mutex_unlock" ||
        name == "_pthread_mutex_trylock" || name == "_pthread_mutex_destroy" ||
        name == "_os_unfair_lock_lock" || name == "_os_unfair_lock_unlock" ||
        name == "_memset_pattern16" ||
        name == "___sincosf_stret" || name == "___sincos_stret" ||
        name == "_qsort" || name == "_pthread_rwlock_wrlock" || name == "_vfprintf" ||
        name == "_cos" || name == "_sin" || name == "_sinf" || name == "_pow" ||
        name == "___maskrune" || name == "_isxdigit" || name == "_digittoint") return System;
    if (name == "___cxa_throw" || name == "___cxa_bad_typeid" ||
        name == "__ZNSt9bad_allocC1Ev" || name == "__ZNSt20bad_array_new_lengthC1Ev" ||
        name == "__ZNSt13runtime_errorC2EPKc" ||
        name == "__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEED1Ev" ||
        name == "__ZNSt3__16localeD1Ev" ||
        name == "__ZNSt3__19basic_iosIcNS_11char_traitsIcEEED2Ev" ||
        name == "__ZNSt3__115basic_streambufIcNS_11char_traitsIcEEED2Ev" ||
        name == "__ZNSt3__115__thread_structD1Ev" ||
        name == "__ZNKSt3__120__vector_base_commonILb1EE20__throw_length_errorEv" ||
        name == "__ZNKSt3__121__basic_string_commonILb1EE20__throw_length_errorEv" ||
        name == "__ZNSt3__16chrono12steady_clock3nowEv" ||
        name == "__ZNSt3__16chrono12system_clock11from_time_tEl" ||
        name == "__ZNSt3__16chrono12system_clock9to_time_tERKNS0_10time_pointIS1_NS0_8durationIxNS_5ratioILl1ELl1000000EEEEEEE" ||
        name == "___cxa_free_exception" || name == "___cxa_begin_catch" || name == "___cxa_end_catch" ||
        name == "___cxa_rethrow" ||
        name == "__ZSt9terminatev" || name == "__ZNSt11logic_errorC2EPKc" ||
        name == "__ZNSt3__114basic_iostreamIcNS_11char_traitsIcEEED2Ev" ||
        name == "__ZNSt3__113basic_ostreamIcNS_11char_traitsIcEEED2Ev" ||
        name == "__ZNSt3__119__shared_weak_countD2Ev" ||
        name == "__ZNSt3__19to_stringEi" ||
        name == "__ZNSt3__19to_stringEj" ||
        name == "__ZNSt3__19to_stringEl" ||
        name == "__ZNSt3__1plIcNS_11char_traitsIcEENS_9allocatorIcEEEENS_12basic_stringIT_T0_T1_EEPKS6_RKS9_" ||
        name == "__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEEC1ERKS5_" ||
        name == "__ZnwmSt11align_val_t") return Cxx;
    if (name == "_NSLog") return Foundation;
    if (name == "_CFStringHasPrefix" || name == "_CFStringCreateWithSubstring" ||
        name == "_CFStringGetCharacterAtIndex" || name == "_CFArrayGetValues") return CoreFoundation;
    if (name == "_CGRectGetMinX" || name == "_CGRectGetMinY" ||
        name == "_CGRectGetMaxX" || name == "_CGRectGetMaxY" ||
        name == "_CGRectGetMidX" || name == "_CGRectGetMidY" ||
        name == "_CGRectGetWidth" || name == "_CGRectGetHeight" ||
        name == "_CGRectIsEmpty" || name == "_CGRectIsNull" ||
        name == "_CGRectEqualToRect" || name == "_CGRectIntersection" ||
        name == "_CGRectUnion" || name == "_CGRectInset") return CoreGraphics;
    if (name == "_swift_release_n" || name == "_swift_getErrorValue" ||
        name == "_swift_arrayDestroy" || name == "_swift_arrayInitWithCopy" || name == "_swift_dynamicCastClass" ||
        name == "_swift_dynamicCastObjCClass" || name == "_swift_setDeallocating" ||
        name == "_swift_projectBox" || name == "_swift_unknownObjectWeakAssign" ||
        name == "_swift_isUniquelyReferencedNonObjC_nonNull_bridgeObject" ||
        name == "_swift_isEscapingClosureAtFileLocation" ||
        name == "_swift_getAssociatedConformanceWitness" ||
        name == "_swift_getAssociatedTypeWitness" ||
        name == "_swift_allocError" ||
        name == "_swift_getTypeByMangledNameInContext" ||
        name == "_swift_unexpectedError" ||
        name == "_$ss6HasherV8_combineyys5UInt8VF" || name == "_$ss6HasherV8_combineyys6UInt64VF") return Swift;
    if (name == "_$sSo13os_log_type_ta0A0E5debugABvgZ" ||
        name == "_$sSo13os_log_type_ta0A0E5errorABvgZ") return SwiftOs;
    if (name == "_$sSo17OS_dispatch_queueC8DispatchE4mainABvgZ" ||
        name == "_$s8Dispatch0A3QoSV11unspecifiedACvgZ") return SwiftDispatch;
    if (name == "_$sSS10FoundationE19_bridgeToObjectiveCSo8NSStringCyF" ||
        name == "_$sSi10FoundationE19_bridgeToObjectiveCSo8NSNumberCyF" ||
        name == "_$sSb10FoundationE19_bridgeToObjectiveCSo8NSNumberCyF") return SwiftFoundation;
    if (name == "_$sSS6appendyySSF" || name == "_$ss11_StringGutsV4growyySiF" ||
        name == "_$ss6HasherV8_combineyySuF") return Swift;
    // REG-SWIFT-DICTIONARY-BRIDGE (test_verified_swift_dictionary_bridge):
    // the Swift overlay and the Objective-C Foundation framework are distinct.
    if (name == "_$sSD10FoundationE19_bridgeToObjectiveCSo12NSDictionaryCyF") return SwiftFoundation;
    // REG-MACHO-MEMBER-ABI (test_verified_macho_imports): match the
    // complete overload. An append prefix alone gives no argument count.
    if (name == "__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE6appendEPKc" ||
        name == "__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE6appendEPKcm" ||
        name == "__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE6appendEmc" ||
        name == "__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE6assignEPKc" ||
        name == "__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEEaSERKS5_" ||
        name == "__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE6insertEmPKcm" ||
        name == "__ZNSt3__113basic_ostreamIcNS_11char_traitsIcEEElsEm" ||
        name == "__ZNSt3__119__shared_weak_count14__release_weakEv" ||
        name == "__ZNSt3__15mutex4lockEv" || name == "__ZNSt3__15mutex6unlockEv" ||
        name == "___cxa_allocate_exception" ||
        name == "__ZNSt3__111__call_onceERVmPvPFvS2_E") return Cxx;
    if (name == "_swift_getInitializedObjCClass" || name == "_swift_getObjectType" ||
        name == "_swift_initStaticObject" || name == "_swift_retain_n" ||
        name == "_swift_conformsToProtocol" || name == "_swift_dynamicCast" ||
        name == "_swift_isUniquelyReferenced_nonNull_native" ||
        name == "_swift_getSingletonMetadata" || name == "_swift_getGenericMetadata" || name == "_$sSaMa" ||
        name == "_$ss21_findStringSwitchCase5cases6stringSiSays06StaticB0VG_SStF" ||
        name == "_$ss27_stringCompareWithSmolCheck__9expectingSbs11_StringGutsV_ADs01_G16ComparisonResultOtF" ||
        name == "_swift_updateClassMetadata2" ||
        name == "_$sSqMa" || name == "_$sSDMa" ||
        name == "_$ss25FloatingPointRoundingRuleOMa") return Swift;
    if (name == "_$s10Foundation3URLVMa" || name == "_$s10Foundation4DateVMa" ||
        name == "_$s10Foundation10URLRequestVMa" || name == "_$s10Foundation11JSONEncoderCMa" ||
        name == "_$s10Foundation4UUIDVMa" || name == "_$s10Foundation11JSONDecoderCMa" ||
        name == "_$sSS10FoundationE8EncodingVMa" || name == "_$s10Foundation12CharacterSetVMa" ||
        name == "_$s10Foundation6LocaleVMa") return SwiftFoundation;
    if (name == "_$s8Dispatch0A3QoSVMa" || name == "_$s8Dispatch0A13WorkItemFlagsVMa" ||
        name == "_$sSo17OS_dispatch_queueC8DispatchE20AutoreleaseFrequencyOMa" ||
        name == "_$sSo17OS_dispatch_queueC8DispatchE10AttributesVMa" ||
        name == "_$s8Dispatch0A4TimeVMa") return SwiftDispatch;
    if (name == "_$s9CryptoKit0aB5ErrorOMa") return CryptoKit;
    if (name == "_$s7Network13NWPathMonitorCMa") return SwiftNetwork;
    if (name == "_$sScMMa") return SwiftConcurrency;
    if (name == "_object_getClass" || name == "_objc_opt_class" ||
        name == "_objc_opt_self" || name == "_objc_exception_throw") return Objc;
    if (name == "_NSStringFromClass" || name == "_NSStringFromSelector" ||
        name == "_NSSelectorFromString" || name == "_NSClassFromString" ||
        name == "_NSStringFromProtocol") return Foundation;
    if (name == "_strtol" || name == "_backtrace_symbols" ||
        name == "___darwin_check_fd_set_overflow") return System;
    if (name == "_objc_opt_new" || name == "_objc_opt_isKindOfClass" ||
        name == "_objc_opt_respondsToSelector") return Objc;
    if (name == "_SecTrustEvaluateWithError") return Security;
    if (name == "_NSSearchPathForDirectoriesInDomains") return Foundation;
    if (name == "_CFStringGetCStringPtr" || name == "_CFStringGetLength" ||
        name == "_CFStringGetMaximumSizeForEncoding" || name == "_CFDictionaryGetCount" ||
        name == "_CFDictionaryGetValue" || name == "_CFDictionaryGetKeysAndValues" ||
        name == "_CFArrayGetCount" || name == "_CFArrayGetValues" || name == "_CFNumberGetValue") return CoreFoundation;
    if (name == "_CFRelease") return CoreFoundation;
    if (name == "_CACurrentMediaTime") return QuartzCore;
    if (name == "_SecRandomCopyBytes" || name == "_SecCertificateCreateWithData") return Security;
    // REG-DARWIN-SCALAR-IMPORTS (test_verified_macho_imports): in
    // fixture 4598 X3 holds the option, W4 its size. Require the exact
    // library even for names that also occur in the generic C table.
    if (name == "_getpid" || name == "_fileno" ||
        name == "_raise" || name == "_strcasecmp" ||
        name == "_strrchr" || name == "_write" ||
        name == "_sysconf" || name == "_posix_memalign" ||
        name == "_pthread_attr_init" || name == "_pthread_attr_destroy" ||
        name == "_pthread_attr_setstacksize" || name == "_pthread_mutexattr_init" ||
        name == "_pthread_mutexattr_destroy" || name == "_pthread_mutexattr_settype" ||
        name == "_pthread_mutex_init" || name == "_pthread_create" ||
        name == "_dispatch_after" || name == "_dispatch_group_notify" ||
        name == "_dispatch_barrier_async" || name == "_clock_gettime" ||
        name == "_uname" || name == "__dyld_get_image_name" ||
        name == "__dyld_get_image_vmaddr_slide" || name == "___tolower" ||
        name == "_dladdr" || name == "_backtrace" ||
        name == "_getxattr" || name == "_removexattr" ||
        name == "_sysctl" || name == "_bind" ||
        name == "_connect" || name == "_connectx" || name == "_getsockname" ||
        name == "_setsockopt" || name == "_inet_ntop" ||
        name == "_select") return System;
    if (name == "_objc_getClass") return Objc;
    if (name == "_CFRunLoopGetMain" || name == "_CFRunLoopPerformBlock") return CoreFoundation;
    if (name == "_SecPolicyCreateBasicX509" || name == "_SecItemCopyMatching" ||
        name == "_SecTrustCreateWithCertificates" || name == "_SecTrustSetVerifyDate" ||
        name == "_SecKeyCreateWithData" || name == "_SecKeyCreateEncryptedData") return Security;
    if (name == "_pthread_rwlock_rdlock" || name == "_pthread_rwlock_unlock" ||
        name == "_strncmp" || name == "_strncpy" || name == "_strchr" || name == "___error" ||
        name == "_malloc_size" || name == "_memchr" || name == "_realloc" ||
        name == "_munmap" || name == "_time" || name == "_read" || name == "_close" ||
        name == "_rand" || name == "_dispatch_get_global_queue" || name == "_dispatch_queue_create" ||
        name == "___memset_chk" || name == "_gmtime_r" || name == "_send" || name == "_inet_pton" ||
        name == "_pthread_threadid_np")
      return System;
    // REG-MACHO-FIXED-ABI (test_verified_macho_imports): a guard belongs
    // to libc++ but Darwin's ___cxa_atexit is bound to libSystem.
    if (replaceable_operator(name) || name == "___cxa_guard_acquire" || name == "___cxa_guard_release" ||
        name == "___cxa_guard_abort" || name == "___dynamic_cast" ||
        name == "__ZNSt3__112__next_primeEm" ||
        name == "__ZNSt3__16chrono12system_clock3nowEv") return Cxx;
    if (name == "_alGetError" || name == "_alSourceStop" || name == "_alSourcei" ||
        name == "_alGetSourcei") return OpenAL;
    if (name == "_objc_autoreleasePoolPop" || name == "_objc_autoreleasePoolPush" ||
        name == "_objc_retainAutoreleaseReturnValue" || name == "_objc_unsafeClaimAutoreleasedReturnValue" ||
        name == "_objc_alloc_init" || name == "_objc_allocWithZone" ||
        name == "_objc_begin_catch" || name == "_objc_end_catch" || name == "_objc_moveWeak" ||
        name == "_objc_terminate") return Objc;
    if (name == "_swift_errorRetain" || name == "_swift_errorRelease" ||
        name == "_swift_weakInit" || name == "_swift_weakLoadStrong" || name == "_swift_weakDestroy" ||
        name == "_swift_unknownObjectWeakInit" || name == "_swift_unknownObjectWeakLoadStrong" ||
        name == "_swift_unknownObjectWeakCopyAssign" || name == "_swift_bridgeObjectRetain_n" ||
        name == "_swift_bridgeObjectRelease_n" || name == "_swift_getEnumCaseMultiPayload" ||
        name == "_swift_storeEnumTagMultiPayload" || name == "_swift_getEnumTagSinglePayloadGeneric" ||
        name == "_swift_storeEnumTagSinglePayloadGeneric" || name == "_swift_once" ||
        name == "__swift_stdlib_reportUnimplementedInitializer") return Swift;
    if (name == "___cxa_atexit" || name == "__Block_copy" || name == "__Block_release" ||
        name == "__Block_object_dispose" || name == "_dispatch_sync" || name == "_dispatch_once" ||
        name == "_dispatch_time" || name == "_dispatch_block_create" || name == "_dispatch_block_wait" ||
        name == "_atoi" || name == "_atof" || name == "___toupper" ||
        name == "_dlopen" || name == "_dlclose" || name == "_dlsym" || name == "___memcpy_chk" ||
        name == "_memmem" || name == "__dyld_get_image_header" || name == "__dyld_image_count") return System;
    // REG-MACHO-RUNTIME-ARGS (test_verified_macho_imports): BL _memcpy
    // needs X0..X2 from libSystem. Neither the same name in another dylib
    // nor an arbitrary objc_ or swift_ prefix establishes a prototype.
    if (name == "_objc_storeStrong" || name == "_objc_loadWeakRetained" ||
        name == "_objc_release" || name == "_objc_lookUpClass" || name == "_sel_registerName" || name == "_objc_retain" || name == "_objc_alloc" ||
        name == "_objc_retainBlock" || name == "_objc_autoreleaseReturnValue" ||
        name == "_objc_retainAutoreleasedReturnValue" || name == "_objc_retainAutorelease" ||
        name == "_objc_autorelease" || name == "_objc_enumerationMutation" ||
        name == "_objc_copyWeak" || name == "_objc_initWeak" || name == "_objc_storeWeak" ||
        name == "_objc_destroyWeak" || name == "_objc_sync_enter" || name == "_objc_sync_exit") return Objc;
    if (name == "_swift_getWitnessTable" || name == "_swift_bridgeObjectRelease" ||
        name == "_swift_bridgeObjectRetain" || name == "_swift_retain" || name == "_swift_release" ||
        name == "_swift_unknownObjectRetain" || name == "_swift_unknownObjectRelease" ||
        name == "_swift_allocObject" || name == "_swift_deallocObject" ||
        name == "_swift_deallocClassInstance" || name == "_swift_beginAccess" ||
        name == "_swift_endAccess") return Swift;
    if (name == "_printf" || name == "_sscanf" || name == "_snprintf" || name == "_fprintf" ||
        name == "_sprintf" || name == "_asprintf" || name == "___stack_chk_fail" || name == "__Unwind_Resume" || name == "___assert_rtn" ||
        name == "_dispatch_async" || name == "_malloc" || name == "_calloc" || name == "_free" ||
        name == "_bzero" || name == "_memcpy" || name == "_memmove" || name == "_memset" ||
        name == "_memcmp" || name == "_strcmp" || name == "_strlen") return System;
    return Other;
  }

  bool corroborated(uint32_t index, uint32_t slot, Library lib, StringView name, uint32_t ordinal) const {
    // REG-MACHO-DELETE-BIND: global new/delete may use WEAK_LOOKUP (-3).
    // Require both indirect entries to name the same undefined external
    // with a libc++ ordinal. Never take a special ordinal as a dylib index.
    // REG-MACHO-FIXED-ABI: do not extend this exception to a weak
    // ___cxa_guard_acquire, even with a matching libc++ nlist entry.
    const bool replaceable = ordinal == 0xfd && lib == Cxx && replaceable_operator(name);
    if (!replaceable && (ordinal > 0xf0 || libraries_[ordinal] != lib)) return false;
    if (!ranges_[Symbols].size) return !replaceable;
    const uint64_t a = uint64_t(stub_index_) + index, b = uint64_t(got_index_) + slot;
    if (b >= ranges_[Indirect].size / 4) return false;
    const auto symbol = u32(part_[Indirect] + 4 * b);
    if (symbol >= ranges_[Symbols].size / 16) return false;
    // __objc_stubs has no indirect-symbol index. Its X16 load still
    // requires the GOT's own symbol and the exact libobjc chained bind.
    if (index != UINT32_MAX && (a == b || a >= ranges_[Indirect].size / 4 ||
        symbol != u32(part_[Indirect] + 4 * a))) return false;
    const auto* entry = part_[Symbols] + 16 * symbol;
    if (entry[4] != 1 || entry[5] || u64(entry + 8) || entry[7] > 0xf0 ||
        libraries_[entry[7]] != lib || (!replaceable && entry[7] != ordinal)) return false;
    const auto pos = u32(entry);
    if (pos >= ranges_[Strings].size) return false;
    const auto* str = part_[Strings] + pos;
    return !*str || text(str, ranges_[Strings].size - pos) == name;
  }

  void resolve(Row& row) const {
    const auto delta = uint32_t(row.target - stubs_);
    const auto* p = part_[Stubs] + delta;
    if (u32(p + 8) == 0xd61f0200)
      resolve_got(row, load(row.target, p, 16), delta / 12);
  }

  static uint64_t load(uint64_t pc, const uint8_t* p, uint32_t reg) {
    const auto adrp = u32(p), ldr = u32(p + 4);
    if ((adrp & 0x9f00001f) != (0x90000000 | reg) ||
        (ldr & 0xffc003ff) != (0xf9400000 | (reg << 5) | reg)) return 0;
    const auto imm = ((adrp >> 29) & 3) | ((adrp >> 3) & 0x1ffffc);
    const int64_t displacement = (int64_t(imm ^ 0x100000) - 0x100000) * 4096 +
                                 ((ldr >> 10) & 0xfff) * 8;
    const uint64_t page = pc & ~4095ull;
    const uint64_t addr = page + displacement;
    return (displacement < 0 ? addr > page : addr < page) ? 0 : addr;
  }

  // REG-MACHO-PRINTF (wasm-first-migration): Darwin places both optional
  // arguments at SP. Require a single use of this stub and an uninterrupted
  // STP; ADRP X0; ADD X0; BL. Otherwise a target-wide prototype is unsafe.
  static uint64_t literal(Caller c, uint32_t i, uint32_t reg) {
    DecInsn d{};
    const auto add = c.words[i + 1];
    if ((c.words[i] & 0x9f00001f) != (0x90000000 | reg) ||
        (add & 0xffc003ff) != (0x91000000 | reg << 5 | reg) ||
        !decode_arm64_word(c.words[i], c.base + i * 4, c.base, c.count, &d)) return 0;
    return d.target_addr + ((add >> 10) & 4095);
  }

  uint32_t printf_inputs(Row& row, Caller c, const uint8_t* bytes, uint32_t length,
                         uint32_t limit, Range* extra) const {
    if (!c.words || c.count < 4 || c.count > 256 || !literals_.size ||
        !fits(c.base, 4 * c.count, UINT64_MAX)) return 0;
    const auto* w = c.words;
    uint32_t call = 0, branch = 0;
    Range table{};
    bool entry[256]{};
    for (uint32_t i = 0; i < c.count; ++i) {
      DecInsn d{};
      if (!decode_arm64_word(w[i], c.base + 4 * i, c.base, c.count, &d)) return 0;
      if (d.kind >= DEC_B && d.kind <= DEC_BL) {
        if (d.target_addr == row.target) {
          if (call || i < 3 || d.kind != DEC_BL) return 0;
          call = i;
        }
        if (d.target_idx < c.count) entry[d.target_idx] = true;
      } else if (d.kind == DEC_BR) {
        // A bounded unsigned byte switch may jump past the pair store.
        // Check the guard, address calculation AND every table destination.
        if (branch || i < 9 || w[i] != 0xd61f0140 || (w[i-9] & 0xfffc03ff) != 0x7100003f ||
            (w[i-8] & 0xff00001f) != 0x54000008 || w[i-7] != 0xaa0003f3 ||
            w[i-6] != 0x2a0103e8 || w[i-3] != 0x1000008a || w[i-2] != 0x3868692b ||
            w[i-1] != 0x8b0b094a) return 0;
        const auto addr = literal(c, i-5, 9) - image_;
        const uint32_t n = 1 + ((w[i-9] >> 10) & 255);
        if (addr < constants_.offset || !fits(addr - constants_.offset, n, constants_.size)) return 0;
        table = {uint32_t(addr), n};
        branch = i;
      }
    }
    if (!call || (w[call-3] & 0xffff83e0) != 0xa90003e0) return 0;
    const auto addr = literal(c, call-2, 0) - image_;
    if (addr < literals_.offset || addr - literals_.offset >= literals_.size) return 0;
    const uint32_t available = literals_.size - uint32_t(addr - literals_.offset);
    const Range string{uint32_t(addr), available < 96 ? available : 96};
    const auto total = string.size + table.size;
    if (total > limit) return 0;
    if (extra && !length) {
      extra[0] = string;
      extra[1] = table;
      return total;
    }
    if (extra || length != total) return 0;
    for (uint32_t i = 0; i < table.size; ++i) {
      const uint32_t dest = branch + 1 + bytes[string.size + i];
      if (dest >= c.count) return total;
      entry[dest] = true;
    }
    if (branch) for (uint32_t i = branch-8; i <= branch; ++i) if (entry[i]) return total;
    if (entry[call-2] || entry[call-1] || entry[call]) return total;
    const auto fmt = text(bytes, string.size);
    char spec[2]{};
    uint32_t count = 0;
    for (uint32_t i = 0; i < fmt.size(); ++i) {
      if (fmt[i] != '%') continue;
      if (++i == fmt.size()) return total;
      if (fmt[i] == '%') continue;
      if (count == 2 || (fmt[i] != 's' && fmt[i] != 'd')) return total;
      spec[count++] = fmt[i];
    }
    if (count == 2 && spec[0] == 's') {
      row.length = sizeof("_printf") - 1;
      row.format_arg = spec[1];
    }
    return total;
  }


  // Static __DATA_CONST,__cfstring format proof for _NSLog (Darwin ARM64 variadic).
  // Strictly fail-closed: requires constant UTF-8 CFString (flags == 0x7c8),
  // non-bound __TEXT,__cstring payload, and only %%, %@, %s, %d, %ld specifiers.
  uint32_t nslog_inputs(const Row& row, Caller c, const uint8_t* bytes, uint32_t length,
                        uint32_t limit, Range* extra, DirectDispatchProto* out_protos,
                        uint32_t max_out_protos, uint32_t* out_proto_count) const {
    if (!c.words || c.count < 3u || !cfstrings_.size || !literals_.size ||
        !fits(c.base, 4ull * c.count, UINT64_MAX)) return 0u;
    struct NslogSite {
      uint64_t call_pc;
      uint32_t cf_file_off;
      uint32_t str_file_off;
      uint32_t str_len;
      bool cf_valid;
    };
    NslogSite sites[max_direct_dispatch_sites]{};
    uint32_t ns = 0u;
    const uint32_t* w = c.words;
    for (uint32_t i = 2u; i < c.count && ns < max_direct_dispatch_sites; ++i) {
      DecInsn d{};
      if (!decode_arm64_word(w[i], c.base + uint64_t(i) * 4u, c.base, c.count, &d)) continue;
      if (d.kind != DEC_BL || d.target_addr != row.target) continue;
      uint64_t cf_va = 0u;
      uint32_t cf_def_idx = 0u;
      bool x0_clobbered = false;
      const uint32_t lo = (i > 8u) ? (i - 8u) : 0u;
      for (uint32_t k = i; k > lo; --k) {
        const uint32_t idx = k - 1u;
        const uint32_t ins = w[idx];
        DecInsn kd{};
        if (!decode_arm64_word(ins, c.base + uint64_t(idx) * 4u, c.base, c.count, &kd)) break;
        if (kd.kind == DEC_B || kd.kind == DEC_BL || kd.kind == DEC_B_COND ||
            kd.kind == DEC_CBZ || kd.kind == DEC_CBNZ || kd.kind == DEC_TBZ || kd.kind == DEC_TBNZ ||
            kd.kind == DEC_BR || kd.kind == DEC_BLR || kd.kind == DEC_RET) break;
        if ((ins & 0xff8003ffu) == 0x91000000u && idx > 0u) {
          const uint32_t prev = w[idx - 1u];
          if ((prev & 0x9f00001fu) == 0x90000000u) {
            const uint64_t va = literal(c, idx - 1u, 0u);
            if (va >= cfstring_va_ && va - cfstring_va_ + 32u <= cfstrings_.size &&
                ((va - cfstring_va_) & 31u) == 0u) {
              cf_va = va;
              cf_def_idx = idx - 1u;
            }
          }
          break;
        }
        if (kd.kind != DEC_MEM_STORE && kd.kind != DEC_STP && kd.kind != DEC_NOP &&
            kd.kind != DEC_CCMP_IMM && kd.kind != DEC_CCMP_REG &&
            !(kd.flags & DEC_FLAG_FP_SIMD) && kd.rd == 0u) {
          x0_clobbered = true;
          break;
        }
      }
      if (!cf_va || x0_clobbered) continue;
      // Reject if any branch in the caller targets inside (cf_def_idx, i].
      const uint64_t span_lo = c.base + uint64_t(cf_def_idx + 1u) * 4u;
      const uint64_t span_hi = c.base + uint64_t(i) * 4u;
      bool has_inner_branch_target = false;
      for (uint32_t bi = 0u; bi < c.count; ++bi) {
        DecInsn bd{};
        if (!decode_arm64_word(w[bi], c.base + uint64_t(bi) * 4u, c.base, c.count, &bd)) continue;
        if ((bd.kind == DEC_B || bd.kind == DEC_B_COND || bd.kind == DEC_CBZ ||
             bd.kind == DEC_CBNZ || bd.kind == DEC_TBZ || bd.kind == DEC_TBNZ) &&
            bd.target_addr >= span_lo && bd.target_addr <= span_hi) {
          has_inner_branch_target = true;
          break;
        }
      }
      if (has_inner_branch_target) continue;
      sites[ns++] = NslogSite{c.base + uint64_t(i) * 4u,
                              cfstrings_.offset + uint32_t(cf_va - cfstring_va_), 0u, 0u, false};
    }
    if (!ns) return 0u;

    Pages p{bytes, length, limit, extra};
    for (uint32_t i = 0u; i < ns; ++i) {
      if (!p.add(sites[i].cf_file_off, 32u)) return 0u;
      if (p.num - p.start >= batch && !p.ready()) return extra ? p.request : p.used;
    }
    if (!p.ready()) return extra ? p.request : p.used;

    for (uint32_t i = 0u; i < ns; ++i) {
      const uint8_t* cf = p.at(sites[i].cf_file_off, 32u);
      if (!cf) continue;
      const uint64_t flags = u64(cf + 8u);
      const uint64_t sptr = u64(cf + 16u);
      const uint64_t slen = u64(cf + 24u);
      if (flags != 0x7c8ull || slen > 256ull || (sptr >> 63) != 0ull) continue;
      uint64_t rel = 0u;
      if ((sptr & 0x8007fff000000000ull) == 0u) {
        rel = sptr & 0xfffffffffull;
      } else if (sptr >= image_) {
        rel = sptr - image_;
      } else {
        continue;
      }
      if (rel < literals_.offset || rel - literals_.offset >= literals_.size) continue;
      if (!fits(rel - literals_.offset, slen + 1ull, literals_.size)) continue;
      sites[i].str_file_off = uint32_t(rel);
      sites[i].str_len = uint32_t(slen);
      sites[i].cf_valid = true;
      if (!p.add(sites[i].str_file_off, sites[i].str_len + 1u)) return 0u;
      if (p.num - p.start >= batch && !p.ready()) return extra ? p.request : p.used;
    }
    if (!p.ready()) return extra ? p.request : p.used;
    if (extra) return 0u;

    if (out_protos && out_proto_count) {
      using namespace hex_known_sigs;
      for (uint32_t i = 0u; i < ns; ++i) {
        if (!sites[i].cf_valid || *out_proto_count >= max_out_protos) continue;
        const uint8_t* fmt = p.at(sites[i].str_file_off, sites[i].str_len + 1u);
        if (!fmt || fmt[sites[i].str_len] != 0u) continue;
        bool bad = false;
        uint8_t kinds[HEX_USER_CTX_MAX_CALL_PROTO_ARGS]{};
        kinds[0] = PK_PTR;
        uint8_t argc = 1u;
        for (uint32_t k = 0u; k < sites[i].str_len; ++k) {
          if (fmt[k] == 0u) { bad = true; break; }
          if (fmt[k] != '%') continue;
          if (++k >= sites[i].str_len) { bad = true; break; }
          if (fmt[k] == '%') continue;
          if (argc >= HEX_USER_CTX_MAX_CALL_PROTO_ARGS) { bad = true; break; }
          if (fmt[k] == '@' || fmt[k] == 's') {
            kinds[argc++] = PK_PTR;
          } else if (fmt[k] == 'd') {
            kinds[argc++] = PK_INT;
          } else if (fmt[k] == 'l' && k + 1u < sites[i].str_len && fmt[k + 1u] == 'd') {
            ++k;
            kinds[argc++] = PK_LONG;
          } else {
            bad = true;
            break;
          }
        }
        if (bad) continue;
        auto& dp = out_protos[(*out_proto_count)++];
        dp = DirectDispatchProto{};
        dp.pc = sites[i].call_pc;
        dp.target = row.target;
        dp.is_super2 = false;
        dp.is_verified_nslog = true;
        dp.argc = argc;
        dp.ret_kind = RET_VOID;
        dp.proto_flags = 0u;
        for (uint8_t a = 0u; a < argc; ++a) dp.arg_kinds[a] = kinds[a];
      }
    }
    return p.used;
  }

  void resolve_got(Row& row, uint64_t addr, uint32_t stub_id) const {
    if (addr < got_ || addr >= got_end_) return;
    const auto offset = uint32_t(addr - data_);
    if (!bound(got_chain_, part_[Pointers], 0, offset)) return;
    const auto word = u64(part_[Pointers] + offset);
    const auto index = uint32_t(word & 0xffffff);
    if (!(word >> 63) || (word & 0x0007ffffff000000ull) || index >= count_) return;
    const auto* fixes = part_[Fixups];
    const auto bind = u32(fixes + imports_ + index * 4);
    const auto start = names_ + (bind >> 9);
    if (start >= ranges_[Fixups].size) return;
    const auto name = text(fixes + start, ranges_[Fixups].size - start);
    if ((bind & 0x100) && !allowed_weak_import(name)) return;
    const auto lib = stub_id == UINT32_MAX ? (name == "_objc_msgSend" ? Objc : Other) : provider(name);
    if (lib == Other || !corroborated(stub_id, uint32_t((addr - got_) / 8), lib, name, bind & 255)) return;
    row.strong_objc = lib == Objc && direct_library_[bind & 255];
    row.offset = ranges_[Fixups].offset + start;
    row.length = uint32_t(name.size());
  }
  // REG-MACHO-LARGE-CALLER (wasm-first-migration): 33 distinct sends
  // need a second batch. Keep the 33-pair ABI. Only stop on a complete
  // batch boundary, skipping ranges that supplied no bytes. A caller
  // cannot resume inside a stub or a name by truncating its payload.
  static uint32_t request_batch(const Range* plan, uint32_t count, uint32_t consumed, Range* extra) {
    if (!extra) return 0;
    for (uint32_t start = 0; start < count; start += batch) {
      const uint32_t n = count - start < batch ? count - start : batch;
      uint32_t bytes = start ? 0 : plan[0].size;
      for (uint32_t j = 1; j <= n; ++j) bytes += plan[start + j].size;
      if (consumed >= bytes) {
        consumed -= bytes;
        continue;
      }
      if (consumed) return 0;
      if (!start) extra[0] = plan[0];
      hex::mem_copy(extra + 1, plan + start + 1, n * sizeof(Range));
      return bytes;
    }
    return 0;
  }

  // REG-OBJC-ADJACENT-FACTORY (sdk_class_methods): at 0x100edb988,
  // +dictionary in a 395-word caller has a complete ADRP/LDR/BL setup.
  // No values flow into this triple. Check every edge, including backward
  // ones, before relying on either of the first two instructions. This
  // proves only the receiver of a nullary SDK send, never a later use.
  static constexpr uint32_t factory_words = 1024;
  static uint64_t adjacent_factory(Caller c, uint64_t target, bool allow_arg_setup = false) {
    if (c.count > factory_words) return 0;
    constexpr uint8_t entry = 1, send = 2;
    uint8_t marks[factory_words]{};
    for (uint32_t i = 0; i < c.count; ++i) {
      const auto w = c.words[i];
      // A64 branches, exceptions and system instructions. Reject indirect
      // transfers and unknown encodings in this group, including BLR.
      if ((w & 0x1c000000u) != 0x14000000u || w == 0xd503201fu || w == 0xd65f03c0u) continue;
      const auto pc = c.base + 4 * i;
      DecInsn d{};
      if (!decode_arm64_word(w, pc, c.base, c.count, &d)) return 0;
      // REG-OBJC-FACTORY-BRK (sdk_class_methods): BRK #1 at 0x100cd4c0c
      // terminates its block in SSA and has no edge into a receiver setup.
      // Still scan the rest of the caller, including backward branches.
      if (d.kind == DEC_TRAP && d.subop == TRAP_BRK) continue;
      if (d.kind != DEC_BL && d.kind != DEC_B && d.kind != DEC_B_TAIL && d.kind != DEC_B_COND &&
          d.kind != DEC_CBZ && d.kind != DEC_CBNZ && d.kind != DEC_TBZ && d.kind != DEC_TBNZ) return 0;
      if (d.imm_s < 0 ? d.target_addr > pc : d.target_addr < pc) return 0;
      if (d.kind == DEC_BL || d.kind == DEC_B_TAIL) {
        if (d.kind == DEC_BL && d.target_idx != kInvalidTargetIdx) return 0;
        if (d.target_addr == target) marks[i] |= send;
        else if (d.kind == DEC_B_TAIL && d.target_idx < c.count) marks[d.target_idx] |= entry;
      } else if (d.target_addr == target) return 0;
      else if (d.target_idx < c.count) marks[d.target_idx] |= entry;
      else return 0;
    }
    const auto is_arg_setup = [&](uint32_t w, uint64_t pc) {
      DecInsn d{};
      if (!decode_arm64_word(w, pc, c.base, c.count, &d)) return false;
      // Only allow pure register/immediate writes to X2..X4 (or W2..W4)
      // that cannot touch X0, X1, SP, memory, flags, or control flow.
      if (d.rd >= 2 && d.rd <= 4) {
        if ((w & 0x7fe0ffe0u) == 0x2a0003e0u) return true; // MOV Xd/Wd, Xm/Wm
        if (d.kind == DEC_MOVZ || d.kind == DEC_MOVN) return true;
        if (d.kind == DEC_ADD_IMM || d.kind == DEC_ADRP) return true;
      }
      return false;
    };
    uint64_t common = 0;
    for (uint32_t i = 0; i < c.count; ++i) {
      if (!(marks[i] & send)) continue;
      if (i < 2 || (marks[i] & entry)) return 0;
      uint32_t ldr_idx = i - 1;
      uint32_t skipped = 0;
      while (allow_arg_setup && skipped < 2 && ldr_idx >= 1 &&
             (c.words[ldr_idx] & 0xffc0001fu) != 0xf9400000u) {
        if (marks[ldr_idx] & entry) return 0;
        if (!is_arg_setup(c.words[ldr_idx], c.base + 4 * ldr_idx)) return 0;
        --ldr_idx;
        ++skipped;
      }
      if (ldr_idx < 1 || (marks[ldr_idx] & entry)) return 0;
      const auto pc = c.base + 4 * (ldr_idx - 1);
      const auto load = c.words[ldr_idx];
      DecInsn page{};
      if (!decode_arm64_word(c.words[ldr_idx - 1], pc, c.base, c.count, &page) ||
          page.kind != DEC_ADRP || page.rd >= 31 ||
          (load & 0xffc003ffu) != (0xf9400000u | (uint32_t(page.rd) << 5))) return 0;
      if (page.imm_s < 0 ? page.target_addr > (pc & ~4095ull) : page.target_addr < (pc & ~4095ull)) return 0;
      const auto offset = uint64_t((load >> 10) & 4095) * 8;
      if (page.target_addr > UINT64_MAX - offset) return 0;
      const auto slot = page.target_addr + offset;
      if (!slot || (common && common != slot)) return 0;
      common = slot;
    }
    return common;
  }

  // REG-OBJC-SDK-CLASS (test_objc_dispatch_display_native): a target-wide signature
  // is valid only if every direct BL / tail B uses the same classref. For example,
  // two arrayWithCapacity: sends can reload X0 from the page held in X23.
  // A CBZ into the second setup, a different slot, an unmodeled write or
  // an indirect edge must not inherit the first send's declaration.
  static uint64_t class_receiver(Caller c, uint64_t target, uint32_t argc, uint32_t gp_required = UINT32_MAX) {
    constexpr uint32_t max_words = 8192;
    if (c.count > max_words || argc < 2 || argc > HEX_USER_CTX_MAX_CALL_PROTO_ARGS) return 0;
    uint64_t pages[31]{}, slots[31]{}, common = 0;
    uint32_t args = 0;
    uint64_t entry[max_words / 64]{};
    auto mark_entry = [&](uint32_t idx) { entry[idx >> 6] |= uint64_t(1) << (idx & 63); };
    auto is_entry = [&](uint32_t idx) { return (entry[idx >> 6] & (uint64_t(1) << (idx & 63))) != 0; };
    const uint32_t required = gp_required == UINT32_MAX
        ? (argc <= HEX_USER_CTX_MAX_CALL_PROTO_ARGS ? ((1u << (argc - 2u)) - 1u) : 0u) : gp_required;

    // Pass 1: validate every instruction and mark all internal branch targets.
    // Fail closed on undecoded instructions, indirect branches, or unexpected
    // branches to the target address. Also collect basic block leaders for CFG
    // must-dataflow.
    auto mark_leader = [&](uint32_t idx) {
      if (idx < c.count) mark_entry(idx);
    };
    mark_leader(0);
    for (uint32_t i = 0; i < c.count; ++i) {
      const auto pc = c.base + 4 * i;
      const auto w = c.words[i];
      DecInsn d{};
      if (!decode_arm64_word(w, pc, c.base, c.count, &d)) return 0;
      if (d.kind == DEC_BR || d.kind == DEC_BLR) return 0;
      if (d.kind == DEC_BL || d.kind == DEC_B_TAIL) {
        if (d.target_idx == kInvalidTargetIdx &&
            (d.imm_s < 0 ? d.target_addr > pc : d.target_addr < pc)) return 0;
        if (d.kind == DEC_B_TAIL) {
          if (d.target_idx < c.count) mark_leader(d.target_idx);
          mark_leader(i + 1);
        }
        continue;
      }
      if (d.kind == DEC_B || d.kind == DEC_B_COND ||
          d.kind == DEC_CBZ || d.kind == DEC_CBNZ ||
          d.kind == DEC_TBZ || d.kind == DEC_TBNZ) {
        if (d.target_addr == target) return 0;
        if (d.target_idx >= c.count) return 0;
        mark_leader(d.target_idx);
        mark_leader(i + 1);
        continue;
      }
      if (d.kind == DEC_RET) {
        if (d.rn != 30) return 0;
        mark_leader(i + 1);
        continue;
      }
      if (d.kind == DEC_TRAP) {
        mark_leader(i + 1);
        continue;
      }
    }

    // Build basic block table from leader bits.
    constexpr uint32_t kMaxBB = 1024;
    uint16_t bb_start[kMaxBB]{};
    uint32_t num_bb = 0;
    bool use_cfg = true;
    for (uint32_t i = 0; i < c.count; ++i) {
      if (!is_entry(i)) continue;
      if (num_bb >= kMaxBB) { use_cfg = false; break; }
      bb_start[num_bb++] = uint16_t(i);
    }

    auto find_bb = [&](uint32_t idx) -> uint32_t {
      uint32_t lo = 0, hi = num_bb;
      while (lo + 1 < hi) {
        const uint32_t mid = (lo + hi) >> 1;
        if (bb_start[mid] <= idx) lo = mid;
        else hi = mid;
      }
      return lo;
    };

    // Value interning for compact per-block must-dataflow states.
    uint64_t vals[256]{};
    uint32_t nvals = 1; // 0 = unknown
    auto intern = [&](uint64_t v) -> uint8_t {
      if (!v) return 0;
      for (uint32_t k = 1; k < nvals; ++k) if (vals[k] == v) return uint8_t(k);
      if (nvals >= 256) return 0;
      vals[nvals] = v;
      return uint8_t(nvals++);
    };

    struct BbState {
      uint8_t page[31];
      uint8_t slot[31];
      uint8_t args;
      uint8_t visited;
    };

    auto apply_insn = [&](uint32_t i, uint8_t page[31], uint8_t slot[31], uint8_t& args,
                          uint64_t* target_slot, bool check_target) -> bool {
      const auto pc = c.base + 4 * i;
      const auto w = c.words[i];
      DecInsn d{};
      if (!decode_arm64_word(w, pc, c.base, c.count, &d)) return false;
      auto clear_reg = [&](uint32_t r) {
        if (r >= 31) return;
        page[r] = 0;
        slot[r] = 0;
        if (r >= 2 && r <= 4) args &= uint8_t(~(1u << (r - 2)));
      };
      if (d.kind == DEC_B || d.kind == DEC_B_COND || d.kind == DEC_CBZ || d.kind == DEC_CBNZ ||
          d.kind == DEC_TBZ || d.kind == DEC_TBNZ || d.kind == DEC_RET || d.kind == DEC_TRAP) {
        return true;
      }
      if (d.kind == DEC_SVC) {
        for (uint32_t r = 0; r < 19; ++r) { page[r] = 0; slot[r] = 0; }
        args = 0;
        return true;
      }
      if (d.kind == DEC_BL || d.kind == DEC_B_TAIL) {
        if (check_target && d.target_addr == target) {
          if (!slot[0] || (args & required) != required) return false;
          const uint64_t s = vals[slot[0]];
          if (!s || (*target_slot && *target_slot != s)) return false;
          *target_slot = s;
        }
        if (d.kind == DEC_BL) {
          for (uint32_t r = 0; r < 19; ++r) { page[r] = 0; slot[r] = 0; }
          page[30] = 0;
          slot[30] = 0;
          args = 0;
        }
        return true;
      }
      if (d.kind == DEC_STP) {
        if (d.rn < 31 && ((w >> 23) & 3u) != 2u) clear_reg(d.rn);
        return true;
      }
      if (d.kind == DEC_LDP) {
        clear_reg(d.rd);
        clear_reg(d.rm);
        if (d.rn < 31 && ((w >> 23) & 3u) != 2u) clear_reg(d.rn);
        return true;
      }
      if (d.kind == DEC_MEM_STORE) {
        // Unsigned-offset load/store ((w & 0x3b000000) == 0x39000000) does not write back d.rn.
        if (d.rn < 31 && (w & 0x3b000000u) != 0x39000000u) clear_reg(d.rn);
        return true;
      }
      // FP/SIMD instructions whose destination is a V-register (not a GP register)
      // must not clear X[d.rd] (e.g. LDR d0, [x8, #off] or FMOV d0, #imm before
      // +numberWithDouble: must preserve the NSNumber classref in X0).
      if (d.flags & DEC_FLAG_FP_SIMD) {
        if (d.kind == DEC_FP_BINOP || d.kind == DEC_FP_MADD || d.kind == DEC_FP_UNOP ||
            d.kind == DEC_FP_CVT || d.kind == DEC_FP_CMP || d.kind == DEC_FP_CCMP ||
            d.kind == DEC_FP_CSEL || d.kind == DEC_SIMD_BINOP || d.kind == DEC_SIMD_UNOP ||
            d.kind == DEC_SIMD_DUP || d.kind == DEC_SIMD_MOVI || d.kind == DEC_SIMD_LANE ||
            d.kind == DEC_SIMD_TBL) {
          return true;
        }
        if (d.kind == DEC_FP_MOV &&
            ((w & 0x5f201c00u) == 0x1e201000u || (w & 0x5f3ffc00u) == 0x1e204000u ||
             (w & 0x5f3ffc00u) == 0x1e270000u)) {
          return true;
        }
        if (d.kind == DEC_MEM_LOAD && (w & 0x3f000000u) == 0x3d000000u) {
          return true;
        }
      }
      // SUB SP,SP,#imm and ADD SP,SP,#imm change no GP argument or saved page register.
      if ((w & 0xbf8003ffu) == 0x910003ffu) return true;
      if (d.rd >= 31) return true;
      uint8_t new_page = 0;
      uint8_t new_slot = 0;
      if (d.rd >= 2 && d.rd <= 4) args &= uint8_t(~(1u << (d.rd - 2)));
      if (d.kind == DEC_ADRP) {
        if (d.imm_s < 0 ? d.target_addr > (pc & ~4095ull) : d.target_addr < (pc & ~4095ull)) return false;
        new_page = intern(d.target_addr);
      } else if ((w & 0xffc00000u) == 0xf9400000u) {
        if (d.rd >= 2 && d.rd <= 4) args |= uint8_t(1u << (d.rd - 2));
        if (d.rn < 31 && page[d.rn]) {
          const uint64_t paddr = vals[page[d.rn]];
          const auto delta = uint64_t((w >> 10) & 4095) * 8;
          if (paddr > UINT64_MAX - delta) return false;
          new_slot = intern(paddr + delta);
        }
      } else if ((w & 0x7fe0ffe0u) == 0x2a0003e0u) { // MOV Xd/Wd, Xm/Wm
        if (d.rd >= 2 && d.rd <= 4) args |= uint8_t(1u << (d.rd - 2));
        if ((w & 0xffe0ffe0u) == 0xaa0003e0u && d.rm < 31) {
          new_page = page[d.rm];
          new_slot = slot[d.rm];
        }
      } else if (d.kind == DEC_MOVZ || d.kind == DEC_MOVN || d.kind == DEC_MOVK ||
                 d.kind == DEC_ADD_IMM || d.kind == DEC_SUB_IMM ||
                 d.kind == DEC_MEM_LOAD) {
        if (d.rd >= 2 && d.rd <= 4) args |= uint8_t(1u << (d.rd - 2));
      }
      page[d.rd] = new_page;
      slot[d.rd] = new_slot;
      return true;
    };

    if (!use_cfg) {
      // Conservative linear fallback for functions exceeding kMaxBB blocks.
      uint8_t page[31]{}, slot[31]{}, args_b = 0;
      uint64_t out_common = 0;
      for (uint32_t i = 0; i < c.count; ++i) {
        if (is_entry(i)) {
          for (uint32_t r = 0; r < 31; ++r) { page[r] = 0; slot[r] = 0; }
          args_b = 0;
        }
        const auto w = c.words[i];
        DecInsn d{};
        if (!decode_arm64_word(w, c.base + 4 * i, c.base, c.count, &d)) return 0;
        if (d.kind == DEC_B || d.kind == DEC_TRAP) {
          for (uint32_t r = 0; r < 31; ++r) { page[r] = 0; slot[r] = 0; }
          args_b = 0;
          continue;
        }
        if (d.kind == DEC_RET) {
          if (i + 1 == c.count) return out_common;
          for (uint32_t r = 0; r < 31; ++r) { page[r] = 0; slot[r] = 0; }
          args_b = 0;
          continue;
        }
        if (!apply_insn(i, page, slot, args_b, &out_common, true)) return 0;
        if (d.kind == DEC_B_TAIL) {
          if (i + 1 == c.count) return out_common;
          for (uint32_t r = 0; r < 31; ++r) { page[r] = 0; slot[r] = 0; }
          args_b = 0;
        }
      }
      return out_common;
    }

    // Pass 2: worklist fixed-point CFG must-dataflow (intersection at merge points).
    BbState in_st[kMaxBB]{};
    uint16_t wl[kMaxBB]{};
    uint8_t in_wl[kMaxBB]{};
    uint32_t wl_head = 0, wl_tail = 0, wl_count = 0;
    auto push_wl = [&](uint32_t bb) {
      if (in_wl[bb] || wl_count >= kMaxBB) return;
      wl[wl_tail] = uint16_t(bb);
      wl_tail = (wl_tail + 1u) % kMaxBB;
      in_wl[bb] = 1;
      ++wl_count;
    };
    in_st[0].visited = 1;
    push_wl(0);
    auto merge_into = [&](uint32_t dst_bb, const BbState& out) {
      auto& dst = in_st[dst_bb];
      if (!dst.visited) {
        dst = out;
        dst.visited = 1;
        push_wl(dst_bb);
        return;
      }
      bool ch = false;
      for (uint32_t r = 0; r < 31; ++r) {
        if (dst.page[r] != out.page[r]) { dst.page[r] = 0; ch = true; }
        if (dst.slot[r] != out.slot[r]) { dst.slot[r] = 0; ch = true; }
      }
      const uint8_t na = uint8_t(dst.args & out.args);
      if (na != dst.args) { dst.args = na; ch = true; }
      if (ch) push_wl(dst_bb);
    };

    const uint32_t max_steps = num_bb * 16u + 64u;
    uint32_t steps = 0;
    while (wl_count && steps < max_steps) {
      ++steps;
      const uint32_t b = wl[wl_head];
      wl_head = (wl_head + 1u) % kMaxBB;
      in_wl[b] = 0;
      --wl_count;
      BbState cur = in_st[b];
      const uint32_t s = bb_start[b];
      const uint32_t e = (b + 1 < num_bb) ? bb_start[b + 1] : c.count;
      uint64_t dummy = 0;
      for (uint32_t i = s; i < e; ++i) {
        if (!apply_insn(i, cur.page, cur.slot, cur.args, &dummy, false)) return 0;
      }
      const uint32_t last = e - 1;
      DecInsn d{};
      if (!decode_arm64_word(c.words[last], c.base + 4 * last, c.base, c.count, &d)) return 0;
      if (d.kind == DEC_RET || d.kind == DEC_TRAP) continue;
      if (d.kind == DEC_B_TAIL) {
        if (d.target_idx < c.count) merge_into(find_bb(d.target_idx), cur);
        continue;
      }
      if (d.kind == DEC_B) {
        merge_into(find_bb(d.target_idx), cur);
        continue;
      }
      if (d.kind == DEC_B_COND || d.kind == DEC_CBZ || d.kind == DEC_CBNZ ||
          d.kind == DEC_TBZ || d.kind == DEC_TBNZ) {
        merge_into(find_bb(d.target_idx), cur);
        if (b + 1 < num_bb) merge_into(b + 1, cur);
        continue;
      }
      if (b + 1 < num_bb) merge_into(b + 1, cur);
    }
    if (wl_count) return 0; // Failed to converge within step budget.

    // Pass 3: verify every call to target using converged must-state.
    uint64_t out_common = 0;
    for (uint32_t b = 0; b < num_bb; ++b) {
      const uint32_t s = bb_start[b];
      const uint32_t e = (b + 1 < num_bb) ? bb_start[b + 1] : c.count;
      BbState cur = in_st[b].visited ? in_st[b] : BbState{};
      for (uint32_t i = s; i < e; ++i) {
        if (!apply_insn(i, cur.page, cur.slot, cur.args, &out_common, true)) return 0;
      }
    }
    return out_common;
  }

  // REG-OBJC-SDK-INSTANCE: class_receiver already checked the complete
  // caller, its opcode subset and every incoming edge. Track the exact
  // factory site through the ARC handshake, MOV Xd,Xm and callee-saved
  // registers. Only non-overlapping forward CBZ diamonds are supported.
  // A mismatched register at a merge may alias the object, so reject the
  // whole target. Never recover object identity from memory.
  bool instance_receiver(const Row* rows, uint32_t count, const bool* trusted, Caller c,
                         uint32_t factory, uint32_t send, uint32_t required) const {
    struct State { uint8_t source[31]; bool void_x0; };
    State regs{}, saved{};
    uint32_t join = 0, args = 0;
    uint8_t pending = 0;
    bool seen = false;
    for (uint32_t i = 0; i < c.count; ++i) {
      const auto w = c.words[i];
      DecInsn d{};
      if (!decode_arm64_word(w, c.base + 4 * i, c.base, c.count, &d)) return false;
      if (join == i && join) {
        for (unsigned r = 0; r < 31; ++r)
          if (regs.source[r] != saved.source[r]) return false;
        regs.void_x0 |= saved.void_x0;
        join = args = pending = 0;
      }
      if (d.kind == DEC_CBZ || d.kind == DEC_CBNZ) {
        if ((regs.void_x0 && d.rd == 0) || join || d.target_idx <= i || d.target_idx >= c.count) return false;
        saved = regs;
        join = d.target_idx;
        pending = 0;
        continue;
      }
      if (d.kind == DEC_RET) return seen && !regs.void_x0 && !join && i + 1 == c.count;
      if (d.kind == DEC_BL) {
        if (regs.void_x0) return false;
        uint32_t k = 0;
        while (k < count && rows[k].target != d.target_addr) ++k;
        const bool linked = k < count && trusted[k] && rows[k].strong_objc;
        if (k == send) {
          if (!regs.source[0] || (args & required) != required) return false;
          seen = true;
        }
        // Clang ARC, objc_retain and objc_retainAutoreleasedReturnValue
        // always return their input. Accept the factory's untouched X0
        // only through a direct, independently bound libobjc helper.
        const auto name = linked && !rows[k].selector ? symbol(rows[k]) : StringView{};
        const bool retain = name == "_objc_retainAutoreleasedReturnValue" || name == "_objc_retain";
        // A release or escape through an unrelated call can invalidate
        // every saved alias. Preserve roots only across verified dispatches
        // with no tracked argument except this receiver.
        bool escape = !linked || (k != send && regs.source[0]);
        for (unsigned r = 1; r < 19; ++r) escape |= regs.source[r] != 0;
        if (k == send && escape) return false;
        if (escape) regs = {};
        else {
          for (unsigned r = 0; r < 19; ++r) regs.source[r] = 0;
          regs.source[30] = 0;
        }
        if (pending && retain) regs.source[0] = pending;
        regs.void_x0 = k == send;
        pending = k == factory ? uint8_t(i + 1) : 0;
        args = 0;
        continue;
      }
      if (w == 0xaa1d03fdu) continue; // MOV X29,X29, ARC marker
      pending = 0;
      if (d.kind == DEC_STP || d.kind == DEC_LDP) {
        if (regs.void_x0) return false;
        regs = {};
        args = 0;
        continue;
      }
      if (d.rd >= 31) return false;
      if (d.kind != DEC_LOGIC_REG && d.kind != DEC_MEM_LOAD && d.kind != DEC_ADD_IMM &&
          d.kind != DEC_ADRP && d.kind != DEC_FP_FROM_SP && d.kind != DEC_MOVZ) return false;
      const bool mov = (w & 0xffe0ffe0u) == 0xaa0003e0u;
      const bool load = (w & 0xffc00000u) == 0xf9400000u;
      const bool add = (w & 0xff800000u) == 0x91000000u;
      if (!mov && d.rn < 31 && (load || d.kind == DEC_ADD_IMM) && regs.source[d.rn]) return false;
      // Both instance methods return void. A later X0 use on either
      // incoming edge contradicts this ABI unless X0 was redefined.
      if (regs.void_x0 && ((mov && !d.rm) || ((load || d.kind == DEC_ADD_IMM) && !d.rn))) return false;
      if (!d.rd) regs.void_x0 = false;
      regs.source[d.rd] = mov && d.rm < 31 ? regs.source[d.rm] : 0;
      const auto bit = 1u << d.rd;
      args &= ~bit;
      if (mov || load || add) args |= bit;
    }
    return false;
  }

  // REG-OBJC-LOCAL-CLASS: accept fixed-ABI, non-variadic, non-struct-by-value
  // local class methods verified via parse_objc_type_encoding and selector colon
  // count. Require the stub's own selref, a unique implementation and no category
  // on the class. Never promote an instance method or a protocol entry.
  bool local_method(Pages& p, const Chain& data, uint32_t obj, uint32_t wanted,
                    const uint8_t* selectors, StringView selector,
                    uint8_t* out_argc = nullptr, uint8_t* out_ret = nullptr,
                    uint8_t* out_pflags = nullptr, uint8_t* out_kinds = nullptr,
                    bool is_instance = false) const {
    const auto contains = [](Range r, uint32_t pos, uint32_t size) {
      return pos >= r.offset && fits(pos - r.offset, size, r.size);
    };
    const uint32_t segment = uint32_t(ref_segment_ - image_);
    const uint32_t constant = uint32_t(data_ - image_);
    const auto page = [](uint32_t pos, uint32_t start, const Chain& c) {
      return pos - (pos - start) % c.page_size;
    };
    auto record = [&](Range r, uint32_t pos, uint32_t size) {
      if ((pos & 7) || !contains(r, pos, size) || pos < segment) return false;
      const auto first = page(pos, segment, data);
      const auto n = r.offset + r.size - first;
      return fits(pos - first, size, data.page_size) && p.add(first, n < data.page_size ? n : data.page_size);
    };
    auto word = [&](uint32_t pos, bool table = false) -> uint64_t {
      const auto& chain = table ? got_chain_ : data;
      const auto start = table ? constant : segment;
      const auto first = page(pos, start, chain);
      const auto* bytes = p.at(first, pos-first+8);
      if (!bytes || !bound(chain, bytes, first - start, pos - start)) return 0;
      return u64(bytes + pos - first);
    };
    auto local = [&](uint32_t pos, bool table = false) {
      const auto w = word(pos, table);
      return w & 0x8007ffff00000000ull ? 0u : uint32_t(w);
    };
    // Read the exact pages up to each list's last element. Keep the
    // class table separate from DATA's object and category records.
    if (!record(objects_, obj, 40) || lists_.offset < constant) return false;
    uint32_t last = lists_.offset + lists_.size;
    const Range tables[] = {cats_, nlCats_};
    for (const auto r : tables) {
      if (!r.size) continue;
      if (r.offset < last) return false;
      last = r.offset + r.size;
    }
    const auto first = page(lists_.offset, constant, got_chain_);
    if (last - first > 65536 || !p.add(first, last - first) || !p.ready()) return false;
    bool member = false;
    for (uint32_t i = lists_.offset; i < lists_.offset + lists_.size; i += 8) {
      if (uint32_t(u64(p.at(i))) != obj) continue;
      if (member || local(i, true) != obj) return false;
      member = true;
    }
    const auto meta = local(obj);
    if (!member || meta == obj || !record(objects_, meta, 40)) return false;
    uint32_t category[64]{};
    for (uint32_t i = 0; i < cats_.size / 8; ++i) {
      category[i] = local(cats_.offset + i * 8, true);
      if (!record(ro_, category[i], 16)) return false;
    }
    for (uint32_t i = 0; i < nlCats_.size / 8; ++i) {
      const auto addr = local(nlCats_.offset + i * 8, true);
      bool listed = false;
      for (uint32_t j = 0; j < cats_.size / 8; ++j) listed |= addr == category[j];
      if (!listed) return false;
    }
    const auto cls = local(obj+32);
    const uint32_t meta_page = page(meta, segment, data);
    const bool meta_ready = p.at(meta_page, meta - meta_page + 40) != nullptr;
    uint32_t metaclass = 0;
    bool cls_queued = false;
    bool meta_cls_queued = false;
    if (p.num - p.start < batch) {
      if (!record(ro_, cls, 72)) return false;
      cls_queued = true;
      if (meta_ready && p.num - p.start < batch) {
        metaclass = local(meta+32);
        if (!record(ro_, metaclass, 72)) return false;
        meta_cls_queued = true;
      }
    }
    if (!p.ready()) return false;
    if (!cls_queued || !meta_cls_queued) {
      if (!cls_queued && !record(ro_, cls, 72)) return false;
      if (!meta_cls_queued) {
        metaclass = local(meta+32);
        if (!record(ro_, metaclass, 72)) return false;
      }
      if (!p.ready()) return false;
    }
    const uint32_t cf = u32(p.at(cls)), mf = u32(p.at(metaclass));
    constexpr uint32_t kSafeRoFlags = 0x194u;
    if ((cf & ~kSafeRoFlags) != 0 || mf != (cf | 1u)) return false;
    const auto name = local(cls+24), list = local((is_instance ? cls : metaclass)+32);
    if (!contains(classNames_, name, 1) || name != local(metaclass+24) ||
        (list & 3) || !contains(methodLists_, list, 20)) return false;
    const auto left = methodLists_.offset + methodLists_.size - list;
    const auto names = classNames_.offset + classNames_.size - name;
    constexpr uint32_t kMaxLocalMethods = 128u;
    constexpr uint32_t kMaxLocalMethodBytes = 8u + 12u * kMaxLocalMethods;
    if (!p.add(name, names < 96 ? names : 96) || !p.add(list, left < kMaxLocalMethodBytes ? left : kMaxLocalMethodBytes) || !p.ready()) return false;
    const auto owner = text(p.at(name, names < 96 ? names : 96), names < 96 ? names : 96);
    if (owner.empty()) return false;
    // Reject every local category. A weak import on a different
    // class resolves to that other class or nil. Check the full name,
    // direct library ordinal and zero addend even for that exclusion.
    for (uint32_t i = 0; i < cats_.size / 8; ++i) {
      const auto w = word(category[i]+8);
      const auto idx = uint32_t(w & 0xffffff);
      if (!(w >> 63) || (w & 0x0007ffffff000000ull) || idx >= count_) return false;
      const auto* fixes = part_[Fixups];
      const auto bind = u32(fixes + imports_ + 4 * idx), ordinal = bind & 255;
      const auto pos = names_ + (bind >> 9);
      if (!ordinal || ordinal > 0xf0 || !direct_library_[ordinal] || pos >= ranges_[Fixups].size) return false;
      constexpr char prefix[] = "_OBJC_CLASS_$_";
      const auto n = text(fixes + pos, ranges_[Fixups].size - pos);
      if (n.size() <= sizeof(prefix)-1 || StringView(n.data(), sizeof(prefix)-1) != prefix ||
          StringView(n.data()+sizeof(prefix)-1, n.size()-(sizeof(prefix)-1)) == owner) return false;
    }
    const auto* m = p.at(list, left < kMaxLocalMethodBytes ? left : kMaxLocalMethodBytes);
    const uint32_t count = u32(m+4);
    if (u32(m) != 0x8000000c || count == 0 || count > kMaxLocalMethods || 8+12*count > left) return false;
    uint32_t type = 0;
    uint32_t other_off[kMaxLocalMethods]{}, other_len[kMaxLocalMethods]{}, other_count = 0;
    for (uint32_t i = 0; i < count; ++i) {
      const uint32_t delta = 8 + 12*i;
      const auto rel = [&](uint32_t field) -> uint32_t {
        const auto dest = int64_t(list + delta + field) + int32_t(u32(m + delta + field));
        return dest < 0 || dest > UINT32_MAX ? 0u : uint32_t(dest);
      };
      const auto slot = rel(0);
      if ((slot & 7) || slot < ref_va_ - image_ || slot - (ref_va_ - image_) >= refs_.size) return false;
      if (slot != wanted) {
        // Require all other method names to differ, including aliases
        // using a different selref to the same selector.
        const uint32_t first_ref = page(uint32_t(ref_va_ - image_), segment, data);
        if (!bound(data, selectors, first_ref - segment, slot - segment)) return false;
        const auto w = u64(selectors + slot - first_ref);
        if ((w & 0x8007ffff00000000ull) || !contains(methods_, uint32_t(w), 1)) return false;
        const auto len = methods_.offset + methods_.size - uint32_t(w);
        const uint32_t fetch = len < 256 ? len : 256;
        other_off[other_count] = uint32_t(w);
        other_len[other_count] = fetch;
        ++other_count;
        continue;
      }
      const auto imp = rel(8);
      if (type || !imp || (imp & 3) || imp < code_start_ - image_ || imp >= code_end_ - image_) return false;
      type = rel(4);
      if (!contains(types_, type, 6)) return false;
    }
    if (!type) return false;
    const auto tlen = types_.offset + types_.size - type;
    const uint32_t tfetch = tlen < 64u ? tlen : 64u;
    // Sort and coalesce nearby __objc_methname spans so classes with >32
    // methods resolve in a single selector-range round-trip.
    struct Span { uint32_t off; uint32_t end; };
    Span spans[kMaxLocalMethods]{};
    uint32_t span_count = 0;
    for (uint32_t i = 0; i < other_count; ++i) {
      Span s{other_off[i], other_off[i] + other_len[i]};
      uint32_t pos = span_count;
      while (pos > 0 && spans[pos - 1].off > s.off) {
        spans[pos] = spans[pos - 1];
        --pos;
      }
      spans[pos] = s;
      ++span_count;
    }
    uint32_t merged_count = 0;
    for (uint32_t i = 0; i < span_count; ++i) {
      if (merged_count > 0 &&
          spans[i].off <= spans[merged_count - 1].end + 8192u &&
          spans[i].end - spans[merged_count - 1].off <= 32768u) {
        if (spans[i].end > spans[merged_count - 1].end) spans[merged_count - 1].end = spans[i].end;
      } else {
        spans[merged_count++] = spans[i];
      }
    }
    for (uint32_t i = 0; i < merged_count; ++i) {
      if (p.num - p.start >= batch && !p.ready()) return false;
      if (!p.add(spans[i].off, spans[i].end - spans[i].off)) return false;
    }
    if (p.num - p.start >= batch && !p.ready()) return false;
    if (!p.add(type, tfetch) || !p.ready()) return false;
    for (uint32_t i = 0; i < other_count; ++i) {
      const auto other = text(p.at(other_off[i], other_len[i]), other_len[i]);
      if (other.empty() || other == selector) return false;
    }
    const auto enc = text(p.at(type, tfetch), tfetch);
    if (enc.empty()) return false;
    uint8_t argc = 0, ret = 0, pf = 0, kinds[HEX_USER_CTX_MAX_CALL_PROTO_ARGS]{};
    if (!parse_objc_type_encoding(enc, &argc, &ret, &pf, kinds, HEX_USER_CTX_MAX_CALL_PROTO_ARGS)) return false;
    uint32_t colons = 0;
    for (size_t si = 0; si < selector.size(); ++si)
      if (selector[si] == ':') ++colons;
    if (colons != uint32_t(argc - 2u)) return false;
    if (out_argc) *out_argc = argc;
    if (out_ret) *out_ret = ret;
    if (out_pflags) *out_pflags = pf;
    if (out_kinds) for (uint32_t k = 0; k < HEX_USER_CTX_MAX_CALL_PROTO_ARGS; ++k) out_kinds[k] = kinds[k];
    return true;
  }

  // REG-OBJC-SDK-CLASS: official Apple SDK headers declare these fixed-ABI,
  // non-variadic, non-struct-by-value class methods. Check a strong class
  // bind independently of the selector and dispatch binds. Use its
  // declaration only, never replace the mutable X0 load.
  uint32_t class_methods(Row* rows, uint32_t count, Caller c, const Chain& info,
                         const uint8_t* selectors, const uint32_t* slots,
                         const uint8_t* bytes, uint32_t length, uint32_t limit, Range* extra,
                         uint32_t* out_consumed = nullptr, bool allow_multi_local = true) const {
    // Hoist universal @protocol NSObject / NSFastEnumeration / KVC selectors
    // above classrefs/caller-size early-returns so already-universal selectors
    // never get skipped on large callers or large __objc_classrefs tables.
    for (uint32_t i = 0; i < count; ++i) {
      if (!rows[i].selector || !rows[i].strong_objc) continue;
      uint8_t argc = 0, ret_kind = 0, proto_flags = 0, kinds[5]{};
      if (!match_universal_objc_proto(StringView(rows[i].selector, rows[i].length),
                                      &argc, &ret_kind, &proto_flags, kinds)) continue;
      rows[i].objc_ret_kind = ret_kind;
      rows[i].objc_proto_flags = proto_flags;
      for (uint32_t k = 0; k < 5; ++k) rows[i].objc_arg_kinds[k] = kinds[k];
      if (argc == 2) rows[i].plain_nullary = true;
      else rows[i].class_argc = argc;
    }

    if (!classes_.size || class_segment_ != ref_segment_ || !c.words || !c.count ||
        c.count > 8192 || count > max_targets || c.base < code_start_ || !fits(c.base, 4 * c.count, code_end_)) return 0;
    const uint32_t off = uint32_t(class_va_ - class_segment_);
    const uint32_t skip = off % info.page_size;
    const auto code = 4 * c.count;
    if (classes_.size > 65536 || code + skip + classes_.size > limit) return 0;
    const auto size = code + skip + classes_.size;

    using namespace hex_known_sigs;
    struct SdkClassMethod {
      Library lib;
      const char* owner;
      const char* sel;
      uint8_t argc;
      uint8_t ret_kind;
      uint8_t proto_flags;
      uint8_t a2, a3, a4;
    };
    static constexpr SdkClassMethod sdk_table[] = {
      // CoreFoundation — NSArray / NSMutableArray
      {CoreFoundation, "_OBJC_CLASS_$_NSArray", "array", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSArray", "arrayWithObject:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSArray", "arrayWithArray:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSArray", "arrayWithObjects:count:", 4, RET_PTR, 0, PK_PTR, PK_SIZE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableArray", "array", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableArray", "arrayWithCapacity:", 3, RET_PTR, 0, PK_SIZE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableArray", "arrayWithObject:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableArray", "arrayWithArray:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableArray", "arrayWithObjects:count:", 4, RET_PTR, 0, PK_PTR, PK_SIZE, PK_NONE},
      // CoreFoundation — NSDictionary / NSMutableDictionary
      {CoreFoundation, "_OBJC_CLASS_$_NSDictionary", "dictionary", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSDictionary", "dictionaryWithObject:forKey:", 4, RET_PTR, 0, PK_PTR, PK_PTR, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSDictionary", "dictionaryWithObjects:forKeys:", 4, RET_PTR, 0, PK_PTR, PK_PTR, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSDictionary", "dictionaryWithDictionary:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSDictionary", "dictionaryWithObjects:forKeys:count:", 5, RET_PTR, 0, PK_PTR, PK_PTR, PK_SIZE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableDictionary", "dictionary", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableDictionary", "dictionaryWithCapacity:", 3, RET_PTR, 0, PK_SIZE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableDictionary", "dictionaryWithObject:forKey:", 4, RET_PTR, 0, PK_PTR, PK_PTR, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableDictionary", "dictionaryWithObjects:forKeys:", 4, RET_PTR, 0, PK_PTR, PK_PTR, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableDictionary", "dictionaryWithDictionary:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableDictionary", "dictionaryWithObjects:forKeys:count:", 5, RET_PTR, 0, PK_PTR, PK_PTR, PK_SIZE},
      // CoreFoundation — NSSet / NSMutableSet
      {CoreFoundation, "_OBJC_CLASS_$_NSSet", "set", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSSet", "setWithObject:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSSet", "setWithArray:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSSet", "setWithSet:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSSet", "setWithObjects:count:", 4, RET_PTR, 0, PK_PTR, PK_SIZE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableSet", "set", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableSet", "setWithCapacity:", 3, RET_PTR, 0, PK_SIZE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableSet", "setWithObject:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableSet", "setWithArray:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableSet", "setWithSet:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableSet", "setWithObjects:count:", 4, RET_PTR, 0, PK_PTR, PK_SIZE, PK_NONE},
      // CoreFoundation — NSData / NSMutableData
      {CoreFoundation, "_OBJC_CLASS_$_NSData", "data", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSData", "dataWithBytes:length:", 4, RET_PTR, 0, PK_PTR, PK_SIZE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSData", "dataWithBytesNoCopy:length:", 4, RET_PTR, 0, PK_PTR, PK_SIZE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSData", "dataWithBytesNoCopy:length:freeWhenDone:", 5, RET_PTR, 0, PK_PTR, PK_SIZE, PK_INT},
      {CoreFoundation, "_OBJC_CLASS_$_NSData", "dataWithData:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSData", "dataWithContentsOfFile:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSData", "dataWithContentsOfURL:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableData", "data", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableData", "dataWithCapacity:", 3, RET_PTR, 0, PK_SIZE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableData", "dataWithLength:", 3, RET_PTR, 0, PK_SIZE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableData", "dataWithBytes:length:", 4, RET_PTR, 0, PK_PTR, PK_SIZE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableData", "dataWithData:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      // CoreFoundation — NSDate / NSURL / NSLocale / NSTimeZone / NSUserDefaults / NSRunLoop
      {CoreFoundation, "_OBJC_CLASS_$_NSDate", "date", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSDate", "now", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSDate", "distantPast", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSDate", "distantFuture", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSDate", "dateWithTimeIntervalSince1970:", 3, RET_PTR, 0, PK_DOUBLE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSDate", "dateWithTimeIntervalSinceNow:", 3, RET_PTR, 0, PK_DOUBLE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSDate", "dateWithTimeIntervalSinceReferenceDate:", 3, RET_PTR, 0, PK_DOUBLE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSDate", "timeIntervalSinceReferenceDate", 2, RET_DOUBLE, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSURL", "URLWithString:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSURL", "URLWithString:relativeToURL:", 4, RET_PTR, 0, PK_PTR, PK_PTR, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSURL", "fileURLWithPath:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSURL", "fileURLWithPath:isDirectory:", 4, RET_PTR, 0, PK_PTR, PK_INT, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSLocale", "currentLocale", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSLocale", "systemLocale", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSLocale", "autoupdatingCurrentLocale", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSLocale", "preferredLanguages", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSLocale", "availableLocaleIdentifiers", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSLocale", "localeWithLocaleIdentifier:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSTimeZone", "localTimeZone", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSTimeZone", "systemTimeZone", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSTimeZone", "defaultTimeZone", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSTimeZone", "knownTimeZoneNames", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSTimeZone", "timeZoneWithName:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSTimeZone", "timeZoneForSecondsFromGMT:", 3, RET_PTR, 0, PK_LONG, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSUserDefaults", "standardUserDefaults", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSRunLoop", "currentRunLoop", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSRunLoop", "mainRunLoop", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      // Foundation — NSNumber
      {Foundation, "_OBJC_CLASS_$_NSNumber", "numberWithBool:", 3, RET_PTR, 0, PK_INT, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSNumber", "numberWithChar:", 3, RET_PTR, 0, PK_INT, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSNumber", "numberWithUnsignedChar:", 3, RET_PTR, 0, PK_UINT, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSNumber", "numberWithShort:", 3, RET_PTR, 0, PK_INT, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSNumber", "numberWithUnsignedShort:", 3, RET_PTR, 0, PK_UINT, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSNumber", "numberWithInt:", 3, RET_PTR, 0, PK_INT, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSNumber", "numberWithUnsignedInt:", 3, RET_PTR, 0, PK_UINT, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSNumber", "numberWithLong:", 3, RET_PTR, 0, PK_LONG, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSNumber", "numberWithUnsignedLong:", 3, RET_PTR, 0, PK_UINT64, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSNumber", "numberWithLongLong:", 3, RET_PTR, 0, PK_LONG, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSNumber", "numberWithUnsignedLongLong:", 3, RET_PTR, 0, PK_UINT64, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSNumber", "numberWithInteger:", 3, RET_PTR, 0, PK_LONG, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSNumber", "numberWithUnsignedInteger:", 3, RET_PTR, 0, PK_SIZE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSNumber", "numberWithFloat:", 3, RET_PTR, 0, PK_FLOAT, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSNumber", "numberWithDouble:", 3, RET_PTR, 0, PK_DOUBLE, PK_NONE, PK_NONE},
      // Foundation — NSString / NSMutableString (no variadic stringWithFormat:)
      {Foundation, "_OBJC_CLASS_$_NSString", "string", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSString", "stringWithUTF8String:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSString", "stringWithString:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSString", "stringWithCString:encoding:", 4, RET_PTR, 0, PK_PTR, PK_SIZE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSString", "stringWithContentsOfFile:encoding:error:", 5, RET_PTR, 0, PK_PTR, PK_SIZE, PK_PTR},
      {Foundation, "_OBJC_CLASS_$_NSString", "stringWithContentsOfURL:encoding:error:", 5, RET_PTR, 0, PK_PTR, PK_SIZE, PK_PTR},
      {Foundation, "_OBJC_CLASS_$_NSMutableString", "string", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSMutableString", "stringWithCapacity:", 3, RET_PTR, 0, PK_SIZE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSMutableString", "stringWithUTF8String:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSMutableString", "stringWithString:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      // Foundation — NSError / NSBundle / NSFileManager / NSProcessInfo / NSThread / NSOperationQueue
      {Foundation, "_OBJC_CLASS_$_NSError", "errorWithDomain:code:userInfo:", 5, RET_PTR, 0, PK_PTR, PK_LONG, PK_PTR},
      {Foundation, "_OBJC_CLASS_$_NSBundle", "mainBundle", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSBundle", "allBundles", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSBundle", "allFrameworks", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSBundle", "bundleWithPath:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSBundle", "bundleWithURL:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSBundle", "bundleWithIdentifier:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSBundle", "bundleForClass:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSFileManager", "defaultManager", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSProcessInfo", "processInfo", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSThread", "currentThread", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSThread", "mainThread", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSThread", "isMainThread", 2, RET_UINT, 8u, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSThread", "sleepForTimeInterval:", 3, RET_VOID, 0, PK_DOUBLE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSThread", "callStackSymbols", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSOperationQueue", "mainQueue", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSOperationQueue", "currentQueue", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      // Foundation — NSNotificationCenter / NSJSONSerialization / NSCharacterSet / NSUUID
      {Foundation, "_OBJC_CLASS_$_NSNotificationCenter", "defaultCenter", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSJSONSerialization", "dataWithJSONObject:options:error:", 5, RET_PTR, 0, PK_PTR, PK_SIZE, PK_PTR},
      {Foundation, "_OBJC_CLASS_$_NSJSONSerialization", "JSONObjectWithData:options:error:", 5, RET_PTR, 0, PK_PTR, PK_SIZE, PK_PTR},
      {Foundation, "_OBJC_CLASS_$_NSJSONSerialization", "isValidJSONObject:", 3, RET_UINT, 8u, PK_PTR, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSCharacterSet", "whitespaceCharacterSet", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSCharacterSet", "whitespaceAndNewlineCharacterSet", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSCharacterSet", "newlineCharacterSet", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSCharacterSet", "decimalDigitCharacterSet", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSCharacterSet", "letterCharacterSet", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSCharacterSet", "alphanumericCharacterSet", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSCharacterSet", "URLQueryAllowedCharacterSet", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSCharacterSet", "URLPathAllowedCharacterSet", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSCharacterSet", "URLHostAllowedCharacterSet", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSCharacterSet", "characterSetWithCharactersInString:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSUUID", "UUID", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      // UIKit — UIDevice / UIApplication / UIScreen / UIColor / UIImage
      {UIKit, "_OBJC_CLASS_$_UIDevice", "currentDevice", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {UIKit, "_OBJC_CLASS_$_UIApplication", "sharedApplication", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {UIKit, "_OBJC_CLASS_$_UIScreen", "mainScreen", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {UIKit, "_OBJC_CLASS_$_UIScreen", "screens", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {UIKit, "_OBJC_CLASS_$_UIColor", "clearColor", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {UIKit, "_OBJC_CLASS_$_UIColor", "blackColor", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {UIKit, "_OBJC_CLASS_$_UIColor", "whiteColor", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {UIKit, "_OBJC_CLASS_$_UIColor", "redColor", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {UIKit, "_OBJC_CLASS_$_UIColor", "greenColor", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {UIKit, "_OBJC_CLASS_$_UIColor", "blueColor", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {UIKit, "_OBJC_CLASS_$_UIColor", "grayColor", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {UIKit, "_OBJC_CLASS_$_UIColor", "lightGrayColor", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {UIKit, "_OBJC_CLASS_$_UIColor", "darkGrayColor", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {UIKit, "_OBJC_CLASS_$_UIColor", "yellowColor", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {UIKit, "_OBJC_CLASS_$_UIColor", "orangeColor", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {UIKit, "_OBJC_CLASS_$_UIColor", "purpleColor", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {UIKit, "_OBJC_CLASS_$_UIColor", "colorWithWhite:alpha:", 4, RET_PTR, 0, PK_DOUBLE, PK_DOUBLE, PK_NONE},
      {UIKit, "_OBJC_CLASS_$_UIImage", "imageNamed:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {UIKit, "_OBJC_CLASS_$_UIImage", "imageWithData:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {UIKit, "_OBJC_CLASS_$_UIImage", "imageWithData:scale:", 4, RET_PTR, 0, PK_PTR, PK_DOUBLE, PK_NONE},
      {UIKit, "_OBJC_CLASS_$_UIImage", "imageWithContentsOfFile:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {UIKit, "_OBJC_CLASS_$_UIImage", "systemImageNamed:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
    };

    // Known Apple SDK instance classes for return-class must-dataflow propagation.
    enum SdkClass : uint8_t {
      ClsNone = 0,
      ClsNSString,
      ClsNSMutableString,
      ClsNSArray,
      ClsNSMutableArray,
      ClsNSDictionary,
      ClsNSMutableDictionary,
      ClsNSSet,
      ClsNSMutableSet,
      ClsNSData,
      ClsNSMutableData,
      ClsNSNumber,
      ClsNSURL,
      ClsNSDate,
      ClsNSNotificationCenter,
      ClsNSError,
      ClsNSBundle,
    };
    const auto owner_to_cls = [](StringView owner) -> uint8_t {
      if (owner == "_OBJC_CLASS_$_NSString") return ClsNSString;
      if (owner == "_OBJC_CLASS_$_NSMutableString") return ClsNSMutableString;
      if (owner == "_OBJC_CLASS_$_NSArray") return ClsNSArray;
      if (owner == "_OBJC_CLASS_$_NSMutableArray") return ClsNSMutableArray;
      if (owner == "_OBJC_CLASS_$_NSDictionary") return ClsNSDictionary;
      if (owner == "_OBJC_CLASS_$_NSMutableDictionary") return ClsNSMutableDictionary;
      if (owner == "_OBJC_CLASS_$_NSSet") return ClsNSSet;
      if (owner == "_OBJC_CLASS_$_NSMutableSet") return ClsNSMutableSet;
      if (owner == "_OBJC_CLASS_$_NSData") return ClsNSData;
      if (owner == "_OBJC_CLASS_$_NSMutableData") return ClsNSMutableData;
      if (owner == "_OBJC_CLASS_$_NSNumber") return ClsNSNumber;
      if (owner == "_OBJC_CLASS_$_NSURL") return ClsNSURL;
      if (owner == "_OBJC_CLASS_$_NSDate") return ClsNSDate;
      if (owner == "_OBJC_CLASS_$_NSNotificationCenter") return ClsNSNotificationCenter;
      if (owner == "_OBJC_CLASS_$_NSError") return ClsNSError;
      if (owner == "_OBJC_CLASS_$_NSBundle") return ClsNSBundle;
      return ClsNone;
    };
    // Subclass-safe matching: mutable subclasses inherit immutable class methods.
    const auto cls_matches = [](uint8_t actual, uint8_t required) -> bool {
      if (actual == required) return true;
      if (required == ClsNSString && actual == ClsNSMutableString) return true;
      if (required == ClsNSArray && actual == ClsNSMutableArray) return true;
      if (required == ClsNSDictionary && actual == ClsNSMutableDictionary) return true;
      if (required == ClsNSSet && actual == ClsNSMutableSet) return true;
      if (required == ClsNSData && actual == ClsNSMutableData) return true;
      return false;
    };
    struct SdkInstanceMethod {
      uint8_t cls;
      const char* sel;
      uint8_t argc;
      uint8_t ret_kind;
      uint8_t proto_flags;
      uint8_t a2, a3, a4;
      uint8_t ret_cls;
    };
    static constexpr SdkInstanceMethod sdk_instance_table[] = {
      // NSString / NSMutableString
      {ClsNSString, "length", 2, RET_SIZE, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSString, "isEqualToString:", 3, RET_UINT, 8u, PK_PTR, PK_NONE, PK_NONE, ClsNone},
      {ClsNSString, "UTF8String", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSString, "cStringUsingEncoding:", 3, RET_PTR, 0, PK_SIZE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSString, "lengthOfBytesUsingEncoding:", 3, RET_SIZE, 0, PK_SIZE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSString, "componentsSeparatedByString:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE, ClsNSArray},
      {ClsNSString, "boolValue", 2, RET_UINT, 8u, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSString, "integerValue", 2, RET_LONG, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSString, "intValue", 2, RET_INT, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSString, "doubleValue", 2, RET_DOUBLE, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSString, "floatValue", 2, RET_FLOAT, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSString, "longLongValue", 2, RET_LONG, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSString, "hasPrefix:", 3, RET_UINT, 8u, PK_PTR, PK_NONE, PK_NONE, ClsNone},
      {ClsNSString, "hasSuffix:", 3, RET_UINT, 8u, PK_PTR, PK_NONE, PK_NONE, ClsNone},
      {ClsNSString, "stringByAppendingString:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE, ClsNSString},
      {ClsNSString, "substringFromIndex:", 3, RET_PTR, 0, PK_SIZE, PK_NONE, PK_NONE, ClsNSString},
      {ClsNSString, "substringToIndex:", 3, RET_PTR, 0, PK_SIZE, PK_NONE, PK_NONE, ClsNSString},
      {ClsNSString, "initWithData:encoding:", 4, RET_PTR, 0, PK_PTR, PK_SIZE, PK_NONE, ClsNSString},
      {ClsNSString, "initWithBytes:length:", 4, RET_PTR, 0, PK_PTR, PK_SIZE, PK_NONE, ClsNSString},
      {ClsNSString, "initWithString:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE, ClsNSString},
      {ClsNSMutableString, "appendString:", 3, RET_VOID, 0, PK_PTR, PK_NONE, PK_NONE, ClsNone},
      // NSDictionary / NSMutableDictionary
      {ClsNSDictionary, "objectForKey:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE, ClsNone},
      {ClsNSDictionary, "objectForKeyedSubscript:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE, ClsNone},
      {ClsNSDictionary, "count", 2, RET_SIZE, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSDictionary, "allKeys", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE, ClsNSArray},
      {ClsNSDictionary, "allValues", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE, ClsNSArray},
      {ClsNSDictionary, "initWithDictionary:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE, ClsNSDictionary},
      {ClsNSMutableDictionary, "setObject:forKey:", 4, RET_VOID, 0, PK_PTR, PK_PTR, PK_NONE, ClsNone},
      {ClsNSMutableDictionary, "setObject:forKeyedSubscript:", 4, RET_VOID, 0, PK_PTR, PK_PTR, PK_NONE, ClsNone},
      {ClsNSMutableDictionary, "removeObjectForKey:", 3, RET_VOID, 0, PK_PTR, PK_NONE, PK_NONE, ClsNone},
      {ClsNSMutableDictionary, "removeAllObjects", 2, RET_VOID, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSMutableDictionary, "addEntriesFromDictionary:", 3, RET_VOID, 0, PK_PTR, PK_NONE, PK_NONE, ClsNone},
      // NSArray / NSMutableArray
      {ClsNSArray, "count", 2, RET_SIZE, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSArray, "objectAtIndex:", 3, RET_PTR, 0, PK_SIZE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSArray, "objectAtIndexedSubscript:", 3, RET_PTR, 0, PK_SIZE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSArray, "firstObject", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSArray, "lastObject", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSArray, "containsObject:", 3, RET_UINT, 8u, PK_PTR, PK_NONE, PK_NONE, ClsNone},
      {ClsNSArray, "initWithArray:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE, ClsNSArray},
      {ClsNSMutableArray, "addObject:", 3, RET_VOID, 0, PK_PTR, PK_NONE, PK_NONE, ClsNone},
      {ClsNSMutableArray, "removeObjectAtIndex:", 3, RET_VOID, 0, PK_SIZE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSMutableArray, "removeAllObjects", 2, RET_VOID, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      // NSNumber
      {ClsNSNumber, "boolValue", 2, RET_UINT, 8u, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSNumber, "integerValue", 2, RET_LONG, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSNumber, "unsignedIntegerValue", 2, RET_SIZE, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSNumber, "intValue", 2, RET_INT, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSNumber, "doubleValue", 2, RET_DOUBLE, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSNumber, "floatValue", 2, RET_FLOAT, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSNumber, "longLongValue", 2, RET_LONG, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSNumber, "unsignedLongLongValue", 2, RET_UINT64, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSNumber, "stringValue", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE, ClsNSString},
      // NSURL
      {ClsNSURL, "absoluteString", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE, ClsNSString},
      {ClsNSURL, "path", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE, ClsNSString},
      {ClsNSURL, "host", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE, ClsNSString},
      {ClsNSURL, "scheme", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE, ClsNSString},
      // NSDate
      {ClsNSDate, "timeIntervalSince1970", 2, RET_DOUBLE, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSDate, "timeIntervalSinceNow", 2, RET_DOUBLE, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      // NSData / NSMutableData
      {ClsNSData, "length", 2, RET_SIZE, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSData, "bytes", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSMutableData, "mutableBytes", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSMutableData, "appendData:", 3, RET_VOID, 0, PK_PTR, PK_NONE, PK_NONE, ClsNone},
      {ClsNSMutableData, "appendBytes:length:", 4, RET_VOID, 0, PK_PTR, PK_SIZE, PK_NONE, ClsNone},
      // NSSet / NSMutableSet
      {ClsNSSet, "count", 2, RET_SIZE, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSSet, "allObjects", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE, ClsNSArray},
      {ClsNSSet, "containsObject:", 3, RET_UINT, 8u, PK_PTR, PK_NONE, PK_NONE, ClsNone},
      {ClsNSMutableSet, "addObject:", 3, RET_VOID, 0, PK_PTR, PK_NONE, PK_NONE, ClsNone},
      {ClsNSMutableSet, "removeObject:", 3, RET_VOID, 0, PK_PTR, PK_NONE, PK_NONE, ClsNone},
      // NSNotificationCenter
      {ClsNSNotificationCenter, "postNotificationName:object:userInfo:", 5, RET_VOID, 0, PK_PTR, PK_PTR, PK_PTR, ClsNone},
      {ClsNSNotificationCenter, "postNotificationName:object:", 4, RET_VOID, 0, PK_PTR, PK_PTR, PK_NONE, ClsNone},
      // NSError
      {ClsNSError, "code", 2, RET_LONG, 0, PK_NONE, PK_NONE, PK_NONE, ClsNone},
      {ClsNSError, "domain", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE, ClsNSString},
      {ClsNSError, "localizedDescription", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE, ClsNSString},
      {ClsNSError, "userInfo", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE, ClsNSDictionary},
      // NSBundle
      {ClsNSBundle, "bundleIdentifier", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE, ClsNSString},
    };

    const auto is_fp_pk = [](uint8_t k) { return k == PK_DOUBLE || k == PK_FLOAT; };

    uint8_t row_ret_cls[max_targets]{};
    uint32_t row_ret_local_obj[max_targets]{};
    uint32_t local_candidates[max_targets]{}, local_objs[max_targets]{};
    bool local_is_inst[max_targets]{};
    uint32_t local_count = 0;
    uint32_t local_class_count = 0;
    bool requested = false;
    bool has_objc_alloc_helper = false;
    for (uint32_t i = 0; i < count; ++i) {
      if (!rows[i].selector && rows[i].strong_objc && rows[i].length) {
        const auto nm = symbol(rows[i]);
        if (nm == "_objc_alloc" || nm == "_objc_alloc_init" ||
            nm == "_objc_allocWithZone" || nm == "_objc_opt_new") {
          has_objc_alloc_helper = true;
          break;
        }
      }
    }
    for (uint32_t i = 0; i < count; ++i) {
      if (!rows[i].selector) continue;
      const StringView sel(rows[i].selector, rows[i].length);
      if (rows[i].strong_objc && (sel == "alloc" || sel == "new") && row_ret_cls[i] == ClsNone) {
        const uint64_t slot = class_receiver(c, rows[i].target, 2u, 0u);
        if (slot >= class_va_ && slot - class_va_ < classes_.size) {
          if (extra && !length) {
            extra[0] = {uint32_t(c.base - image_), code};
            extra[1] = {classes_.offset - skip, skip + classes_.size};
            return size;
          }
          if (length < size) return 0;
          if (!requested) {
            for (uint32_t j = 0; j < c.count; ++j) if (u32(bytes + j * 4) != c.words[j]) return extra ? 0 : size;
            requested = true;
          }
          if (bound(info, bytes + code, off - skip, uint32_t(slot - class_segment_))) {
            const auto word = u64(bytes + code + skip + (slot - class_va_));
            const auto index = uint32_t(word & 0xffffff);
            if ((word >> 63) && !(word & 0x0007ffffff000000ull) && index < count_) {
              const auto* f = part_[Fixups];
              const auto bind = u32(f + imports_ + index * 4), ordinal = bind & 255;
              const auto pos = names_ + (bind >> 9);
              if (ordinal && ordinal <= 0xf0 && direct_library_[ordinal] && !(bind & 0x100) && pos < ranges_[Fixups].size) {
                row_ret_cls[i] = owner_to_cls(text(f + pos, ranges_[Fixups].size - pos));
              }
            } else if (local_sections() && word && !(word & 0x8007ffff00000000ull)) {
              row_ret_local_obj[i] = uint32_t(word);
            }
          }
        }
      }
      if (rows[i].strong_objc && (rows[i].plain_nullary || rows[i].class_argc)) continue;
      bool any_sel = false, any_nullary_sdk = false;
      uint8_t sel_argc = 0;
      uint32_t gp_mask = 0;
      for (const auto& m : sdk_table) {
        if (sel != m.sel) continue;
        any_sel = true;
        if (m.argc == 2) any_nullary_sdk = true;
        if (!sel_argc) {
          sel_argc = m.argc;
          const uint8_t ak[] = {m.a2, m.a3, m.a4};
          for (uint32_t p = 0; p + 2 < m.argc && p < 3; ++p)
            if (!is_fp_pk(ak[p])) gp_mask |= 1u << p;
        }
      }
      // REG-OBJC-FACTORY-BATCH (sdk_class_methods): +dictionary at
      // 0x1016e4920 is one of 38 direct targets. Once all selector batches
      // are present, the adjacent proof checks the whole caller without
      // indexing the single-batch local method slots or tracking ARC.
      if (count > max_targets && !any_sel) continue;
      uint32_t sel_colons = 0;
      for (size_t si = 0; si < sel.size(); ++si)
        if (sel[si] == ':') ++sel_colons;
      const bool local_cand = local_sections() && rows[i].strong_objc && sel_colons <= HEX_USER_CTX_MAX_CALL_PROTO_ARGS - 2u;
      if (!any_sel && !local_cand) continue;
      const uint32_t argc = sel_argc ? sel_argc : (2u + sel_colons);
      const auto general = (count <= max_targets || any_sel) ? class_receiver(c, rows[i].target, argc, sel_argc ? gp_mask : 0u) : 0;
      auto slot = general;
      if (!slot && any_sel && rows[i].strong_objc && c.count <= factory_words) slot = adjacent_factory(c, rows[i].target, sel_argc >= 3);
      if (slot < class_va_ || slot - class_va_ >= classes_.size) continue;
      if (extra && !length) {
        extra[0] = {uint32_t(c.base - image_), code};
        extra[1] = {classes_.offset - skip, skip + classes_.size};
        return size;
      }
      if (length < size) return 0;
      if (!requested) {
        for (uint32_t j = 0; j < c.count; ++j) if (u32(bytes + j * 4) != c.words[j]) return extra ? 0 : size;
        requested = true;
      }
      if (!bound(info, bytes + code, off - skip, uint32_t(slot - class_segment_))) continue;
      const auto word = u64(bytes + code + skip + (slot - class_va_));
      if (general && local_cand && word && !(word & 0x8007ffff00000000ull)) {
        if (local_count < max_targets) {
          local_candidates[local_count] = i;
          local_objs[local_count] = uint32_t(word);
          local_is_inst[local_count] = false;
          ++local_count;
          ++local_class_count;
        }
        continue;
      }
      const auto index = uint32_t(word & 0xffffff);
      if (!(word >> 63) || (word & 0x0007ffffff000000ull) || index >= count_) continue;
      const auto* f = part_[Fixups];
      const auto bind = u32(f + imports_ + index * 4), ordinal = bind & 255;
      const auto pos = names_ + (bind >> 9);
      if (!ordinal || ordinal > 0xf0 || !direct_library_[ordinal] || (bind & 0x100) || pos >= ranges_[Fixups].size) continue;
      const auto owner = text(f + pos, ranges_[Fixups].size - pos);
      for (const auto& m : sdk_table) {
        if (libraries_[ordinal] != m.lib || sel != m.sel || owner != m.owner) continue;
        rows[i].objc_ret_kind = m.ret_kind;
        rows[i].objc_proto_flags = m.proto_flags;
        rows[i].objc_arg_kinds[0] = PK_PTR;
        rows[i].objc_arg_kinds[1] = PK_PTR;
        rows[i].objc_arg_kinds[2] = m.a2;
        rows[i].objc_arg_kinds[3] = m.a3;
        rows[i].objc_arg_kinds[4] = m.a4;
        if (m.ret_kind == RET_PTR) row_ret_cls[i] = owner_to_cls(owner);
        // NSDictionary.h declares +dictionary on NSDictionary, inherited
        // by NSMutableDictionary. Keep the adjacent proof out of ARC tracking.
        const bool empty_dict_mut = (sel == "dictionary" && owner == "_OBJC_CLASS_$_NSMutableDictionary");
        if (m.argc == 2 && (!general || empty_dict_mut)) rows[i].plain_nullary = true;
        else rows[i].class_argc = m.argc;
        break;
      }
    }

    // Return-class must-dataflow propagation: track proven SDK instance classes
    // from verified factory calls (+[Class ...], +[Class alloc/new], -[Class init*],
    // copy/mutableCopy), __cfstring literals, and verified local typed SDK ivars
    // through _objc_retainAutoreleasedReturnValue / _objc_retain / MOV / callee-saved
    // registers, and resolve verified Apple SDK instance methods when every call site
    // of a selector stub agrees on a compatible instance class.
    const auto is_init_sel = [](StringView sel) -> bool {
      if (sel == "init") return true;
      return sel.size() > 4 && sel[0] == 'i' && sel[1] == 'n' && sel[2] == 'i' && sel[3] == 't' &&
             ((sel[4] >= 'A' && sel[4] <= 'Z') || sel[4] == ':');
    };
    const auto to_immutable_cls = [](uint8_t cls) -> uint8_t {
      if (cls == ClsNSMutableString) return ClsNSString;
      if (cls == ClsNSMutableArray) return ClsNSArray;
      if (cls == ClsNSMutableDictionary) return ClsNSDictionary;
      if (cls == ClsNSMutableSet) return ClsNSSet;
      if (cls == ClsNSMutableData) return ClsNSData;
      return cls;
    };
    const auto to_mutable_cls = [](uint8_t cls) -> uint8_t {
      if (cls == ClsNSString || cls == ClsNSMutableString) return ClsNSMutableString;
      if (cls == ClsNSArray || cls == ClsNSMutableArray) return ClsNSMutableArray;
      if (cls == ClsNSDictionary || cls == ClsNSMutableDictionary) return ClsNSMutableDictionary;
      if (cls == ClsNSSet || cls == ClsNSMutableSet) return ClsNSMutableSet;
      if (cls == ClsNSData || cls == ClsNSMutableData) return ClsNSMutableData;
      return ClsNone;
    };
    const auto ivar_type_to_cls = [](StringView enc) -> uint8_t {
      if (enc == "@\"NSString\"") return ClsNSString;
      if (enc == "@\"NSMutableString\"") return ClsNSMutableString;
      if (enc == "@\"NSArray\"") return ClsNSArray;
      if (enc == "@\"NSMutableArray\"") return ClsNSMutableArray;
      if (enc == "@\"NSDictionary\"") return ClsNSDictionary;
      if (enc == "@\"NSMutableDictionary\"") return ClsNSMutableDictionary;
      if (enc == "@\"NSSet\"") return ClsNSSet;
      if (enc == "@\"NSMutableSet\"") return ClsNSMutableSet;
      if (enc == "@\"NSData\"") return ClsNSData;
      if (enc == "@\"NSMutableData\"") return ClsNSMutableData;
      if (enc == "@\"NSNumber\"") return ClsNSNumber;
      if (enc == "@\"NSURL\"") return ClsNSURL;
      if (enc == "@\"NSDate\"") return ClsNSDate;
      if (enc == "@\"NSNotificationCenter\"") return ClsNSNotificationCenter;
      if (enc == "@\"NSError\"") return ClsNSError;
      if (enc == "@\"NSBundle\"") return ClsNSBundle;
      return ClsNone;
    };

    struct LocalIvarSlot {
      uint64_t slot_va;
      uint8_t owner_cls;
      uint8_t sdk_cls;
      uint8_t owner_idx;
      uint8_t has_byte_off;
      uint32_t byte_off;
    };
    constexpr uint32_t kMaxLocalIvars = 64u;
    constexpr uint32_t kMaxLocalVeto = 64u;
    struct LocalObjcMeta {
      uint8_t self_cls = ClsNone;
      uint8_t self_owner_idx = 0xffu;
      LocalIvarSlot ivars[kMaxLocalIvars]{};
      uint32_t ivar_count = 0;
      StringView veto_sels[kMaxLocalVeto]{};
      uint32_t veto_count = 0;
      bool veto_overflow = false;
      bool is_vetoed(StringView sel) const {
        if (veto_overflow) return true;
        for (uint32_t i = 0; i < veto_count; ++i)
          if (veto_sels[i] == sel) return true;
        return false;
      }
      uint8_t find_ivar_cls(uint64_t slot_va) const {
        for (uint32_t i = 0; i < ivar_count; ++i)
          if (ivars[i].slot_va == slot_va) return ivars[i].sdk_cls;
        return ClsNone;
      }
      uint8_t find_ivar_cls_by_off(uint32_t byte_off) const {
        if (self_owner_idx == 0xffu) return ClsNone;
        uint8_t found = ClsNone;
        for (uint32_t i = 0; i < ivar_count; ++i) {
          if (ivars[i].owner_idx != self_owner_idx || !ivars[i].has_byte_off ||
              ivars[i].byte_off != byte_off) continue;
          if (found == ClsNone) found = ivars[i].sdk_cls;
          else if (found != ivars[i].sdk_cls) return ClsNone;
        }
        return found;
      }
    };

    if (has_objc_alloc_helper && !requested) {
      if (extra && !length) {
        extra[0] = {uint32_t(c.base - image_), code};
        extra[1] = {classes_.offset - skip, skip + classes_.size};
        return size;
      }
      if (length >= size) {
        bool words_ok = true;
        for (uint32_t j = 0; j < c.count; ++j) if (u32(bytes + j * 4) != c.words[j]) { words_ok = false; break; }
        if (words_ok) requested = true;
      }
    }

    const auto propagate_instance_classes = [&](const LocalObjcMeta& local_meta) {
      bool any_factory = false, any_is_kind_of = false, any_local_factory = false;
      for (uint32_t i = 0; i < count; ++i) {
        if (row_ret_cls[i] != ClsNone) any_factory = true;
        if (row_ret_local_obj[i] != 0u) any_local_factory = true;
        if (rows[i].selector && rows[i].strong_objc &&
            StringView(rows[i].selector, rows[i].length) == "isKindOfClass:")
          any_is_kind_of = true;
      }
      if ((!any_factory && !any_local_factory && !has_objc_alloc_helper && !cfstrings_.size &&
           !local_meta.ivar_count && local_meta.self_cls == ClsNone && !any_is_kind_of) ||
          c.count > 8192) return;

      // Build basic block table for CFG must-dataflow.
      constexpr uint32_t kMaxWords = 8192, kMaxBB = 1024;
      uint64_t leader[kMaxWords / 64]{};
      auto mark_l = [&](uint32_t idx) { if (idx < c.count) leader[idx >> 6] |= uint64_t(1) << (idx & 63); };
      auto is_l = [&](uint32_t idx) { return (leader[idx >> 6] & (uint64_t(1) << (idx & 63))) != 0; };
      mark_l(0);
      bool has_indirect_br = false;
      for (uint32_t i = 0; i < c.count; ++i) {
        DecInsn d{};
        if (!decode_arm64_word(c.words[i], c.base + 4 * i, c.base, c.count, &d)) return;
        if (d.kind == DEC_BR) {
          // Non-x16/x17 BR may be an internal jump table targeting arbitrary blocks.
          if (d.rn != 16 && d.rn != 17) has_indirect_br = true;
          mark_l(i + 1);
          continue;
        }
        if (d.kind == DEC_BLR) continue;
        if (d.kind == DEC_B_TAIL) {
          if (d.target_idx < c.count) mark_l(d.target_idx);
          mark_l(i + 1);
        } else if (d.kind == DEC_B || d.kind == DEC_B_COND || d.kind == DEC_CBZ ||
                   d.kind == DEC_CBNZ || d.kind == DEC_TBZ || d.kind == DEC_TBNZ) {
          if (d.target_idx >= c.count) return;
          mark_l(d.target_idx);
          mark_l(i + 1);
        } else if (d.kind == DEC_RET || d.kind == DEC_TRAP) {
          mark_l(i + 1);
        }
      }
      uint16_t bb_start[kMaxBB]{};
      uint32_t num_bb = 0;
      for (uint32_t i = 0; i < c.count; ++i) {
        if (!is_l(i)) continue;
        if (num_bb >= kMaxBB) return;
        bb_start[num_bb++] = uint16_t(i);
      }
      auto find_bb = [&](uint32_t idx) -> uint32_t {
        uint32_t lo = 0, hi = num_bb;
        while (lo + 1 < hi) {
          const uint32_t mid = (lo + hi) >> 1;
          if (bb_start[mid] <= idx) lo = mid;
          else hi = mid;
        }
        return lo;
      };

      // Lookup helper for stub row index by target VA.
      auto find_row = [&](uint64_t dst) -> uint32_t {
        for (uint32_t k = 0; k < count; ++k) if (rows[k].target == dst) return k;
        return count;
      };
      auto is_retain_helper = [&](uint32_t k) -> bool {
        if (k >= count || rows[k].selector || !rows[k].strong_objc || !rows[k].length) return false;
        const auto nm = symbol(rows[k]);
        return nm == "_objc_retainAutoreleasedReturnValue" || nm == "_objc_retain";
      };

      // Compact ADRP page and local objc_class intern tables to keep InstState small (WASM safe).
      uint64_t page_vals[64]{};
      uint32_t num_pages = 1; // 0 = unknown
      auto intern_page = [&](uint64_t p) -> uint8_t {
        if (!p) return 0;
        for (uint32_t k = 1; k < num_pages; ++k) if (page_vals[k] == p) return uint8_t(k);
        if (num_pages >= 64) return 0;
        page_vals[num_pages] = p;
        return uint8_t(num_pages++);
      };
      uint32_t local_obj_vals[32]{};
      uint32_t num_local_objs = 1; // 0 = unknown
      auto intern_local_obj = [&](uint32_t off_v) -> uint8_t {
        if (!off_v) return 0;
        for (uint32_t k = 1; k < num_local_objs; ++k) if (local_obj_vals[k] == off_v) return uint8_t(k);
        if (num_local_objs >= 32) return 0;
        local_obj_vals[num_local_objs] = off_v;
        return uint8_t(num_local_objs++);
      };

      // Resolve a strong __objc_classrefs slot VA to a proven SDK Cls enum.
      auto classref_to_sdk_cls = [&](uint64_t slot_va) -> uint8_t {
        if (!requested || length < size || !classes_.size ||
            slot_va < class_va_ || slot_va - class_va_ >= classes_.size ||
            ((slot_va - class_va_) & 7u) != 0u) return ClsNone;
        if (!bound(info, bytes + code, off - skip, uint32_t(slot_va - class_segment_))) return ClsNone;
        const uint64_t cw = u64(bytes + code + skip + (slot_va - class_va_));
        const uint32_t cidx = uint32_t(cw & 0xffffffu);
        if (!(cw >> 63) || (cw & 0x0007ffffff000000ull) || cidx >= count_) return ClsNone;
        const auto* f = part_[Fixups];
        const uint32_t bind = u32(f + imports_ + cidx * 4), ordinal = bind & 255;
        const uint32_t pos = names_ + (bind >> 9);
        if (!ordinal || ordinal > 0xf0 || !direct_library_[ordinal] || (bind & 0x100) ||
            pos >= ranges_[Fixups].size) return ClsNone;
        return owner_to_cls(text(f + pos, ranges_[Fixups].size - pos));
      };
      auto classref_to_local_obj = [&](uint64_t slot_va) -> uint32_t {
        if (!local_sections() || !requested || length < size || !classes_.size ||
            slot_va < class_va_ || slot_va - class_va_ >= classes_.size ||
            ((slot_va - class_va_) & 7u) != 0u) return 0u;
        if (!bound(info, bytes + code, off - skip, uint32_t(slot_va - class_segment_))) return 0u;
        const uint64_t cw = u64(bytes + code + skip + (slot_va - class_va_));
        if (!cw || (cw >> 63) || (cw & 0x8007ffff00000000ull)) return 0u;
        return uint32_t(cw);
      };

      static constexpr uint32_t kMaxSelfSpills = 8u;
      struct InstState {
        uint8_t cls[31];
        uint8_t local_obj_idx[31];
        uint8_t adrp_page[31];
        uint8_t ivar_cls[31];
        uint8_t is_self[31];
        uint8_t class_ref_cls[31];
        uint8_t class_ref_local_idx[31];
        uint8_t args;
        uint8_t pending_cls;
        uint8_t pending_local_idx;
        uint64_t void_mask;
        uint8_t visited;
        uint8_t x0_saved_from;
        uint8_t kind_reg;
        uint8_t kind_cls;
        uint8_t self_spill_valid;
        int16_t self_spill_off[kMaxSelfSpills];
        uint64_t arc_va[31];
        uint64_t pending_arc;
      };
      auto fp_slot_off = [](uint32_t w, const DecInsn& d, int16_t* out_off) -> bool {
        if (d.rn != 29u) return false;
        if ((w & 0xffe00c00u) == 0xf8000000u || (w & 0xffe00c00u) == 0xf8400000u) {
          int32_t imm9 = int32_t((w >> 12) & 0x1ffu);
          if (imm9 & 0x100) imm9 -= 0x200;
          *out_off = int16_t(imm9);
          return true;
        }
        if ((w & 0xffc00000u) == 0xf9000000u || (w & 0xffc00000u) == 0xf9400000u) {
          const uint32_t uoff = uint32_t((w >> 10) & 0xfffu) * 8u;
          if (uoff > 32767u) return false;
          *out_off = int16_t(uoff);
          return true;
        }
        return false;
      };
      auto clear_self_spill = [&](InstState& st, int16_t soff) {
        for (uint32_t si = 0; si < kMaxSelfSpills; ++si) {
          if ((st.self_spill_valid & uint8_t(1u << si)) && st.self_spill_off[si] == soff) {
            st.self_spill_valid &= uint8_t(~(1u << si));
            st.self_spill_off[si] = 0;
          }
        }
      };
      auto set_self_spill = [&](InstState& st, int16_t soff) {
        for (uint32_t si = 0; si < kMaxSelfSpills; ++si) {
          if ((st.self_spill_valid & uint8_t(1u << si)) && st.self_spill_off[si] == soff) return;
        }
        for (uint32_t si = 0; si < kMaxSelfSpills; ++si) {
          if (!(st.self_spill_valid & uint8_t(1u << si))) {
            st.self_spill_valid |= uint8_t(1u << si);
            st.self_spill_off[si] = soff;
            return;
          }
        }
      };
      auto has_self_spill = [&](const InstState& st, int16_t soff) -> bool {
        for (uint32_t si = 0; si < kMaxSelfSpills; ++si) {
          if ((st.self_spill_valid & uint8_t(1u << si)) && st.self_spill_off[si] == soff) return true;
        }
        return false;
      };
      auto step = [&](uint32_t i, InstState& st, uint8_t* seen_cls, uint8_t* seen_local_obj,
                      uint8_t* seen_args, uint64_t* seen_arc, uint64_t* seen_void_read, bool collect) -> bool {
        const uint32_t w = c.words[i];
        DecInsn d{};
        if (!decode_arm64_word(w, c.base + 4 * i, c.base, c.count, &d)) return false;
        if (d.kind == DEC_B || d.kind == DEC_B_COND || d.kind == DEC_CBZ || d.kind == DEC_CBNZ ||
            d.kind == DEC_TBZ || d.kind == DEC_TBNZ) {
          if (collect && st.void_mask && (d.kind == DEC_CBZ || d.kind == DEC_CBNZ ||
              d.kind == DEC_TBZ || d.kind == DEC_TBNZ) && d.rd == 0) {
            *seen_void_read |= st.void_mask;
          }
          return true;
        }
        if (d.kind == DEC_RET || d.kind == DEC_TRAP || d.kind == DEC_BR) return true;
        if (w == 0xaa1d03fdu) return true; // MOV X29, X29 (ARC marker)
        if (d.kind == DEC_BLR) {
          for (uint32_t r = 0; r < 19; ++r) {
            st.cls[r] = ClsNone; st.local_obj_idx[r] = 0; st.arc_va[r] = 0; st.adrp_page[r] = 0; st.ivar_cls[r] = 0; st.is_self[r] = 0; st.class_ref_cls[r] = ClsNone; st.class_ref_local_idx[r] = 0;
          }
          st.cls[30] = ClsNone; st.local_obj_idx[30] = 0; st.arc_va[30] = 0; st.adrp_page[30] = 0; st.ivar_cls[30] = 0; st.is_self[30] = 0; st.class_ref_cls[30] = ClsNone; st.class_ref_local_idx[30] = 0;
          st.pending_cls = ClsNone;
          st.pending_local_idx = 0;
          st.pending_arc = 0;
          st.void_mask = 0;
          st.args = 0;
          st.x0_saved_from = 0;
          st.kind_reg = 0;
          st.kind_cls = ClsNone;
          return true;
        }
        if (d.kind == DEC_BL || d.kind == DEC_B_TAIL) {
          const uint32_t k = find_row(d.target_addr);
          if (collect && k < count && rows[k].selector && rows[k].strong_objc &&
              !rows[k].plain_nullary && !rows[k].class_argc && !rows[k].instance_argc) {
            uint8_t rcls = st.cls[0];
            if (rcls != ClsNone && (st.cls[2] == rcls || st.cls[3] == rcls || st.cls[4] == rcls))
              rcls = ClsNone;
            if (seen_cls[k] == 0xffu) { seen_cls[k] = rcls; seen_arc[k] = rcls != ClsNone ? st.arc_va[0] : 0; }
            else if (seen_cls[k] != rcls) { seen_cls[k] = ClsNone; seen_arc[k] = 0; }
            else if (!seen_arc[k]) seen_arc[k] = st.arc_va[0];
            const uint8_t rlobj = st.local_obj_idx[0];
            if (seen_local_obj[k] == 0xffu) seen_local_obj[k] = rlobj;
            else if (seen_local_obj[k] != rlobj) seen_local_obj[k] = 0u;
            seen_args[k] &= st.args;
          }
          uint8_t next_pending = ClsNone;
          uint8_t next_local = 0;
          uint64_t next_arc = 0;
          uint64_t next_void = 0;
          uint8_t next_cls_ref = ClsNone;
          uint8_t next_kind_reg = 0;
          uint8_t next_kind_cls = ClsNone;
          if (k < count && rows[k].strong_objc) {
            if (is_retain_helper(k) && (st.pending_cls != ClsNone || st.pending_local_idx != 0u)) {
              next_pending = st.pending_cls;
              next_local = st.pending_local_idx;
              next_arc = rows[k].target;
            } else if (row_ret_cls[k] != ClsNone) {
              next_pending = row_ret_cls[k];
              next_arc = rows[k].arc_helper_va;
            } else if (row_ret_local_obj[k] != 0u) {
              next_local = intern_local_obj(row_ret_local_obj[k]);
            } else if (!rows[k].selector && rows[k].length) {
              const auto nm = symbol(rows[k]);
              const bool is_alloc = (nm == "_objc_alloc" || nm == "_objc_allocWithZone");
              const bool is_alloc_init = (nm == "_objc_alloc_init" || nm == "_objc_opt_new");
              if (is_alloc || (is_alloc_init && !local_meta.is_vetoed("init"))) {
                if (st.class_ref_cls[0] != ClsNone) {
                  next_pending = st.class_ref_cls[0];
                  next_arc = rows[k].target;
                } else if (st.class_ref_local_idx[0] != 0u) {
                  next_local = st.class_ref_local_idx[0];
                }
              }
            } else if (rows[k].selector) {
              const StringView msel(rows[k].selector, rows[k].length);
              if (msel == "class" && st.class_ref_cls[0] != ClsNone) {
                next_cls_ref = st.class_ref_cls[0];
              } else if (msel == "isKindOfClass:" &&
                         st.x0_saved_from >= 19u && st.x0_saved_from <= 28u &&
                         st.class_ref_cls[2] != ClsNone) {
                next_kind_reg = st.x0_saved_from;
                next_kind_cls = st.class_ref_cls[2];
              } else if (st.cls[0] != ClsNone && !local_meta.is_vetoed(msel)) {
                if (is_init_sel(msel)) {
                  next_pending = st.cls[0];
                  next_arc = st.arc_va[0];
                } else if (msel == "copy") {
                  next_pending = to_immutable_cls(st.cls[0]);
                  next_arc = st.arc_va[0];
                } else if (msel == "mutableCopy") {
                  next_pending = to_mutable_cls(st.cls[0]);
                  next_arc = next_pending != ClsNone ? st.arc_va[0] : 0;
                }
              } else if (st.local_obj_idx[0] != 0u && msel == "init") {
                next_local = st.local_obj_idx[0];
              }
            }
            if (rows[k].selector && k < 64) {
              const StringView msel(rows[k].selector, rows[k].length);
              if (msel == "addObject:" || msel == "setObject:forKey:" ||
                  msel == "setObject:forKeyedSubscript:" || msel == "removeObjectForKey:" ||
                  msel == "removeAllObjects" || msel == "removeObjectAtIndex:" ||
                  msel == "removeObject:" || msel == "postNotificationName:object:userInfo:" ||
                  msel == "postNotificationName:object:") {
                next_void = 1ULL << k;
              }
            }
          }
          if (d.kind == DEC_BL) {
            for (uint32_t r = 0; r < 19; ++r) {
              st.cls[r] = ClsNone; st.local_obj_idx[r] = 0; st.arc_va[r] = 0; st.adrp_page[r] = 0; st.ivar_cls[r] = 0; st.is_self[r] = 0; st.class_ref_cls[r] = ClsNone; st.class_ref_local_idx[r] = 0;
            }
            st.cls[30] = ClsNone; st.local_obj_idx[30] = 0; st.arc_va[30] = 0; st.adrp_page[30] = 0; st.ivar_cls[30] = 0; st.is_self[30] = 0; st.class_ref_cls[30] = ClsNone; st.class_ref_local_idx[30] = 0;
            st.cls[0] = next_pending;
            st.local_obj_idx[0] = next_local;
            st.arc_va[0] = next_arc;
            st.class_ref_cls[0] = next_cls_ref;
            st.pending_cls = next_pending;
            st.pending_local_idx = next_local;
            st.pending_arc = next_arc;
            st.void_mask = next_void;
            st.args = 0;
            st.x0_saved_from = 0;
            st.kind_reg = next_kind_reg;
            st.kind_cls = next_kind_cls;
          }
          return true;
        }
        st.pending_cls = ClsNone;
        st.pending_local_idx = 0;
        st.pending_arc = 0;
        if (d.kind == DEC_SVC) {
          for (uint32_t r = 0; r < 19; ++r) {
            st.cls[r] = ClsNone; st.local_obj_idx[r] = 0; st.arc_va[r] = 0; st.adrp_page[r] = 0; st.ivar_cls[r] = 0; st.is_self[r] = 0; st.class_ref_cls[r] = ClsNone; st.class_ref_local_idx[r] = 0;
          }
          st.void_mask = 0;
          st.args = 0;
          st.x0_saved_from = 0;
          st.kind_reg = 0;
          st.kind_cls = ClsNone;
          return true;
        }
        auto clear_r = [&](uint32_t r) {
          if (r >= 31) return;
          st.cls[r] = ClsNone; st.local_obj_idx[r] = 0; st.arc_va[r] = 0; st.adrp_page[r] = 0; st.ivar_cls[r] = 0; st.is_self[r] = 0; st.class_ref_cls[r] = ClsNone; st.class_ref_local_idx[r] = 0;
          if (r >= 2 && r <= 4) st.args &= uint8_t(~(1u << (r - 2)));
          if (r == 0 || r == st.x0_saved_from) st.x0_saved_from = 0;
          if (r == 0 || r == st.kind_reg) { st.kind_reg = 0; st.kind_cls = ClsNone; }
        };
        if (d.kind == DEC_STP) {
          if (collect && st.void_mask && (d.rd == 0 || d.rm == 0 || d.rn == 0)) *seen_void_read |= st.void_mask;
          if (d.rn == 29u && st.self_spill_valid) {
            int32_t imm7 = int32_t((w >> 15) & 0x7fu);
            if (imm7 & 0x40) imm7 -= 0x80;
            const int16_t soff = int16_t(imm7 * 8);
            clear_self_spill(st, soff);
            clear_self_spill(st, int16_t(soff + 8));
          }
          if (d.rn < 31 && ((w >> 23) & 3u) != 2u) clear_r(d.rn);
          return true;
        }
        if (d.kind == DEC_LDP) {
          if (collect && st.void_mask && d.rn == 0) *seen_void_read |= st.void_mask;
          if (d.rd == 0 || d.rm == 0) st.void_mask = 0;
          clear_r(d.rd);
          clear_r(d.rm);
          if (d.rn < 31 && ((w >> 23) & 3u) != 2u) clear_r(d.rn);
          return true;
        }
        if (d.kind == DEC_MEM_STORE) {
          if (collect && st.void_mask && (d.rd == 0 || d.rn == 0)) *seen_void_read |= st.void_mask;
          int16_t soff = 0;
          if (fp_slot_off(w, d, &soff)) {
            if (d.rd < 31 && st.is_self[d.rd]) set_self_spill(st, soff);
            else clear_self_spill(st, soff);
          }
          if (d.rn < 31 && (w & 0x3b000000u) != 0x39000000u) clear_r(d.rn);
          return true;
        }
        if (d.flags & DEC_FLAG_FP_SIMD) {
          if (d.kind == DEC_FP_BINOP || d.kind == DEC_FP_MADD || d.kind == DEC_FP_UNOP ||
              d.kind == DEC_FP_CVT || d.kind == DEC_FP_CMP || d.kind == DEC_FP_CCMP ||
              d.kind == DEC_FP_CSEL || d.kind == DEC_SIMD_BINOP || d.kind == DEC_SIMD_UNOP ||
              d.kind == DEC_SIMD_DUP || d.kind == DEC_SIMD_MOVI || d.kind == DEC_SIMD_LANE ||
              d.kind == DEC_SIMD_TBL) return true;
          if (d.kind == DEC_FP_MOV &&
              ((w & 0x5f201c00u) == 0x1e201000u || (w & 0x5f3ffc00u) == 0x1e204000u ||
               (w & 0x5f3ffc00u) == 0x1e270000u)) return true;
          if (d.kind == DEC_MEM_LOAD && (w & 0x3f000000u) == 0x3d000000u) return true;
        }
        if ((w & 0xbf8003ffu) == 0x910003ffu) return true;
        if (d.rd >= 31) return true;
        if (collect && st.void_mask) {
          const bool mov = (w & 0xffe0ffe0u) == 0xaa0003e0u;
          const bool load = (w & 0xffc00000u) == 0xf9400000u;
          const bool add = (w & 0xff800000u) == 0x91000000u;
          if ((mov && d.rm == 0) || ((load || add || d.kind == DEC_ADD_IMM || d.kind == DEC_SUB_IMM) && d.rn == 0)) {
            *seen_void_read |= st.void_mask;
          }
        }
        if (d.rd == 0) { st.void_mask = 0; st.x0_saved_from = 0; st.kind_reg = 0; st.kind_cls = ClsNone; }
        if (d.rd == st.x0_saved_from) st.x0_saved_from = 0;
        if (d.rd == st.kind_reg) { st.kind_reg = 0; st.kind_cls = ClsNone; }
        uint8_t new_cls = ClsNone;
        uint8_t new_local_obj = 0;
        uint64_t new_arc = 0;
        uint8_t new_page = 0;
        uint8_t new_ivar_cls = ClsNone;
        uint8_t new_is_self = 0;
        uint8_t new_cls_ref = ClsNone;
        uint8_t new_cls_ref_local = 0;
        if (d.rd >= 2 && d.rd <= 4) st.args &= uint8_t(~(1u << (d.rd - 2)));
        if ((w & 0x7fe0ffe0u) == 0x2a0003e0u) { // MOV Xd/Wd, Xm/Wm
          if (d.rd >= 2 && d.rd <= 4) st.args |= uint8_t(1u << (d.rd - 2));
          if ((w & 0xffe0ffe0u) == 0xaa0003e0u && d.rm < 31) {
            new_cls = st.cls[d.rm];
            new_local_obj = st.local_obj_idx[d.rm];
            new_arc = st.arc_va[d.rm];
            new_page = st.adrp_page[d.rm];
            new_ivar_cls = st.ivar_cls[d.rm];
            new_is_self = st.is_self[d.rm];
            new_cls_ref = st.class_ref_cls[d.rm];
            new_cls_ref_local = st.class_ref_local_idx[d.rm];
            if (d.rd == 0 && d.rm >= 19u && d.rm <= 28u) st.x0_saved_from = uint8_t(d.rm);
          }
        } else if (d.kind == DEC_ADRP) {
          if (d.rd >= 2 && d.rd <= 4) st.args |= uint8_t(1u << (d.rd - 2));
          new_page = intern_page(d.target_addr);
        } else if (d.kind == DEC_ADD_IMM) {
          if (d.rd >= 2 && d.rd <= 4) st.args |= uint8_t(1u << (d.rd - 2));
          if (cfstrings_.size && (w & 0xff800000u) == 0x91000000u && d.rn < 31 && st.adrp_page[d.rn]) {
            const uint64_t delta = uint64_t((w >> 10) & 0xfffu) * (((w >> 22) & 1u) ? 4096u : 1u);
            const uint64_t base_p = page_vals[st.adrp_page[d.rn]];
            if (base_p <= UINT64_MAX - delta) {
              const uint64_t addr = base_p + delta;
              if (addr >= cfstring_va_ && addr - cfstring_va_ < cfstrings_.size &&
                  ((addr - cfstring_va_) & 31u) == 0u) {
                new_cls = ClsNSString;
              }
            }
          }
        } else if (d.kind == DEC_MEM_LOAD) {
          if (d.rd >= 2 && d.rd <= 4) st.args |= uint8_t(1u << (d.rd - 2));
          int16_t soff = 0;
          if (fp_slot_off(w, d, &soff) && has_self_spill(st, soff)) {
            new_is_self = 1;
          }
          if (((w & 0xffc00000u) == 0xb9800000u || (w & 0xffc00000u) == 0xf9400000u) &&
              d.rn < 31 && st.adrp_page[d.rn]) {
            const uint64_t scale = ((w & 0xffc00000u) == 0xb9800000u) ? 4u : 8u;
            const uint64_t delta = uint64_t((w >> 10) & 0xfffu) * scale;
            const uint64_t base_p = page_vals[st.adrp_page[d.rn]];
            if (base_p <= UINT64_MAX - delta) {
              const uint64_t slot_va = base_p + delta;
              if (local_meta.ivar_count) new_ivar_cls = local_meta.find_ivar_cls(slot_va);
              if (scale == 8u) {
                new_cls_ref = classref_to_sdk_cls(slot_va);
                if (new_cls_ref == ClsNone) new_cls_ref_local = intern_local_obj(classref_to_local_obj(slot_va));
              }
            }
          } else if (local_meta.ivar_count && (w & 0xffe0fc00u) == 0xf8606800u && d.rn < 31 && d.rm < 31 &&
                     st.is_self[d.rn] && st.ivar_cls[d.rm] != ClsNone) {
            // LDR Xd, [self, ivar_offset]
            new_cls = st.ivar_cls[d.rm];
          } else if (local_meta.ivar_count && (w & 0xffc00000u) == 0xf9400000u && d.rn < 31 &&
                     st.is_self[d.rn]) {
            // LDR Xd, [self, #uimm*8] matched against dereferenced __objc_ivar offset
            const uint32_t byte_off = uint32_t((w >> 10) & 0xfffu) * 8u;
            const uint8_t ic = local_meta.find_ivar_cls_by_off(byte_off);
            if (ic != ClsNone) new_cls = ic;
          }
        } else if (d.kind == DEC_MOVZ || d.kind == DEC_MOVN || d.kind == DEC_MOVK ||
                   d.kind == DEC_SUB_IMM) {
          if (d.rd >= 2 && d.rd <= 4) st.args |= uint8_t(1u << (d.rd - 2));
        }
        st.cls[d.rd] = new_cls;
        st.local_obj_idx[d.rd] = new_local_obj;
        st.arc_va[d.rd] = new_arc;
        st.adrp_page[d.rd] = new_page;
        st.ivar_cls[d.rd] = new_ivar_cls;
        st.is_self[d.rd] = new_is_self;
        st.class_ref_cls[d.rd] = new_cls_ref;
        st.class_ref_local_idx[d.rd] = new_cls_ref_local;
        return true;
      };

      for (uint32_t pass = 0; pass < 2; ++pass) {
        InstState in_st[kMaxBB]{};
        uint16_t wl[kMaxBB]{};
        uint8_t in_wl[kMaxBB]{};
        uint32_t wl_head = 0, wl_tail = 0, wl_count = 0;
        auto push_wl = [&](uint32_t bb) {
          if (in_wl[bb] || wl_count >= kMaxBB) return;
          wl[wl_tail] = uint16_t(bb);
          wl_tail = (wl_tail + 1u) % kMaxBB;
          in_wl[bb] = 1;
          ++wl_count;
        };
        auto merge_into = [&](uint32_t dst_bb, const InstState& out) {
          if (has_indirect_br && dst_bb != 0) return;
          auto& dst = in_st[dst_bb];
          if (!dst.visited) {
            dst = out;
            dst.visited = 1;
            push_wl(dst_bb);
            return;
          }
          bool ch = false;
          for (uint32_t r = 0; r < 31; ++r) {
            if (dst.cls[r] != out.cls[r]) { dst.cls[r] = ClsNone; dst.arc_va[r] = 0; ch = true; }
            else if (!dst.arc_va[r] && out.arc_va[r]) { dst.arc_va[r] = out.arc_va[r]; ch = true; }
            if (dst.local_obj_idx[r] != out.local_obj_idx[r]) { dst.local_obj_idx[r] = 0; ch = true; }
            if (dst.adrp_page[r] != out.adrp_page[r]) { dst.adrp_page[r] = 0; ch = true; }
            if (dst.ivar_cls[r] != out.ivar_cls[r]) { dst.ivar_cls[r] = ClsNone; ch = true; }
            if (dst.is_self[r] != out.is_self[r]) { dst.is_self[r] = 0; ch = true; }
            if (dst.class_ref_cls[r] != out.class_ref_cls[r]) { dst.class_ref_cls[r] = ClsNone; ch = true; }
            if (dst.class_ref_local_idx[r] != out.class_ref_local_idx[r]) { dst.class_ref_local_idx[r] = 0; ch = true; }
          }
          for (uint32_t si = 0; si < kMaxSelfSpills; ++si) {
            if ((dst.self_spill_valid & uint8_t(1u << si)) &&
                !has_self_spill(out, dst.self_spill_off[si])) {
              dst.self_spill_valid &= uint8_t(~(1u << si));
              dst.self_spill_off[si] = 0;
              ch = true;
            }
          }
          if (dst.x0_saved_from != out.x0_saved_from) { dst.x0_saved_from = 0; ch = true; }
          if (dst.kind_reg != out.kind_reg || dst.kind_cls != out.kind_cls) {
            dst.kind_reg = 0; dst.kind_cls = ClsNone; ch = true;
          }
          const uint8_t na = uint8_t(dst.args & out.args);
          if (na != dst.args) { dst.args = na; ch = true; }
          if (dst.pending_cls != out.pending_cls) { dst.pending_cls = ClsNone; dst.pending_arc = 0; ch = true; }
          if (dst.pending_local_idx != out.pending_local_idx) { dst.pending_local_idx = 0; ch = true; }
          const uint64_t nvm = dst.void_mask | out.void_mask;
          if (nvm != dst.void_mask) { dst.void_mask = nvm; ch = true; }
          if (ch) push_wl(dst_bb);
        };
        in_st[0].visited = 1;
        in_st[0].is_self[0] = 1;
        if (local_meta.self_cls != ClsNone) in_st[0].cls[0] = local_meta.self_cls;
        push_wl(0);
        const uint32_t max_steps = num_bb * 16u + 64u;
        uint32_t steps = 0;
        while (wl_count && steps < max_steps) {
          ++steps;
          const uint32_t b = wl[wl_head];
          wl_head = (wl_head + 1u) % kMaxBB;
          in_wl[b] = 0;
          --wl_count;
          InstState cur = in_st[b];
          const uint32_t s = bb_start[b];
          const uint32_t e = (b + 1 < num_bb) ? bb_start[b + 1] : c.count;
          for (uint32_t i = s; i < e; ++i) {
            if (!step(i, cur, nullptr, nullptr, nullptr, nullptr, nullptr, false)) return;
          }
          const uint32_t last = e - 1;
          DecInsn d{};
          if (!decode_arm64_word(c.words[last], c.base + 4 * last, c.base, c.count, &d)) return;
          if (d.kind == DEC_RET || d.kind == DEC_TRAP || d.kind == DEC_BR) continue;
          if (d.kind == DEC_B_TAIL) {
            if (d.target_idx < c.count) merge_into(find_bb(d.target_idx), cur);
            continue;
          }
          if (d.kind == DEC_B) {
            merge_into(find_bb(d.target_idx), cur);
            continue;
          }
          if (d.kind == DEC_B_COND || d.kind == DEC_CBZ || d.kind == DEC_CBNZ ||
              d.kind == DEC_TBZ || d.kind == DEC_TBNZ) {
            const uint32_t lw = c.words[last];
            const bool is_bit0 = (d.kind == DEC_TBZ || d.kind == DEC_TBNZ) &&
                                 (((lw >> 31) & 1u) == 0u && ((lw >> 19) & 0x1fu) == 0u);
            const bool tests_kind = cur.kind_reg >= 19u && cur.kind_reg <= 28u &&
                                    cur.kind_cls != ClsNone && d.rd == 0u &&
                                    (d.kind == DEC_CBZ || d.kind == DEC_CBNZ || is_bit0);
            if (tests_kind) {
              const bool truthy_taken = (d.kind == DEC_CBNZ || d.kind == DEC_TBNZ);
              InstState cur_true = cur;
              cur_true.kind_reg = 0; cur_true.kind_cls = ClsNone;
              if (cur_true.cls[cur.kind_reg] == ClsNone ||
                  !cls_matches(cur_true.cls[cur.kind_reg], cur.kind_cls)) {
                cur_true.cls[cur.kind_reg] = cur.kind_cls;
                cur_true.arc_va[cur.kind_reg] = 0;
              }
              InstState cur_false = cur;
              cur_false.kind_reg = 0; cur_false.kind_cls = ClsNone;
              merge_into(find_bb(d.target_idx), truthy_taken ? cur_true : cur_false);
              if (b + 1 < num_bb) merge_into(b + 1, truthy_taken ? cur_false : cur_true);
            } else {
              merge_into(find_bb(d.target_idx), cur);
              if (b + 1 < num_bb) merge_into(b + 1, cur);
            }
            continue;
          }
          if (b + 1 < num_bb) merge_into(b + 1, cur);
        }
        if (wl_count) return;

        uint8_t seen_cls[max_targets]{};
        uint8_t seen_local_obj[max_targets]{};
        uint8_t seen_args[max_targets]{};
        uint64_t seen_arc[max_targets]{};
        uint64_t seen_void_read = 0;
        for (uint32_t k = 0; k < count; ++k) { seen_cls[k] = 0xffu; seen_local_obj[k] = 0xffu; seen_args[k] = 0x7u; }
        for (uint32_t b = 0; b < num_bb; ++b) {
          const uint32_t s = bb_start[b];
          const uint32_t e = (b + 1 < num_bb) ? bb_start[b + 1] : c.count;
          InstState cur = in_st[b].visited ? in_st[b] : InstState{};
          for (uint32_t i = s; i < e; ++i) {
            if (!step(i, cur, seen_cls, seen_local_obj, seen_args, seen_arc, &seen_void_read, true)) return;
          }
        }

        bool any_new = false;
        for (uint32_t k = 0; k < count; ++k) {
          if (!rows[k].selector || !rows[k].strong_objc ||
              rows[k].plain_nullary || rows[k].class_argc || rows[k].instance_argc) continue;
          const uint8_t cls = seen_cls[k];
          if (cls == ClsNone || cls == 0xffu) continue;
          const StringView sel(rows[k].selector, rows[k].length);
          for (const auto& im : sdk_instance_table) {
            if (!cls_matches(cls, im.cls) || sel != im.sel) continue;
            if (im.ret_kind == RET_VOID && (k >= 64 || (seen_void_read & (1ULL << k)))) break;
            // Verify required GP argument registers are defined on all incoming paths.
            uint32_t req = 0;
            const uint8_t ak[] = {im.a2, im.a3, im.a4};
            for (uint32_t p = 0; p + 2 < im.argc && p < 3; ++p)
              if (!is_fp_pk(ak[p])) req |= 1u << p;
            if ((seen_args[k] & req) != req) break;
            rows[k].objc_ret_kind = im.ret_kind;
            rows[k].objc_proto_flags = im.proto_flags;
            rows[k].objc_arg_kinds[0] = PK_PTR;
            rows[k].objc_arg_kinds[1] = PK_PTR;
            rows[k].objc_arg_kinds[2] = im.a2;
            rows[k].objc_arg_kinds[3] = im.a3;
            rows[k].objc_arg_kinds[4] = im.a4;
            rows[k].arc_helper_va = seen_arc[k];
            if (im.argc == 2) rows[k].plain_nullary = true;
            else rows[k].class_argc = im.argc;
            if (im.ret_cls != ClsNone) row_ret_cls[k] = im.ret_cls;
            any_new = true;
            break;
          }
        }
        if (!any_new) {
          if (count <= max_targets && local_sections()) {
            for (uint32_t k = 0; k < count && local_count < max_targets; ++k) {
              if (!rows[k].selector || !rows[k].strong_objc ||
                  rows[k].plain_nullary || rows[k].class_argc || rows[k].instance_argc) continue;
              const uint8_t lidx = seen_local_obj[k];
              if (lidx == 0u || lidx == 0xffu || lidx >= num_local_objs) continue;
              const StringView sel(rows[k].selector, rows[k].length);
              uint32_t colons = 0u;
              for (size_t si = 0; si < sel.size(); ++si) if (sel[si] == ':') ++colons;
              if (colons > HEX_USER_CTX_MAX_CALL_PROTO_ARGS - 2u) continue;
              bool dup = false;
              for (uint32_t lc = 0; lc < local_count; ++lc) {
                if (local_candidates[lc] == k) { dup = true; break; }
              }
              if (dup) continue;
              local_candidates[local_count] = k;
              local_objs[local_count] = local_obj_vals[lidx];
              local_is_inst[local_count] = true;
              ++local_count;
            }
          }
          break;
        }
      }
    };

    // P4: Collect bounded local ObjC metadata (typed SDK ivar offset slots + non-object
    // return-encoding veto for local init*/copy/mutableCopy overrides) when available.
    LocalObjcMeta local_meta{};
    bool want_local_meta = false;
    if (!local_count && local_sections() && requested && length >= size && lists_.size <= 4096) {
      if (ivars_.size) want_local_meta = true;
      for (uint32_t i = 0; i < count && !want_local_meta; ++i) {
        if (!rows[i].selector || !rows[i].strong_objc) continue;
        const StringView s(rows[i].selector, rows[i].length);
        if (is_init_sel(s) || s == "copy" || s == "mutableCopy") want_local_meta = true;
      }
    }
    if (want_local_meta && length > size) {
      Pages lp{bytes + size, length - size, limit - size, nullptr};
      const auto contains = [](Range r, uint32_t pos, uint32_t sz) {
        return pos >= r.offset && fits(pos - r.offset, sz, r.size);
      };
      const uint32_t seg_off = uint32_t(ref_segment_ - image_);
      const uint32_t const_off = uint32_t(data_ - image_);
      const auto page_of = [](uint32_t pos, uint32_t start, const Chain& ch) {
        return pos - (pos - start) % ch.page_size;
      };
      auto load_word = [&](uint32_t pos, bool table = false) -> uint64_t {
        const auto& ch = table ? got_chain_ : info;
        const auto start = table ? const_off : seg_off;
        const auto first = page_of(pos, start, ch);
        const auto* b = lp.at(first, pos - first + 8);
        if (!b || !bound(ch, b, first - start, pos - start)) return 0;
        return u64(b + pos - first);
      };
      auto load_local = [&](uint32_t pos, bool table = false) -> uint32_t {
        const auto w = load_word(pos, table);
        return (w & 0x8007ffff00000000ull) ? 0u : uint32_t(w);
      };
      const uint32_t lfirst = page_of(lists_.offset, const_off, got_chain_);
      if (lp.add(lfirst, lists_.offset + lists_.size - lfirst) && lp.ready()) {
        const uint32_t ncls = lists_.size / 8;
        const uint32_t cap_cls = ncls < 64u ? ncls : 64u;
        uint32_t cls_objs[64]{};
        uint32_t cls_count = 0;
        for (uint32_t ci = 0; ci < cap_cls; ++ci) {
          const uint32_t obj = load_local(lists_.offset + ci * 8, true);
          if (!obj || (obj & 7) || !contains(objects_, obj, 40) || obj < seg_off) continue;
          const uint32_t pg = page_of(obj, seg_off, info);
          const uint32_t n = objects_.offset + objects_.size - pg;
          if (!fits(obj - pg, 40, info.page_size) || !lp.add(pg, n < info.page_size ? n : info.page_size)) continue;
          cls_objs[cls_count++] = obj;
        }
        if (cls_count && lp.ready()) {
          uint32_t ros[64]{};
          uint32_t ro_count = 0;
          for (uint32_t ci = 0; ci < cls_count; ++ci) {
            const uint32_t rop = load_local(cls_objs[ci] + 32);
            if (!rop || (rop & 7) || !contains(ro_, rop, 72) || rop < seg_off) continue;
            const uint32_t pg = page_of(rop, seg_off, info);
            const uint32_t n = ro_.offset + ro_.size - pg;
            if (!fits(rop - pg, 72, info.page_size) || !lp.add(pg, n < info.page_size ? n : info.page_size)) continue;
            ros[ro_count++] = rop;
          }
          if (ro_count && lp.ready()) {
            const uint32_t sel_first = page_of(uint32_t(ref_va_ - image_), seg_off, info);
            for (uint32_t ci = 0; ci < ro_count; ++ci) {
              const uint32_t rop = ros[ci];
              const uint32_t nm = load_local(rop + 24);
              const uint32_t mlist = load_local(rop + 32);
              const uint32_t ivlist = load_local(rop + 48);
              uint8_t owner_cls = ClsNone;
              if (contains(classNames_, nm, 1)) {
                const uint32_t nleft = classNames_.offset + classNames_.size - nm;
                const uint32_t nfetch = nleft < 64u ? nleft : 64u;
                if (lp.add(nm, nfetch) && lp.ready()) {
                  const StringView cn = text(lp.at(nm, nfetch), nfetch);
                  if (cn == "NSString") owner_cls = ClsNSString;
                  else if (cn == "NSMutableString") owner_cls = ClsNSMutableString;
                  else if (cn == "NSArray") owner_cls = ClsNSArray;
                  else if (cn == "NSMutableArray") owner_cls = ClsNSMutableArray;
                  else if (cn == "NSDictionary") owner_cls = ClsNSDictionary;
                  else if (cn == "NSMutableDictionary") owner_cls = ClsNSMutableDictionary;
                  else if (cn == "NSSet") owner_cls = ClsNSSet;
                  else if (cn == "NSMutableSet") owner_cls = ClsNSMutableSet;
                  else if (cn == "NSData") owner_cls = ClsNSData;
                  else if (cn == "NSMutableData") owner_cls = ClsNSMutableData;
                  else if (cn == "NSNumber") owner_cls = ClsNSNumber;
                  else if (cn == "NSURL") owner_cls = ClsNSURL;
                  else if (cn == "NSDate") owner_cls = ClsNSDate;
                  else if (cn == "NSNotificationCenter") owner_cls = ClsNSNotificationCenter;
                  else if (cn == "NSError") owner_cls = ClsNSError;
                  else if (cn == "NSBundle") owner_cls = ClsNSBundle;
                }
              }
              if (mlist) {
                if ((mlist & 3) || !contains(methodLists_, mlist, 20)) {
                  local_meta.veto_overflow = true;
                } else {
                  const uint32_t mleft = methodLists_.offset + methodLists_.size - mlist;
                  const uint32_t mfetch = mleft < (8u + 12u * 64u) ? mleft : (8u + 12u * 64u);
                  if (!lp.add(mlist, mfetch) || !lp.ready()) {
                    local_meta.veto_overflow = true;
                  } else {
                    const auto* mp = lp.at(mlist, mfetch);
                    const uint32_t mcnt = mp ? u32(mp + 4) : 0u;
                    if (!mp || u32(mp) != 0x8000000cu || mcnt == 0u || mcnt > 64u || 8u + 12u * mcnt > mleft) {
                      local_meta.veto_overflow = true;
                    } else {
                      for (uint32_t mi = 0; mi < mcnt; ++mi) {
                        const uint32_t delta = 8u + 12u * mi;
                        const auto rel = [&](uint32_t field) -> uint32_t {
                          const int64_t dst = int64_t(mlist + delta + field) + int32_t(u32(mp + delta + field));
                          return (dst < 0 || dst > UINT32_MAX) ? 0u : uint32_t(dst);
                        };
                        const uint32_t slot = rel(0), typ = rel(4), imp = rel(8);
                        if (imp == uint32_t(c.base - image_)) {
                          local_meta.self_owner_idx = uint8_t(ci);
                          if (owner_cls != ClsNone) local_meta.self_cls = owner_cls;
                        }
                        if ((slot & 7) || slot < uint32_t(ref_va_ - image_) || slot - uint32_t(ref_va_ - image_) >= refs_.size) { local_meta.veto_overflow = true; continue; }
                        if (!contains(types_, typ, 1)) { local_meta.veto_overflow = true; continue; }
                        if (!lp.add(typ, 1) || !lp.ready()) { local_meta.veto_overflow = true; continue; }
                        const uint8_t tc = *lp.at(typ, 1);
                        if (tc != '@' && tc != 0) {
                          if (!bound(info, selectors, sel_first - seg_off, slot - seg_off)) { local_meta.veto_overflow = true; continue; }
                          const uint64_t sw = u64(selectors + slot - sel_first);
                          if ((sw & 0x8007ffff00000000ull) || !contains(methods_, uint32_t(sw), 1)) { local_meta.veto_overflow = true; continue; }
                          const uint32_t sleft = methods_.offset + methods_.size - uint32_t(sw);
                          const uint32_t sfetch = sleft < 96u ? sleft : 96u;
                          if (!lp.add(uint32_t(sw), sfetch) || !lp.ready()) { local_meta.veto_overflow = true; continue; }
                          const StringView sname = text(lp.at(uint32_t(sw), sfetch), sfetch);
                          if (!sname.empty() && (is_init_sel(sname) || sname == "copy" || sname == "mutableCopy")) {
                            if (local_meta.veto_count < kMaxLocalVeto)
                              local_meta.veto_sels[local_meta.veto_count++] = sname;
                            else
                              local_meta.veto_overflow = true;
                          }
                        }
                      }
                    }
                  }
                }
              }
              if (ivars_.size && ivlist && !(ivlist & 7) && contains(ro_, ivlist, 8)) {
                const uint32_t ileft = ro_.offset + ro_.size - ivlist;
                if (lp.add(ivlist, ileft < (8u + 32u * 32u) ? ileft : (8u + 32u * 32u)) && lp.ready()) {
                  const auto* ip = lp.at(ivlist, 8);
                  const uint32_t entsz = u32(ip), icnt = u32(ip + 4);
                  if (entsz == 32u && icnt > 0 && icnt <= 32u && 8u + 32u * icnt <= ileft &&
                      lp.at(ivlist, 8u + 32u * icnt)) {
                    for (uint32_t ii = 0; ii < icnt && local_meta.ivar_count < kMaxLocalIvars; ++ii) {
                      const uint32_t entry_pos = ivlist + 8u + 32u * ii;
                      const uint32_t off_ptr = load_local(entry_pos);
                      const uint32_t typ_ptr = load_local(entry_pos + 16u);
                      if (!off_ptr || !contains(ivars_, off_ptr, 4) || !typ_ptr || !contains(types_, typ_ptr, 2)) continue;
                      const uint32_t tleft = types_.offset + types_.size - typ_ptr;
                      const uint32_t tfetch = tleft < 48u ? tleft : 48u;
                      if (!lp.add(typ_ptr, tfetch) || !lp.ready()) continue;
                      const uint8_t icls = ivar_type_to_cls(text(lp.at(typ_ptr, tfetch), tfetch));
                      if (icls != ClsNone) {
                        uint32_t byte_off = 0;
                        uint8_t has_bo = 0;
                        if (lp.add(off_ptr, 4u) && lp.ready()) {
                          byte_off = u32(lp.at(off_ptr, 4u));
                          has_bo = 1u;
                        }
                        local_meta.ivars[local_meta.ivar_count++] = {
                            image_ + off_ptr, owner_cls, icls, uint8_t(ci), has_bo, byte_off};
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
    propagate_instance_classes(local_meta);

    const uint32_t lm_run_count = allow_multi_local
        ? local_count
        : (local_count == 1u ? 1u : 0u);
    if (count <= max_targets && lm_run_count) {
      Pages pages{bytes + size, length - size, limit - size, extra};
      if (lm_run_count == 1u) {
        const uint32_t ci = local_candidates[0];
        auto& row = rows[ci];
        uint8_t lm_argc = 0, lm_ret = 0, lm_pf = 0, lm_kinds[HEX_USER_CTX_MAX_CALL_PROTO_ARGS]{};
        const bool lm_ok = local_method(pages, info, local_objs[0], slots[ci], selectors,
                                        StringView(row.selector, row.length),
                                        &lm_argc, &lm_ret, &lm_pf, lm_kinds, local_is_inst[0]);
        if (lm_ok && (out_consumed || pages.used == length - size)) {
          row.objc_ret_kind = lm_ret;
          row.objc_proto_flags = lm_pf;
          for (uint32_t k = 0; k < HEX_USER_CTX_MAX_CALL_PROTO_ARGS; ++k) row.objc_arg_kinds[k] = lm_kinds[k];
          if (lm_argc == 2u) row.plain_nullary = true;
          else row.class_argc = lm_argc;
        }
      } else {
        for (uint32_t lc = 0; lc < lm_run_count; ++lc) {
          const uint32_t ci = local_candidates[lc];
          auto& row = rows[ci];
          uint8_t lm_argc = 0, lm_ret = 0, lm_pf = 0, lm_kinds[HEX_USER_CTX_MAX_CALL_PROTO_ARGS]{};
          const bool lm_ok = local_method(pages, info, local_objs[lc], slots[ci], selectors,
                                          StringView(row.selector, row.length),
                                          &lm_argc, &lm_ret, &lm_pf, lm_kinds, local_is_inst[lc]);
          if (pages.request || pages.length < pages.end) {
            if (out_consumed) *out_consumed = size + pages.used;
            return extra ? pages.request : (out_consumed ? size + pages.used : length);
          }
          if (lm_ok) {
            row.objc_ret_kind = lm_ret;
            row.objc_proto_flags = lm_pf;
            for (uint32_t k = 0; k < HEX_USER_CTX_MAX_CALL_PROTO_ARGS; ++k) row.objc_arg_kinds[k] = lm_kinds[k];
            if (lm_argc == 2u) row.plain_nullary = true;
            else row.class_argc = lm_argc;
          }
        }
      }
      if (out_consumed) *out_consumed = size + pages.used;
      return extra ? pages.request : (out_consumed ? size + pages.used : length);
    }
    if (!requested && length >= size && c.count <= 256u) {
      bool words_ok = true;
      for (uint32_t j = 0; j < c.count; ++j) {
        if (u32(bytes + j * 4) != c.words[j]) { words_ok = false; break; }
      }
      if (words_ok) requested = true;
    }
    if (out_consumed && requested) *out_consumed = size;
    return requested && !extra ? size : 0;
  }

  // REG-MACHO-SELECTOR-SLOT (wasm-first-migration): a B to an unnamed
  // ADRP/LDR X1, ADRP/LDR X16, BR X16 stub supplies its own selector.
  // Require two independent chains. Never use the selector as a prototype.
  // Request page-aligned selrefs + 20 bytes per stub, then bounded strings.
  uint32_t selectors(Row* rows, uint32_t count, Caller caller, const uint8_t* bytes, uint32_t length,
                     uint32_t limit, Range* extra, uint32_t* out_consumed = nullptr,
                     bool prefetch_classes = false, bool allow_multi_local = true) const {
    Chain info{};
    if (!refs_.size || !chain(ref_index_, ref_segment_, info)) return 0;
    const uint32_t off = uint32_t(ref_va_ - ref_segment_);
    const uint32_t skip = off % info.page_size;
    const uint32_t span = skip + refs_.size;
    if (span > limit) return 0;
    Range plan[max_targets + 1]{};
    plan[0] = {refs_.offset - skip, span};
    uint32_t total = span;
    for (uint32_t i = 0; i < count; ++i) {
      if (!selector_stub(rows[i].target)) continue;
      if (limit - total < 20) return 0;
      plan[i+1] = {sends_.offset + uint32_t(rows[i].target - send_va_), 20};
      total += 20;
    }
    if (total == span) return 0;
    if (length < total) return request_batch(plan, count, length, extra);
    uint32_t slots[max_targets]{};
    uint32_t pos = span, names = 0;
    plan[0] = {};
    for (uint32_t i = 0; i < count; ++i) {
      if (!plan[i+1].size) continue;
      plan[i+1] = {};
      const auto* p = bytes + pos;
      pos += 20;
      const uint64_t pc = rows[i].target, slot = load(pc, p, 1);
      if (u32(p + 16) != 0xd61f0200 || slot < ref_va_ || slot - ref_va_ >= refs_.size) continue;
      Row bind{};
      resolve_got(bind, load(pc + 8, p + 8, 16), UINT32_MAX);
      if (!bind.length || !bound(info, bytes, off - skip, uint32_t(slot - ref_segment_))) continue;
      rows[i].strong_objc = bind.strong_objc;
      if (i < max_targets) slots[i] = uint32_t(slot - image_);
      const auto word = u64(bytes + skip + (slot - ref_va_));
      const auto target = word & 0xfffffffffull;
      // DYLD_CHAINED_PTR_64_OFFSET, no bind, reserved bits or high8.
      if ((word & 0x8007fff000000000ull) || method_va_ < image_ ||
          target < method_va_ - image_ || target - (method_va_ - image_) >= methods_.size) continue;
      const auto delta = uint32_t(target - (method_va_ - image_));
      const auto len = methods_.size - delta;
      plan[i+1] = {methods_.offset + delta, len < 96 ? len : 96};
      names += plan[i+1].size;
    }
    if (names > limit - total) return 0;
    if (length < total + names) {
      uint32_t plan_count = count;
      if (prefetch_classes && count <= batch - 2u && classes_.size && classes_.size <= 65536u &&
          class_segment_ == ref_segment_ && caller.words && caller.count && caller.count <= 256u &&
          caller.base >= code_start_ && fits(caller.base, 4u * caller.count, code_end_)) {
        const uint32_t coff = uint32_t(class_va_ - class_segment_);
        const uint32_t cskip = coff % info.page_size;
        const uint32_t ccode = 4u * caller.count;
        const uint32_t csize = ccode + cskip + classes_.size;
        if (names + csize <= limit - total) {
          bool any_cls_ref = false;
          for (uint32_t i = 0; i < count && !any_cls_ref; ++i) {
            if (!rows[i].strong_objc || !plan[i + 1].size) continue;
            const uint64_t cslot = class_receiver(caller, rows[i].target, 2u, 0u);
            if (cslot >= class_va_ && cslot - class_va_ < classes_.size) any_cls_ref = true;
          }
          if (any_cls_ref) {
            plan[count + 1] = {uint32_t(caller.base - image_), ccode};
            plan[count + 2] = {classes_.offset - cskip, cskip + classes_.size};
            plan_count = count + 2u;
          }
        }
      }
      return request_batch(plan, plan_count, length - total, extra);
    }
    for (uint32_t i = 0; i < count; ++i) {
      if (!plan[i+1].size) continue;
      const auto sel = text(bytes + total, plan[i+1].size);
      total += plan[i+1].size;
      if (sel.empty()) continue;
      rows[i].selector = sel.data();
      rows[i].length = uint32_t(sel.size());
    }
    uint32_t cls_consumed = 0;
    const auto classes = class_methods(rows, count, caller, info, bytes, slots, bytes + total, length - total,
                                       limit - total, extra, out_consumed ? &cls_consumed : nullptr, allow_multi_local);
    if (out_consumed) *out_consumed = total + cls_consumed;
    return extra ? classes : total + classes;
  }

  // Strictly parse simple, unambiguous ARM64 Darwin ObjC method type encodings
  // such as "v16@0:8", "@24@0:8@16", "B16@0:8", "@32@0:8@16Q24".
  // Rejects structs, unions, arrays, bitfields, qualifiers, or unknown chars.
  static bool parse_objc_type_encoding(StringView enc, uint8_t* out_argc, uint8_t* out_ret,
                                       uint8_t* out_pflags, uint8_t* out_kinds, uint32_t max_args) {
    using namespace hex_known_sigs;
    if (enc.size() < 6u || max_args < 2u) return false;
    uint32_t pos = 0u;
    auto skip_digits = [&]() {
      const uint32_t start = pos;
      while (pos < enc.size() && enc[pos] >= '0' && enc[pos] <= '9') ++pos;
      return pos > start;
    };
    auto parse_one = [&](bool is_ret, uint8_t* out_kind, uint8_t* out_flags) -> bool {
      while (pos < enc.size()) {
        const char q = enc[pos];
        if (q == 'r' || q == 'n' || q == 'N' || q == 'o' || q == 'O' || q == 'R' || q == 'V' || q == 'A') {
          ++pos;
          continue;
        }
        break;
      }
      if (pos >= enc.size()) return false;
      const char ch = enc[pos++];
      if (out_flags) *out_flags = 0u;
      if (ch == 'v') {
        if (!is_ret) return false;
        *out_kind = RET_VOID;
        return true;
      }
      if (ch == '@' || ch == '#' || ch == ':' || ch == '*') {
        // Allow plain block parameter encoding "@?" as PK_PTR; still reject
        // block returns and extended object/block specs like "@?<...>".
        if (ch == '@' && pos < enc.size() && enc[pos] == '?') {
          if (is_ret) return false;
          ++pos;
        }
        *out_kind = is_ret ? uint8_t(RET_PTR) : uint8_t(PK_PTR);
        return true;
      }
      if (ch == '^') {
        // Simple pointer to scalar/void/object/ptr only.
        while (pos < enc.size() && enc[pos] == '^') ++pos;
        if (pos >= enc.size()) return false;
        const char p = enc[pos++];
        if (p != 'v' && p != 'c' && p != 'C' && p != 's' && p != 'S' &&
            p != 'i' && p != 'I' && p != 'l' && p != 'L' && p != 'q' &&
            p != 'Q' && p != 'f' && p != 'd' && p != 'B' && p != '@' &&
            p != '#' && p != ':') return false;
        *out_kind = is_ret ? uint8_t(RET_PTR) : uint8_t(PK_PTR);
        return true;
      }
      if (ch == 'B') {
        *out_kind = is_ret ? uint8_t(RET_UINT) : uint8_t(PK_INT);
        if (out_flags) *out_flags = 8u;
        return true;
      }
      if (ch == 'c' || ch == 's' || ch == 'i') { *out_kind = is_ret ? uint8_t(RET_INT) : uint8_t(PK_INT); return true; }
      if (ch == 'C' || ch == 'S' || ch == 'I') { *out_kind = is_ret ? uint8_t(RET_UINT) : uint8_t(PK_UINT); return true; }
      if (ch == 'q' || ch == 'l') { *out_kind = is_ret ? uint8_t(RET_LONG) : uint8_t(PK_LONG); return true; }
      if (ch == 'Q' || ch == 'L') { *out_kind = is_ret ? uint8_t(RET_UINT64) : uint8_t(PK_UINT64); return true; }
      if (ch == 'd') { *out_kind = is_ret ? uint8_t(RET_DOUBLE) : uint8_t(PK_DOUBLE); return true; }
      if (ch == 'f') { *out_kind = is_ret ? uint8_t(RET_FLOAT) : uint8_t(PK_FLOAT); return true; }
      return false;
    };
    uint8_t ret_kind = 0u, pflags = 0u;
    if (!parse_one(true, &ret_kind, &pflags) || !skip_digits()) return false;
    uint32_t argc = 0u;
    while (pos < enc.size()) {
      if (argc >= max_args) return false;
      uint8_t ak = 0u;
      if (!parse_one(false, &ak, nullptr) || !skip_digits()) return false;
      out_kinds[argc++] = ak;
    }
    if (argc < 2u || out_kinds[0] != PK_PTR || out_kinds[1] != PK_PTR) return false;
    *out_argc = static_cast<uint8_t>(argc);
    *out_ret = ret_kind;
    *out_pflags = pflags;
    return true;
  }

  static bool match_sdk_super_instance_method(Library lib, StringView owner, StringView sel,
                                              uint8_t* out_argc, uint8_t* out_ret,
                                              uint8_t* out_pflags, uint8_t* out_kinds) {
    using namespace hex_known_sigs;
    const bool is_nsobject = (lib == Objc || lib == Foundation || lib == CoreFoundation) && owner == "_OBJC_CLASS_$_NSObject";
    const bool is_uiview = (lib == UIKit) && owner == "_OBJC_CLASS_$_UIView";
    const bool is_uivc = (lib == UIKit) && owner == "_OBJC_CLASS_$_UIViewController";
    const bool is_uinav = (lib == UIKit) && owner == "_OBJC_CLASS_$_UINavigationController";
    const bool is_uitf = (lib == UIKit) && owner == "_OBJC_CLASS_$_UITextField";
    const bool is_ui_subclass = is_uiview || is_uivc || is_uinav || is_uitf;

    auto set = [&](uint8_t argc, uint8_t rk, uint8_t pf, uint8_t a2 = PK_NONE, uint8_t a3 = PK_NONE) {
      *out_argc = argc;
      *out_ret = rk;
      *out_pflags = pf;
      out_kinds[0] = PK_PTR;
      out_kinds[1] = PK_PTR;
      out_kinds[2] = a2;
      out_kinds[3] = a3;
      return true;
    };
    if ((is_nsobject || is_ui_subclass) && sel == "init") return set(2u, RET_PTR, 0u);
    if ((is_nsobject || is_ui_subclass) && sel == "dealloc") return set(2u, RET_VOID, 0u);
    if (is_uiview && sel == "layoutSubviews") return set(2u, RET_VOID, 0u);
    if (is_uivc && sel == "viewDidLoad") return set(2u, RET_VOID, 0u);
    if (is_uivc && sel == "initWithNibName:bundle:") return set(4u, RET_PTR, 0u, PK_PTR, PK_PTR);
    if (is_uinav && sel == "initWithRootViewController:") return set(3u, RET_PTR, 0u, PK_PTR);
    return false;
  }

  static bool match_sdk_direct_class_method(Library lib, StringView owner, StringView sel,
                                            uint8_t* out_argc, uint8_t* out_ret,
                                            uint8_t* out_pflags, uint8_t* out_kinds) {
    using namespace hex_known_sigs;
    struct Entry {
      Library lib;
      const char* owner;
      const char* sel;
      uint8_t argc, ret_kind, proto_flags, a2, a3, a4;
    };
    static constexpr Entry table[] = {
      {CoreFoundation, "_OBJC_CLASS_$_NSArray", "array", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSArray", "arrayWithObject:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSArray", "arrayWithArray:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSArray", "arrayWithObjects:count:", 4, RET_PTR, 0, PK_PTR, PK_SIZE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableArray", "array", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableArray", "arrayWithCapacity:", 3, RET_PTR, 0, PK_SIZE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableArray", "arrayWithObject:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableArray", "arrayWithArray:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableArray", "arrayWithObjects:count:", 4, RET_PTR, 0, PK_PTR, PK_SIZE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSDictionary", "dictionary", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSDictionary", "dictionaryWithObject:forKey:", 4, RET_PTR, 0, PK_PTR, PK_PTR, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSDictionary", "dictionaryWithObjects:forKeys:", 4, RET_PTR, 0, PK_PTR, PK_PTR, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSDictionary", "dictionaryWithDictionary:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSDictionary", "dictionaryWithObjects:forKeys:count:", 5, RET_PTR, 0, PK_PTR, PK_PTR, PK_SIZE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableDictionary", "new", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableDictionary", "dictionary", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableDictionary", "dictionaryWithCapacity:", 3, RET_PTR, 0, PK_SIZE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableDictionary", "dictionaryWithObject:forKey:", 4, RET_PTR, 0, PK_PTR, PK_PTR, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableDictionary", "dictionaryWithObjects:forKeys:", 4, RET_PTR, 0, PK_PTR, PK_PTR, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableDictionary", "dictionaryWithDictionary:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableDictionary", "dictionaryWithObjects:forKeys:count:", 5, RET_PTR, 0, PK_PTR, PK_PTR, PK_SIZE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableArray", "new", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSData", "data", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSData", "dataWithBytes:length:", 4, RET_PTR, 0, PK_PTR, PK_SIZE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSData", "dataWithData:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSMutableData", "data", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSDate", "date", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSDate", "now", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSDate", "dateWithTimeIntervalSince1970:", 3, RET_PTR, 0, PK_DOUBLE, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSURL", "URLWithString:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSURL", "fileURLWithPath:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {CoreFoundation, "_OBJC_CLASS_$_NSUserDefaults", "standardUserDefaults", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Objc, "_OBJC_CLASS_$_NSObject", "new", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSNumber", "numberWithBool:", 3, RET_PTR, 0, PK_INT, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSNumber", "numberWithInt:", 3, RET_PTR, 0, PK_INT, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSNumber", "numberWithLongLong:", 3, RET_PTR, 0, PK_LONG, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSNumber", "numberWithInteger:", 3, RET_PTR, 0, PK_LONG, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSNumber", "numberWithUnsignedInteger:", 3, RET_PTR, 0, PK_SIZE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSNumber", "numberWithDouble:", 3, RET_PTR, 0, PK_DOUBLE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSString", "stringWithUTF8String:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSString", "stringWithString:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSBundle", "mainBundle", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSFileManager", "defaultManager", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSProcessInfo", "processInfo", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSThread", "currentThread", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSThread", "mainThread", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSThread", "isMainThread", 2, RET_UINT, 8u, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSNotificationCenter", "defaultCenter", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSUUID", "UUID", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {Foundation, "_OBJC_CLASS_$_NSTextCheckingResult", "regularExpressionCheckingResultWithRanges:count:regularExpression:", 5, RET_PTR, 0, PK_PTR, PK_SIZE, PK_PTR},
      {Foundation, "_OBJC_CLASS_$_NSRegularExpression", "regularExpressionWithPattern:options:error:", 5, RET_PTR, 0, PK_PTR, PK_SIZE, PK_PTR},
      {Foundation, "_OBJC_CLASS_$_NSInvocation", "invocationWithMethodSignature:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {UIKit, "_OBJC_CLASS_$_UIDevice", "currentDevice", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {UIKit, "_OBJC_CLASS_$_UIApplication", "sharedApplication", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {UIKit, "_OBJC_CLASS_$_UIScreen", "mainScreen", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
    };
    for (const auto& m : table) {
      if (libraries_match(lib, m.lib) && sel == m.sel && owner == m.owner) {
        *out_argc = m.argc;
        *out_ret = m.ret_kind;
        *out_pflags = m.proto_flags;
        out_kinds[0] = PK_PTR;
        out_kinds[1] = PK_PTR;
        out_kinds[2] = m.a2;
        out_kinds[3] = m.a3;
        out_kinds[4] = m.a4;
        return true;
      }
    }
    return false;
  }

  // Universal @protocol NSObject / NSObject / @protocol NSFastEnumeration /
  // NSKeyValueCoding selectors whose ARM64 ABI is invariant across every
  // conformer in Apple's runtime and in local classes.
  // Excludes: description (negative-control test), count (heterogeneous
  // encodings in local classes), and variadic stringWithFormat:.
  static bool match_universal_objc_proto(StringView sel,
                                         uint8_t* out_argc, uint8_t* out_ret,
                                         uint8_t* out_pflags, uint8_t* out_kinds) {
    using namespace hex_known_sigs;
    struct UniversalProtoMethod {
      const char* sel;
      uint8_t argc, ret_kind, proto_flags, a2, a3, a4;
    };
    static constexpr UniversalProtoMethod proto_table[] = {
      {"countByEnumeratingWithState:objects:count:", 5, RET_SIZE, 0, PK_PTR, PK_PTR, PK_SIZE},
      {"isKindOfClass:", 3, RET_UINT, 8u, PK_PTR, PK_NONE, PK_NONE},
      {"isEqual:", 3, RET_UINT, 8u, PK_PTR, PK_NONE, PK_NONE},
      {"respondsToSelector:", 3, RET_UINT, 8u, PK_PTR, PK_NONE, PK_NONE},
      {"conformsToProtocol:", 3, RET_UINT, 8u, PK_PTR, PK_NONE, PK_NONE},
      {"performSelector:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {"valueForKey:", 3, RET_PTR, 0, PK_PTR, PK_NONE, PK_NONE},
      {"setValue:forKey:", 4, RET_VOID, 0, PK_PTR, PK_PTR, PK_NONE},
      {"class", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {"self", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {"alloc", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {"init", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {"new", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {"copy", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
      {"mutableCopy", 2, RET_PTR, 0, PK_NONE, PK_NONE, PK_NONE},
    };
    for (const auto& pm : proto_table) {
      if (sel != pm.sel) continue;
      *out_argc = pm.argc;
      *out_ret = pm.ret_kind;
      *out_pflags = pm.proto_flags;
      out_kinds[0] = PK_PTR;
      out_kinds[1] = PK_PTR;
      out_kinds[2] = pm.a2;
      out_kinds[3] = pm.a3;
      out_kinds[4] = pm.a4;
      return true;
    }
    return false;
  }

  static bool libraries_match(Library actual, Library expected) {
    if (actual == expected) return true;
    // NSObject/NSArray/NSDictionary live in Foundation or CoreFoundation depending on linker.
    return (expected == CoreFoundation && actual == Foundation) ||
           (expected == Foundation && actual == CoreFoundation);
  }

  struct DirectSite {
    uint64_t pc;
    uint64_t target;
    bool is_super2;
    uint64_t selref_va;
    uint64_t clsref_va;
    bool is_superref;
  };

  uint32_t collect_direct_objc_sites(Caller caller, const Row* rows, uint32_t count,
                                     DirectSite* out, uint32_t max_out) const {
    if (!caller.words || !caller.count || !rows || !count || !out || !max_out || !refs_.size) return 0u;
    uint64_t dispatch_targets[8]{};
    bool dispatch_super2[8]{};
    uint32_t dispatch_n = 0u;
    for (uint32_t i = 0u; i < count && dispatch_n < 8u; ++i) {
      bool is_super2 = false;
      if (!resolve_objc_dispatch_stub(rows[i].target, &is_super2)) continue;
      bool dup = false;
      for (uint32_t k = 0u; k < dispatch_n; ++k) if (dispatch_targets[k] == rows[i].target) { dup = true; break; }
      if (!dup) {
        dispatch_targets[dispatch_n] = rows[i].target;
        dispatch_super2[dispatch_n] = is_super2;
        ++dispatch_n;
      }
    }
    if (!dispatch_n) return 0u;

    // Precompute exact CFG + dominators once (bounded <= 1024 words, <= 256 BBs, no indirect BR)
    // to recover post-guard callee-saved x19..x28 ADRP+LDR selref/classref/superref definitions.
    constexpr uint32_t kDomMaxWords = 4096u;
    constexpr uint32_t kDomMaxBB = 256u;
    uint16_t dom_bb_start[kDomMaxBB]{};
    uint32_t dom_num_bb = 0u;
    uint64_t dom_bits[kDomMaxBB][4]{};
    uint64_t pred_bits[kDomMaxBB][4]{};
    uint64_t reach_bits[4]{};
    uint16_t bb_writes_cs[kDomMaxBB]{};  // bit (r-19) set if BB writes x19..x28
    bool cfg_ok = (caller.count <= kDomMaxWords);
    auto set_b256 = [](uint64_t bs[4], uint32_t b) { bs[b >> 6] |= uint64_t(1) << (b & 63u); };
    auto get_b256 = [](const uint64_t bs[4], uint32_t b) -> bool {
      return (bs[b >> 6] & (uint64_t(1) << (b & 63u))) != 0u;
    };
    auto find_dom_bb = [&](uint32_t idx) -> uint32_t {
      uint32_t lo = 0u, hi = dom_num_bb;
      while (lo + 1u < hi) {
        const uint32_t mid = (lo + hi) >> 1u;
        if (dom_bb_start[mid] <= idx) lo = mid;
        else hi = mid;
      }
      return lo;
    };
    auto insn_writes_reg = [](const DecInsn& di, uint32_t r) -> bool {
      return (di.rd == r && di.kind != DEC_MEM_STORE && di.kind != DEC_STP &&
              di.kind != DEC_B && di.kind != DEC_BL && di.kind != DEC_B_COND &&
              di.kind != DEC_CBZ && di.kind != DEC_CBNZ && di.kind != DEC_TBZ &&
              di.kind != DEC_TBNZ && di.kind != DEC_BR && di.kind != DEC_BLR &&
              di.kind != DEC_RET && di.kind != DEC_NOP) ||
             (di.kind == DEC_LDP && di.rm == r) ||
             ((di.addr_mode == ADDR_PRE_INDEX || di.addr_mode == ADDR_POST_INDEX) && di.rn == r);
    };
    if (cfg_ok) {
      uint64_t ldr_mask[kDomMaxWords / 64u]{};
      auto mark_dl = [&](uint32_t idx) { if (idx < caller.count) ldr_mask[idx >> 6] |= uint64_t(1) << (idx & 63u); };
      mark_dl(0u);
      for (uint32_t j = 0u; j < caller.count; ++j) {
        DecInsn d{};
        if (!decode_arm64_word(caller.words[j], caller.base + uint64_t(j) * 4u, caller.base, caller.count, &d)) {
          cfg_ok = false; break;
        }
        if (d.kind == DEC_BR) { cfg_ok = false; break; }
        if (d.kind == DEC_B || d.kind == DEC_B_COND || d.kind == DEC_CBZ ||
            d.kind == DEC_CBNZ || d.kind == DEC_TBZ || d.kind == DEC_TBNZ) {
          if (d.target_idx >= caller.count) { cfg_ok = false; break; }
          mark_dl(d.target_idx);
          mark_dl(j + 1u);
        } else if (d.kind == DEC_B_TAIL) {
          if (d.target_idx < caller.count) mark_dl(d.target_idx);
          mark_dl(j + 1u);
        } else if (d.kind == DEC_RET || d.kind == DEC_TRAP) {
          mark_dl(j + 1u);
        }
      }
      if (cfg_ok) {
        for (uint32_t j = 0u; j < caller.count; ++j) {
          if ((ldr_mask[j >> 6] & (uint64_t(1) << (j & 63u))) == 0u) continue;
          if (dom_num_bb >= kDomMaxBB) { cfg_ok = false; break; }
          dom_bb_start[dom_num_bb++] = uint16_t(j);
        }
      }
      if (cfg_ok && dom_num_bb > 0u) {
        uint64_t succ_bits[kDomMaxBB][4]{};
        for (uint32_t b = 0u; b < dom_num_bb; ++b) {
          const uint32_t bs = dom_bb_start[b];
          const uint32_t be = (b + 1u < dom_num_bb) ? dom_bb_start[b + 1u] : caller.count;
          for (uint32_t j = bs; j < be; ++j) {
            DecInsn dj{};
            decode_arm64_word(caller.words[j], caller.base + uint64_t(j) * 4u, caller.base, caller.count, &dj);
            for (uint32_t r = 19u; r <= 28u; ++r) {
              if (insn_writes_reg(dj, r)) bb_writes_cs[b] |= uint16_t(1u << (r - 19u));
            }
          }
          DecInsn last{};
          decode_arm64_word(caller.words[be - 1u], caller.base + uint64_t(be - 1u) * 4u, caller.base, caller.count, &last);
          auto add_edge = [&](uint32_t dst) {
            set_b256(succ_bits[b], dst);
            set_b256(pred_bits[dst], b);
          };
          if (last.kind == DEC_RET || last.kind == DEC_TRAP) {
            // no fallthrough
          } else if (last.kind == DEC_B_TAIL) {
            if (last.target_idx < caller.count) add_edge(find_dom_bb(last.target_idx));
          } else if (last.kind == DEC_B) {
            add_edge(find_dom_bb(last.target_idx));
          } else if (last.kind == DEC_B_COND || last.kind == DEC_CBZ || last.kind == DEC_CBNZ ||
                     last.kind == DEC_TBZ || last.kind == DEC_TBNZ) {
            add_edge(find_dom_bb(last.target_idx));
            if (b + 1u < dom_num_bb) add_edge(b + 1u);
          } else if (b + 1u < dom_num_bb) {
            add_edge(b + 1u);
          }
        }
        // BFS reachability from entry BB 0.
        uint16_t q[kDomMaxBB]{};
        uint32_t qh = 0u, qt = 0u;
        set_b256(reach_bits, 0u);
        q[qt++] = 0u;
        while (qh < qt) {
          const uint32_t u = q[qh++];
          for (uint32_t v = 0u; v < dom_num_bb; ++v) {
            if (get_b256(succ_bits[u], v) && !get_b256(reach_bits, v)) {
              set_b256(reach_bits, v);
              q[qt++] = uint16_t(v);
            }
          }
        }
        // Iterative exact dominators on reachable blocks.
        set_b256(dom_bits[0], 0u);
        for (uint32_t b = 1u; b < dom_num_bb; ++b) {
          if (get_b256(reach_bits, b)) {
            for (uint32_t w = 0u; w < 4u; ++w) dom_bits[b][w] = reach_bits[w];
          }
        }
        for (uint32_t iter = 0u; iter < dom_num_bb + 4u; ++iter) {
          bool changed = false;
          for (uint32_t b = 1u; b < dom_num_bb; ++b) {
            if (!get_b256(reach_bits, b)) continue;
            uint64_t nd[4] = {~0ULL, ~0ULL, ~0ULL, ~0ULL};
            bool any_p = false;
            for (uint32_t p = 0u; p < dom_num_bb; ++p) {
              if (!get_b256(pred_bits[b], p) || !get_b256(reach_bits, p)) continue;
              any_p = true;
              for (uint32_t w = 0u; w < 4u; ++w) nd[w] &= dom_bits[p][w];
            }
            if (!any_p) { for (uint32_t w = 0u; w < 4u; ++w) nd[w] = 0ULL; }
            set_b256(nd, b);
            for (uint32_t w = 0u; w < 4u; ++w) {
              if (nd[w] != dom_bits[b][w]) { dom_bits[b][w] = nd[w]; changed = true; }
            }
          }
          if (!changed) break;
        }
      }
    }

    uint32_t found = 0u;
    for (uint32_t i = 0u; i < caller.count && found < max_out; ++i) {
      const uint32_t w = caller.words[i];
      if ((w & 0x7c000000u) != 0x14000000u) continue;  // B or BL
      const int64_t delta = (int64_t((w & 0x3ffffffu) ^ 0x2000000u) - 0x2000000ll) * 4ll;
      const uint64_t pc = caller.base + uint64_t(i) * 4u;
      const uint64_t dst = pc + delta;
      uint32_t match = dispatch_n;
      for (uint32_t k = 0u; k < dispatch_n; ++k) {
        if (dst == dispatch_targets[k]) { match = k; break; }
      }
      if (match == dispatch_n) continue;
      const bool is_super2 = dispatch_super2[match];

      // Find the start of the straight-line window (stop at any branch/call/label).
      const uint32_t win_start = (i > 24u) ? (i - 24u) : 0u;
      uint32_t start = i;
      while (start > win_start) {
        const uint32_t prev = caller.words[start - 1u];
        DecInsn pd{};
        if (!decode_arm64_word(prev, caller.base + uint64_t(start - 1u) * 4u, caller.base, caller.count, &pd)) break;
        if (pd.kind == DEC_B || pd.kind == DEC_BL || pd.kind == DEC_B_COND ||
            pd.kind == DEC_CBZ || pd.kind == DEC_CBNZ || pd.kind == DEC_TBZ ||
            pd.kind == DEC_TBNZ || pd.kind == DEC_BR || pd.kind == DEC_BLR ||
            pd.kind == DEC_RET) break;
        --start;
      }
      // Also stop after any instruction index that is a branch target from anywhere in caller.
      for (uint32_t j = 0u; j < caller.count; ++j) {
        if (j == i) continue;
        const uint32_t bw = caller.words[j];
        if ((bw & 0x7c000000u) == 0x14000000u || (bw & 0xff000010u) == 0x54000000u ||
            (bw & 0x7e000000u) == 0x34000000u || (bw & 0x7e000000u) == 0x36000000u) {
          DecInsn bd{};
          if (decode_arm64_word(bw, caller.base + uint64_t(j) * 4u, caller.base, caller.count, &bd) &&
              bd.target_idx > start && bd.target_idx <= i) {
            start = bd.target_idx;
          }
        }
      }

      // Forward-simulate constant ADRP/LDR/SP-offset/STP within [start, i).
      uint64_t page[32]{};
      bool has_page[32]{};
      uint64_t slot_va[32]{};
      uint8_t slot_kind[32]{};  // 0=none, 1=selref, 2=classref, 3=superref

      // Seed callee-saved x19..x28 from the dominating straight-line entry prefix
      // (allowing BL since AAPCS64 preserves x19..x28 across calls) when the register
      // is never overwritten anywhere between its definition and call site i, and
      // never overwritten by any non-epilogue instruction in the function.
      {
        uint32_t entry_end = i;
        uint32_t max_backedge_src = 0u;
        for (uint32_t j = 0u; j < caller.count; ++j) {
          const uint32_t bw = caller.words[j];
          if ((bw & 0x7c000000u) == 0x14000000u || (bw & 0xff000010u) == 0x54000000u ||
              (bw & 0x7e000000u) == 0x34000000u || (bw & 0x7e000000u) == 0x36000000u) {
            DecInsn bd{};
            if (decode_arm64_word(bw, caller.base + uint64_t(j) * 4u, caller.base, caller.count, &bd)) {
              if (bd.kind != DEC_BL && bd.target_idx < entry_end) {
                entry_end = bd.target_idx;
              }
              if (bd.kind != DEC_BL && bd.target_idx <= j && j > max_backedge_src) {
                max_backedge_src = j;
              }
            }
          }
        }
        uint64_t ep_page[32]{};
        bool ep_has_page[32]{};
        uint64_t ep_slot_va[32]{};
        uint8_t ep_slot_kind[32]{};
        uint32_t ep_def_idx[32]{};
        bool ep_valid[32]{};
        for (uint32_t k = 0u; k < entry_end; ++k) {
          const uint32_t iw = caller.words[k];
          const uint64_t ipc = caller.base + uint64_t(k) * 4u;
          DecInsn di{};
          if (!decode_arm64_word(iw, ipc, caller.base, caller.count, &di)) break;
          if (di.kind == DEC_B || di.kind == DEC_B_COND || di.kind == DEC_CBZ ||
              di.kind == DEC_CBNZ || di.kind == DEC_TBZ || di.kind == DEC_TBNZ ||
              di.kind == DEC_BR || di.kind == DEC_RET) break;
          if (di.kind == DEC_BL || di.kind == DEC_BLR) {
            // Caller-saved x0..x18 clobbered; callee-saved x19..x28 preserved.
            for (uint32_t r = 0u; r < 19u; ++r) {
              ep_has_page[r] = false; ep_slot_kind[r] = 0u; ep_valid[r] = false;
            }
            continue;
          }
          if ((iw & 0x9f000000u) == 0x90000000u) {  // ADRP
            const uint32_t rd = iw & 31u;
            const int64_t imm = int64_t((((iw >> 5) & 0x7ffffu) << 2) | ((iw >> 29) & 3u));
            const uint64_t pd_u = static_cast<uint64_t>((imm & 0x100000ll) ? (imm - 0x200000ll) : imm) << 12u;
            const int64_t pd = static_cast<int64_t>(pd_u);
            if (rd < 31u) {
              ep_has_page[rd] = true;
              ep_page[rd] = (ipc & ~0xfffull) + uint64_t(pd);
              ep_slot_kind[rd] = 0u;
              ep_def_idx[rd] = k;
              ep_valid[rd] = (rd >= 19u && rd <= 28u);
            }
            continue;
          }
          if ((iw & 0xffc00000u) == 0xf9400000u) {  // LDR Xt, [Xn, #uimm]
            const uint32_t rt = iw & 31u, rn = (iw >> 5) & 31u;
            const uint64_t uimm = uint64_t((iw >> 10) & 0xfffu) * 8u;
            uint8_t nk = 0u;
            uint64_t nva = 0u;
            if (rn < 31u && ep_has_page[rn]) {
              const uint64_t va = ep_page[rn] + uimm;
              if (refs_.size && va >= ref_va_ && va - ref_va_ < refs_.size && ((va - ref_va_) & 7u) == 0u) {
                nk = 1u; nva = va;
              } else if (classes_.size && classes_.offset != UINT32_MAX &&
                         va >= class_va_ && va - class_va_ < classes_.size && ((va - class_va_) & 7u) == 0u) {
                nk = 2u; nva = va;
              } else if (supers_.size && supers_.offset != UINT32_MAX &&
                         va >= super_va_ && va - super_va_ < supers_.size && ((va - super_va_) & 7u) == 0u) {
                nk = 3u; nva = va;
              }
            }
            if (rt < 31u) {
              ep_has_page[rt] = false;
              ep_slot_kind[rt] = nk;
              ep_slot_va[rt] = nva;
              ep_def_idx[rt] = k;
              ep_valid[rt] = (nk != 0u && rt >= 19u && rt <= 28u);
            }
            continue;
          }
          if ((iw & 0xffe0ffe0u) == 0xaa0003e0u) {  // MOV Xd, Xm
            const uint32_t rd = iw & 31u, rm = (iw >> 16) & 31u;
            if (rd < 31u && rm < 31u) {
              ep_has_page[rd] = ep_has_page[rm];
              ep_page[rd] = ep_page[rm];
              ep_slot_kind[rd] = ep_slot_kind[rm];
              ep_slot_va[rd] = ep_slot_va[rm];
              ep_def_idx[rd] = k;
              ep_valid[rd] = ((ep_has_page[rd] || ep_slot_kind[rd]) && rd >= 19u && rd <= 28u);
            } else if (rd < 31u) {
              ep_has_page[rd] = false; ep_slot_kind[rd] = 0u; ep_valid[rd] = false;
            }
            continue;
          }
          // Any other write clears the written GP register(s).
          if (di.rd < 31u) { ep_has_page[di.rd] = false; ep_slot_kind[di.rd] = 0u; ep_valid[di.rd] = false; }
          if (di.kind == DEC_LDP && di.rm < 31u) {
            ep_has_page[di.rm] = false; ep_slot_kind[di.rm] = 0u; ep_valid[di.rm] = false;
          }
        }
        // Verify each candidate x19..x28 is never written in (def_idx, start) and never written
        // outside post-loop epilogue SP-restores anywhere in (def_idx, caller.count).
        for (uint32_t r = 19u; r <= 28u; ++r) {
          if (!ep_valid[r] || ep_def_idx[r] >= start) continue;
          bool ok = true;
          for (uint32_t k = ep_def_idx[r] + 1u; k < caller.count && ok; ++k) {
            const uint32_t iw = caller.words[k];
            DecInsn di{};
            if (!decode_arm64_word(iw, caller.base + uint64_t(k) * 4u, caller.base, caller.count, &di)) {
              ok = false; break;
            }
            const bool writes_r =
                (di.rd == r && di.kind != DEC_MEM_STORE && di.kind != DEC_STP &&
                 di.kind != DEC_B && di.kind != DEC_BL && di.kind != DEC_B_COND &&
                 di.kind != DEC_CBZ && di.kind != DEC_CBNZ && di.kind != DEC_TBZ &&
                 di.kind != DEC_TBNZ && di.kind != DEC_BR && di.kind != DEC_BLR &&
                 di.kind != DEC_RET && di.kind != DEC_NOP) ||
                (di.kind == DEC_LDP && di.rm == r) ||
                ((di.addr_mode == ADDR_PRE_INDEX || di.addr_mode == ADDR_POST_INDEX) && di.rn == r);
            if (!writes_r) continue;
            if (k < i) { ok = false; break; }
            const bool is_sp_restore =
                (di.kind == DEC_LDP || di.kind == DEC_MEM_LOAD) && di.rn == 31u;
            if (!is_sp_restore || k <= max_backedge_src) { ok = false; break; }
          }
          if (ok) {
            has_page[r] = ep_has_page[r];
            page[r] = ep_page[r];
            slot_kind[r] = ep_slot_kind[r];
            slot_va[r] = ep_slot_va[r];
          }
        }
      }
      // Exact CFG dominance recovery for post-guard callee-saved x19..x28 loads
      // not already seeded by the entry prefix.
      if (cfg_ok && dom_num_bb > 0u) {
        const uint32_t bb_i = find_dom_bb(i);
        if (get_b256(reach_bits, bb_i)) {
          // Reverse BFS from bb_i restricted to reachable blocks: exact set of BBs that can reach bb_i.
          uint64_t can_reach[4]{};
          uint16_t rq[kDomMaxBB]{};
          uint32_t rqh = 0u, rqt = 0u;
          set_b256(can_reach, bb_i);
          rq[rqt++] = uint16_t(bb_i);
          while (rqh < rqt) {
            const uint32_t u = rq[rqh++];
            for (uint32_t p = 0u; p < dom_num_bb; ++p) {
              if (get_b256(pred_bits[u], p) && get_b256(reach_bits, p) && !get_b256(can_reach, p)) {
                set_b256(can_reach, p);
                rq[rqt++] = uint16_t(p);
              }
            }
          }
          for (uint32_t r = 19u; r <= 28u; ++r) {
            if (has_page[r] || slot_kind[r]) continue;
            const uint16_t rbit = uint16_t(1u << (r - 19u));
            // Find unique writing block in can_reach (ignoring writes in [start, i) of bb_i).
            uint32_t def_bb = dom_num_bb;
            bool unique_def = true;
            for (uint32_t b = 0u; b < dom_num_bb; ++b) {
              if (!get_b256(can_reach, b)) continue;
              if ((bb_writes_cs[b] & rbit) == 0u) continue;
              if (b == bb_i) {
                // Only count writes strictly before start in bb_i.
                bool w_before = false;
                for (uint32_t k = dom_bb_start[b]; k < start; ++k) {
                  DecInsn dk{};
                  decode_arm64_word(caller.words[k], caller.base + uint64_t(k) * 4u, caller.base, caller.count, &dk);
                  if (insn_writes_reg(dk, r)) { w_before = true; break; }
                }
                if (!w_before) continue;
              }
              if (def_bb != dom_num_bb) { unique_def = false; break; }
              def_bb = b;
            }
            if (!unique_def || def_bb == dom_num_bb || !get_b256(dom_bits[bb_i], def_bb)) continue;
            // Simulate def_bb linearly up to end (or start if def_bb == bb_i).
            const uint32_t bs = dom_bb_start[def_bb];
            const uint32_t be = (def_bb == bb_i) ? start
                              : ((def_bb + 1u < dom_num_bb) ? dom_bb_start[def_bb + 1u] : caller.count);
            uint64_t b_page[32]{};
            bool b_has_page[32]{};
            uint64_t b_slot_va[32]{};
            uint8_t b_slot_kind[32]{};
            for (uint32_t k = bs; k < be; ++k) {
              const uint32_t iw = caller.words[k];
              const uint64_t ipc = caller.base + uint64_t(k) * 4u;
              DecInsn di{};
              if (!decode_arm64_word(iw, ipc, caller.base, caller.count, &di)) {
                b_has_page[r] = false; b_slot_kind[r] = 0u; break;
              }
              if (di.kind == DEC_BL || di.kind == DEC_BLR || di.kind == DEC_SVC) {
                for (uint32_t rr = 0u; rr < 19u; ++rr) { b_has_page[rr] = false; b_slot_kind[rr] = 0u; }
                continue;
              }
              if ((iw & 0x9f000000u) == 0x90000000u) {  // ADRP
                const uint32_t rd = iw & 31u;
                const int64_t imm = int64_t((((iw >> 5) & 0x7ffffu) << 2) | ((iw >> 29) & 3u));
                const uint64_t pd_u = static_cast<uint64_t>((imm & 0x100000ll) ? (imm - 0x200000ll) : imm) << 12u;
                if (rd < 31u) {
                  b_has_page[rd] = true;
                  b_page[rd] = (ipc & ~0xfffull) + pd_u;
                  b_slot_kind[rd] = 0u;
                }
                continue;
              }
              if ((iw & 0xffc00000u) == 0xf9400000u) {  // LDR Xt, [Xn, #uimm]
                const uint32_t rt = iw & 31u, rn = (iw >> 5) & 31u;
                const uint64_t uimm = uint64_t((iw >> 10) & 0xfffu) * 8u;
                uint8_t nk = 0u;
                uint64_t nva = 0u;
                if (rn < 31u && b_has_page[rn]) {
                  const uint64_t va = b_page[rn] + uimm;
                  if (refs_.size && va >= ref_va_ && va - ref_va_ < refs_.size && ((va - ref_va_) & 7u) == 0u) {
                    nk = 1u; nva = va;
                  } else if (classes_.size && classes_.offset != UINT32_MAX &&
                             va >= class_va_ && va - class_va_ < classes_.size && ((va - class_va_) & 7u) == 0u) {
                    nk = 2u; nva = va;
                  } else if (supers_.size && supers_.offset != UINT32_MAX &&
                             va >= super_va_ && va - super_va_ < supers_.size && ((va - super_va_) & 7u) == 0u) {
                    nk = 3u; nva = va;
                  }
                }
                if (rt < 31u) { b_has_page[rt] = false; b_slot_kind[rt] = nk; b_slot_va[rt] = nva; }
                continue;
              }
              if ((iw & 0xffe0ffe0u) == 0xaa0003e0u) {  // MOV Xd, Xm
                const uint32_t rd = iw & 31u, rm = (iw >> 16) & 31u;
                if (rd < 31u && rm < 31u) {
                  b_has_page[rd] = b_has_page[rm]; b_page[rd] = b_page[rm];
                  b_slot_kind[rd] = b_slot_kind[rm]; b_slot_va[rd] = b_slot_va[rm];
                } else if (rd < 31u) {
                  b_has_page[rd] = false; b_slot_kind[rd] = 0u;
                }
                continue;
              }
              if (di.rd < 31u && di.kind != DEC_MEM_STORE && di.kind != DEC_STP &&
                  di.kind != DEC_B && di.kind != DEC_B_COND && di.kind != DEC_CBZ &&
                  di.kind != DEC_CBNZ && di.kind != DEC_TBZ && di.kind != DEC_TBNZ &&
                  di.kind != DEC_RET && di.kind != DEC_NOP) {
                b_has_page[di.rd] = false; b_slot_kind[di.rd] = 0u;
              }
              if (di.kind == DEC_LDP && di.rm < 31u) {
                b_has_page[di.rm] = false; b_slot_kind[di.rm] = 0u;
              }
              if ((di.addr_mode == ADDR_PRE_INDEX || di.addr_mode == ADDR_POST_INDEX) && di.rn < 31u) {
                b_has_page[di.rn] = false; b_slot_kind[di.rn] = 0u;
              }
            }
            if (b_has_page[r] || b_slot_kind[r]) {
              has_page[r] = b_has_page[r];
              page[r] = b_page[r];
              slot_kind[r] = b_slot_kind[r];
              slot_va[r] = b_slot_va[r];
            }
          }
        }
      }
      bool is_sp_plus[32]{};
      uint32_t sp_off[32]{};
      struct StackSlot { uint32_t off; uint64_t va; uint8_t kind; };
      StackSlot stack_slots[8]{};
      uint32_t stack_count = 0u;

      auto clear_reg = [&](uint32_t r) {
        if (r < 31u) {
          has_page[r] = false;
          slot_kind[r] = 0u;
          is_sp_plus[r] = false;
        }
      };
      auto record_stack_slot = [&](uint32_t off, uint64_t va, uint8_t kind) {
        for (uint32_t s = 0u; s < stack_count; ++s) {
          if (stack_slots[s].off == off) {
            stack_slots[s].va = va;
            stack_slots[s].kind = kind;
            return;
          }
        }
        if (stack_count < 8u) stack_slots[stack_count++] = {off, va, kind};
      };
      auto clear_stack_slot = [&](uint32_t off) {
        for (uint32_t s = 0u; s < stack_count; ++s) {
          if (stack_slots[s].off == off) stack_slots[s].kind = 0u;
        }
      };

      for (uint32_t k = start; k < i; ++k) {
        const uint32_t iw = caller.words[k];
        const uint64_t ipc = caller.base + uint64_t(k) * 4u;
        if ((iw & 0x9f000000u) == 0x90000000u) {  // ADRP
          const uint32_t rd = iw & 31u;
          const int64_t imm = int64_t((((iw >> 5) & 0x7ffffu) << 2) | ((iw >> 29) & 3u));
          const int64_t pd = ((imm & 0x100000ll) ? (imm - 0x200000ll) : imm) << 12;
          clear_reg(rd);
          if (rd < 31u) {
            has_page[rd] = true;
            page[rd] = (ipc & ~0xfffull) + uint64_t(pd);
          }
          continue;
        }
        if ((iw & 0xffc00000u) == 0xf9400000u) {  // LDR Xt, [Xn, #uimm]
          const uint32_t rt = iw & 31u, rn = (iw >> 5) & 31u;
          const uint64_t uimm = uint64_t((iw >> 10) & 0xfffu) * 8u;
          uint8_t nk = 0u;
          uint64_t nva = 0u;
          if (rn < 31u && has_page[rn]) {
            const uint64_t va = page[rn] + uimm;
            if (refs_.size && va >= ref_va_ && va - ref_va_ < refs_.size && ((va - ref_va_) & 7u) == 0u) {
              nk = 1u; nva = va;
            } else if (classes_.size && classes_.offset != UINT32_MAX &&
                       va >= class_va_ && va - class_va_ < classes_.size && ((va - class_va_) & 7u) == 0u) {
              nk = 2u; nva = va;
            } else if (supers_.size && supers_.offset != UINT32_MAX &&
                       va >= super_va_ && va - super_va_ < supers_.size && ((va - super_va_) & 7u) == 0u) {
              nk = 3u; nva = va;
            }
          } else if (rn == 31u) {
            const uint32_t key = static_cast<uint32_t>(uimm) | 0x80000000u;
            for (uint32_t s = 0u; s < stack_count; ++s) {
              if (stack_slots[s].off == key && stack_slots[s].kind == 1u) {
                nk = 1u; nva = stack_slots[s].va; break;
              }
            }
          }
          clear_reg(rt);
          if (rt < 31u && nk) {
            slot_kind[rt] = nk;
            slot_va[rt] = nva;
          }
          continue;
        }
        if ((iw & 0x7f80001fu) == 0x1100001fu || (iw & 0x7f80001fu) == 0x5100001fu ||
            (((iw & 0x3b200c00u) == 0x38000400u || (iw & 0x3b200c00u) == 0x38000c00u ||
              (iw & 0x3b800000u) == 0x28800000u || (iw & 0x3b800000u) == 0x29800000u) &&
             ((iw >> 5) & 31u) == 31u)) {
          // SP modified (ADD/SUB SP or pre/post-indexed SP load/store): invalidate SP-relative state.
          for (uint32_t r = 0u; r < 31u; ++r) { is_sp_plus[r] = false; sp_off[r] = 0u; }
          stack_count = 0u;
          continue;
        }
        if ((iw & 0xffc00000u) == 0x91000000u) {  // ADD Xd, Xn, #uimm (sh=0)
          const uint32_t rd = iw & 31u, rn = (iw >> 5) & 31u;
          const uint32_t imm = (iw >> 10) & 0xfffu;
          clear_reg(rd);
          if (rd < 31u && rn == 31u) {
            is_sp_plus[rd] = true;
            sp_off[rd] = imm;
          }
          continue;
        }
        if ((iw & 0xffe0ffe0u) == 0xaa0003e0u) {  // MOV Xd, Xm
          const uint32_t rd = iw & 31u, rm = (iw >> 16) & 31u;
          if (rd < 31u) {
            if (rm == 31u) {
              clear_reg(rd);
              is_sp_plus[rd] = true;
              sp_off[rd] = 0u;
            } else {
              has_page[rd] = has_page[rm];
              page[rd] = page[rm];
              slot_kind[rd] = slot_kind[rm];
              slot_va[rd] = slot_va[rm];
              is_sp_plus[rd] = is_sp_plus[rm];
              sp_off[rd] = sp_off[rm];
            }
          }
          continue;
        }
        if ((iw & 0xffc00000u) == 0xa9000000u) {  // STP Xt1, Xt2, [Xn, #imm]
          const uint32_t rt2 = (iw >> 10) & 31u, rn = (iw >> 5) & 31u;
          const int32_t simm = (int32_t((iw >> 15) & 0x7fu) ^ 0x40) - 0x40;
          if (rn == 31u && simm >= 0) {
            const uint32_t off = uint32_t(simm) * 8u;
            if (rt2 < 31u && (slot_kind[rt2] == 2u || slot_kind[rt2] == 3u)) {
              record_stack_slot(off, slot_va[rt2], slot_kind[rt2]);
            } else {
              clear_stack_slot(off);
            }
            clear_stack_slot(off + 8u);
            clear_stack_slot(off | 0x80000000u);
            clear_stack_slot((off + 8u) | 0x80000000u);
          } else {
            for (uint32_t s = 0u; s < stack_count; ++s) stack_slots[s].kind = 0u;
          }
          continue;
        }
        if ((iw & 0xffc00000u) == 0xf9000000u) {  // STR Xt, [Xn, #uimm]
          const uint32_t rt = iw & 31u, rn = (iw >> 5) & 31u;
          const uint32_t off = ((iw >> 10) & 0xfffu) * 8u;
          if (rn == 31u) {
            if (rt < 31u && slot_kind[rt] == 1u) {
              record_stack_slot(off | 0x80000000u, slot_va[rt], 1u);
            } else {
              clear_stack_slot(off | 0x80000000u);
            }
            if (off >= 8u) {
              if (rt < 31u && (slot_kind[rt] == 2u || slot_kind[rt] == 3u)) {
                record_stack_slot(off - 8u, slot_va[rt], slot_kind[rt]);
              } else {
                clear_stack_slot(off - 8u);
              }
            }
          } else {
            // Unknown-base store could alias any local stack slot.
            for (uint32_t s = 0u; s < stack_count; ++s) stack_slots[s].kind = 0u;
          }
          continue;
        }
        if ((iw & 0xffe0fc00u) == 0x91000000u) {
          clear_reg(iw & 31u);
          continue;
        }
        // Any other instruction: invalidate all stack slots on unhandled stores,
        // and conservatively clear rd, LDP rm, and pre/post-index writeback rn.
        DecInsn di{};
        if (decode_arm64_word(iw, ipc, caller.base, caller.count, &di)) {
          if (di.kind == DEC_MEM_STORE || di.kind == DEC_STP ||
              di.kind == DEC_ATOMIC_STXR || di.kind == DEC_ATOMIC_RMW ||
              di.kind == DEC_ATOMIC_SWP || di.kind == DEC_ATOMIC_CAS ||
              di.kind == DEC_SIMD_STRUCT_LDST || di.kind == DEC_RCPC_STORE ||
              di.kind == DEC_STGP) {
            for (uint32_t s = 0u; s < stack_count; ++s) stack_slots[s].kind = 0u;
          }
          if (di.rd < 31u) clear_reg(di.rd);
          if (di.kind == DEC_LDP && di.rm < 31u) clear_reg(di.rm);
          if ((di.addr_mode == ADDR_PRE_INDEX || di.addr_mode == ADDR_POST_INDEX) && di.rn < 31u) {
            clear_reg(di.rn);
          }
        } else {
          for (uint32_t s = 0u; s < stack_count; ++s) stack_slots[s].kind = 0u;
          clear_reg(iw & 31u);
        }
      }

      if (slot_kind[1] != 1u) continue;  // x1 MUST be proven from __objc_selrefs
      if (!is_super2) {
        out[found++] = {pc, dst, false, slot_va[1], slot_kind[0] == 2u ? slot_va[0] : 0u, false};
      } else {
        if (!is_sp_plus[0]) continue;
        for (uint32_t s = 0u; s < stack_count; ++s) {
          if (stack_slots[s].off == sp_off[0] &&
              (stack_slots[s].kind == 2u || stack_slots[s].kind == 3u)) {
            out[found++] = {pc, dst, true, slot_va[1], stack_slots[s].va, stack_slots[s].kind == 3u};
            break;
          }
        }
      }
    }
    return found;
  }

  uint32_t direct_objc_dispatch(Row* rows, uint32_t count, Caller caller,
                                const uint8_t* bytes, uint32_t length, uint32_t limit,
                                Range* extra, DirectDispatchProto* out_protos,
                                uint32_t max_out_protos, uint32_t* out_proto_count,
                                uint32_t* out_consumed = nullptr,
                                const uint8_t* pre_selrefs = nullptr,
                                uint32_t pre_selrefs_first = 0u,
                                uint32_t pre_selrefs_size = 0u) const {
    if (out_consumed) *out_consumed = 0u;
    if (out_proto_count) *out_proto_count = 0u;
    DirectSite sites[max_direct_dispatch_sites]{};
    const uint32_t n = collect_direct_objc_sites(caller, rows, count, sites, max_direct_dispatch_sites);
    if (!n) return 0u;
    Chain data{};
    if (!chain(ref_index_, ref_segment_, data)) return 0u;
    const uint32_t segment = uint32_t(ref_segment_ - image_);
    auto page = [&](uint32_t pos) { return pos - (pos - segment) % data.page_size; };
    auto seg_page = [&](uint64_t va) -> uint32_t { return page(uint32_t(va - image_)); };
    auto in_pre_selrefs = [&](uint32_t pos) -> bool {
      return pre_selrefs && pos >= pre_selrefs_first && fits(pos - pre_selrefs_first, 8u, pre_selrefs_size);
    };

    Pages p{bytes, length, limit, extra};
    // Phase 1: load data-segment pages covering selref/classref/superref slots
    // (reusing preloaded selrefs from selectors() and batching selector strings).
    uint32_t sel_off[max_direct_dispatch_sites]{};
    uint32_t sel_len[max_direct_dispatch_sites]{};
    for (uint32_t i = 0u; i < n; ++i) {
      const uint32_t spos = uint32_t(sites[i].selref_va - image_);
      if (!in_pre_selrefs(spos)) {
        if (!p.add(seg_page(sites[i].selref_va), data.page_size)) return 0u;
      } else if (method_va_ >= image_ && bound(data, pre_selrefs, pre_selrefs_first - segment, spos - segment)) {
        const uint64_t w = u64(pre_selrefs + (spos - pre_selrefs_first));
        if (!(w & 0x8007fff000000000ull)) {
          const uint64_t target = w & 0xfffffffffull;
          if (target >= method_va_ - image_ && target - (method_va_ - image_) < methods_.size) {
            const uint32_t delta = uint32_t(target - (method_va_ - image_));
            const uint32_t rem = methods_.size - delta;
            sel_off[i] = methods_.offset + delta;
            sel_len[i] = rem < 96u ? rem : 96u;
            if (!p.add(sel_off[i], sel_len[i])) return 0u;
          }
        }
      }
      if (sites[i].clsref_va && !p.add(seg_page(sites[i].clsref_va), data.page_size)) return 0u;
      if (p.num - p.start >= batch && !p.ready()) return extra ? p.request : p.used;
    }
    if (!p.ready()) return extra ? p.request : p.used;

    auto read_data_u64 = [&](uint64_t va, bool* ok) -> uint64_t {
      const uint32_t pos = uint32_t(va - image_);
      if (in_pre_selrefs(pos)) {
        if (!bound(data, pre_selrefs, pre_selrefs_first - segment, pos - segment)) {
          if (ok) *ok = false;
          return 0u;
        }
        if (ok) *ok = true;
        return u64(pre_selrefs + (pos - pre_selrefs_first));
      }
      const uint32_t pg = page(pos);
      const uint8_t* buf = p.at(pg, data.page_size);
      if (!buf || !bound(data, buf, pg - segment, pos - segment)) {
        if (ok) *ok = false;
        return 0u;
      }
      if (ok) *ok = true;
      return u64(buf + (pos - pg));
    };

    // Phase 2 + Phase 2b-1 merged: load remaining selector strings AND local objc_class pages.
    for (uint32_t i = 0u; i < n; ++i) {
      if (sel_len[i]) continue;
      bool ok = false;
      const uint64_t w = read_data_u64(sites[i].selref_va, &ok);
      if (!ok || (w & 0x8007fff000000000ull) || method_va_ < image_) continue;
      const uint64_t target = w & 0xfffffffffull;
      if (target < method_va_ - image_ || target - (method_va_ - image_) >= methods_.size) continue;
      const uint32_t delta = uint32_t(target - (method_va_ - image_));
      const uint32_t rem = methods_.size - delta;
      sel_off[i] = methods_.offset + delta;
      sel_len[i] = rem < 96u ? rem : 96u;
      if (!p.add(sel_off[i], sel_len[i])) return 0u;
      if (p.num - p.start >= batch && !p.ready()) return extra ? p.request : p.used;
    }
    if (local_sections()) {
      for (uint32_t i = 0u; i < n; ++i) {
        if (!sel_len[i] || !sites[i].clsref_va) continue;
        bool ok = false;
        const uint64_t cw = read_data_u64(sites[i].clsref_va, &ok);
        if (!ok || !cw || (cw >> 63) || (cw & 0x8007ffff00000000ull)) continue;
        const uint32_t coff = uint32_t(cw);
        if (coff < objects_.offset || !fits(coff - objects_.offset, 40u, objects_.size)) continue;
        if (!p.add(page(coff), data.page_size)) break;
        if (p.num - p.start >= batch && !p.ready()) return extra ? p.request : p.used;
      }
    }
    if (!p.ready()) return extra ? p.request : p.used;

    // Helper to resolve a local objc_class record's method (class or instance) with strict checks.
    auto lookup_local_method = [&](uint32_t cls_off, bool class_method, StringView sel,
                                   uint8_t* out_argc, uint8_t* out_ret,
                                   uint8_t* out_pflags, uint8_t* out_kinds,
                                   uint32_t* out_super_off, bool* out_has_ext_super,
                                   uint64_t* out_ext_super_word, bool* need_pages) -> bool {
      if (out_super_off) *out_super_off = 0u;
      if (out_has_ext_super) *out_has_ext_super = false;
      if (!local_sections()) return false;
      const uint32_t constant = uint32_t(data_ - image_);
      if ((cls_off & 7u) || cls_off < objects_.offset || !fits(cls_off - objects_.offset, 40u, objects_.size)) return false;
      if (lists_.offset < constant || cats_.size / 8u > 64u) return false;
      uint32_t tbl_last = lists_.offset + lists_.size;
      const Range cat_tables[] = {cats_, nlCats_};
      for (const auto r : cat_tables) {
        if (!r.size) continue;
        if (r.offset < tbl_last) return false;
        tbl_last = r.offset + r.size;
      }
      const uint32_t tbl_first = lists_.offset - (lists_.offset - constant) % got_chain_.page_size;
      if (tbl_last - tbl_first > 65536u || !p.add(tbl_first, tbl_last - tbl_first)) return false;
      const uint32_t cls_pg = page(cls_off);
      if (cls_off - cls_pg + 40u > data.page_size) return false;
      if (!p.add(cls_pg, data.page_size)) return false;
      if (!p.ready()) { if (need_pages) *need_pages = true; return false; }
      auto read_tbl_word = [&](uint32_t pos) -> uint64_t {
        const uint32_t fpg = pos - (pos - constant) % got_chain_.page_size;
        const uint8_t* tb = p.at(fpg, pos - fpg + 8u);
        if (!tb || !bound(got_chain_, tb, fpg - constant, pos - constant)) return 0u;
        return u64(tb + (pos - fpg));
      };
      auto read_tbl_local = [&](uint32_t pos) -> uint32_t {
        const uint64_t w = read_tbl_word(pos);
        return (w & 0x8007ffff00000000ull) ? 0u : uint32_t(w);
      };
      // Verify cls_off is uniquely listed in __objc_classlist.
      bool listed_cls = false;
      for (uint32_t li = lists_.offset; li < lists_.offset + lists_.size; li += 8u) {
        const uint8_t* lp_at = p.at(li, 8u);
        if (!lp_at || uint32_t(u64(lp_at)) != cls_off) continue;
        if (listed_cls || read_tbl_local(li) != cls_off) return false;
        listed_cls = true;
      }
      if (!listed_cls) return false;
      // Load and validate category tables (cats_ / nlCats_) identically to local_method.
      uint32_t cat_offs[64]{};
      const uint32_t cat_cnt = cats_.size / 8u;
      for (uint32_t ci = 0u; ci < cat_cnt; ++ci) {
        cat_offs[ci] = read_tbl_local(cats_.offset + ci * 8u);
        if ((cat_offs[ci] & 7u) || cat_offs[ci] < ro_.offset || !fits(cat_offs[ci] - ro_.offset, 16u, ro_.size)) return false;
        const uint32_t cpg = page(cat_offs[ci]);
        if (cat_offs[ci] - cpg + 16u > data.page_size || !p.add(cpg, data.page_size)) return false;
      }
      for (uint32_t ci = 0u; ci < nlCats_.size / 8u; ++ci) {
        const uint32_t addr = read_tbl_local(nlCats_.offset + ci * 8u);
        bool in_cats = false;
        for (uint32_t cj = 0u; cj < cat_cnt; ++cj) in_cats |= (addr == cat_offs[cj]);
        if (!in_cats) return false;
      }
      const uint8_t* cbuf = p.at(cls_pg, data.page_size);
      if (!cbuf) return false;
      // Check superclass slot at cls_off + 8
      if (out_super_off || out_has_ext_super) {
        if (bound(data, cbuf, cls_pg - segment, cls_off + 8u - segment)) {
          const uint64_t sw = u64(cbuf + (cls_off + 8u - cls_pg));
          if (sw >> 63) {
            if (out_has_ext_super) *out_has_ext_super = true;
            if (out_ext_super_word) *out_ext_super_word = sw;
          } else if (sw && !(sw & 0x8007ffff00000000ull)) {
            if (out_super_off) *out_super_off = uint32_t(sw);
          }
        }
      }
      // Validate both class and metaclass records and their class_ro_t flags & names.
      if (!bound(data, cbuf, cls_pg - segment, cls_off - segment) ||
          !bound(data, cbuf, cls_pg - segment, cls_off + 32u - segment)) return false;
      const uint64_t mw = u64(cbuf + (cls_off - cls_pg));
      if (!mw || (mw & 0x8007ffff00000000ull)) return false;
      const uint32_t meta_off = uint32_t(mw);
      if (meta_off == cls_off || (meta_off & 7u) || meta_off < objects_.offset ||
          !fits(meta_off - objects_.offset, 40u, objects_.size)) return false;
      const uint32_t m_pg = page(meta_off);
      if (meta_off - m_pg + 40u > data.page_size || !p.add(m_pg, data.page_size)) return false;
      const uint64_t cls_ro_w = u64(cbuf + (cls_off + 32u - cls_pg));
      if (!cls_ro_w || (cls_ro_w & 0x8007ffff00000000ull)) return false;
      const uint32_t cls_ro_off = uint32_t(cls_ro_w);
      if ((cls_ro_off & 7u) || cls_ro_off < ro_.offset || !fits(cls_ro_off - ro_.offset, 72u, ro_.size)) return false;
      const uint32_t cls_ro_pg = page(cls_ro_off);
      if (cls_ro_off - cls_ro_pg + 72u > data.page_size || !p.add(cls_ro_pg, data.page_size)) return false;
      if (!p.ready()) { if (need_pages) *need_pages = true; return false; }
      const uint8_t* mbuf = p.at(m_pg, data.page_size);
      if (!mbuf || !bound(data, mbuf, m_pg - segment, meta_off + 32u - segment)) return false;
      const uint64_t meta_ro_w = u64(mbuf + (meta_off + 32u - m_pg));
      if (!meta_ro_w || (meta_ro_w & 0x8007ffff00000000ull)) return false;
      const uint32_t meta_ro_off = uint32_t(meta_ro_w);
      if ((meta_ro_off & 7u) || meta_ro_off < ro_.offset || !fits(meta_ro_off - ro_.offset, 72u, ro_.size)) return false;
      const uint32_t meta_ro_pg = page(meta_ro_off);
      if (meta_ro_off - meta_ro_pg + 72u > data.page_size || !p.add(meta_ro_pg, data.page_size)) return false;
      if (!p.ready()) { if (need_pages) *need_pages = true; return false; }
      const uint8_t* crbuf = p.at(cls_ro_pg, data.page_size);
      const uint8_t* mrbuf = p.at(meta_ro_pg, data.page_size);
      if (!crbuf || !mrbuf) return false;
      const uint32_t cf = u32(crbuf + (cls_ro_off - cls_ro_pg));
      const uint32_t mf = u32(mrbuf + (meta_ro_off - meta_ro_pg));
      constexpr uint32_t kSafeRoFlags = 0x194u;
      if ((cf & ~kSafeRoFlags) != 0u || mf != (cf | 1u)) return false;
      if (!bound(data, crbuf, cls_ro_pg - segment, cls_ro_off + 24u - segment) ||
          !bound(data, mrbuf, meta_ro_pg - segment, meta_ro_off + 24u - segment)) return false;
      const uint64_t cname_w = u64(crbuf + (cls_ro_off + 24u - cls_ro_pg));
      const uint64_t mname_w = u64(mrbuf + (meta_ro_off + 24u - meta_ro_pg));
      if (!cname_w || (cname_w & 0x8007ffff00000000ull) || cname_w != mname_w) return false;
      const uint32_t cname_off = uint32_t(cname_w);
      if (cname_off < classNames_.offset || !fits(cname_off - classNames_.offset, 1u, classNames_.size)) return false;
      const uint32_t cnames_rem = classNames_.offset + classNames_.size - cname_off;
      const uint32_t cname_len = cnames_rem < 96u ? cnames_rem : 96u;
      if (!p.add(cname_off, cname_len)) return false;
      if (!p.ready()) { if (need_pages) *need_pages = true; return false; }
      const StringView owner = text(p.at(cname_off, cname_len), cname_len);
      if (owner.empty()) return false;
      // Reject if any local category exists or any category targets this class.
      for (uint32_t ci = 0u; ci < cat_cnt; ++ci) {
        const uint32_t cpg = page(cat_offs[ci]);
        const uint8_t* catb = p.at(cpg, data.page_size);
        if (!catb || !bound(data, catb, cpg - segment, cat_offs[ci] + 8u - segment)) return false;
        const uint64_t cw = u64(catb + (cat_offs[ci] + 8u - cpg));
        const uint32_t cidx = uint32_t(cw & 0xffffffu);
        if (!(cw >> 63) || (cw & 0x0007ffffff000000ull) || cidx >= count_) return false;
        const auto* fixes = part_[Fixups];
        const uint32_t cbind = u32(fixes + imports_ + 4u * cidx);
        const uint32_t cord = cbind & 255u;
        const uint32_t cpos = names_ + (cbind >> 9);
        if (!cord || cord > 0xf0u || !direct_library_[cord] || cpos >= ranges_[Fixups].size) return false;
        constexpr char kClsPrefix[] = "_OBJC_CLASS_$_";
        const StringView cn = text(fixes + cpos, ranges_[Fixups].size - cpos);
        if (cn.size() <= sizeof(kClsPrefix) - 1u ||
            StringView(cn.data(), sizeof(kClsPrefix) - 1u) != kClsPrefix ||
            StringView(cn.data() + sizeof(kClsPrefix) - 1u, cn.size() - (sizeof(kClsPrefix) - 1u)) == owner) {
          return false;
        }
      }
      const uint32_t ro_off = class_method ? meta_ro_off : cls_ro_off;
      const uint32_t ro_pg = class_method ? meta_ro_pg : cls_ro_pg;
      const uint8_t* rbuf = class_method ? mrbuf : crbuf;
      if (!bound(data, rbuf, ro_pg - segment, ro_off + 32u - segment)) return false;
      const uint64_t list_w = u64(rbuf + (ro_off + 32u - ro_pg));
      if (!list_w || (list_w & 0x8007ffff00000000ull)) return false;
      const uint32_t list_off = uint32_t(list_w);
      if ((list_off & 3u) || list_off < methodLists_.offset ||
          !fits(list_off - methodLists_.offset, 20u, methodLists_.size)) return false;
      const uint32_t rem = methodLists_.offset + methodLists_.size - list_off;
      constexpr uint32_t kMaxMethods = 128u;
      constexpr uint32_t kMaxBytes = 8u + 12u * kMaxMethods;
      const uint32_t fetch = rem < kMaxBytes ? rem : kMaxBytes;
      if (!p.add(list_off, fetch)) return false;
      if (!p.ready()) { if (need_pages) *need_pages = true; return false; }
      const uint8_t* m = p.at(list_off, fetch);
      if (!m || u32(m) != 0x8000000cu) return false;
      const uint32_t mcnt = u32(m + 4u);
      if (!mcnt || mcnt > kMaxMethods || 8u + 12u * mcnt > rem) return false;
      // Check each method entry's selref slot and load its name string if needed.
      uint32_t matched_type = 0u;
      for (uint32_t mi = 0u; mi < mcnt; ++mi) {
        const uint32_t d = 8u + 12u * mi;
        const int64_t dest = int64_t(list_off + d) + int32_t(u32(m + d));
        if (dest < 0 || dest > UINT32_MAX) return false;
        const uint32_t slot_off = uint32_t(dest);
        if ((slot_off & 7u) || slot_off < ref_va_ - image_ ||
            slot_off - (ref_va_ - image_) >= refs_.size) return false;
        if (!in_pre_selrefs(slot_off)) {
          const uint32_t spg = page(slot_off);
          if (!p.add(spg, data.page_size)) return false;
          if (p.num - p.start >= batch && !p.ready()) { if (need_pages) *need_pages = true; return false; }
        }
      }
      if (!p.ready()) { if (need_pages) *need_pages = true; return false; }
      auto read_slot_u64 = [&](uint32_t slot_off, bool* ok) -> uint64_t {
        if (in_pre_selrefs(slot_off)) {
          if (!bound(data, pre_selrefs, pre_selrefs_first - segment, slot_off - segment)) {
            if (ok) *ok = false;
            return 0u;
          }
          if (ok) *ok = true;
          return u64(pre_selrefs + (slot_off - pre_selrefs_first));
        }
        const uint32_t spg = page(slot_off);
        const uint8_t* sbuf = p.at(spg, data.page_size);
        if (!sbuf || !bound(data, sbuf, spg - segment, slot_off - segment)) {
          if (ok) *ok = false;
          return 0u;
        }
        if (ok) *ok = true;
        return u64(sbuf + (slot_off - spg));
      };
      for (uint32_t mi = 0u; mi < mcnt; ++mi) {
        const uint32_t d = 8u + 12u * mi;
        const uint32_t slot_off = uint32_t(int64_t(list_off + d) + int32_t(u32(m + d)));
        bool sok = false;
        const uint64_t sw = read_slot_u64(slot_off, &sok);
        if (!sok || (sw & 0x8007ffff00000000ull)) return false;
        const uint32_t mname_off = uint32_t(sw);
        if (mname_off < methods_.offset || !fits(mname_off - methods_.offset, 1u, methods_.size)) return false;
        const uint32_t mrem = methods_.offset + methods_.size - mname_off;
        const uint32_t mlen = mrem < 96u ? mrem : 96u;
        if (!p.add(mname_off, mlen)) return false;
        if (p.num - p.start >= batch && !p.ready()) { if (need_pages) *need_pages = true; return false; }
      }
      if (!p.ready()) { if (need_pages) *need_pages = true; return false; }
      for (uint32_t mi = 0u; mi < mcnt; ++mi) {
        const uint32_t d = 8u + 12u * mi;
        const uint32_t slot_off = uint32_t(int64_t(list_off + d) + int32_t(u32(m + d)));
        bool sok = false;
        const uint64_t sw = read_slot_u64(slot_off, &sok);
        if (!sok) return false;
        const uint32_t mname_off = uint32_t(sw);
        const uint32_t mrem = methods_.offset + methods_.size - mname_off;
        const uint32_t mlen = mrem < 96u ? mrem : 96u;
        if (text(p.at(mname_off, mlen), mlen) != sel) continue;
        if (matched_type) return false;  // Duplicate selector
        const int64_t tdest = int64_t(list_off + d + 4u) + int32_t(u32(m + d + 4u));
        if (tdest < 0 || tdest > UINT32_MAX) return false;
        matched_type = uint32_t(tdest);
      }
      if (!matched_type || matched_type < types_.offset ||
          !fits(matched_type - types_.offset, 1u, types_.size)) return false;
      const uint32_t trem = types_.offset + types_.size - matched_type;
      const uint32_t tlen = trem < 64u ? trem : 64u;
      if (!p.add(matched_type, tlen)) return false;
      if (!p.ready()) { if (need_pages) *need_pages = true; return false; }
      const StringView enc = text(p.at(matched_type, tlen), tlen);
      if (!parse_objc_type_encoding(enc, out_argc, out_ret, out_pflags, out_kinds,
                                    HEX_USER_CTX_MAX_CALL_PROTO_ARGS)) return false;
      uint32_t colons = 0u;
      for (size_t si = 0u; si < sel.size(); ++si) colons += (sel[si] == ':');
      if (!out_argc || *out_argc < 2u || colons != static_cast<uint32_t>(*out_argc - 2u)) return false;
      return true;
    };

    auto decode_ext_class = [&](uint64_t word, Library* out_lib, StringView* out_owner) -> bool {
      const uint32_t idx = uint32_t(word & 0xffffffu);
      if (!(word >> 63) || (word & 0x0007ffffff000000ull) || idx >= count_) return false;
      const auto* f = part_[Fixups];
      const uint32_t bind = u32(f + imports_ + idx * 4u);
      const uint32_t ordinal = bind & 0xffu;
      const uint32_t pos = names_ + (bind >> 9);
      if (!ordinal || ordinal > 0xf0u || !direct_library_[ordinal] || (bind & 0x100u) ||
          pos >= ranges_[Fixups].size) return false;
      *out_lib = libraries_[ordinal];
      *out_owner = text(f + pos, ranges_[Fixups].size - pos);
      return !out_owner->empty();
    };

    // Phase 2b: prefetch local objc_class, metaclass, class_ro_t, and methodLists pages across sites
    // so multiple local class/super sites fit inside the caller's round-trip payload budget.
    if (local_sections()) {
      auto valid_local = [](uint64_t w) {
        return w && !(w >> 63) && !(w & 0x8007ffff00000000ull);
      };
      for (uint32_t i = 0u; i < n; ++i) {
        if (!sel_len[i] || !sites[i].clsref_va) continue;
        bool ok = false;
        const uint64_t cw = read_data_u64(sites[i].clsref_va, &ok);
        if (!ok || !valid_local(cw)) continue;
        const uint32_t coff = uint32_t(cw);
        if (coff < objects_.offset || !fits(coff - objects_.offset, 40u, objects_.size)) continue;
        if (!p.add(page(coff), data.page_size)) break;
        if (p.num - p.start >= batch && !p.ready()) return extra ? p.request : p.used;
      }
      if (!p.ready()) return extra ? p.request : p.used;

      for (uint32_t i = 0u; i < n; ++i) {
        if (!sel_len[i] || !sites[i].clsref_va) continue;
        bool ok = false;
        const uint64_t cw = read_data_u64(sites[i].clsref_va, &ok);
        if (!ok || !valid_local(cw)) continue;
        uint32_t coff = uint32_t(cw);
        if (coff < objects_.offset || !fits(coff - objects_.offset, 40u, objects_.size)) continue;
        const uint32_t cpg = page(coff);
        if (coff - cpg + 40u > data.page_size) continue;
        const uint8_t* cbuf = p.at(cpg, data.page_size);
        if (!cbuf) continue;
        if (!sites[i].is_super2) {
          if (!bound(data, cbuf, cpg - segment, coff - segment)) continue;
          const uint64_t mw = u64(cbuf + (coff - cpg));
          if (!valid_local(mw)) continue;
          coff = uint32_t(mw);
          if (coff < objects_.offset || !fits(coff - objects_.offset, 40u, objects_.size)) continue;
          if (!p.add(page(coff), data.page_size)) break;
        } else {
          if (!bound(data, cbuf, cpg - segment, coff + 8u - segment)) continue;
          const uint64_t sw = u64(cbuf + (coff + 8u - cpg));
          if (!valid_local(sw)) continue;
          coff = uint32_t(sw);
          if (coff < objects_.offset || !fits(coff - objects_.offset, 40u, objects_.size)) continue;
          if (!p.add(page(coff), data.page_size)) break;
        }
        if (p.num - p.start >= batch && !p.ready()) return extra ? p.request : p.used;
      }
      if (!p.ready()) return extra ? p.request : p.used;

      for (uint32_t i = 0u; i < n; ++i) {
        if (!sel_len[i] || !sites[i].clsref_va) continue;
        bool ok = false;
        const uint64_t cw = read_data_u64(sites[i].clsref_va, &ok);
        if (!ok || !valid_local(cw)) continue;
        const uint32_t coff = uint32_t(cw);
        if (coff < objects_.offset || !fits(coff - objects_.offset, 40u, objects_.size)) continue;
        const uint32_t cpg = page(coff);
        if (coff - cpg + 40u > data.page_size) continue;
        const uint8_t* cbuf = p.at(cpg, data.page_size);
        const uint32_t link_off = sites[i].is_super2 ? 8u : 0u;
        if (!cbuf || !bound(data, cbuf, cpg - segment, coff + link_off - segment)) continue;
        const uint64_t mw = u64(cbuf + (coff + link_off - cpg));
        if (!valid_local(mw)) continue;
        const uint32_t moff = uint32_t(mw);
        if (moff < objects_.offset || !fits(moff - objects_.offset, 40u, objects_.size)) continue;
        const uint32_t mpg = page(moff);
        if (moff - mpg + 40u > data.page_size) continue;
        const uint8_t* mbuf = p.at(mpg, data.page_size);
        if (!mbuf || !bound(data, mbuf, mpg - segment, moff + 32u - segment)) continue;
        const uint64_t rw = u64(mbuf + (moff + 32u - mpg));
        if (!valid_local(rw)) continue;
        const uint32_t roff = uint32_t(rw);
        if (roff < ro_.offset || !fits(roff - ro_.offset, 72u, ro_.size)) continue;
        if (!p.add(page(roff), data.page_size)) break;
        if (p.num - p.start >= batch && !p.ready()) return extra ? p.request : p.used;
      }
      if (!p.ready()) return extra ? p.request : p.used;

      for (uint32_t i = 0u; i < n; ++i) {
        if (!sel_len[i] || !sites[i].clsref_va) continue;
        bool ok = false;
        const uint64_t cw = read_data_u64(sites[i].clsref_va, &ok);
        if (!ok || !valid_local(cw)) continue;
        const uint32_t coff = uint32_t(cw);
        if (coff < objects_.offset || !fits(coff - objects_.offset, 40u, objects_.size)) continue;
        const uint32_t cpg = page(coff);
        if (coff - cpg + 40u > data.page_size) continue;
        const uint8_t* cbuf = p.at(cpg, data.page_size);
        const uint32_t link_off = sites[i].is_super2 ? 8u : 0u;
        if (!cbuf || !bound(data, cbuf, cpg - segment, coff + link_off - segment)) continue;
        const uint64_t mw = u64(cbuf + (coff + link_off - cpg));
        if (!valid_local(mw)) continue;
        const uint32_t moff = uint32_t(mw);
        if (moff < objects_.offset || !fits(moff - objects_.offset, 40u, objects_.size)) continue;
        const uint32_t mpg = page(moff);
        if (moff - mpg + 40u > data.page_size) continue;
        const uint8_t* mbuf = p.at(mpg, data.page_size);
        if (!mbuf || !bound(data, mbuf, mpg - segment, moff + 32u - segment)) continue;
        const uint64_t rw = u64(mbuf + (moff + 32u - mpg));
        if (!valid_local(rw)) continue;
        const uint32_t roff = uint32_t(rw);
        if (roff < ro_.offset || !fits(roff - ro_.offset, 72u, ro_.size)) continue;
        const uint32_t rpg = page(roff);
        if (roff - rpg + 72u > data.page_size) continue;
        const uint8_t* rbuf = p.at(rpg, data.page_size);
        if (!rbuf || !bound(data, rbuf, rpg - segment, roff + 32u - segment)) continue;
        const uint64_t lw = u64(rbuf + (roff + 32u - rpg));
        if (!valid_local(lw)) continue;
        const uint32_t loff = uint32_t(lw);
        if ((loff & 3u) || loff < methodLists_.offset ||
            !fits(loff - methodLists_.offset, 20u, methodLists_.size)) continue;
        const uint32_t rem = methodLists_.offset + methodLists_.size - loff;
        constexpr uint32_t kMaxBytes = 8u + 12u * 128u;
        const uint32_t fetch = rem < kMaxBytes ? rem : kMaxBytes;
        if (!p.add(loff, fetch)) break;
        if (p.num - p.start >= batch && !p.ready()) return extra ? p.request : p.used;
      }
      if (!p.ready()) return extra ? p.request : p.used;
    }

    uint32_t emitted = 0u;
    for (uint32_t i = 0u; i < n; ++i) {
      if (!sel_len[i]) continue;
      const StringView sel = text(p.at(sel_off[i], sel_len[i]), sel_len[i]);
      if (sel.empty()) continue;

      DirectDispatchProto dp{};
      dp.pc = sites[i].pc;
      dp.target = sites[i].target;
      dp.is_super2 = sites[i].is_super2;
      bool resolved = false;

      if (!sites[i].is_super2) {
        if (sites[i].clsref_va) {
          bool ok = false;
          const uint64_t cls_word = read_data_u64(sites[i].clsref_va, &ok);
          if (ok) {
            if (cls_word >> 63) {
              Library lib = Other;
              StringView owner{};
              if (decode_ext_class(cls_word, &lib, &owner)) {
                resolved = match_sdk_direct_class_method(lib, owner, sel,
                    &dp.argc, &dp.ret_kind, &dp.proto_flags, dp.arg_kinds);
              }
            } else if (cls_word && !(cls_word & 0x8007ffff00000000ull)) {
              bool need = false;
              resolved = lookup_local_method(uint32_t(cls_word), true, sel,
                  &dp.argc, &dp.ret_kind, &dp.proto_flags, dp.arg_kinds,
                  nullptr, nullptr, nullptr, &need);
              if (need && extra) return p.request;
              if (!resolved) continue;
            }
          }
        }
        if (!resolved) {
          resolved = match_universal_objc_proto(sel,
              &dp.argc, &dp.ret_kind, &dp.proto_flags, dp.arg_kinds);
        }
      } else {
        if (!sites[i].clsref_va) continue;
        bool ok = false;
        const uint64_t cls_word = read_data_u64(sites[i].clsref_va, &ok);
        if (!ok) continue;
        // _objc_msgSendSuper2: superrefs points to current class C; start lookup at C->superclass.
        uint64_t cur_word = cls_word;
        bool skip_self = sites[i].is_superref;
        for (uint32_t depth = 0u; depth < 8u && cur_word; ++depth) {
          if (cur_word >> 63) {
            Library lib = Other;
            StringView owner{};
            if (decode_ext_class(cur_word, &lib, &owner)) {
              resolved = match_sdk_super_instance_method(lib, owner, sel,
                  &dp.argc, &dp.ret_kind, &dp.proto_flags, dp.arg_kinds);
            }
            break;
          }
          if (cur_word & 0x8007ffff00000000ull) break;
          uint32_t super_off = 0u;
          bool has_ext_super = false;
          uint64_t ext_super_word = 0u;
          bool need = false;
          if (!skip_self) {
            if (lookup_local_method(uint32_t(cur_word), false, sel,
                    &dp.argc, &dp.ret_kind, &dp.proto_flags, dp.arg_kinds,
                    &super_off, &has_ext_super, &ext_super_word, &need)) {
              resolved = true;
              break;
            }
            if (need) {
              if (extra) return p.request;
              break;
            }
          } else {
            // Only read superclass link at offset +8.
            const uint32_t coff = uint32_t(cur_word);
            if (!local_sections() || coff < objects_.offset ||
                !fits(coff - objects_.offset, 40u, objects_.size)) break;
            const uint32_t cpg = page(coff);
            if (!p.add(cpg, data.page_size)) break;
            if (!p.ready()) {
              if (extra) return p.request;
              break;
            }
            const uint8_t* cbuf = p.at(cpg, data.page_size);
            if (!cbuf || !bound(data, cbuf, cpg - segment, coff + 8u - segment)) break;
            const uint64_t sw = u64(cbuf + (coff + 8u - cpg));
            if (sw >> 63) {
              has_ext_super = true;
              ext_super_word = sw;
            } else if (sw && !(sw & 0x8007ffff00000000ull)) {
              super_off = uint32_t(sw);
            }
            skip_self = false;
          }
          if (has_ext_super) cur_word = ext_super_word;
          else cur_word = super_off;
        }
      }
      if (resolved && out_protos && emitted < max_out_protos) {
        out_protos[emitted++] = dp;
      }
    }
    if (out_consumed) *out_consumed = p.used;
    if (out_proto_count) *out_proto_count = emitted;
    return extra ? 0u : p.used;
  }
};

}  // namespace hex::decompiler::ir
