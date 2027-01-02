/*
 * Shared standard C / POSIX library header map (zero-dependency core layer).
 *
 * Lives in js/core/ so both js/core/hex-engine-bridge.js and
 * js/decompiler/c-output-closure.js share a single source of truth without
 * introducing a js/core -> js/decompiler layer inversion.
 */

export const STANDARD_C_LIBRARY_HEADERS = Object.freeze(new Map([
  // <stdlib.h>
  ['malloc', '<stdlib.h>'], ['calloc', '<stdlib.h>'], ['realloc', '<stdlib.h>'], ['free', '<stdlib.h>'],
  ['aligned_alloc', '<stdlib.h>'],
  ['strtol', '<stdlib.h>'], ['strtoul', '<stdlib.h>'], ['strtoll', '<stdlib.h>'], ['strtoull', '<stdlib.h>'],
  ['strtod', '<stdlib.h>'], ['strtof', '<stdlib.h>'], ['strtold', '<stdlib.h>'],
  ['atoi', '<stdlib.h>'], ['atol', '<stdlib.h>'], ['atoll', '<stdlib.h>'], ['atof', '<stdlib.h>'],
  ['abs', '<stdlib.h>'], ['labs', '<stdlib.h>'], ['llabs', '<stdlib.h>'],
  ['div', '<stdlib.h>'], ['ldiv', '<stdlib.h>'], ['lldiv', '<stdlib.h>'],
  ['qsort', '<stdlib.h>'], ['bsearch', '<stdlib.h>'],
  ['exit', '<stdlib.h>'], ['_Exit', '<stdlib.h>'], ['quick_exit', '<stdlib.h>'], ['atexit', '<stdlib.h>'],
  ['abort', '<stdlib.h>'], ['system', '<stdlib.h>'], ['getenv', '<stdlib.h>'],
  ['rand', '<stdlib.h>'], ['srand', '<stdlib.h>'],
  ['arc4random', '<stdlib.h>'], ['arc4random_buf', '<stdlib.h>'], ['arc4random_uniform', '<stdlib.h>'],
  ['mblen', '<stdlib.h>'], ['mbtowc', '<stdlib.h>'], ['wctomb', '<stdlib.h>'],
  ['mbstowcs', '<stdlib.h>'], ['wcstombs', '<stdlib.h>'],
  // <string.h>
  ['strlen', '<string.h>'], ['strnlen', '<string.h>'],
  ['strcpy', '<string.h>'], ['stpcpy', '<string.h>'], ['strncpy', '<string.h>'], ['strcat', '<string.h>'], ['strncat', '<string.h>'],
  ['strdup', '<string.h>'], ['strndup', '<string.h>'],
  ['strcmp', '<string.h>'], ['strncmp', '<string.h>'], ['strcoll', '<string.h>'], ['strxfrm', '<string.h>'],
  ['strchr', '<string.h>'], ['strrchr', '<string.h>'], ['strstr', '<string.h>'],
  ['strpbrk', '<string.h>'], ['strspn', '<string.h>'], ['strcspn', '<string.h>'],
  ['strtok', '<string.h>'], ['strtok_r', '<string.h>'], ['strerror', '<string.h>'],
  ['memcpy', '<string.h>'], ['memmove', '<string.h>'], ['memset', '<string.h>'],
  ['memcmp', '<string.h>'], ['memchr', '<string.h>'],
  // <strings.h>
  ['strcasecmp', '<strings.h>'], ['strncasecmp', '<strings.h>'],
  ['bzero', '<strings.h>'], ['bcopy', '<strings.h>'], ['bcmp', '<strings.h>'],
  ['ffs', '<strings.h>'],
  // glibc _FORTIFY_SOURCE <string.h> checked entrypoints
  ['__memcpy_chk', '<string.h>'], ['__memmove_chk', '<string.h>'], ['__memset_chk', '<string.h>'],
  ['__strcpy_chk', '<string.h>'], ['__stpcpy_chk', '<string.h>'], ['__strncpy_chk', '<string.h>'],
  ['__strcat_chk', '<string.h>'], ['__strncat_chk', '<string.h>'],
  // <stdio.h>
  ['printf', '<stdio.h>'], ['fprintf', '<stdio.h>'], ['sprintf', '<stdio.h>'], ['snprintf', '<stdio.h>'],
  ['vprintf', '<stdio.h>'], ['vfprintf', '<stdio.h>'], ['vsprintf', '<stdio.h>'], ['vsnprintf', '<stdio.h>'],
  ['scanf', '<stdio.h>'], ['fscanf', '<stdio.h>'], ['sscanf', '<stdio.h>'],
  ['vscanf', '<stdio.h>'], ['vfscanf', '<stdio.h>'], ['vsscanf', '<stdio.h>'],
  ['puts', '<stdio.h>'], ['fputs', '<stdio.h>'], ['putchar', '<stdio.h>'], ['putc', '<stdio.h>'], ['fputc', '<stdio.h>'],
  ['getchar', '<stdio.h>'], ['getc', '<stdio.h>'], ['fgetc', '<stdio.h>'], ['ungetc', '<stdio.h>'],
  ['fgets', '<stdio.h>'], ['getline', '<stdio.h>'],
  ['fopen', '<stdio.h>'], ['freopen', '<stdio.h>'], ['fclose', '<stdio.h>'], ['fflush', '<stdio.h>'],
  ['fread', '<stdio.h>'], ['fwrite', '<stdio.h>'], ['fseek', '<stdio.h>'], ['ftell', '<stdio.h>'], ['fseeko', '<stdio.h>'], ['ftello', '<stdio.h>'], ['rewind', '<stdio.h>'],
  ['fdopen', '<stdio.h>'], ['popen', '<stdio.h>'], ['pclose', '<stdio.h>'], ['dprintf', '<stdio.h>'], ['vdprintf', '<stdio.h>'], ['asprintf', '<stdio.h>'], ['vasprintf', '<stdio.h>'],
  ['fgetpos', '<stdio.h>'], ['fsetpos', '<stdio.h>'], ['feof', '<stdio.h>'], ['ferror', '<stdio.h>'], ['clearerr', '<stdio.h>'],
  ['perror', '<stdio.h>'], ['remove', '<stdio.h>'], ['rename', '<stdio.h>'],
  ['tmpfile', '<stdio.h>'], ['tmpnam', '<stdio.h>'], ['setbuf', '<stdio.h>'], ['setvbuf', '<stdio.h>'], ['fileno', '<stdio.h>'],
  // glibc _FORTIFY_SOURCE <stdio.h> checked entrypoints
  ['__sprintf_chk', '<stdio.h>'], ['__snprintf_chk', '<stdio.h>'],
  ['__fprintf_chk', '<stdio.h>'], ['__printf_chk', '<stdio.h>'],
  ['__vsprintf_chk', '<stdio.h>'], ['__vsnprintf_chk', '<stdio.h>'],
  // <math.h>
  ['sqrt', '<math.h>'], ['sqrtf', '<math.h>'], ['sqrtl', '<math.h>'],
  ['cbrt', '<math.h>'], ['cbrtf', '<math.h>'], ['cbrtl', '<math.h>'],
  ['pow', '<math.h>'], ['powf', '<math.h>'], ['powl', '<math.h>'],
  ['hypot', '<math.h>'], ['hypotf', '<math.h>'], ['hypotl', '<math.h>'],
  ['fabs', '<math.h>'], ['fabsf', '<math.h>'], ['fabsl', '<math.h>'],
  ['floor', '<math.h>'], ['floorf', '<math.h>'], ['floorl', '<math.h>'],
  ['ceil', '<math.h>'], ['ceilf', '<math.h>'], ['ceill', '<math.h>'],
  ['round', '<math.h>'], ['roundf', '<math.h>'], ['roundl', '<math.h>'],
  ['lround', '<math.h>'], ['lroundf', '<math.h>'], ['lroundl', '<math.h>'],
  ['llround', '<math.h>'], ['llroundf', '<math.h>'], ['llroundl', '<math.h>'],
  ['trunc', '<math.h>'], ['truncf', '<math.h>'], ['truncl', '<math.h>'],
  ['rint', '<math.h>'], ['rintf', '<math.h>'], ['rintl', '<math.h>'],
  ['lrint', '<math.h>'], ['lrintf', '<math.h>'], ['lrintl', '<math.h>'],
  ['llrint', '<math.h>'], ['llrintf', '<math.h>'], ['llrintl', '<math.h>'],
  ['nearbyint', '<math.h>'], ['nearbyintf', '<math.h>'], ['nearbyintl', '<math.h>'],
  ['fmod', '<math.h>'], ['fmodf', '<math.h>'], ['fmodl', '<math.h>'],
  ['remainder', '<math.h>'], ['remainderf', '<math.h>'], ['remainderl', '<math.h>'],
  ['remquo', '<math.h>'], ['remquof', '<math.h>'], ['remquol', '<math.h>'],
  ['modf', '<math.h>'], ['modff', '<math.h>'], ['modfl', '<math.h>'],
  ['copysign', '<math.h>'], ['copysignf', '<math.h>'], ['copysignl', '<math.h>'],
  ['fmax', '<math.h>'], ['fmaxf', '<math.h>'], ['fmaxl', '<math.h>'],
  ['fmin', '<math.h>'], ['fminf', '<math.h>'], ['fminl', '<math.h>'],
  ['fdim', '<math.h>'], ['fdimf', '<math.h>'], ['fdiml', '<math.h>'],
  ['fma', '<math.h>'], ['fmaf', '<math.h>'], ['fmal', '<math.h>'],
  ['sin', '<math.h>'], ['sinf', '<math.h>'], ['sinl', '<math.h>'],
  ['cos', '<math.h>'], ['cosf', '<math.h>'], ['cosl', '<math.h>'],
  ['tan', '<math.h>'], ['tanf', '<math.h>'], ['tanl', '<math.h>'],
  ['asin', '<math.h>'], ['asinf', '<math.h>'], ['asinl', '<math.h>'],
  ['acos', '<math.h>'], ['acosf', '<math.h>'], ['acosl', '<math.h>'],
  ['atan', '<math.h>'], ['atanf', '<math.h>'], ['atanl', '<math.h>'],
  ['atan2', '<math.h>'], ['atan2f', '<math.h>'], ['atan2l', '<math.h>'],
  ['sinh', '<math.h>'], ['sinhf', '<math.h>'], ['sinhl', '<math.h>'],
  ['cosh', '<math.h>'], ['coshf', '<math.h>'], ['coshl', '<math.h>'],
  ['tanh', '<math.h>'], ['tanhf', '<math.h>'], ['tanhl', '<math.h>'],
  ['asinh', '<math.h>'], ['asinhf', '<math.h>'], ['asinhl', '<math.h>'],
  ['acosh', '<math.h>'], ['acoshf', '<math.h>'], ['acoshl', '<math.h>'],
  ['atanh', '<math.h>'], ['atanhf', '<math.h>'], ['atanhl', '<math.h>'],
  ['exp', '<math.h>'], ['expf', '<math.h>'], ['expl', '<math.h>'],
  ['exp2', '<math.h>'], ['exp2f', '<math.h>'], ['exp2l', '<math.h>'],
  ['expm1', '<math.h>'], ['expm1f', '<math.h>'], ['expm1l', '<math.h>'],
  ['log', '<math.h>'], ['logf', '<math.h>'], ['logl', '<math.h>'],
  ['log10', '<math.h>'], ['log10f', '<math.h>'], ['log10l', '<math.h>'],
  ['log2', '<math.h>'], ['log2f', '<math.h>'], ['log2l', '<math.h>'],
  ['log1p', '<math.h>'], ['log1pf', '<math.h>'], ['log1pl', '<math.h>'],
  ['ldexp', '<math.h>'], ['ldexpf', '<math.h>'], ['ldexpl', '<math.h>'],
  ['frexp', '<math.h>'], ['frexpf', '<math.h>'], ['frexpl', '<math.h>'],
  ['scalbn', '<math.h>'], ['scalbnf', '<math.h>'], ['scalbnl', '<math.h>'],
  ['ilogb', '<math.h>'], ['ilogbf', '<math.h>'], ['ilogbl', '<math.h>'],
  ['logb', '<math.h>'], ['logbf', '<math.h>'], ['logbl', '<math.h>'],
  ['erf', '<math.h>'], ['erff', '<math.h>'], ['erfl', '<math.h>'],
  ['erfc', '<math.h>'], ['erfcf', '<math.h>'], ['erfcl', '<math.h>'],
  ['tgamma', '<math.h>'], ['tgammaf', '<math.h>'], ['tgammal', '<math.h>'],
  ['lgamma', '<math.h>'], ['lgammaf', '<math.h>'], ['lgammal', '<math.h>'],
  ['nan', '<math.h>'], ['nanf', '<math.h>'], ['nanl', '<math.h>'],
  ['nextafter', '<math.h>'], ['nextafterf', '<math.h>'], ['nextafterl', '<math.h>'],
  ['isnan', '<math.h>'], ['isinf', '<math.h>'], ['isfinite', '<math.h>'],
  ['signbit', '<math.h>'], ['fpclassify', '<math.h>'],
  // <ctype.h>
  ['isalpha', '<ctype.h>'], ['isdigit', '<ctype.h>'], ['isalnum', '<ctype.h>'],
  ['isspace', '<ctype.h>'], ['isupper', '<ctype.h>'], ['islower', '<ctype.h>'],
  ['isxdigit', '<ctype.h>'], ['ispunct', '<ctype.h>'], ['isprint', '<ctype.h>'],
  ['isgraph', '<ctype.h>'], ['iscntrl', '<ctype.h>'], ['isblank', '<ctype.h>'],
  ['tolower', '<ctype.h>'], ['toupper', '<ctype.h>'],
  ['isascii', '<ctype.h>'], ['toascii', '<ctype.h>'],
  ['__ctype_b_loc', '<ctype.h>'], ['__ctype_tolower_loc', '<ctype.h>'], ['__ctype_toupper_loc', '<ctype.h>'],
  // REG-TU-JUMP-HEADER (stdlib-header-closure.test.mjs): these are ISO C
  // names. A fallback for setjmp(env) can expand to a conflicting _setjmp
  // declaration on glibc. Keep both calls under the same header owner.
  ['setjmp', '<setjmp.h>'], ['longjmp', '<setjmp.h>'],
  // <errno.h>
  ['__errno_location', '<errno.h>'],
]));

