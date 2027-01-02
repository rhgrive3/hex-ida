#pragma once
#include <cstdlib>
#include <filesystem>
#include <string>
#include <system_error>

namespace native_exec {
// PR #10308 reviews 5120583471/3475/3480. Native runners may execute on a
// read-only checkout or noexec /tmp. Never silently ignore an explicit base.
inline std::filesystem::path base_dir() {
  const char* base = std::getenv("HEX_NATIVE_TEST_WORK_DIR");
  if (!base || !*base) base = std::getenv("TMPDIR");
  std::error_code ec;
  auto path = std::filesystem::absolute(base && *base ? base : "/tmp", ec);
  return ec ? std::filesystem::path{} : path;
}
inline std::filesystem::path make_workspace(const char* prefix) {
  const auto base = base_dir();
  if (base.empty()) return {};
  std::string path = (base / (std::string(prefix) + "XXXXXX")).string();
  return ::mkdtemp(path.data()) ? std::filesystem::path(path) : std::filesystem::path{};
}
} // namespace native_exec
