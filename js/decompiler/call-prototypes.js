/*
 * Fixed-arity external call knowledge used by the semantic decompiler.
 *
 * AAPCS64 tells us where arguments live, but it does not encode how many a
 * particular callee accepts. In particular, modelCall.args is only a snapshot
 * of live x0..x7 values at the call site; it is not arity evidence. Never turn
 * those merely-live registers into source-level arguments.
 */

const FIXED = new Map([
  // stdio
  ['puts', 1], ['putchar', 1], ['getchar', 0], ['fputs', 2], ['fgets', 3],
  ['fgetc', 1], ['fputc', 2], ['getc', 1], ['putc', 2], ['ungetc', 2],
  ['fopen', 2], ['fclose', 1], ['fflush', 1], ['fread', 4], ['fwrite', 4],
  ['fseek', 3], ['ftell', 1], ['rewind', 1], ['feof', 1], ['ferror', 1], ['clearerr', 1],
  ['perror', 1], ['remove', 1], ['rename', 2], ['fileno', 1],
  ['fdopen', 2], ['popen', 2], ['pclose', 1], ['freopen', 3],
  ['fseeko', 3], ['ftello', 1], ['tmpfile', 0], ['setbuf', 2], ['setvbuf', 4],
  ['vprintf', 2], ['vfprintf', 3], ['vsprintf', 3], ['vsnprintf', 4],
  // string & memory
  ['strlen', 1], ['strnlen', 2], ['memcpy', 3], ['memmove', 3], ['memset', 3],
  ['memcmp', 3], ['memchr', 3], ['memrchr', 3], ['bzero', 2], ['bcopy', 3],
  ['strcmp', 2], ['strncmp', 3], ['strcasecmp', 2], ['strncasecmp', 3], ['strcoll', 2],
  ['strcpy', 2], ['stpcpy', 2], ['strncpy', 3], ['stpncpy', 3], ['strcat', 2], ['strncat', 3],
  ['strchr', 2], ['strrchr', 2], ['strstr', 2], ['strpbrk', 2],
  ['strspn', 2], ['strcspn', 2], ['strtok', 2], ['strtok_r', 3],
  ['strdup', 1], ['strndup', 2], ['strerror', 1], ['strxfrm', 3],
  ['memcpy_chk', 4], ['memmove_chk', 4], ['memset_chk', 4],
  ['strcpy_chk', 3], ['stpcpy_chk', 3], ['strncpy_chk', 4], ['strcat_chk', 3], ['strncat_chk', 4],
  // ctype
  ['tolower', 1], ['toupper', 1], ['isalpha', 1], ['isdigit', 1], ['isalnum', 1],
  ['isspace', 1], ['isupper', 1], ['islower', 1], ['isprint', 1], ['ispunct', 1],
  ['isxdigit', 1], ['iscntrl', 1], ['isgraph', 1], ['isblank', 1],
  ['ctype_b_loc', 0], ['ctype_toupper_loc', 0], ['ctype_tolower_loc', 0],
  ['errno_location', 0],
  // stdlib
  ['free', 1], ['malloc', 1], ['calloc', 2], ['realloc', 2],
  ['aligned_alloc', 2], ['posix_memalign', 3],
  ['atoi', 1], ['atol', 1], ['atoll', 1], ['atof', 1],
  ['strtol', 3], ['strtoll', 3], ['strtoul', 3], ['strtoull', 3],
  ['strtod', 2], ['strtof', 2], ['strtold', 2],
  ['abs', 1], ['labs', 1], ['llabs', 1], ['div', 2], ['ldiv', 2], ['lldiv', 2],
  ['qsort', 4], ['qsort_r', 5], ['bsearch', 5],
  ['exit', 1], ['quick_exit', 1], ['atexit', 1], ['abort', 0], ['rand', 0], ['srand', 1], ['getenv', 1], ['system', 1],
  ['stack_chk_fail', 0], ['chk_fail', 0], ['assert_fail', 4], ['longjmp', 2],
  // regex (POSIX <regex.h>)
  ['regcomp', 3], ['regexec', 5], ['regfree', 1], ['regerror', 4],
  // unistd / POSIX I/O
  ['close', 1], ['read', 3], ['write', 3], ['lseek', 3],
  ['access', 2], ['unlink', 1], ['isatty', 1], ['getopt', 3],
  ['usleep', 1], ['sleep', 1], ['getpid', 0], ['fork', 0],
  ['execvp', 2], ['pipe', 1], ['dup', 1], ['dup2', 2],
  ['alarm', 1], ['sysconf', 1], ['wait', 1], ['waitpid', 3],
  ['mmap', 6], ['munmap', 2], ['mprotect', 3], ['stat', 2], ['fstat', 2],
  ['raise', 1], ['signal', 2],
  ['pthread_cancel', 1], ['pthread_cond_wait', 2], ['pthread_cond_signal', 1],
  ['ftok', 2], ['shmget', 3], ['shmat', 3], ['shmdt', 1], ['shmctl', 3],
  // POSIX <netdb.h>
  ['gethostbyname', 1], ['gethostbyaddr', 3], ['getaddrinfo', 4], ['freeaddrinfo', 1],
  ['gai_strerror', 1], ['getservbyname', 2], ['getprotobyname', 1],
  // POSIX <arpa/inet.h>
  ['inet_addr', 1], ['inet_ntoa', 1], ['inet_pton', 3], ['inet_ntop', 4],
  ['htons', 1], ['htonl', 1], ['ntohs', 1], ['ntohl', 1],
  // POSIX <sys/socket.h>
  ['socket', 3], ['bind', 3], ['listen', 2], ['accept', 3], ['connect', 3],
  ['send', 4], ['recv', 4], ['sendto', 6], ['recvfrom', 6],
  ['setsockopt', 5], ['getsockopt', 5], ['shutdown', 2],
  // math (1-arg double/float/long double)
  ['fabs', 1], ['fabsf', 1], ['fabsl', 1],
  ['sqrt', 1], ['sqrtf', 1], ['sqrtl', 1],
  ['cbrt', 1], ['cbrtf', 1],
  ['floor', 1], ['floorf', 1], ['floorl', 1],
  ['ceil', 1], ['ceilf', 1], ['ceill', 1],
  ['round', 1], ['roundf', 1], ['roundl', 1],
  ['lround', 1], ['lroundf', 1], ['llround', 1], ['llroundf', 1],
  ['lrint', 1], ['lrintf', 1], ['llrint', 1], ['llrintf', 1],
  ['trunc', 1], ['truncf', 1], ['truncl', 1],
  ['rint', 1], ['rintf', 1], ['nearbyint', 1], ['nearbyintf', 1],
  ['sin', 1], ['sinf', 1], ['cos', 1], ['cosf', 1], ['tan', 1], ['tanf', 1],
  ['asin', 1], ['asinf', 1], ['acos', 1], ['acosf', 1], ['atan', 1], ['atanf', 1],
  ['sinh', 1], ['sinhf', 1], ['cosh', 1], ['coshf', 1], ['tanh', 1], ['tanhf', 1],
  ['asinh', 1], ['asinhf', 1], ['acosh', 1], ['acoshf', 1], ['atanh', 1], ['atanhf', 1],
  ['exp', 1], ['expf', 1], ['exp2', 1], ['exp2f', 1], ['expm1', 1], ['expm1f', 1],
  ['log', 1], ['logf', 1], ['log2', 1], ['log2f', 1], ['log10', 1], ['log10f', 1], ['log1p', 1], ['log1pf', 1],
  ['logb', 1], ['logbf', 1], ['ilogb', 1], ['ilogbf', 1],
  ['erf', 1], ['erff', 1], ['erfc', 1], ['erfcf', 1],
  ['tgamma', 1], ['tgammaf', 1], ['lgamma', 1], ['lgammaf', 1],
  ['isnan', 1], ['isinf', 1], ['isfinite', 1],
  ['isnanf', 1], ['isinff', 1], ['isfinitef', 1],
  // complex (<complex.h>)
  ['cabs', 1], ['cabsf', 1], ['cabsl', 1],
  ['carg', 1], ['cargf', 1], ['cargl', 1],
  ['creal', 1], ['crealf', 1], ['creall', 1],
  ['cimag', 1], ['cimagf', 1], ['cimagl', 1],
  ['conj', 1], ['conjf', 1], ['conjl', 1],
  ['cproj', 1], ['cprojf', 1], ['cprojl', 1],
  ['csqrt', 1], ['cexp', 1], ['clog', 1], ['cpow', 2],
  ['csin', 1], ['ccos', 1], ['ctan', 1],
  // math (2-arg)
  ['pow', 2], ['powf', 2], ['powl', 2],
  ['fmod', 2], ['fmodf', 2], ['remainder', 2], ['remainderf', 2],
  ['atan2', 2], ['atan2f', 2], ['hypot', 2], ['hypotf', 2],
  ['fmin', 2], ['fminf', 2], ['fmax', 2], ['fmaxf', 2],
  ['fdim', 2], ['fdimf', 2], ['nextafter', 2], ['nextafterf', 2],
  ['copysign', 2], ['copysignf', 2],
  ['ldexp', 2], ['ldexpf', 2], ['scalbn', 2], ['scalbnf', 2], ['scalbln', 2], ['scalblnf', 2],
  ['frexp', 2], ['frexpf', 2], ['modf', 2], ['modff', 2],
  // math (3-arg)
  ['fma', 3], ['fmaf', 3], ['remquo', 3], ['remquof', 3],
  ['sincos', 3], ['sincosf', 3],
]);