export const STANDARD_POSIX_LIBRARY_HEADERS = Object.freeze(new Map([
  // <unistd.h>
  ['open', '<fcntl.h>'], ['read', '<unistd.h>'], ['write', '<unistd.h>'], ['close', '<unistd.h>'],
  ['lseek', '<unistd.h>'], ['unlink', '<unistd.h>'], ['sleep', '<unistd.h>'], ['usleep', '<unistd.h>'],
  ['getpid', '<unistd.h>'], ['getppid', '<unistd.h>'], ['getuid', '<unistd.h>'], ['geteuid', '<unistd.h>'],
  ['getgid', '<unistd.h>'], ['getegid', '<unistd.h>'], ['access', '<unistd.h>'], ['isatty', '<unistd.h>'],
  ['getopt', '<unistd.h>'], ['fork', '<unistd.h>'], ['execvp', '<unistd.h>'], ['execl', '<unistd.h>'],
  ['execlp', '<unistd.h>'], ['execv', '<unistd.h>'], ['execve', '<unistd.h>'],
  ['pipe', '<unistd.h>'], ['dup', '<unistd.h>'], ['dup2', '<unistd.h>'], ['_exit', '<unistd.h>'],
  // <sys/mman.h> / <sys/stat.h> / <sys/wait.h>
  ['mmap', '<sys/mman.h>'], ['munmap', '<sys/mman.h>'], ['mprotect', '<sys/mman.h>'],
  ['stat', '<sys/stat.h>'], ['fstat', '<sys/stat.h>'], ['waitpid', '<sys/wait.h>'],
  // <regex.h>
  ['regcomp', '<regex.h>'], ['regexec', '<regex.h>'], ['regfree', '<regex.h>'], ['regerror', '<regex.h>'],
  // <signal.h> / <setjmp.h> / <time.h>
  ['signal', '<signal.h>'], ['raise', '<signal.h>'], ['siglongjmp', '<setjmp.h>'],
  ['time', '<time.h>'], ['clock', '<time.h>'], ['difftime', '<time.h>'], ['mktime', '<time.h>'],
  ['strftime', '<time.h>'], ['localtime', '<time.h>'], ['gmtime', '<time.h>'],
  // <pthread.h>
  ['pthread_create', '<pthread.h>'], ['pthread_join', '<pthread.h>'],
  ['pthread_mutex_lock', '<pthread.h>'], ['pthread_mutex_unlock', '<pthread.h>'],
  ['pthread_mutex_init', '<pthread.h>'], ['pthread_mutex_destroy', '<pthread.h>'],
  ['pthread_cond_wait', '<pthread.h>'], ['pthread_cond_init', '<pthread.h>'],
  ['pthread_cond_signal', '<pthread.h>'], ['pthread_cond_broadcast', '<pthread.h>'], ['pthread_cond_destroy', '<pthread.h>'],
  // <complex.h>
  ['cabs', '<complex.h>'], ['cabsf', '<complex.h>'], ['cabsl', '<complex.h>'],
  ['carg', '<complex.h>'], ['cargf', '<complex.h>'], ['cargl', '<complex.h>'],
  ['creal', '<complex.h>'], ['crealf', '<complex.h>'], ['creall', '<complex.h>'],
  ['cimag', '<complex.h>'], ['cimagf', '<complex.h>'], ['cimagl', '<complex.h>'],
  ['conj', '<complex.h>'], ['conjf', '<complex.h>'], ['conjl', '<complex.h>'],
  ['cproj', '<complex.h>'], ['cprojf', '<complex.h>'], ['cprojl', '<complex.h>'],
  ['csqrt', '<complex.h>'], ['csqrtf', '<complex.h>'], ['csqrtl', '<complex.h>'],
  ['cexp', '<complex.h>'], ['cexpf', '<complex.h>'], ['cexpl', '<complex.h>'],
  ['clog', '<complex.h>'], ['clogf', '<complex.h>'], ['clogl', '<complex.h>'],
  ['cpow', '<complex.h>'], ['cpowf', '<complex.h>'], ['cpowl', '<complex.h>'],
  ['csin', '<complex.h>'], ['csinf', '<complex.h>'], ['csinl', '<complex.h>'],
  ['ccos', '<complex.h>'], ['ccosf', '<complex.h>'], ['ccosl', '<complex.h>'],
  ['ctan', '<complex.h>'], ['ctanf', '<complex.h>'], ['ctanl', '<complex.h>'],
  ['casin', '<complex.h>'], ['cacos', '<complex.h>'], ['catan', '<complex.h>'],
  ['csinh', '<complex.h>'], ['ccosh', '<complex.h>'], ['ctanh', '<complex.h>'],
  ['casinh', '<complex.h>'], ['cacosh', '<complex.h>'], ['catanh', '<complex.h>'],
  // <netdb.h> / <arpa/inet.h> / <sys/socket.h>
  ['gethostbyname', '<netdb.h>'], ['gethostbyaddr', '<netdb.h>'], ['getaddrinfo', '<netdb.h>'], ['freeaddrinfo', '<netdb.h>'],
  ['gai_strerror', '<netdb.h>'], ['getservbyname', '<netdb.h>'], ['getprotobyname', '<netdb.h>'],
  ['inet_addr', '<arpa/inet.h>'], ['inet_ntoa', '<arpa/inet.h>'], ['inet_pton', '<arpa/inet.h>'], ['inet_ntop', '<arpa/inet.h>'],
  ['htons', '<arpa/inet.h>'], ['htonl', '<arpa/inet.h>'], ['ntohs', '<arpa/inet.h>'], ['ntohl', '<arpa/inet.h>'],
  ['socket', '<sys/socket.h>'], ['bind', '<sys/socket.h>'], ['listen', '<sys/socket.h>'], ['accept', '<sys/socket.h>'],
  ['connect', '<sys/socket.h>'], ['send', '<sys/socket.h>'], ['recv', '<sys/socket.h>'],
  ['sendto', '<sys/socket.h>'], ['recvfrom', '<sys/socket.h>'],
  ['setsockopt', '<sys/socket.h>'], ['getsockopt', '<sys/socket.h>'], ['shutdown', '<sys/socket.h>'],
  // <stdio.h> POSIX additions
  ['getdelim', '<stdio.h>'],
]));

