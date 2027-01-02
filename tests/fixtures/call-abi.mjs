// Frozen from the independent JS descriptors at f3eec8540, before removing
// that resolver. Never derive expectations from the engine under test.
// Each row lists the five HexCallAbiSpec fields exposed by the bridge,
// its five public booleans, then all canonical names with that descriptor.
const rows = [
  [1, 0, 0, 16, -1, false, false, true, false, false,
    `assert closelog tzset`],
  [1, 0, 0, 48, -1, false, false, true, true, false,
    `__stack_chk_fail`],
  [1, 0, 0, 56, -1, false, true, true, true, false,
    `abort`],
  [1, 1, 0, 16, -1, false, false, true, false, false,
    `srandom`],
  [1, 1, 0, 24, -1, false, true, true, false, false,
    `_Exit freeaddrinfo quick_exit`],
  [1, 1, 0, 48, -1, false, false, true, true, false,
    `_ZdaPv _ZdlPv __ZdaPv __ZdlPv objc_destroyWeak objc_release`],
  [1, 1, 0, 56, -1, false, true, true, true, false,
    `_exit clearerr exit free perror regfree rewind srand`],
  [1, 2, 0, 19, 1, true, false, true, false, false,
    `syslog`],
  [1, 2, 0, 24, -1, false, true, true, false, false,
    `longjmp siglongjmp`],
  [1, 2, 0, 48, -1, false, false, true, true, false,
    `objc_storeStrong`],
  [1, 2, 0, 56, -1, false, true, true, true, false,
    `bzero setbuf`],
  [1, 2, 0, 8, -1, false, true, false, false, false,
    `arc4random_buf`],
  [1, 3, 0, 16, -1, false, false, true, false, false,
    `openlog`],
  [1, 3, 0, 56, -1, false, true, true, true, false,
    `bcopy`],
  [1, 4, 0, 16, -1, false, false, true, false, false,
    `__assert_fail`],
  [1, 4, 0, 56, -1, false, true, true, true, false,
    `qsort`],
  [1, 5, 0, 24, -1, false, true, true, false, false,
    `qsort_r`],
  [2, 0, 0, 40, -1, false, true, false, true, false,
    `__ctype_b_loc __ctype_tolower_loc __ctype_toupper_loc __errno_location clock fork getchar
    getegid geteuid getgid getpid getppid getuid rand tmpfile`],
  [2, 0, 0, 8, -1, false, true, false, false, false,
    `arc4random`],
  [2, 0, 1, 40, -1, false, true, false, true, false,
    `llround lround`],
  [2, 0, 1, 8, -1, false, true, false, false, false,
    `fpclassify ilogb ilogbf ilogbl isfinite isinf isnan llrint llrintf llrintl llroundf llroundl
    lrint lrintf lrintl lroundf lroundl signbit`],
  [2, 1, 0, 32, -1, false, false, false, true, false,
    `_Znam _Znwm __Znam __Znwm __uflow objc_loadWeakRetained objc_retain`],
  [2, 1, 0, 40, -1, false, true, false, true, false,
    `abs alarm atoi atol atoll close dup fclose feof ferror fflush fgetc fileno ftell ftello getc
    getenv htonl htons isalnum isalpha isatty isblank iscntrl isdigit isgraph islower isprint
    ispunct isspace isupper isxdigit labs llabs malloc ntohl ntohs pclose pipe pthread_cancel
    pthread_cond_broadcast pthread_cond_destroy pthread_cond_signal pthread_mutex_destroy
    pthread_mutex_lock pthread_mutex_unlock putchar puts raise remove shmdt sleep strdup strlen
    sysconf time tolower toupper unlink usleep wait`],
  [2, 1, 0, 43, 0, true, true, false, true, false,
    `printf`],
  [2, 1, 0, 45, 0, true, true, false, true, false,
    `scanf`],
  [2, 1, 0, 8, -1, false, true, false, false, false,
    `arc4random_uniform atexit ffs gai_strerror gethostbyname getprotobyname gmtime inet_addr
    inet_ntoa isascii localtime mktime setjmp strerror system tmpnam toascii unsetenv`],
  [2, 2, 0, 11, 1, true, true, false, false, false,
    `asprintf`],
  [2, 2, 0, 32, -1, false, false, false, true, false,
    `objc_storeWeak`],
  [2, 2, 0, 33, -1, true, false, false, true, false,
    `objc_msgSend`],
  [2, 2, 0, 40, -1, false, true, false, true, false,
    `access calloc dup2 execv execvp fdopen fopen fputc fputs fstat ftok listen munmap popen
    pthread_cond_init pthread_cond_wait pthread_join pthread_mutex_init realloc rename signal
    stat stpcpy strcasecmp strcat strchr strcmp strcpy strcspn strndup strnlen strpbrk strrchr
    strspn strstr strtok ungetc vprintf`],
  [2, 2, 0, 43, 1, true, true, false, true, false,
    `__printf_chk dprintf fprintf sprintf`],
  [2, 2, 0, 45, 1, true, true, false, true, false,
    `fscanf sscanf`],
  [2, 2, 0, 8, -1, false, true, false, false, false,
    `aligned_alloc div fgetpos fsetpos getservbyname ldiv lldiv mblen putc shutdown strcoll
    vscanf wctomb`],
  [2, 2, 0, 9, -1, true, true, false, false, false,
    `execl execlp open`],
  [2, 3, 0, 40, -1, false, true, false, true, false,
    `__stpcpy_chk __strcat_chk __strcpy_chk bind execve fgets freopen fseek fseeko lseek memchr
    memcmp memcpy memmove memset mprotect read regcomp shmat shmctl shmget socket strncasecmp
    strncat strncmp strncpy strtok_r strtol strtoll strtoul strtoull waitpid write`],
  [2, 3, 0, 43, 2, true, true, false, true, false,
    `__fprintf_chk snprintf`],
  [2, 3, 0, 8, -1, false, true, false, false, false,
    `accept bcmp connect gethostbyaddr getline getopt inet_pton mbstowcs mbtowc memrchr
    posix_memalign setenv stpncpy strxfrm vasprintf vdprintf vfprintf vfscanf vsprintf vsscanf
    wcstombs`],
  [2, 4, 0, 40, -1, false, true, false, true, false,
    `__memcpy_chk __memmove_chk __memset_chk __strncat_chk __strncpy_chk fread fwrite
    pthread_create regerror setvbuf`],
  [2, 4, 0, 43, 3, true, true, false, true, false,
    `__sprintf_chk`],
  [2, 4, 0, 8, -1, false, true, false, false, false,
    `getaddrinfo getdelim inet_ntop recv send strftime vsnprintf`],
  [2, 5, 0, 40, -1, false, true, false, true, false,
    `bsearch regexec setsockopt`],
  [2, 5, 0, 43, 4, true, true, false, true, false,
    `__snprintf_chk`],
  [2, 5, 0, 8, -1, false, true, false, false, false,
    `__vsprintf_chk getsockopt`],
  [2, 6, 0, 40, -1, false, true, false, true, false,
    `mmap`],
  [2, 6, 0, 8, -1, false, true, false, false, false,
    `__vsnprintf_chk recvfrom sendto`],
  [3, 0, 1, 40, -1, false, true, false, true, false,
    `acos acosf acosh asin asinf asinh atan atanf atanh cbrt cbrtf ceil ceilf cos cosf cosh erf
    erfc exp exp2 exp2f expf expm1 fabs fabsf floor floorf lgamma log log10 log10f log1p log2
    log2f logf nearbyint rint rintf round roundf sin sinf sinh sqrt sqrtf tan tanf tanh tgamma
    trunc truncf`],
  [3, 0, 1, 8, -1, false, true, false, false, false,
    `acoshf acoshl acosl asinhf asinhl asinl atanhf atanhl atanl cbrtl ceill coshf coshl cosl
    erfcf erfcl erff erfl exp2l expl expm1f expm1l fabsl floorl lgammaf lgammal log10l log1pf
    log1pl log2l logb logbf logbl logl nearbyintf nearbyintl rintl roundl sinhf sinhl sinl sqrtl
    tanhf tanhl tanl tgammaf tgammal truncl`],
  [3, 0, 2, 40, -1, false, true, false, true, false,
    `atan2 atan2f cabs cabsf carg cargf cimag cimagf copysign copysignf creal crealf fmax fmaxf
    fmin fminf fmod fmodf hypot hypotf pow powf remainder`],
  [3, 0, 2, 8, -1, false, true, false, false, false,
    `atan2l cabsl cacos cacosf cacosh cacoshf cacoshl cacosl cargl casin casinf casinh casinhf
    casinhl casinl catan catanf catanh catanhf catanhl catanl ccos ccosf ccosh ccoshf ccoshl
    ccosl cexp cexpf cexpl cimagl clog clogf clogl conj conjf conjl copysignl cproj cprojf
    cprojl creall csin csinf csinh csinhf csinhl csinl csqrt csqrtf csqrtl ctan ctanf ctanh
    ctanhf ctanhl ctanl fdim fdimf fdiml fmaxl fminl fmodl hypotl nextafter nextafterf
    nextafterl powl remainderf remainderl`],
  [3, 0, 3, 40, -1, false, true, false, true, false,
    `fma`],
  [3, 0, 3, 8, -1, false, true, false, false, false,
    `fmaf fmal`],
  [3, 0, 4, 8, -1, false, true, false, false, false,
    `cpow cpowf cpowl`],
  [3, 1, 0, 40, -1, false, true, false, true, false,
    `atof`],
  [3, 1, 0, 8, -1, false, true, false, false, false,
    `nan nanf nanl`],
  [3, 1, 1, 40, -1, false, true, false, true, false,
    `ldexp`],
  [3, 1, 1, 8, -1, false, true, false, false, false,
    `frexp frexpf frexpl ldexpf ldexpl modf modff modfl scalbn scalbnf scalbnl`],
  [3, 1, 2, 8, -1, false, true, false, false, false,
    `remquo remquof remquol`],
  [3, 2, 0, 40, -1, false, true, false, true, false,
    `strtod strtof`],
  [3, 2, 0, 8, -1, false, true, false, false, false,
    `difftime strtold`],
];

export const callAbi = new Map();
for (const [retKind, fixedIntArgs, fixedFpArgs, flags, formatArgIdx, isVariadic,
  isStdDeclared, isVoidReturn, isInLibcSpecs, isObjcMsgSendStub, names] of rows) {
  for (const name of names.split(/\s+/)) {
    callAbi.set(name, { retKind, fixedIntArgs, fixedFpArgs, flags, formatArgIdx,
      isVariadic, isStdDeclared, isVoidReturn, isInLibcSpecs, isObjcMsgSendStub });
  }
}

export const objcStubAbi = {
  retKind: 2, fixedIntArgs: 1, fixedFpArgs: 0, flags: 64, formatArgIdx: -1,
  isVariadic: false, isStdDeclared: false, isVoidReturn: false,
  isInLibcSpecs: false, isObjcMsgSendStub: true,
};