const VARIADIC_MIN = new Map([
  ['printf', 1], ['fprintf', 2], ['sprintf', 2], ['snprintf', 3],
  ['scanf', 1], ['fscanf', 2], ['sscanf', 2], ['dprintf', 2], ['asprintf', 2],
  ['isoc99_scanf', 1], ['isoc99_fscanf', 2], ['isoc99_sscanf', 2],
  ['sprintf_chk', 4], ['snprintf_chk', 5],
]);

const DOUBLE_1ARG = new Set([
  'fabs', 'fabsl', 'sqrt', 'sqrtl', 'cbrt', 'floor', 'floorl', 'ceil', 'ceill',
  'round', 'roundl', 'trunc', 'truncl', 'rint', 'nearbyint',
  'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'sinh', 'cosh', 'tanh',
  'asinh', 'acosh', 'atanh',
  'exp', 'exp2', 'expm1', 'log', 'log2', 'log10', 'log1p', 'logb',
  'erf', 'erfc', 'tgamma', 'lgamma',
]);
const FLOAT_1ARG = new Set([
  'fabsf', 'sqrtf', 'cbrtf', 'floorf', 'ceilf', 'roundf', 'truncf', 'rintf', 'nearbyintf',
  'sinf', 'cosf', 'tanf', 'asinf', 'acosf', 'atanf', 'sinhf', 'coshf', 'tanhf',
  'asinhf', 'acoshf', 'atanhf',
  'expf', 'exp2f', 'expm1f', 'logf', 'log2f', 'log10f', 'log1pf', 'logbf',
  'erff', 'erfcf', 'tgammaf', 'lgammaf',
]);
const DOUBLE_2ARG = new Set([
  'pow', 'powl', 'fmod', 'remainder', 'atan2', 'hypot', 'fmin', 'fmax', 'fdim', 'nextafter', 'copysign',
]);
const FLOAT_2ARG = new Set([
  'powf', 'fmodf', 'remainderf', 'atan2f', 'hypotf', 'fminf', 'fmaxf', 'fdimf', 'nextafterf', 'copysignf',
]);