/*
 * Standard C / POSIX macro names that cannot safely be emitted as bare
 * file-scope binary global symbols because host headers define them as
 * object-like or function-like macros (REG-NAMED-GLOBAL-STORAGE / PR #10074
 * U25, U29, U30, A-NEW-4, A-R2-3).
 */
export const C_STANDARD_MACRO_NAMES = Object.freeze(new Set([
  'errno', 'EOF', 'stdin', 'stdout', 'stderr', 'NULL',
  'NAN', 'INFINITY', 'HUGE_VAL', 'HUGE_VALF', 'HUGE_VALL', 'MATH_ERRNO', 'MATH_ERREXCEPT',
  'FP_NAN', 'FP_INFINITE', 'FP_ZERO', 'FP_SUBNORMAL', 'FP_NORMAL',
  'M_E', 'M_LOG2E', 'M_LOG10E', 'M_LN2', 'M_LN10', 'M_PI', 'M_PI_2', 'M_PI_4',
  'M_1_PI', 'M_2_PI', 'M_2_SQRTPI', 'M_SQRT2', 'M_SQRT1_2',
  'EXIT_SUCCESS', 'EXIT_FAILURE', 'RAND_MAX',
  'CHAR_BIT', 'SCHAR_MIN', 'SCHAR_MAX', 'UCHAR_MAX', 'CHAR_MIN', 'CHAR_MAX',
  'SHRT_MIN', 'SHRT_MAX', 'USHRT_MAX', 'INT_MIN', 'INT_MAX', 'UINT_MAX',
  'LONG_MIN', 'LONG_MAX', 'ULONG_MAX', 'LLONG_MIN', 'LLONG_MAX', 'ULLONG_MAX',
  'INT8_MIN', 'INT8_MAX', 'UINT8_MAX', 'INT16_MIN', 'INT16_MAX', 'UINT16_MAX',
  'INT32_MIN', 'INT32_MAX', 'UINT32_MAX', 'INT64_MIN', 'INT64_MAX', 'UINT64_MAX',
  'INTPTR_MIN', 'INTPTR_MAX', 'UINTPTR_MAX', 'INTMAX_MIN', 'INTMAX_MAX', 'UINTMAX_MAX',
  'SIZE_MAX', 'PTRDIFF_MIN', 'PTRDIFF_MAX',
  'INT8_C', 'UINT8_C', 'INT16_C', 'UINT16_C', 'INT32_C', 'UINT32_C', 'INT64_C', 'UINT64_C', 'INTMAX_C', 'UINTMAX_C',
  'isnan', 'isinf', 'isfinite', 'isnormal', 'signbit', 'fpclassify',
  'isgreater', 'isgreaterequal', 'isless', 'islessequal', 'islessgreater', 'isunordered',
  'O_RDONLY', 'O_WRONLY', 'O_RDWR', 'O_CREAT', 'O_TRUNC', 'O_APPEND', 'O_NONBLOCK', 'O_CLOEXEC',
  'PROT_NONE', 'PROT_READ', 'PROT_WRITE', 'PROT_EXEC', 'MAP_SHARED', 'MAP_PRIVATE', 'MAP_ANONYMOUS', 'MAP_ANON', 'MAP_FIXED', 'MAP_FAILED',
  'SEEK_SET', 'SEEK_CUR', 'SEEK_END', 'STDIN_FILENO', 'STDOUT_FILENO', 'STDERR_FILENO',
  'SIGINT', 'SIGTERM', 'SIGKILL', 'SIGSEGV', 'SIGABRT',
  'EACCES', 'EAGAIN', 'EBADF', 'EEXIST', 'EFAULT', 'EINTR', 'EINVAL', 'EIO', 'ENOENT', 'ENOMEM', 'EPERM', 'ERANGE',
  'defined', 'linux', 'unix', 'main',
]));

