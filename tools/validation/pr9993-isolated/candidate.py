from pathlib import Path
p = Path('cpp/src/abi/arm64_abi_classifier.cpp')
s = p.read_text()
old = "inline bool has_complex_spelling(const char* type, const char* cls) {\n  return str_contains_word_ci(type, \"_complex\") ||\n         str_contains_word_ci(type, \"complex\") ||\n         str_contains_word_ci(cls, \"_complex\") ||\n         str_contains_word_ci(cls, \"complex\");\n}"
new = "inline const char* skip_cv_qualifiers(const char* s);\n\ninline bool has_complex_spelling(const char* type, const char* cls, bool aggregate_evidence = false) {\n  if (str_contains_word_ci(cls, \"_complex\") || str_contains_word_ci(cls, \"complex\")) return true;\n  if (!str_contains_word_ci(type, \"_complex\") && !str_contains_word_ci(type, \"complex\")) return false;\n  if (str_contains_word_ci(type, \"struct\") || str_contains_word_ci(type, \"union\") ||\n      str_contains_word_ci(type, \"enum\") || str_contains_word_ci(type, \"record\") ||\n      has_char(type, ':') || has_char(type, '<') || has_char(type, '>')) return false;\n  if (aggregate_evidence && str_eq_ci(skip_cv_qualifiers(type), \"complex\")) return false;\n  return true;\n}"
assert s.count(old) == 1
s = s.replace(old,new)
assert "has_complex_spelling(desc.type_name ? desc.type_name : \"\", cls_hint)" in s
s = s.replace("has_complex_spelling(desc.type_name ? desc.type_name : \"\", cls_hint)", "has_complex_spelling(desc.type_name ? desc.type_name : \"\", cls_hint, desc.has_layout || desc.members != nullptr || desc.is_aggregate == TriBool::TRUE_VAL)")
assert "const bool is_complex = !pointer && has_complex_spelling(type, cls);" in s
s = s.replace("const bool is_complex = !pointer && has_complex_spelling(type, cls);", "const bool is_complex = !pointer && has_complex_spelling(type, cls, param.has_layout || param.members != nullptr || param.is_aggregate == TriBool::TRUE_VAL);")
assert "const bool is_complex = !is_ptr && has_complex_spelling(type, cls);" in s
s = s.replace("const bool is_complex = !is_ptr && has_complex_spelling(type, cls);", "const bool is_complex = !is_ptr && has_complex_spelling(type, cls, ret.has_layout || ret.members != nullptr || ret.is_aggregate == TriBool::TRUE_VAL);")
Path('/tmp/pr9993-classifier-candidate.cpp').write_text(s)
