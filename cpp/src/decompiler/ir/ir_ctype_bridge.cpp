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
      } else if (t.bit_width == 128u) {
        out = CType::custom(builder.clone_str(hex::StringView("long double", 11u)), 128u);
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
      if (t.name_len > 0u) {
        const uint32_t max_len = HEX_USER_CTX_TYPE_CAP - 1u;
        uint32_t cap = (t.name_len <= max_len) ? static_cast<uint32_t>(t.name_len) : max_len;
        uint32_t len = 0u;
        while (len < cap && t.name[len] != '\0') ++len;
        while (len > 0u && (t.name[len - 1u] == ' ' || t.name[len - 1u] == '\t' || t.name[len - 1u] == '*')) {
          --len;
        }
        auto is_ws = [](char c) -> bool {
          return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\v' || c == '\f';
        };
        for (;;) {
          while (len > 0u && (is_ws(t.name[len - 1u]) || t.name[len - 1u] == '*')) {
            --len;
          }
          if (len >= 5u &&
              hex::mem_cmp(t.name + len - 5u, "const", 5u) == 0 &&
              (len == 5u || is_ws(t.name[len - 6u]) || t.name[len - 6u] == '*')) {
            len -= 5u;
            continue;
          }
          if (len >= 8u &&
              hex::mem_cmp(t.name + len - 8u, "volatile", 8u) == 0 &&
              (len == 8u || is_ws(t.name[len - 9u]) || t.name[len - 9u] == '*')) {
            len -= 8u;
            continue;
          }
          if (len >= 8u &&
              hex::mem_cmp(t.name + len - 8u, "restrict", 8u) == 0 &&
              (len == 8u || is_ws(t.name[len - 9u]) || t.name[len - 9u] == '*')) {
            len -= 8u;
            continue;
          }
          break;
        }
        const hex::StringView sv(t.name, len);
        if (sv == hex::StringView("long", 4u) || sv == hex::StringView("long long", 9u) ||
                   sv == hex::StringView("unsigned long", 13u) ||
                   sv == hex::StringView("unsigned long long", 18u)) {
          // PR #10061 review 4905572457: int64_t is `long` on LP64 Linux but
          // `long long` on Darwin, so neither spelling is compatible with
          // int64_t on every target: `long long* a1` printed as `int64_t* a1`
          // conflicts with the original prototype. Keep the spelling and
          // record the 64-bit width for access checks.
          const hex::StringView cloned = builder.clone_str(sv);
          if (!cloned.empty()) base = CType::custom(cloned, 64u);
        } else if (!resolved_builtin) {
          if (sv == hex::StringView("void", 4u)) {
            base = CType::void_t();
          } else if (sv == hex::StringView("bool", 4u) || sv == hex::StringView("_Bool", 5u)) {
            base = CType::bool_t();
          } else if (sv == hex::StringView("char", 4u)) {
            // B6-007 (test_pointers_and_arena_cloning): char* has a byte
            // stride but char is distinct from signed and unsigned char.
            base = CType::custom(builder.clone_str(sv), 8u);
          } else if (sv == hex::StringView("int8_t", 6u) || sv == hex::StringView("signed char", 11u)) {
            base = CType::i(8u);
          } else if (sv == hex::StringView("uint8_t", 7u) || sv == hex::StringView("unsigned char", 13u)) {
            base = CType::u(8u);
          } else if (sv == hex::StringView("int16_t", 7u) || sv == hex::StringView("short", 5u)) {
            base = CType::i(16u);
          } else if (sv == hex::StringView("uint16_t", 8u) || sv == hex::StringView("unsigned short", 14u)) {
            base = CType::u(16u);
          } else if (sv == hex::StringView("int32_t", 7u) || sv == hex::StringView("int", 3u)) {
            base = CType::i(32u);
          } else if (sv == hex::StringView("uint32_t", 8u) || sv == hex::StringView("unsigned int", 12u)) {
            base = CType::u(32u);
          } else if (sv == hex::StringView("int64_t", 7u)) {
            base = CType::i(64u);
          } else if (sv == hex::StringView("uint64_t", 8u)) {
            base = CType::u(64u);
          } else if (sv == hex::StringView("float", 5u)) {
            base = CType::f(32u);
          } else if (sv == hex::StringView("double", 6u)) {
            base = CType::f(64u);
          } else {
            const hex::StringView cloned = builder.clone_str(sv);
            if (!cloned.empty()) {
              base = CType::custom(cloned);
            }
          }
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

    case TypeKind::STRUCT_OFFSET: {
      if (t.struct_offset == 0 && t.name_len > 0u) {
        CType base = CType::void_t();
        const uint32_t max_len = HEX_USER_CTX_TYPE_CAP - 1u;
        uint32_t cap = (t.name_len <= max_len) ? static_cast<uint32_t>(t.name_len) : max_len;
        uint32_t len = 0u;
        while (len < cap && t.name[len] != '\0') ++len;
        while (len > 0u && (t.name[len - 1u] == ' ' || t.name[len - 1u] == '\t' || t.name[len - 1u] == '*')) {
          --len;
        }
        const hex::StringView cloned = builder.clone_str(hex::StringView(t.name, len));
        if (!cloned.empty()) {
          base = CType::custom(cloned);
        }
        // Preserve by-value TIL structs (from_hex_type_id sets til_tid != 0, bit_width > 0,
        // ptr_depth == 0) vs inferred struct base-address pointers.
        if (t.til_tid != TIL_TYPE_UNKNOWN && t.bit_width > 0u && t.ptr_depth == 0u) {
          out = base;
          out.width_bits = t.bit_width;
        } else {
          out = CType::ptr_to(base);
        }
      } else if (t.bit_width == 8u || t.bit_width == 16u ||
                 t.bit_width == 32u || t.bit_width == 64u) {
        out = CType::ptr_to(CType::u(static_cast<uint8_t>(t.bit_width)));
      } else if (t.bit_width == 0u) {
        out = CType::ptr_to(CType::void_t());
      } else {
        return CType::unknown();
      }
      break;
    }

    case TypeKind::VEC:
      if (t.bit_width == 128u) {
        out = CType::custom(builder.clone_str(hex::StringView("hex_vec128_t", 12u)), 128u);
      } else if (t.bit_width == 64u) {
        out = CType::custom(builder.clone_str(hex::StringView("hex_vec64_t", 11u)), 64u);
      } else {
        return CType::unknown();
      }
      break;

    default:
      return CType::unknown();
  }

  if (out.is_known()) {
    out.is_const = t.is_const ? 1u : 0u;
  }
  return out;
}

}  // namespace hex::decompiler::ir