const C_KEYWORDS_AND_SYNTHETIC_TYPES = [
  // C89/C99/C11/C23/GNU keywords
  'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do', 'double',
  'else', 'enum', 'extern', 'float', 'for', 'goto', 'if', 'inline', 'int', 'long',
  'register', 'restrict', 'return', 'short', 'signed', 'sizeof', 'static', 'struct',
  'switch', 'typedef', 'union', 'unsigned', 'void', 'volatile', 'while',
  '_Alignas', '_Alignof', '_Atomic', '_Bool', '_Complex', '_Generic', '_Imaginary',
  '_Noreturn', '_Static_assert', '_Thread_local', 'alignas', 'alignof', 'bool',
  'constexpr', 'false', 'nullptr', 'static_assert', 'thread_local', 'true',
  'typeof', 'typeof_unqual', '__asm', '__asm__', 'asm', 'id',
  // Decompiler synthetic placeholder & fixed-width types
  'unknown', 'stack_chk_guard', '__stack_chk_guard', '__HEX_ANY_ARGS',
  'uint8', 'int8', 'uint16', 'int16', 'uint32', 'int32', 'uint64', 'int64', 'uint128', 'int128', 'vector128',
  'uint8_t', 'int8_t', 'uint16_t', 'int16_t', 'uint32_t', 'int32_t', 'uint64_t', 'int64_t',
  'uintptr_t', 'intptr_t', 'size_t', 'ssize_t', 'ptrdiff_t', 'intmax_t', 'uintmax_t', 'wchar_t',
  'FILE', 'va_list', 'jmp_buf', 'sigjmp_buf', 'time_t', 'pthread_t', 'pthread_mutex_t', 'pthread_cond_t',
];

