#ifndef HEX_ANALYSIS_TIL_ENGINE_HPP
#define HEX_ANALYSIS_TIL_ENGINE_HPP

#include <stddef.h>
#include <stdint.h>

#include "../../include/hex_type_system.hpp"

#ifdef __cplusplus

namespace hex {
namespace til {

// The name borrows the mounted string pool until unmount/reset.
struct TilField {
  const char* name;
  uint32_t name_len;
  HexTypeId type;
  uint32_t size;
  uint32_t struct_size;
};

// Lightweight non-owning view over currently mounted TIL slots.
// When no TIL slot is mounted, degrades safely to an empty view (`mounted_slot_mask == 0`).
struct TilView {
  uint32_t mounted_slot_mask;

  static constexpr TilView empty() { return TilView{0u}; }

  constexpr bool is_empty() const { return mounted_slot_mask == 0u; }

  constexpr bool has_slot(uint32_t slot_id) const {
    return slot_id < 4u && (mounted_slot_mask & (1u << slot_id)) != 0u;
  }

  // Lookup a C/ObjC/Swift symbol signature in mounted TIL slots.
  // Returns false safely when unmounted or not found.
  bool lookup_symbol(
      const uint8_t* sym,
      uint32_t len,
      HexTilSigRecord64* out_rec,
      uint32_t slot_mask = 0u,
      uint32_t lookup_flags = HEX_TIL_LOOKUP_DEFAULT) const;

  bool lookup_symbol(
      const char* sym,
      uint32_t len,
      HexTilSigRecord64* out_rec,
      uint32_t slot_mask = 0u,
      uint32_t lookup_flags = HEX_TIL_LOOKUP_DEFAULT) const;

  bool lookup_symbol(
      const char* sym_cstr,
      HexTilSigRecord64* out_rec,
      uint32_t slot_mask = 0u,
      uint32_t lookup_flags = HEX_TIL_LOOKUP_DEFAULT) const;

  // Lookup an Objective-C selector signature in mounted TIL slots.
  bool lookup_selector(
      const uint8_t* key,
      uint32_t len,
      HexTilSigRecord64* out_rec,
      uint32_t slot_mask = 0u) const;

  bool lookup_selector(
      const char* key,
      uint32_t len,
      HexTilSigRecord64* out_rec,
      uint32_t slot_mask = 0u) const;

  // Lookup a 24B unified HexTypeRecord by 16-bit TilTypeId.
  bool lookup_type(TilTypeId tid, HexTypeRecord* out_rec) const;

  // Exact member of a named struct, never a partial access or a bitfield.
  bool lookup_struct_field(TilTypeId tid, const char* name, uint32_t name_len,
                           uint32_t offset, TilField* out) const;

  // Fetch the 12B raw HexTilTypeDesc (with remapped pointee_tid) by TilTypeId.
  bool get_type(TilTypeId tid, HexTilTypeDesc* out_desc, uint8_t* out_slot_id = nullptr) const;
  bool get_type(TilTypeId tid, uint8_t* out_desc12, uint8_t* out_slot_id = nullptr) const;

  // Fetch the UTF-8 type name for a TilTypeId.
  bool get_type_name(
      TilTypeId tid,
      char* out_utf8,
      uint32_t cap,
      uint32_t* out_len) const;
};

// Returns a view of the currently mounted live TIL slots (empty view if none mounted).
TilView current_view();

// Returns bitmask of currently live mounted TIL slots (bits 0..3).
uint32_t mounted_slot_mask();

// Returns true iff at least one TIL slot is currently mounted and live.
bool is_mounted();

// Direct internal C++ lookup APIs (do not route through WASM C exports).
bool lookup_symbol(
    const uint8_t* sym,
    uint32_t len,
    HexTilSigRecord64* out_rec,
    uint32_t slot_mask = 0u,
    uint32_t lookup_flags = HEX_TIL_LOOKUP_DEFAULT);

bool lookup_symbol(
    const char* sym,
    uint32_t len,
    HexTilSigRecord64* out_rec,
    uint32_t slot_mask = 0u,
    uint32_t lookup_flags = HEX_TIL_LOOKUP_DEFAULT);

bool lookup_selector(
    const uint8_t* key,
    uint32_t len,
    HexTilSigRecord64* out_rec,
    uint32_t slot_mask = 0u);

bool lookup_type(TilTypeId tid, HexTypeRecord* out_rec);

bool get_type(TilTypeId tid, HexTilTypeDesc* out_desc, uint8_t* out_slot_id = nullptr);
bool get_type(TilTypeId tid, uint8_t* out_desc12, uint8_t* out_slot_id = nullptr);

bool get_type_name(
    TilTypeId tid,
    uint8_t* out_utf8,
    uint32_t cap,
    uint32_t* out_len);

}  // namespace til
}  // namespace hex

#endif  // __cplusplus

#endif  // HEX_ANALYSIS_TIL_ENGINE_HPP
