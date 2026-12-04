#include "decompiler/ir/ir_ctype_bridge.hpp"

namespace hex::decompiler::ir {

CType ctype_from_ir_type(CAstBuilder& builder, const IrType& t) {
  CType out = CType::unknown();
  switch (t.kind) {
    case TypeKind::UNKNOWN:
      return CType::unknown();

    case TypeKind::INT_N:
      if (t.bit_width == 8u || t.bit_width == 16u ||
          t.bit_width == 32u || t.bit_width == 64u || t.bit_width == 128u) {
        out = CType::i(static_cast<uint8_t>(t.bit_width));
      } else {
        return CType::unknown();
      }
      break;

    case TypeKind::UINT_N:
      if (t.bit_width == 8u || t.bit_width == 16u ||
          t.bit_width == 32u || t.bit_width == 64u || t.bit_width == 128u) {
        out = CType::u(static_cast<uint8_t>(t.bit_width));
      } else {
        return CType::unknown();
      }
      break;

    case TypeKind::FLOAT:
      if (t.bit_width == 32u) {
        out = CType::f(32u);
      } else {
        return CType::unknown();
      }
      break;

    case TypeKind::DOUBLE:
      if (t.bit_width == 64u || t.bit_width == 0u) {
        out = CType::f(64u);
      } else {
        return CType::unknown();
      }
      break;

    case TypeKind::PTR: {
      CType base = CType::void_t();
      bool resolved_builtin = true;
      switch (t.til_tid) {
        case TIL_TYPE_BOOL: base = CType::bool_t(); break;
        case TIL_TYPE_I8:   base = CType::i(8u); break;
        case TIL_TYPE_U8:   base = CType::u(8u); break;
        case TIL_TYPE_I16:  base = CType::i(16u); break;
        case TIL_TYPE_U16:  base = CType::u(16u); break;
        case TIL_TYPE_I32:  base = CType::i(32u); break;
        case TIL_TYPE_U32:  base = CType::u(32u); break;
        case TIL_TYPE_I64:  base = CType::i(64u); break;
        case TIL_TYPE_U64:  base = CType::u(64u); break;
        case TIL_TYPE_I128: base = CType::i(128u); break;
        case TIL_TYPE_U128: base = CType::u(128u); break;
        case TIL_TYPE_F32:  base = CType::f(32u); break;
        case TIL_TYPE_F64:  base = CType::f(64u); break;
        case TIL_TYPE_VOID: base = CType::void_t(); break;
        default:            resolved_builtin = false; break;
      }
      if (!resolved_builtin && t.name_len > 0u) {
        const uint32_t max_len = HEX_USER_CTX_TYPE_CAP - 1u;
        uint32_t len = (t.name_len <= max_len) ? static_cast<uint32_t>(t.name_len) : max_len;
        auto is_sp = [](char c) { return c == ' ' || c == '\t' || c == '\r' || c == '\n'; };
        auto strip_word = [&](const char* w, uint32_t wl) -> bool {
          if (len >= wl && hex::mem_cmp(t.name + len - wl, w, wl) == 0 &&
              (len == wl || is_sp(t.name[len - wl - 1u]) || t.name[len - wl - 1u] == '*')) {
            len -= wl;
            return true;
          }
          return false;
        };
        for (;;) {
          while (len > 0u && (is_sp(t.name[len - 1u]) || t.name[len - 1u] == '*')) --len;
          if (strip_word("const", 5u) || strip_word("volatile", 8u) || strip_word("restrict", 8u)) {
            continue;
          }
          break;
        }
        const hex::StringView cloned = builder.clone_str(hex::StringView(t.name, len));
        if (!cloned.empty()) {
          base = CType::custom(cloned);
        }
      }
      const uint8_t depth = (t.ptr_depth > 0u) ? t.ptr_depth : 1u;
      out = base;
      for (uint8_t i = 0u; i < depth; ++i) {
        out = CType::ptr_to(out);
      }
      break;
    }

    case TypeKind::FUNC:
      out = CType::ptr_to(CType::void_t());
      break;

    case TypeKind::STRUCT_OFFSET:
      if (t.bit_width == 8u || t.bit_width == 16u ||
          t.bit_width == 32u || t.bit_width == 64u) {
        out = CType::u(static_cast<uint8_t>(t.bit_width));
      } else {
        return CType::unknown();
      }
      break;

    case TypeKind::VEC:
    default:
      return CType::unknown();
  }

  if (out.is_known()) {
    out.is_const = t.is_const ? 1u : 0u;
  }
  return out;
}

}  // namespace hex::decompiler::ir