/*
 * Additional glibc / POSIX.1-2008 / XSI symbols declared in standard host
 * headers (<math.h>, <unistd.h>, <strings.h>, <signal.h>, <time.h>, <stdlib.h>,
 * <stdio.h>, <sys/stat.h>, <sys/wait.h>, <sys/select.h>, <poll.h>, <fcntl.h>)
 * that collide with `extern <type> <name>;` when those headers are included
 * (REG-NAMED-GLOBAL-STORAGE / A-R2-3).
 */
const POSIX_GLIBC_EXTRA_RESERVED_NAMES = [
  // <math.h> Bessel / gamma / legacy XSI/BSD extensions
  'j0', 'j1', 'jn', 'y0', 'y1', 'yn', 'gamma', 'gammaf', 'gammal', 'signgam',
  'drem', 'dremf', 'dreml', 'scalb', 'scalbf', 'scalbl', 'finite', 'finitef', 'finitel',
  'exp10', 'exp10f', 'exp10l', 'pow10', 'pow10f', 'pow10l',
  'sincos', 'sincosf', 'sincosl', 'lgamma_r', 'lgammaf_r', 'lgammal_r',
  // <unistd.h>
  'link', 'linkat', 'symlink', 'symlinkat', 'readlink', 'readlinkat',
  'chdir', 'fchdir', 'getcwd', 'getwd', 'chown', 'fchown', 'lchown',
  'alarm', 'ualarm', 'pause', 'sync', 'fsync', 'fdatasync', 'truncate', 'ftruncate',
  'brk', 'sbrk', 'optarg', 'optind', 'opterr', 'optopt', 'environ',
  'rmdir', 'chroot', 'vfork', 'nice', 'crypt', 'swab', 'ttyname', 'ttyname_r',
  'tcgetpgrp', 'tcsetpgrp', 'getpgrp', 'setpgid', 'setsid', 'getsid',
  'setuid', 'setgid', 'seteuid', 'setegid', 'getgroups', 'getlogin',
  'gethostname', 'sethostname', 'getpagesize', 'sysconf', 'pathconf', 'fpathconf',
  'confstr', 'lockf', 'pread', 'pwrite', 'getdtablesize',
  // <strings.h>
  'index', 'rindex', 'ffsl', 'ffsll',
  // <signal.h>
  'kill', 'killpg', 'sigaction', 'sigprocmask', 'sigpending', 'sigsuspend', 'sigwait',
  'sigemptyset', 'sigfillset', 'sigaddset', 'sigdelset', 'sigismember', 'sigaltstack',
  'psignal', 'strsignal',
  // <time.h>
  'ctime', 'ctime_r', 'asctime', 'asctime_r', 'gmtime_r', 'localtime_r',
  'tzset', 'tzname', 'timezone', 'daylight', 'nanosleep',
  'clock_gettime', 'clock_settime', 'clock_getres', 'clock_nanosleep',
  'timegm', 'timelocal', 'timespec_get', 'strptime',
  // <stdlib.h>
  'random', 'srandom', 'initstate', 'setstate',
  'drand48', 'erand48', 'lrand48', 'nrand48', 'mrand48', 'jrand48', 'srand48', 'seed48', 'lcong48',
  'setenv', 'unsetenv', 'putenv', 'clearenv',
  'mktemp', 'mkstemp', 'mkdtemp', 'realpath', 'canonicalize_file_name',
  'grantpt', 'unlockpt', 'ptsname', 'posix_memalign', 'valloc',
  'a64l', 'l64a', 'ecvt', 'fcvt', 'gcvt', 'on_exit', 'getsubopt', 'getloadavg',
  // <sys/stat.h>, <sys/wait.h>, <sys/select.h>, <poll.h>, <fcntl.h>
  'chmod', 'fchmod', 'umask', 'mkdir', 'mkfifo', 'mknod', 'lstat',
  'wait', 'wait3', 'wait4', 'waitid', 'select', 'pselect', 'poll', 'ppoll', 'fcntl', 'creat', 'flock',
  // <stdio.h>
  'tempnam', 'ctermid', 'cuserid', 'fmemopen', 'open_memstream',
  'flockfile', 'ftrylockfile', 'funlockfile',
  'getc_unlocked', 'getchar_unlocked', 'putc_unlocked', 'putchar_unlocked',
  'getw', 'putw', 'sys_errlist', 'sys_nerr',
];