/*
 * Typed signature metadata for standard library & math callees used by type
 * recovery. Kept separate from `knownCallPrototype` so existing arity callers
 * and tests keep their exact `{ name, arity, variadic, confidence }` shape.
 */
const SIGNATURES = new Map([
  // Pointer-taking / pointer-returning libc functions
  ['puts', { retType: 'int', paramTypes: ['ptr'] }],
  ['strlen', { retType: 'size', paramTypes: ['ptr'] }],
  ['strnlen', { retType: 'size', paramTypes: ['ptr', 'size'] }],
  ['free', { retType: 'void', paramTypes: ['ptr'] }],
  ['malloc', { retType: 'ptr', paramTypes: ['size'] }],
  ['calloc', { retType: 'ptr', paramTypes: ['size', 'size'] }],
  ['realloc', { retType: 'ptr', paramTypes: ['ptr', 'size'] }],
  ['aligned_alloc', { retType: 'ptr', paramTypes: ['size', 'size'] }],
  ['posix_memalign', { retType: 'int', paramTypes: ['ptr', 'size', 'size'] }],
  ['memcpy', { retType: 'ptr', paramTypes: ['ptr', 'ptr', 'size'] }],
  ['memmove', { retType: 'ptr', paramTypes: ['ptr', 'ptr', 'size'] }],
  ['memset', { retType: 'ptr', paramTypes: ['ptr', 'int', 'size'] }],
  ['memcmp', { retType: 'int', paramTypes: ['ptr', 'ptr', 'size'] }],
  ['memchr', { retType: 'ptr', paramTypes: ['ptr', 'int', 'size'] }],
  ['memrchr', { retType: 'ptr', paramTypes: ['ptr', 'int', 'size'] }],
  ['strcmp', { retType: 'int', paramTypes: ['ptr', 'ptr'] }],
  ['strncmp', { retType: 'int', paramTypes: ['ptr', 'ptr', 'size'] }],
  ['strcasecmp', { retType: 'int', paramTypes: ['ptr', 'ptr'] }],
  ['strncasecmp', { retType: 'int', paramTypes: ['ptr', 'ptr', 'size'] }],
  ['strcoll', { retType: 'int', paramTypes: ['ptr', 'ptr'] }],
  ['strcpy', { retType: 'ptr', paramTypes: ['ptr', 'ptr'] }],
  ['stpcpy', { retType: 'ptr', paramTypes: ['ptr', 'ptr'] }],
  ['strncpy', { retType: 'ptr', paramTypes: ['ptr', 'ptr', 'size'] }],
  ['stpncpy', { retType: 'ptr', paramTypes: ['ptr', 'ptr', 'size'] }],
  ['strcat', { retType: 'ptr', paramTypes: ['ptr', 'ptr'] }],
  ['strncat', { retType: 'ptr', paramTypes: ['ptr', 'ptr', 'size'] }],
  ['strchr', { retType: 'ptr', paramTypes: ['ptr', 'int'] }],
  ['strrchr', { retType: 'ptr', paramTypes: ['ptr', 'int'] }],
  ['strstr', { retType: 'ptr', paramTypes: ['ptr', 'ptr'] }],
  ['strpbrk', { retType: 'ptr', paramTypes: ['ptr', 'ptr'] }],
  ['strspn', { retType: 'size', paramTypes: ['ptr', 'ptr'] }],
  ['strcspn', { retType: 'size', paramTypes: ['ptr', 'ptr'] }],
  ['strtok', { retType: 'ptr', paramTypes: ['ptr', 'ptr'] }],
  ['strtok_r', { retType: 'ptr', paramTypes: ['ptr', 'ptr', 'ptr'] }],
  ['strdup', { retType: 'ptr', paramTypes: ['ptr'] }],
  ['strndup', { retType: 'ptr', paramTypes: ['ptr', 'size'] }],
  ['strerror', { retType: 'ptr', paramTypes: ['int'] }],
  ['strxfrm', { retType: 'size', paramTypes: ['ptr', 'ptr', 'size'] }],
  ['atoi', { retType: 'int', paramTypes: ['ptr'] }],
  ['atol', { retType: 'long', paramTypes: ['ptr'] }],
  ['atoll', { retType: 'long', paramTypes: ['ptr'] }],
  ['atof', { retType: 'double', paramTypes: ['ptr'] }],
  ['strtol', { retType: 'long', paramTypes: ['ptr', 'ptr', 'int'] }],
  ['strtoll', { retType: 'long', paramTypes: ['ptr', 'ptr', 'int'] }],
  ['strtoul', { retType: 'size', paramTypes: ['ptr', 'ptr', 'int'] }],
  ['strtoull', { retType: 'size', paramTypes: ['ptr', 'ptr', 'int'] }],
  ['strtod', { retType: 'double', paramTypes: ['ptr', 'ptr'] }],
  ['strtof', { retType: 'float', paramTypes: ['ptr', 'ptr'] }],
  ['strtold', { retType: 'double', paramTypes: ['ptr', 'ptr'] }],
  ['abs', { retType: 'int', paramTypes: ['int'] }],
  ['labs', { retType: 'long', paramTypes: ['long'] }],
  ['llabs', { retType: 'long', paramTypes: ['long'] }],
  ['rand', { retType: 'int', paramTypes: [] }],
  ['getenv', { retType: 'ptr', paramTypes: ['ptr'] }],
  ['system', { retType: 'int', paramTypes: ['ptr'] }],
  ['atexit', { retType: 'int', paramTypes: ['ptr'] }],
  ['qsort', { retType: 'void', paramTypes: ['ptr', 'size', 'size', 'ptr'] }],
  ['qsort_r', { retType: 'void', paramTypes: ['ptr', 'size', 'size', 'ptr', 'ptr'] }],
  ['bsearch', { retType: 'ptr', paramTypes: ['ptr', 'ptr', 'size', 'size', 'ptr'] }],
  // POSIX <regex.h>
  ['regcomp', { retType: 'int', paramTypes: ['ptr', 'ptr', 'int'] }],
  ['regexec', { retType: 'int', paramTypes: ['ptr', 'ptr', 'size', 'ptr', 'int'] }],
  ['regfree', { retType: 'void', paramTypes: ['ptr'] }],
  ['regerror', { retType: 'size', paramTypes: ['int', 'ptr', 'ptr', 'size'] }],
  // POSIX <netdb.h>
  ['gethostbyname', { retType: 'ptr', paramTypes: ['ptr'] }],
  ['gethostbyaddr', { retType: 'ptr', paramTypes: ['ptr', 'int', 'int'] }],
  ['getaddrinfo', { retType: 'int', paramTypes: ['ptr', 'ptr', 'ptr', 'ptr'] }],
  ['freeaddrinfo', { retType: 'void', paramTypes: ['ptr'] }],
  ['gai_strerror', { retType: 'ptr', paramTypes: ['int'] }],
  ['getservbyname', { retType: 'ptr', paramTypes: ['ptr', 'ptr'] }],
  ['getprotobyname', { retType: 'ptr', paramTypes: ['ptr'] }],
  // POSIX <arpa/inet.h>
  ['inet_addr', { retType: 'int', paramTypes: ['ptr'] }],
  ['inet_ntoa', { retType: 'ptr', paramTypes: ['int'] }],
  ['inet_pton', { retType: 'int', paramTypes: ['int', 'ptr', 'ptr'] }],
  ['inet_ntop', { retType: 'ptr', paramTypes: ['int', 'ptr', 'ptr', 'int'] }],
  ['htons', { retType: 'int', paramTypes: ['int'] }],
  ['htonl', { retType: 'int', paramTypes: ['int'] }],
  ['ntohs', { retType: 'int', paramTypes: ['int'] }],
  ['ntohl', { retType: 'int', paramTypes: ['int'] }],
  // POSIX <sys/socket.h>
  ['socket', { retType: 'int', paramTypes: ['int', 'int', 'int'] }],
  ['bind', { retType: 'int', paramTypes: ['int', 'ptr', 'int'] }],
  ['listen', { retType: 'int', paramTypes: ['int', 'int'] }],
  ['accept', { retType: 'int', paramTypes: ['int', 'ptr', 'ptr'] }],
  ['connect', { retType: 'int', paramTypes: ['int', 'ptr', 'int'] }],
  ['send', { retType: 'long', paramTypes: ['int', 'ptr', 'size', 'int'] }],
  ['recv', { retType: 'long', paramTypes: ['int', 'ptr', 'size', 'int'] }],
  ['sendto', { retType: 'long', paramTypes: ['int', 'ptr', 'size', 'int', 'ptr', 'int'] }],
  ['recvfrom', { retType: 'long', paramTypes: ['int', 'ptr', 'size', 'int', 'ptr', 'ptr'] }],
  ['setsockopt', { retType: 'int', paramTypes: ['int', 'int', 'int', 'ptr', 'int'] }],
  ['getsockopt', { retType: 'int', paramTypes: ['int', 'int', 'int', 'ptr', 'ptr'] }],
  ['shutdown', { retType: 'int', paramTypes: ['int', 'int'] }],
  // POSIX <unistd.h>
  ['close', { retType: 'int', paramTypes: ['int'] }],
  ['read', { retType: 'long', paramTypes: ['int', 'ptr', 'size'] }],
  ['write', { retType: 'long', paramTypes: ['int', 'ptr', 'size'] }],
  ['lseek', { retType: 'long', paramTypes: ['int', 'long', 'int'] }],
  ['access', { retType: 'int', paramTypes: ['ptr', 'int'] }],
  ['unlink', { retType: 'int', paramTypes: ['ptr'] }],
  ['isatty', { retType: 'int', paramTypes: ['int'] }],
  ['getopt', { retType: 'int', paramTypes: ['int', 'ptr', 'ptr'] }],
  ['usleep', { retType: 'int', paramTypes: ['int'] }],
  ['sleep', { retType: 'int', paramTypes: ['int'] }],
  ['getpid', { retType: 'int', paramTypes: [] }],
  ['fork', { retType: 'int', paramTypes: [] }],
  ['execvp', { retType: 'int', paramTypes: ['ptr', 'ptr'] }],
  ['pipe', { retType: 'int', paramTypes: ['ptr'] }],
  ['dup', { retType: 'int', paramTypes: ['int'] }],
  ['dup2', { retType: 'int', paramTypes: ['int', 'int'] }],
  ['alarm', { retType: 'int', paramTypes: ['int'] }],
  ['sysconf', { retType: 'long', paramTypes: ['int'] }],
  ['wait', { retType: 'int', paramTypes: ['ptr'] }],
  ['waitpid', { retType: 'int', paramTypes: ['int', 'ptr', 'int'] }],
  ['mmap', { retType: 'ptr', paramTypes: ['ptr', 'size', 'int', 'int', 'int', 'long'] }],
  ['munmap', { retType: 'int', paramTypes: ['ptr', 'size'] }],
  ['mprotect', { retType: 'int', paramTypes: ['ptr', 'size', 'int'] }],
  ['stat', { retType: 'int', paramTypes: ['ptr', 'ptr'] }],
  ['fstat', { retType: 'int', paramTypes: ['int', 'ptr'] }],
  ['raise', { retType: 'int', paramTypes: ['int'] }],
  ['signal', { retType: 'ptr', paramTypes: ['int', 'ptr'] }],
  ['pthread_cancel', { retType: 'int', paramTypes: ['long'] }],
  ['pthread_cond_wait', { retType: 'int', paramTypes: ['ptr', 'ptr'] }],
  ['pthread_cond_signal', { retType: 'int', paramTypes: ['ptr'] }],
  ['ftok', { retType: 'int', paramTypes: ['ptr', 'int'] }],
  ['shmget', { retType: 'int', paramTypes: ['int', 'size', 'int'] }],
  ['shmat', { retType: 'ptr', paramTypes: ['int', 'ptr', 'int'] }],
  ['shmdt', { retType: 'int', paramTypes: ['ptr'] }],
  ['shmctl', { retType: 'int', paramTypes: ['int', 'int', 'ptr'] }],
  // stdio
  ['fopen', { retType: 'ptr', paramTypes: ['ptr', 'ptr'] }],
  ['fclose', { retType: 'int', paramTypes: ['ptr'] }],
  ['fflush', { retType: 'int', paramTypes: ['ptr'] }],
  ['fread', { retType: 'size', paramTypes: ['ptr', 'size', 'size', 'ptr'] }],
  ['fwrite', { retType: 'size', paramTypes: ['ptr', 'size', 'size', 'ptr'] }],
  ['fgets', { retType: 'ptr', paramTypes: ['ptr', 'int', 'ptr'] }],
  ['fputs', { retType: 'int', paramTypes: ['ptr', 'ptr'] }],
  ['fileno', { retType: 'int', paramTypes: ['ptr'] }],
  ['fdopen', { retType: 'ptr', paramTypes: ['int', 'ptr'] }],
  ['popen', { retType: 'ptr', paramTypes: ['ptr', 'ptr'] }],
  ['pclose', { retType: 'int', paramTypes: ['ptr'] }],
  ['freopen', { retType: 'ptr', paramTypes: ['ptr', 'ptr', 'ptr'] }],
  ['fseeko', { retType: 'int', paramTypes: ['ptr', 'long', 'int'] }],
  ['ftello', { retType: 'long', paramTypes: ['ptr'] }],
  ['tmpfile', { retType: 'ptr', paramTypes: [] }],
  ['setbuf', { retType: 'void', paramTypes: ['ptr', 'ptr'] }],
  ['setvbuf', { retType: 'int', paramTypes: ['ptr', 'ptr', 'int', 'size'] }],
  ['printf', { retType: 'int', paramTypes: ['ptr'] }],
  ['fprintf', { retType: 'int', paramTypes: ['ptr', 'ptr'] }],
  ['sprintf', { retType: 'int', paramTypes: ['ptr', 'ptr'] }],
  ['snprintf', { retType: 'int', paramTypes: ['ptr', 'size', 'ptr'] }],
  ['scanf', { retType: 'int', paramTypes: ['ptr'] }],
  ['fscanf', { retType: 'int', paramTypes: ['ptr', 'ptr'] }],
  ['sscanf', { retType: 'int', paramTypes: ['ptr', 'ptr'] }],
  ['isoc99_scanf', { retType: 'int', paramTypes: ['ptr'] }],
  ['isoc99_fscanf', { retType: 'int', paramTypes: ['ptr', 'ptr'] }],
  ['isoc99_sscanf', { retType: 'int', paramTypes: ['ptr', 'ptr'] }],
  // math with mixed / non-FP-return signatures
  ['lround', { retType: 'long', paramTypes: ['double'] }],
  ['llround', { retType: 'long', paramTypes: ['double'] }],
  ['lroundf', { retType: 'long', paramTypes: ['float'] }],
  ['llroundf', { retType: 'long', paramTypes: ['float'] }],
  ['lrint', { retType: 'long', paramTypes: ['double'] }],
  ['llrint', { retType: 'long', paramTypes: ['double'] }],
  ['lrintf', { retType: 'long', paramTypes: ['float'] }],
  ['llrintf', { retType: 'long', paramTypes: ['float'] }],
  ['ilogb', { retType: 'int', paramTypes: ['double'] }],
  ['ilogbf', { retType: 'int', paramTypes: ['float'] }],
  ['isnan', { retType: 'int', paramTypes: ['double'] }],
  ['isinf', { retType: 'int', paramTypes: ['double'] }],
  ['isfinite', { retType: 'int', paramTypes: ['double'] }],
  ['isnanf', { retType: 'int', paramTypes: ['float'] }],
  ['isinff', { retType: 'int', paramTypes: ['float'] }],
  ['isfinitef', { retType: 'int', paramTypes: ['float'] }],
  ['ldexp', { retType: 'double', paramTypes: ['double', 'int'] }],
  ['ldexpf', { retType: 'float', paramTypes: ['float', 'int'] }],
  ['scalbn', { retType: 'double', paramTypes: ['double', 'int'] }],
  ['scalbnf', { retType: 'float', paramTypes: ['float', 'int'] }],
  ['scalbln', { retType: 'double', paramTypes: ['double', 'long'] }],
  ['scalblnf', { retType: 'float', paramTypes: ['float', 'long'] }],
  ['frexp', { retType: 'double', paramTypes: ['double', 'ptr'] }],
  ['frexpf', { retType: 'float', paramTypes: ['float', 'ptr'] }],
  ['modf', { retType: 'double', paramTypes: ['double', 'ptr'] }],
  ['modff', { retType: 'float', paramTypes: ['float', 'ptr'] }],
  ['fma', { retType: 'double', paramTypes: ['double', 'double', 'double'] }],
  ['fmaf', { retType: 'float', paramTypes: ['float', 'float', 'float'] }],
  ['remquo', { retType: 'double', paramTypes: ['double', 'double', 'ptr'] }],
  ['remquof', { retType: 'float', paramTypes: ['float', 'float', 'ptr'] }],
  ['sincos', { retType: 'void', paramTypes: ['double', 'ptr', 'ptr'] }],
  ['sincosf', { retType: 'void', paramTypes: ['float', 'ptr', 'ptr'] }],
  ['ctype_b_loc', { retType: 'ptr', paramTypes: [] }],
  ['ctype_toupper_loc', { retType: 'ptr', paramTypes: [] }],
  ['ctype_tolower_loc', { retType: 'ptr', paramTypes: [] }],
  ['errno_location', { retType: 'ptr', paramTypes: [] }],
  // Checked string/memory helpers
  ['memcpy_chk', { retType: 'ptr', paramTypes: ['ptr', 'ptr', 'size', 'size'] }],
  ['memmove_chk', { retType: 'ptr', paramTypes: ['ptr', 'ptr', 'size', 'size'] }],
  ['memset_chk', { retType: 'ptr', paramTypes: ['ptr', 'int', 'size', 'size'] }],
  ['strcpy_chk', { retType: 'ptr', paramTypes: ['ptr', 'ptr', 'size'] }],
  ['stpcpy_chk', { retType: 'ptr', paramTypes: ['ptr', 'ptr', 'size'] }],
  ['strncpy_chk', { retType: 'ptr', paramTypes: ['ptr', 'ptr', 'size', 'size'] }],
  ['strcat_chk', { retType: 'ptr', paramTypes: ['ptr', 'ptr', 'size'] }],
  ['strncat_chk', { retType: 'ptr', paramTypes: ['ptr', 'ptr', 'size', 'size'] }],
  // void / noreturn libc functions
  ['stack_chk_fail', { retType: 'void', paramTypes: [] }],
  ['chk_fail', { retType: 'void', paramTypes: [] }],
  ['assert_fail', { retType: 'void', paramTypes: ['ptr', 'ptr', 'int', 'ptr'] }],
  ['exit', { retType: 'void', paramTypes: ['int'] }],
  ['quick_exit', { retType: 'void', paramTypes: ['int'] }],
  ['abort', { retType: 'void', paramTypes: [] }],
  ['bzero', { retType: 'void', paramTypes: ['ptr', 'size'] }],
  ['bcopy', { retType: 'void', paramTypes: ['ptr', 'ptr', 'size'] }],
  ['rewind', { retType: 'void', paramTypes: ['ptr'] }],
  ['perror', { retType: 'void', paramTypes: ['ptr'] }],
  ['srand', { retType: 'void', paramTypes: ['int'] }],
  ['clearerr', { retType: 'void', paramTypes: ['ptr'] }],
  ['longjmp', { retType: 'void', paramTypes: ['ptr', 'int'] }],
]);

