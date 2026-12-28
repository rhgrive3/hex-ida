/*
 * Finite semantic-family extension for imported APIs observed as unknown by the
 * real-binary accuracy corpus. This is deliberately not an "any import is
 * known" fallback: every expression below identifies a real ABI/library
 * namespace or an explicitly enumerated libc/POSIX family.
 *
 * `blocks.js::apiInfo()` should consult this table only after its precise table
 * and before returning null. Precise ABI entries therefore keep precedence.
 */

const EXTRA_API_TABLE = [
  // Graphics depth-stencil state APIs with stable cross-API argument names.
  { id:'gl_depth_func', re:/^_?(?:glad_)?glDepthFunc$/, cat:'ui', args:['func'], ret:'void', effect:'ui' },
  { id:'gl_depth_mask', re:/^_?(?:glad_)?glDepthMask$/, cat:'ui', args:['flag'], ret:'void', effect:'ui' },
  { id:'gl_clear_depth', re:/^_?(?:glad_)?glClearDepthf?$/, cat:'ui', args:['depth'], ret:'void', effect:'ui' },
  { id:'gl_depth_range', re:/^_?(?:glad_)?glDepthRangef?$/, cat:'ui', args:['nearVal','farVal'], ret:'void', effect:'ui' },
  { id:'gl_begin_query', re:/^_?(?:glad_)?glBeginQuery$/, cat:'ui', args:['target','id'], ret:'void', effect:'ui' },
  { id:'gl_end_query', re:/^_?(?:glad_)?glEndQuery$/, cat:'ui', args:['target'], ret:'void', effect:'ui' },
  { id:'gl_get_query_object', re:/^_?(?:glad_)?glGetQueryObjectuiv$/, cat:'ui', args:['id','pname','params'], ret:'void', effect:'read' },
  { id:'vk_depth_test_enable', re:/^_?vkCmdSetDepthTestEnable$/, cat:'ui', args:['commandBuffer','depthTestEnable'], ret:'void', effect:'ui' },
  { id:'vk_depth_write_enable', re:/^_?vkCmdSetDepthWriteEnable$/, cat:'ui', args:['commandBuffer','depthWriteEnable'], ret:'void', effect:'ui' },
  { id:'vk_depth_compare_op', re:/^_?vkCmdSetDepthCompareOp$/, cat:'ui', args:['commandBuffer','depthCompareOp'], ret:'void', effect:'ui' },
  { id:'d3d_om_set_depth_stencil_state', re:/^_?OMSetDepthStencilState$/, cat:'ui', args:['context','depthStencilState','stencilRef'], ret:'void', effect:'ui' },
  { id:'d3d_create_depth_stencil_state', re:/^_?CreateDepthStencilState$/, cat:'ui', args:['device','depthStencilDesc','depthStencilState'], ret:'status', effect:'ui' },

  // OpenGL ES entry points share the public gl* namespace. Exact argument
  // layouts vary by entry point, so this family claims subsystem/effect only.
  { id:'opengl_es', re:/^_?gl[A-Z][A-Za-z0-9_]*$/, cat:'ui', args:null, ret:null, effect:'ui' },

  // nanopb public C API. These routines encode/decode protobuf wire data.
  { id:'nanopb', re:/^_?pb_[A-Za-z0-9_]+$/, cat:'runtime', args:null, ret:null, effect:'convert' },

  // Security.framework public namespace not already covered by the precise
  // SecKey/SecTrust/SecItem entries in blocks.js. Namespace membership alone
  // does not establish a cryptographic semantic effect (#6182): certificate
  // and requirement retrieval/serialization APIs (SecCertificateCopyData,
  // SecRequirementCopyData, …) perform no crypto operation. The family keeps
  // the Security.framework subsystem identity but its effect stays unknown
  // unless a precise entry proves one.
  { id:'security_certificate_copy_data', re:/^_?SecCertificateCopyData$/, cat:'crypto', args:['certificate'], ret:'ptr', effect:'read' },
  { id:'security_framework', re:/^_?Sec[A-Z][A-Za-z0-9_]*$/, cat:'crypto', args:null, ret:null, effect:null },

  // stdio routines with stable standard/POSIX meaning but heterogeneous ABI.
  { id:'stdio_runtime', re:/^_?(?:fflush|fileno|fputs|fgets|getc|fgetc|ferror|fputc|clearerr|flockfile|ungetc|funlockfile|setvbuf|fscanf|vfprintf|popen|tmpfile|pclose|freopen|setbuf|__srget|ftello)$/, cat:'io', args:null, ret:null, effect:'io' },

  // POSIX/Darwin descriptors, directories and filesystem operations.
  { id:'posix_io', re:/^_?(?:fcntl|fstat|lstat|statfs|fstatfs|opendir|closedir|readdir|readdir_r|scandir|rename|pipe|socketpair|select|getsockname|getpeername|setsockopt|getsockopt|ioctl|kqueue|kevent|dup2|mkstemp|fsync|getcwd|dirfd|nftw|if_nametoindex|gethostname|connectx|symlink|chmod|umask|ftruncate|open_dprotected_np|isatty)$/, cat:'io', args:null, ret:null, effect:'io' },

  // basename returns a pointer to the basename component and may modify the input path.
  { id:'libc_basename', re:/^_?basename$/, cat:'string', args:['path'], ret:'ptr', effect:'write' },

  // C string/search/conversion APIs missed by the existing narrower table.
  { id:'libc_string', re:/^_?(?:strspn|strcspn|strpbrk|strcoll|strnstr|strcasestr|memmem|atof|atoll|fnmatch)$/, cat:'string', args:null, ret:null, effect:'read' },

  // strndup allocates a new heap buffer and returns that allocation.
  { id:'libc_strndup', re:/^_?strndup$/, cat:'string', args:['str','maxlen'], ret:'heap', effect:'alloc' },

  // Fortified strcat writes into dst and returns the destination pointer.
  { id:'libc_strcat_chk', re:/^_?__strcat_chk$/, cat:'string', args:['dst','src','object_size'], ret:'ptr', effect:'copy' },

  // strtoll/strtoull can store the first unparsed character through endptr.
  { id:'libc_strto', re:/^_?str(?:toll|toull)$/, cat:'string', args:null, ret:'number', effect:'write' },

  // Locale/ctype helpers that do not mutate caller-visible or process-global state.
  { id:'libc_locale', re:/^_?(?:__maskrune|__toupper|localeconv)$/, cat:'runtime', args:null, ret:null, effect:'read' },

  // strftime writes the formatted result to its caller-provided destination buffer.
  { id:'libc_strftime', re:/^_?strftime$/, cat:'runtime', args:null, ret:null, effect:'write' },

  // setlocale/tzset mutate process-global locale/timezone runtime state.
  { id:'libc_locale_runtime', re:/^_?(?:setlocale|tzset)$/, cat:'runtime', args:null, ret:null, effect:'runtime' },

  // Remaining scalar libm conversions/operations.
  { id:'libm', re:/^_?(?:acosf?|asinf?|atanf?|tanf?|cosh|sinh|tanh|__exp10f)$/, cat:'runtime', args:null, ret:'number', effect:'read' },

  // C div routines return distinct standard aggregate types.
  { id:'libc_div', re:/^_?div$/, cat:'runtime', args:null, ret:'div_t', effect:'pure' },
  { id:'libc_ldiv', re:/^_?ldiv$/, cat:'runtime', args:null, ret:'ldiv_t', effect:'pure' },
  { id:'libc_lldiv', re:/^_?lldiv$/, cat:'runtime', args:null, ret:'lldiv_t', effect:'pure' },
  { id:'libc_imaxdiv', re:/^_?imaxdiv$/, cat:'runtime', args:null, ret:'imaxdiv_t', effect:'pure' },

  // modf/modff decomposes floating point numbers and stores integer part via output pointer
  { id:'libm_modf', re:/^_?modff?$/, cat:'runtime', args:null, ret:'number', effect:'write' },

  // Explicit C++ ABI exception helpers omitted by the older cxx_runtime regexp.
  { id:'cxx_runtime', re:/^_?__cxa_(?:bad_typeid|bad_cast|current_exception_type)$/, cat:'runtime', args:null, ret:null, effect:'runtime' },

  // Process/signal/terminal identity and non-local-control routines.
  { id:'posix_process', re:/^_?(?:__darwin_check_fd_set_overflow|waitpid|sigsetjmp|setjmp|siglongjmp|__longjmp|__setjmp|sigaltstack|sigprocmask|raise|fork|execl|getuid|getgid|getegid|geteuid|getpwuid_r|tcsetattr|tcgetattr|syscall|sleep|getpagesize|setenv)$/, cat:'runtime', args:null, ret:null, effect:'runtime' },

  { id:'audio_file', re:/^_?AudioFile[A-Za-z0-9_]*$/, cat:'runtime', args:null, ret:null, effect:'runtime' },
  // A scale routine is a known pixel-buffer transform; keep that precise effect.
  { id:'accelerate_vimage_scale', re:/^_?vImageScale_ARGB8888$/, cat:'memory',
    args:['src','dest','tempBuffer','flags'], ret:'status', effect:'convert' },
  // The wider vImage namespace proves image-processing ownership, not one uniform
  // side effect. Unknown members therefore stay fail-closed instead of being
  // promoted to UI or conversion effects solely from their symbol prefix.
  { id:'accelerate_vimage', re:/^_?vImage[A-Za-z0-9_]+$/, cat:'memory', args:null, ret:null, effect:null },
  { id:'apple_ui_media', re:/^_?(?:UIApplicationMain|UIRectFill|UIAccessibility[A-Za-z0-9_]*|CAFrameRateRange[A-Za-z0-9_]*|CMSampleBuffer[A-Za-z0-9_]*|CVOpenGLES[A-Za-z0-9_]*|UTType[A-Za-z0-9_]*)$/, cat:'ui', args:null, ret:null, effect:'ui' },

  // GoogleUtilities logging exports.
  { id:'google_utilities_log', re:/^_?GUL(?:OSLog|SetLogger|IsLoggable)[A-Za-z0-9_]*$/, cat:'log', args:null, ret:null, effect:'log' },

  { id:'bzip2', re:/^_?BZ2_[A-Za-z0-9_]+$/, cat:'memory', args:null, ret:null, effect:'convert' },

  // Mach-O/runtime introspection APIs and Objective-C property helpers.
  { id:'darwin_runtime', re:/^_?(?:getsectbyname(?:fromheader(?:_64)?)?|NXGetLocalArchInfo|__NSGetEnviron|property_[A-Za-z0-9_]+)$/, cat:'runtime', args:null, ret:null, effect:'runtime' },

  { id:'darwin_notify', re:/^_?notify_[A-Za-z0-9_]+$/, cat:'concurrency', args:null, ret:null, effect:'concurrency' },
  { id:'osatomic', re:/^_?OSAtomic[A-Za-z0-9_]+$/, cat:'concurrency', args:null, ret:null, effect:'concurrency' },
  { id:'resolver', re:/^_?res_9_[A-Za-z0-9_]+$/, cat:'network', args:null, ret:null, effect:'network' },
  { id:'mach_semaphore', re:/^_?semaphore_[A-Za-z0-9_]+$/, cat:'concurrency', args:null, ret:null, effect:'concurrency' },

  // Sanitizer/coredump runtime helpers and Tencent/libpag imported namespace.
  { id:'sanitizer_runtime', re:/^_?(?:detect_gwp_asan|handle_coredump)$/, cat:'runtime', args:null, ret:null, effect:'runtime' },
  { id:'pag_runtime', re:/^_?PAGCode_[A-Za-z0-9_]+$/, cat:'runtime', args:null, ret:null, effect:'runtime' },

  // Finite standard helpers that do not form a useful larger namespace.
  // These families intentionally preserve the strongest stable side-effect
  // contract each API exposes instead of laundering them all as generic runtime.
  { id:'libc_sort', re:/^_?(?:qsort|mergesort)$/, cat:'memory', args:null, ret:null, effect:'write' },
  { id:'libc_io_runtime', re:/^_?(?:perror|close\$NOCANCEL)$/, cat:'io', args:null, ret:null, effect:'io' },
  { id:'libc_posix_memalign', re:/^_?posix_memalign$/, cat:'memory', args:null, ret:null, effect:'write' },
  // Darwin malloc_size is an allocator-introspection query, not an allocator.
  // Keep it distinct from malloc so callers cannot infer allocation effects.
  { id:'libc_malloc_size', re:/^_?malloc_size$/, cat:'memory', args:['ptr'], ret:'length', effect:'read' },
  { id:'libc_difftime', re:/^_?difftime$/, cat:'runtime', args:null, ret:'number', effect:'pure' },
  // reallocf allocates a new heap buffer and frees the original one on
  // allocation failure, so it keeps the allocation contract with a heap return.
  { id:'libc_reallocf', re:/^_?reallocf$/, cat:'memory', args:null, ret:'heap', effect:'alloc' },
  { id:'libc_runtime', re:/^_?(?:atexit|dlerror)$/, cat:'runtime', args:null, ret:null, effect:'runtime' },
  // os_log_create creates a logging handle; os_log_type_enabled only queries
  // whether the configured handle/type is enabled. Neither emits a log record.
  { id:'os_log_create', re:/^_?os_log_create$/, cat:'log', args:['subsystem','category'], ret:'handle', effect:'runtime' },
  { id:'os_log_type_enabled', re:/^_?os_log_type_enabled$/, cat:'log', args:['log','type'], ret:'status', effect:'read' },
  { id:'os_log', re:/^_?__os_log_fault_impl$/, cat:'log', args:null, ret:null, effect:'log' },
];

for (const entry of EXTRA_API_TABLE) {
  if (entry.args) Object.freeze(entry.args);
  Object.freeze(entry);
}
Object.freeze(EXTRA_API_TABLE);

function publicEntry(entry) {
  // Keep RegExp compatibility without handing callers the private matcher that
  // decides future classifications. RegExp has mutable internal slots (for
  // example via legacy compile()), so a frozen entry alone is not sufficient.
  const re = new RegExp(entry.re.source, entry.re.flags);
  Object.freeze(re);
  const args = entry.args == null ? null : Object.freeze([...entry.args]);
  return Object.freeze({ ...entry, re, args });
}

export function extraApiInfo(name) {
  if (typeof name !== 'string') return null;
  const clean = name.trim();
  if (!clean) return null;
  for (const entry of EXTRA_API_TABLE) if (entry.re.test(clean)) return publicEntry(entry);
  return null;
}

export const EXTRA_API_FAMILY_COUNT = EXTRA_API_TABLE.length;

// Keep the same detached-record contract as extraApiInfo (#4625).
export function extraApiDictionarySnapshot() {
  return EXTRA_API_TABLE.map(publicEntry);
}