export const RESERVED_C_POSIX_GLOBAL_NAMES = Object.freeze(new Set([
  ...C_STANDARD_MACRO_NAMES,
  ...C_KEYWORDS_AND_SYNTHETIC_TYPES,
  ...POSIX_GLIBC_EXTRA_RESERVED_NAMES,
  ...STANDARD_C_LIBRARY_HEADERS.keys(),
  ...STANDARD_POSIX_LIBRARY_HEADERS.keys(),
]));

/*
 * REG-NAMED-GLOBAL-ADDRESS / PR #10074 review thread N5 (Devin, comment 4957545827):
 * the header that declares a reserved glibc/POSIX *function* whose address the
 * renderer spells by name (`signal(SIGALRM, alarm)`, `atexit(sync)`).
 * Only names a host header declares in the compilers' default mode are listed;
 * every entry was checked with gcc 13.3 and clang-18 (no -std, no _GNU_SOURCE):
 *   #include <header>
 *   __typeof__(name) *p = name;  // -Werror=implicit-function-declaration
 *                                // -Werror=int-conversion -Werror=incompatible-pointer-types
 * Variables (optind, environ, tzname, ...) and GNU-only functions (exp10,
 * sincos, strptime, ptsname, ...) are deliberately absent: their address keeps
 * the anonymous `&global_X` spelling. Regression: tests/reg-function-address-name.test.mjs.
 */
