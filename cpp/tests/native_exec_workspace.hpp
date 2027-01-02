#pragma once
#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <string>
#include <system_error>
#include <sys/wait.h>
#include <unistd.h>
#include <vector>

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
// PR #10308: a configured compiler is an executable (not shell code).
// Do not require a "cc" alias when GCC or Clang is installed. A bad explicit
// CC is never silently replaced by a different compiler.
inline int run_argv(const std::vector<const char*>& argv, bool quiet = false) {
  const pid_t pid = fork();
  if (pid < 0) return -1;
  if (pid == 0) {
    if (quiet && (!std::freopen("/dev/null", "w", stdout) ||
                  !std::freopen("/dev/null", "w", stderr))) _exit(127);
    execvp(argv[0], const_cast<char* const*>(argv.data()));
    _exit(127);
  }
  int status = 0;
  pid_t waited;
  do { waited = waitpid(pid, &status, 0); } while (waited < 0 && errno == EINTR);
  return waited < 0 || !WIFEXITED(status) ? -1 : WEXITSTATUS(status);
}

inline const char* c_compiler() {
  if (const char* configured = std::getenv("CC"); configured && *configured)
    return run_argv({configured, "--version", nullptr}, true) == 0 ? configured : nullptr;
  for (const char* candidate : {"clang", "gcc", "cc"})
    if (run_argv({candidate, "--version", nullptr}, true) == 0) return candidate;
  return nullptr;
}
} // namespace native_exec