export function normalizeExternalSymbol(name) {
  if (typeof name !== 'string') return '';
  let s = name.trim();
  // Decoration stacks: `j__puts` / `imp__printf` carry a calling-side thunk or
  // import prefix over the usual C underscore decoration. Strip prefixes and
  // leading underscores repeatedly until neither applies, so the inner
  // decoration left behind by one removal is still normalized (#4143).
  for (;;) {
    const next = s.replace(/^_+/, '').replace(/^(?:imp_|j_)/, '');
    if (next === s) break;
    s = next;
  }
  const suffix = s.search(/(?:\$|@@?)/);
  if (suffix >= 0) s = s.slice(0, suffix);
  return s;
}

export function knownCallPrototype(name) {
  const normalized = normalizeExternalSymbol(name);
  if (FIXED.has(normalized)) return { name: normalized, arity: FIXED.get(normalized), variadic: false, confidence: 1 };
  if (VARIADIC_MIN.has(normalized)) return { name: normalized, arity: VARIADIC_MIN.get(normalized), variadic: true, confidence: 0.95 };
  return null;
}

export function knownCallSignature(name) {
  const proto = knownCallPrototype(name);
  if (!proto) return null;
  const n = proto.name;
  if (SIGNATURES.has(n)) {
    const sig = SIGNATURES.get(n);
    return { ...proto, retType: sig.retType, paramTypes: sig.paramTypes };
  }
  if (DOUBLE_1ARG.has(n)) return { ...proto, retType: 'double', paramTypes: ['double'] };
  if (FLOAT_1ARG.has(n)) return { ...proto, retType: 'float', paramTypes: ['float'] };
  if (DOUBLE_2ARG.has(n)) return { ...proto, retType: 'double', paramTypes: ['double', 'double'] };
  if (FLOAT_2ARG.has(n)) return { ...proto, retType: 'float', paramTypes: ['float', 'float'] };
  return { ...proto, retType: null, paramTypes: null };
}

function validArity(value) {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value >= 0
    && value <= 8
      ? value
      : null;
}

function range(n) {
  const count = Math.max(0, Math.min(8, Number(n) || 0));
  return Array.from({ length: count }, (_, i) => i);
}

/**
 * Return argument register indexes only when the count is supported by actual
 * prototype/API evidence. null means "arity unknown"; [] means proven zero.
 */
export function callArgumentIndices({ name, modelCall = null, override = null, defaultCallArgs = null } = {}) {
  const recoveredArity = validArity(override?.arity);
  if (recoveredArity != null) return range(recoveredArity);

  // Existing semantic API metadata may carry a fixed schema. The live values
  // in modelCall.args are deliberately ignored here.
  const apiArity = Array.isArray(modelCall?.api?.args) ? modelCall.api.args.length : null;
  if (apiArity != null) return range(apiArity);

  const known = knownCallPrototype(name);
  if (known) return range(known.arity); // Variadic entries expose only their proven fixed prefix.

  // Compatibility escape hatch for embedders that deliberately opt into a
  // guessed count. There is intentionally no built-in default.
  if (defaultCallArgs != null) return range(defaultCallArgs);
  return null;
}