export const FUNCTION_ADDRESS_EXTRA_HEADERS = Object.freeze(new Map([
  ['j0', '<math.h>'], ['j1', '<math.h>'], ['jn', '<math.h>'], ['y0', '<math.h>'], ['y1', '<math.h>'],
  ['yn', '<math.h>'], ['gamma', '<math.h>'], ['gammaf', '<math.h>'], ['gammal', '<math.h>'],
  ['drem', '<math.h>'], ['dremf', '<math.h>'], ['dreml', '<math.h>'], ['scalb', '<math.h>'],
  ['scalbf', '<math.h>'], ['scalbl', '<math.h>'], ['finite', '<math.h>'], ['finitef', '<math.h>'],
  ['finitel', '<math.h>'], ['lgamma_r', '<math.h>'], ['lgammaf_r', '<math.h>'], ['lgammal_r', '<math.h>'],
  ['link', '<unistd.h>'], ['linkat', '<unistd.h>'], ['symlink', '<unistd.h>'], ['symlinkat', '<unistd.h>'],
  ['readlink', '<unistd.h>'], ['readlinkat', '<unistd.h>'], ['chdir', '<unistd.h>'], ['fchdir', '<unistd.h>'],
  ['getcwd', '<unistd.h>'], ['getwd', '<unistd.h>'], ['chown', '<unistd.h>'], ['fchown', '<unistd.h>'],
  ['lchown', '<unistd.h>'], ['alarm', '<unistd.h>'], ['ualarm', '<unistd.h>'], ['pause', '<unistd.h>'],
  ['sync', '<unistd.h>'], ['fsync', '<unistd.h>'], ['fdatasync', '<unistd.h>'], ['truncate', '<unistd.h>'],
  ['ftruncate', '<unistd.h>'], ['brk', '<unistd.h>'], ['sbrk', '<unistd.h>'], ['rmdir', '<unistd.h>'],
  ['chroot', '<unistd.h>'], ['vfork', '<unistd.h>'], ['nice', '<unistd.h>'], ['crypt', '<unistd.h>'],
  ['ttyname', '<unistd.h>'], ['ttyname_r', '<unistd.h>'], ['tcgetpgrp', '<unistd.h>'],
  ['tcsetpgrp', '<unistd.h>'], ['getpgrp', '<unistd.h>'], ['setpgid', '<unistd.h>'], ['setsid', '<unistd.h>'],
  ['getsid', '<unistd.h>'], ['setuid', '<unistd.h>'], ['setgid', '<unistd.h>'], ['seteuid', '<unistd.h>'],
  ['setegid', '<unistd.h>'], ['getgroups', '<unistd.h>'], ['getlogin', '<unistd.h>'],
  ['gethostname', '<unistd.h>'], ['sethostname', '<unistd.h>'], ['getpagesize', '<unistd.h>'],
  ['sysconf', '<unistd.h>'], ['pathconf', '<unistd.h>'], ['fpathconf', '<unistd.h>'],
  ['confstr', '<unistd.h>'], ['lockf', '<unistd.h>'], ['pread', '<unistd.h>'], ['pwrite', '<unistd.h>'],
  ['getdtablesize', '<unistd.h>'],
  ['index', '<strings.h>'], ['rindex', '<strings.h>'], ['ffsl', '<strings.h>'], ['ffsll', '<strings.h>'],
  ['kill', '<signal.h>'], ['killpg', '<signal.h>'], ['sigaction', '<signal.h>'], ['sigprocmask', '<signal.h>'],
  ['sigpending', '<signal.h>'], ['sigsuspend', '<signal.h>'], ['sigwait', '<signal.h>'],
  ['sigemptyset', '<signal.h>'], ['sigfillset', '<signal.h>'], ['sigaddset', '<signal.h>'],
  ['sigdelset', '<signal.h>'], ['sigismember', '<signal.h>'], ['sigaltstack', '<signal.h>'],
  ['psignal', '<signal.h>'],
  ['strsignal', '<string.h>'],
  ['ctime', '<time.h>'], ['ctime_r', '<time.h>'], ['asctime', '<time.h>'], ['asctime_r', '<time.h>'],
  ['gmtime_r', '<time.h>'], ['localtime_r', '<time.h>'], ['tzset', '<time.h>'], ['nanosleep', '<time.h>'],
  ['clock_gettime', '<time.h>'], ['clock_settime', '<time.h>'], ['clock_getres', '<time.h>'],
  ['clock_nanosleep', '<time.h>'], ['timegm', '<time.h>'], ['timelocal', '<time.h>'],
  ['timespec_get', '<time.h>'],
  ['random', '<stdlib.h>'], ['srandom', '<stdlib.h>'], ['initstate', '<stdlib.h>'], ['setstate', '<stdlib.h>'],
  ['drand48', '<stdlib.h>'], ['erand48', '<stdlib.h>'], ['lrand48', '<stdlib.h>'], ['nrand48', '<stdlib.h>'],
  ['mrand48', '<stdlib.h>'], ['jrand48', '<stdlib.h>'], ['srand48', '<stdlib.h>'], ['seed48', '<stdlib.h>'],
  ['lcong48', '<stdlib.h>'], ['setenv', '<stdlib.h>'], ['unsetenv', '<stdlib.h>'], ['putenv', '<stdlib.h>'],
  ['clearenv', '<stdlib.h>'], ['mktemp', '<stdlib.h>'], ['mkstemp', '<stdlib.h>'], ['mkdtemp', '<stdlib.h>'],
  ['realpath', '<stdlib.h>'], ['posix_memalign', '<stdlib.h>'], ['valloc', '<stdlib.h>'],
  ['a64l', '<stdlib.h>'], ['l64a', '<stdlib.h>'], ['ecvt', '<stdlib.h>'], ['fcvt', '<stdlib.h>'],
  ['gcvt', '<stdlib.h>'], ['on_exit', '<stdlib.h>'], ['getsubopt', '<stdlib.h>'], ['getloadavg', '<stdlib.h>'],
  ['chmod', '<sys/stat.h>'], ['fchmod', '<sys/stat.h>'], ['umask', '<sys/stat.h>'], ['mkdir', '<sys/stat.h>'],
  ['mkfifo', '<sys/stat.h>'], ['mknod', '<sys/stat.h>'], ['lstat', '<sys/stat.h>'],
  ['wait', '<sys/wait.h>'], ['wait3', '<sys/wait.h>'], ['wait4', '<sys/wait.h>'], ['waitid', '<sys/wait.h>'],
  ['select', '<sys/select.h>'], ['pselect', '<sys/select.h>'],
  ['poll', '<poll.h>'],
  ['fcntl', '<fcntl.h>'], ['creat', '<fcntl.h>'],
  ['flock', '<sys/file.h>'],
  ['tempnam', '<stdio.h>'], ['ctermid', '<stdio.h>'], ['fmemopen', '<stdio.h>'],
  ['open_memstream', '<stdio.h>'], ['flockfile', '<stdio.h>'], ['ftrylockfile', '<stdio.h>'],
  ['funlockfile', '<stdio.h>'], ['getc_unlocked', '<stdio.h>'], ['getchar_unlocked', '<stdio.h>'],
  ['putc_unlocked', '<stdio.h>'], ['putchar_unlocked', '<stdio.h>'], ['getw', '<stdio.h>'],
  ['putw', '<stdio.h>'],
]));

/*
 * PR #10074 review (HeyDeer 4959261459, regression
 * tests/reg-function-address-name.test.mjs "portable header functions only"):
 * a header names a function for an ADDRESS use only when the declaration is
 * portable. Whether `#include <stdio.h>` declares `asprintf` in the default
 * GNU C mode depends on the glibc version (glibc < 2.38 declares it only under
 * `_GNU_SOURCE`, so `(void *)asprintf` stops compiling there), and the same
 * holds for every GNU/BSD extension and interface removed from POSIX.1-2008.
 * These are exactly the names, among those the header maps above and
 * FUNCTION_ADDRESS_EXTRA_HEADERS map, that gcc 13 and clang 18 do NOT declare
 * under strict ISO C + POSIX.1-2008/XSI (`-std=c11 -D_XOPEN_SOURCE=700`,
 * probe `__typeof__(f) *p = f;` with -Werror=implicit-function-declaration).
 * Their addresses keep the anonymous `&global_X` spelling (no declaration is
 * sound for every host); calls to them are unaffected. The test re-derives
 * this set from the compilers and fails if it drifts.
 */
export const FUNCTION_ADDRESS_NONPORTABLE_NAMES = Object.freeze(new Set([
  'arc4random', 'arc4random_buf', 'arc4random_uniform', 'asprintf', 'bcmp', 'bcopy', 'brk',
  'bzero', 'chroot', 'clearenv', 'crypt', 'drem', 'dremf', 'dreml', 'ecvt', 'fcvt', 'ffsl',
  'ffsll', 'finite', 'finitef', 'finitel', 'gamma', 'gammaf', 'gammal', 'gcvt', 'getdtablesize',
  'getloadavg', 'getpagesize', 'getw', 'getwd', 'index', 'lgamma_r', 'lgammaf_r', 'lgammal_r',
  'mktemp', 'on_exit', 'putw', 'rindex', 'sbrk', 'scalb', 'scalbf', 'scalbl', 'sethostname',
  'timegm', 'timelocal', 'ualarm', 'usleep', 'valloc', 'vasprintf', 'vfork', 'wait3', 'wait4'
]));

/*
 * PR #10074 review (Devin 4963686554, HeyDeer 4964401320): which feature-test
 * macro a non-portable function address needs. `_DEFAULT_SOURCE` makes a strict
 * ISO mode (-std=c11) declare exactly what the default GNU C mode already
 * declares, so it can never expose a declaration that collides with an
 * inferred `uint64 name (__HEX_ANY_ARGS);` prototype that the default mode does
 * not already expose; `_GNU_SOURCE` exposes every GNU extension (`pid_t
 * gettid(void)` collided with an inferred `gettid` prototype). Only the names
 * below need `_GNU_SOURCE` on some supported glibc: asprintf / vasprintf are
 * GNU-only before glibc 2.38, and ffsl / ffsll were GNU-only (<string.h>)
 * before <strings.h> declared them under __USE_MISC. Every other name in
 * FUNCTION_ADDRESS_NONPORTABLE_NAMES is declared under `_DEFAULT_SOURCE`
 * (gcc 13 + clang 18, glibc 2.39, -std=c11/c17/gnu11/gnu2x; re-derived by
 * tests/reg-function-address-name.test.mjs "feature macro per name").
 */
export const FUNCTION_ADDRESS_GNU_SOURCE_NAMES = Object.freeze(new Set(['asprintf', 'ffsl', 'ffsll', 'vasprintf']));
