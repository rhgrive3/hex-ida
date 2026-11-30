// Auto-generated from js/core/hex-engine-bridge.js call ABI tables (Phase 1 WASM migration).
#include "hex_bridge_phase1.hpp"

namespace {

static constexpr char kCallAbiNamePool[] =
  "_Exit_ZdaPv_ZdlPv_Znam_Znwm__ZdaPv__ZdlPv__Znam__Znwm__assert_fail__ctyp"
  "e_b_loc__ctype_tolower_loc__ctype_toupper_loc__fprintf_chk__memcpy_chk__"
  "memmove_chk__memset_chk__printf_chk__snprintf_chk__sprintf_chk__stack_ch"
  "k_fail__stpcpy_chk__strcat_chk__strcpy_chk__strncat_chk__strncpy_chk__uf"
  "low_exitabortabsacceptaccessacosacosfacoshaligned_allocasinasinfasinhass"
  "ertatanatan2atan2fatanfatanhatofatoiatolatollbindbsearchbzerocabscabsfca"
  "bslcacoscacoshcalloccargcargfcarglcasincasinhcatancatanhcbrtcbrtfccoscco"
  "sfccoshccoslceilceilfcexpcexpfcexplcimagcimagfcimaglclearerrclockclogclo"
  "gfcloglclosecloselogconjconjfconjlconnectcopysigncopysignfcoscosfcoshcpo"
  "wcpowfcpowlcprojcprojfcprojlcrealcrealfcreallcsincsinfcsinhcsinlcsqrtcsq"
  "rtfcsqrtlctanctanfctanhctanldifftimedivdupdup2erferfcexecvpexitexpexp2ex"
  "p2fexpfexpm1fabsfabsffclosefeofferrorfflushfgetcfgetsfloorfloorffmafmaxf"
  "maxffminfminffmodfmodffopenforkfprintffputcfputsfreadfreefreeaddrinfofre"
  "xpfscanffseekfstatftellfwritegai_strerrorgetaddrinfogetcgetchargetdelimg"
  "etenvgethostbyaddrgethostbynamegetlinegetoptgetpidgetprotobynamegetservb"
  "ynamegetsockoptgmtimehtonlhtonshypothypotfinet_addrinet_ntoainet_ntopine"
  "t_ptonisalnumisalphaisattyisblankiscntrlisdigitisgraphislowerisprintispu"
  "nctisspaceisupperisxdigitlabsldexpldivlgammalistenllabslldivllroundlocal"
  "timeloglog10log10flog1plog2log2flogflongjmplroundlseekmallocmemchrmemcmp"
  "memcpymemmovememrchrmemsetmktimemmapmodfmprotectmunmapnearbyintntohlntoh"
  "sobjc_destroyWeakobjc_loadWeakRetainedobjc_msgSendobjc_releaseobjc_retai"
  "nobjc_storeStrongobjc_storeWeakopenopenlogperrorpipeposix_memalignpowpow"
  "fprintfpthread_createpthread_joinpthread_mutex_destroypthread_mutex_init"
  "pthread_mutex_lockpthread_mutex_unlockputcputcharputsqsortqsort_rquick_e"
  "xitraiserandreadreallocrecvrecvfromregcompregerrorregexecregfreeremainde"
  "rremoverenamerewindrintrintfroundroundfscalbnscanfsendsendtosetbufsetenv"
  "setjmpsetsockoptsetvbufshutdownsiglongjmpsignalsinsinfsinhsleepsnprintfs"
  "ocketsprintfsqrtsqrtfsrandsrandomsscanfstatstpcpystpncpystrcasecmpstrcat"
  "strchrstrcmpstrcpystrcspnstrdupstrerrorstrftimestrlenstrncasecmpstrncats"
  "trncmpstrncpystrndupstrnlenstrpbrkstrrchrstrspnstrstrstrtodstrtofstrtoks"
  "trtok_rstrtolstrtoldstrtollstrtoulstrtoullsyslogsystemtantanftanhtgammat"
  "imetmpfiletolowertouppertrunctruncftzsetungetcunlinkunsetenvusleepvfprin"
  "tfvprintfvsnprintfvsprintfwrite";

static constexpr HexCallAbiSpec kCallAbiTable[] = {
  { 0u, 5u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED | HEX_CALL_FLAG_VOID_RETURN), -1 }, // _Exit
  { 5u, 6u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_VOID_RETURN), -1 }, // _ZdaPv
  { 11u, 6u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_VOID_RETURN), -1 }, // _ZdlPv
  { 17u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS), -1 }, // _Znam
  { 22u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS), -1 }, // _Znwm
  { 27u, 7u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_VOID_RETURN), -1 }, // __ZdaPv
  { 34u, 7u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_VOID_RETURN), -1 }, // __ZdlPv
  { 41u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS), -1 }, // __Znam
  { 47u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS), -1 }, // __Znwm
  { 53u, 13u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_VOID_RETURN), -1 }, // __assert_fail
  { 66u, 13u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // __ctype_b_loc
  { 79u, 19u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // __ctype_tolower_loc
  { 98u, 19u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // __ctype_toupper_loc
  { 117u, 13u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_VARIADIC | HEX_CALL_FLAG_FMT_PRINTF), 2 }, // __fprintf_chk
  { 130u, 12u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS), -1 }, // __memcpy_chk
  { 142u, 13u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS), -1 }, // __memmove_chk
  { 155u, 12u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS), -1 }, // __memset_chk
  { 167u, 12u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_VARIADIC | HEX_CALL_FLAG_FMT_PRINTF), 1 }, // __printf_chk
  { 179u, 14u, HEX_CALL_RET_X0, 5u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_VARIADIC | HEX_CALL_FLAG_FMT_PRINTF), 4 }, // __snprintf_chk
  { 193u, 13u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_VARIADIC | HEX_CALL_FLAG_FMT_PRINTF), 3 }, // __sprintf_chk
  { 206u, 16u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_VOID_RETURN), -1 }, // __stack_chk_fail
  { 222u, 12u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS), -1 }, // __stpcpy_chk
  { 234u, 12u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS), -1 }, // __strcat_chk
  { 246u, 12u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS), -1 }, // __strcpy_chk
  { 258u, 13u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS), -1 }, // __strncat_chk
  { 271u, 13u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS), -1 }, // __strncpy_chk
  { 284u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS), -1 }, // __uflow
  { 291u, 5u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED | HEX_CALL_FLAG_VOID_RETURN), -1 }, // _exit
  { 296u, 5u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED | HEX_CALL_FLAG_VOID_RETURN), -1 }, // abort
  { 301u, 3u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // abs
  { 304u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // accept
  { 310u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // access
  { 316u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // acos
  { 320u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // acosf
  { 325u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // acosh
  { 330u, 13u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // aligned_alloc
  { 343u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // asin
  { 347u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // asinf
  { 352u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // asinh
  { 357u, 6u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_VOID_RETURN), -1 }, // assert
  { 363u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // atan
  { 367u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // atan2
  { 372u, 6u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // atan2f
  { 378u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // atanf
  { 383u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // atanh
  { 388u, 4u, HEX_CALL_RET_D0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // atof
  { 392u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // atoi
  { 396u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // atol
  { 400u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // atoll
  { 405u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // bind
  { 409u, 7u, HEX_CALL_RET_X0, 5u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // bsearch
  { 416u, 5u, HEX_CALL_RET_VOID, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED | HEX_CALL_FLAG_VOID_RETURN), -1 }, // bzero
  { 421u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // cabs
  { 425u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // cabsf
  { 430u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // cabsl
  { 435u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // cacos
  { 440u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // cacosh
  { 446u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // calloc
  { 452u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // carg
  { 456u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // cargf
  { 461u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // cargl
  { 466u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // casin
  { 471u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // casinh
  { 477u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // catan
  { 482u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // catanh
  { 488u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // cbrt
  { 492u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // cbrtf
  { 497u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // ccos
  { 501u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // ccosf
  { 506u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // ccosh
  { 511u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // ccosl
  { 516u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // ceil
  { 520u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // ceilf
  { 525u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // cexp
  { 529u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // cexpf
  { 534u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // cexpl
  { 539u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // cimag
  { 544u, 6u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // cimagf
  { 550u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // cimagl
  { 556u, 8u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED | HEX_CALL_FLAG_VOID_RETURN), -1 }, // clearerr
  { 564u, 5u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // clock
  { 569u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // clog
  { 573u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // clogf
  { 578u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // clogl
  { 583u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // close
  { 588u, 8u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_VOID_RETURN), -1 }, // closelog
  { 596u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // conj
  { 600u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // conjf
  { 605u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // conjl
  { 610u, 7u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // connect
  { 617u, 8u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // copysign
  { 625u, 9u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // copysignf
  { 634u, 3u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // cos
  { 637u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // cosf
  { 641u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // cosh
  { 645u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // cpow
  { 649u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // cpowf
  { 654u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // cpowl
  { 659u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // cproj
  { 664u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // cprojf
  { 670u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // cprojl
  { 676u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // creal
  { 681u, 6u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // crealf
  { 687u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // creall
  { 693u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // csin
  { 697u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // csinf
  { 702u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // csinh
  { 707u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // csinl
  { 712u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // csqrt
  { 717u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // csqrtf
  { 723u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // csqrtl
  { 729u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // ctan
  { 733u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // ctanf
  { 738u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // ctanh
  { 743u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // ctanl
  { 748u, 8u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // difftime
  { 756u, 3u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // div
  { 759u, 3u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // dup
  { 762u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // dup2
  { 766u, 3u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // erf
  { 769u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // erfc
  { 773u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // execvp
  { 779u, 4u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED | HEX_CALL_FLAG_VOID_RETURN), -1 }, // exit
  { 783u, 3u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // exp
  { 786u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // exp2
  { 790u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // exp2f
  { 795u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // expf
  { 799u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // expm1
  { 804u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // fabs
  { 808u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // fabsf
  { 813u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // fclose
  { 819u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // feof
  { 823u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // ferror
  { 829u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // fflush
  { 835u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // fgetc
  { 840u, 5u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // fgets
  { 845u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // floor
  { 850u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // floorf
  { 856u, 3u, HEX_CALL_RET_D0, 0u, 3u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // fma
  { 859u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // fmax
  { 863u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // fmaxf
  { 868u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // fmin
  { 872u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // fminf
  { 877u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // fmod
  { 881u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // fmodf
  { 886u, 5u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // fopen
  { 891u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // fork
  { 895u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_VARIADIC | HEX_CALL_FLAG_FMT_PRINTF | HEX_CALL_FLAG_STD_DECLARED), 1 }, // fprintf
  { 902u, 5u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // fputc
  { 907u, 5u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // fputs
  { 912u, 5u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // fread
  { 917u, 4u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED | HEX_CALL_FLAG_VOID_RETURN), -1 }, // free
  { 921u, 12u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED | HEX_CALL_FLAG_VOID_RETURN), -1 }, // freeaddrinfo
  { 933u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // frexp
  { 938u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_VARIADIC | HEX_CALL_FLAG_FMT_SCANF | HEX_CALL_FLAG_STD_DECLARED), 1 }, // fscanf
  { 944u, 5u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // fseek
  { 949u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // fstat
  { 954u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // ftell
  { 959u, 6u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // fwrite
  { 965u, 12u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // gai_strerror
  { 977u, 11u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // getaddrinfo
  { 988u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // getc
  { 992u, 7u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // getchar
  { 999u, 8u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // getdelim
  { 1007u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // getenv
  { 1013u, 13u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // gethostbyaddr
  { 1026u, 13u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // gethostbyname
  { 1039u, 7u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // getline
  { 1046u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // getopt
  { 1052u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // getpid
  { 1058u, 14u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // getprotobyname
  { 1072u, 13u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // getservbyname
  { 1085u, 10u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // getsockopt
  { 1095u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // gmtime
  { 1101u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // htonl
  { 1106u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // htons
  { 1111u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // hypot
  { 1116u, 6u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // hypotf
  { 1122u, 9u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // inet_addr
  { 1131u, 9u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // inet_ntoa
  { 1140u, 9u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // inet_ntop
  { 1149u, 9u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // inet_pton
  { 1158u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // isalnum
  { 1165u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // isalpha
  { 1172u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // isatty
  { 1178u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // isblank
  { 1185u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // iscntrl
  { 1192u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // isdigit
  { 1199u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // isgraph
  { 1206u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // islower
  { 1213u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // isprint
  { 1220u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // ispunct
  { 1227u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // isspace
  { 1234u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // isupper
  { 1241u, 8u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // isxdigit
  { 1249u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // labs
  { 1253u, 5u, HEX_CALL_RET_D0, 1u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // ldexp
  { 1258u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // ldiv
  { 1262u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // lgamma
  { 1268u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // listen
  { 1274u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // llabs
  { 1279u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // lldiv
  { 1284u, 7u, HEX_CALL_RET_X0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // llround
  { 1291u, 9u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // localtime
  { 1300u, 3u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // log
  { 1303u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // log10
  { 1308u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // log10f
  { 1314u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // log1p
  { 1319u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // log2
  { 1323u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // log2f
  { 1328u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // logf
  { 1332u, 7u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED | HEX_CALL_FLAG_VOID_RETURN), -1 }, // longjmp
  { 1339u, 6u, HEX_CALL_RET_X0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // lround
  { 1345u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // lseek
  { 1350u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // malloc
  { 1356u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // memchr
  { 1362u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // memcmp
  { 1368u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // memcpy
  { 1374u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // memmove
  { 1381u, 7u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // memrchr
  { 1388u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // memset
  { 1394u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // mktime
  { 1400u, 4u, HEX_CALL_RET_X0, 6u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // mmap
  { 1404u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // modf
  { 1408u, 8u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // mprotect
  { 1416u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // munmap
  { 1422u, 9u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // nearbyint
  { 1431u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // ntohl
  { 1436u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // ntohs
  { 1441u, 16u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_VOID_RETURN), -1 }, // objc_destroyWeak
  { 1457u, 21u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS), -1 }, // objc_loadWeakRetained
  { 1478u, 12u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_VARIADIC), -1 }, // objc_msgSend
  { 1490u, 12u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_VOID_RETURN), -1 }, // objc_release
  { 1502u, 11u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS), -1 }, // objc_retain
  { 1513u, 16u, HEX_CALL_RET_VOID, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_VOID_RETURN), -1 }, // objc_storeStrong
  { 1529u, 14u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS), -1 }, // objc_storeWeak
  { 1543u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // open
  { 1547u, 7u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_VOID_RETURN), -1 }, // openlog
  { 1554u, 6u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED | HEX_CALL_FLAG_VOID_RETURN), -1 }, // perror
  { 1560u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // pipe
  { 1564u, 14u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // posix_memalign
  { 1578u, 3u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // pow
  { 1581u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // powf
  { 1585u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_VARIADIC | HEX_CALL_FLAG_FMT_PRINTF | HEX_CALL_FLAG_STD_DECLARED), 0 }, // printf
  { 1591u, 14u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // pthread_create
  { 1605u, 12u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // pthread_join
  { 1617u, 21u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // pthread_mutex_destroy
  { 1638u, 18u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // pthread_mutex_init
  { 1656u, 18u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // pthread_mutex_lock
  { 1674u, 20u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // pthread_mutex_unlock
  { 1694u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // putc
  { 1698u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // putchar
  { 1705u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // puts
  { 1709u, 5u, HEX_CALL_RET_VOID, 4u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED | HEX_CALL_FLAG_VOID_RETURN), -1 }, // qsort
  { 1714u, 7u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED | HEX_CALL_FLAG_VOID_RETURN), -1 }, // qsort_r
  { 1721u, 10u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED | HEX_CALL_FLAG_VOID_RETURN), -1 }, // quick_exit
  { 1731u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // raise
  { 1736u, 4u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // rand
  { 1740u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // read
  { 1744u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // realloc
  { 1751u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // recv
  { 1755u, 8u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // recvfrom
  { 1763u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // regcomp
  { 1770u, 8u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // regerror
  { 1778u, 7u, HEX_CALL_RET_X0, 5u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // regexec
  { 1785u, 7u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED | HEX_CALL_FLAG_VOID_RETURN), -1 }, // regfree
  { 1792u, 9u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // remainder
  { 1801u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // remove
  { 1807u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // rename
  { 1813u, 6u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED | HEX_CALL_FLAG_VOID_RETURN), -1 }, // rewind
  { 1819u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // rint
  { 1823u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // rintf
  { 1828u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // round
  { 1833u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // roundf
  { 1839u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // scalbn
  { 1845u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_VARIADIC | HEX_CALL_FLAG_FMT_SCANF | HEX_CALL_FLAG_STD_DECLARED), 0 }, // scanf
  { 1850u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // send
  { 1854u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // sendto
  { 1860u, 6u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED | HEX_CALL_FLAG_VOID_RETURN), -1 }, // setbuf
  { 1866u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // setenv
  { 1872u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // setjmp
  { 1878u, 10u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // setsockopt
  { 1888u, 7u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // setvbuf
  { 1895u, 8u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // shutdown
  { 1903u, 10u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED | HEX_CALL_FLAG_VOID_RETURN), -1 }, // siglongjmp
  { 1913u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // signal
  { 1919u, 3u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // sin
  { 1922u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // sinf
  { 1926u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // sinh
  { 1930u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // sleep
  { 1935u, 8u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_VARIADIC | HEX_CALL_FLAG_FMT_PRINTF | HEX_CALL_FLAG_STD_DECLARED), 2 }, // snprintf
  { 1943u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // socket
  { 1949u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_VARIADIC | HEX_CALL_FLAG_FMT_PRINTF | HEX_CALL_FLAG_STD_DECLARED), 1 }, // sprintf
  { 1956u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // sqrt
  { 1960u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // sqrtf
  { 1965u, 5u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED | HEX_CALL_FLAG_VOID_RETURN), -1 }, // srand
  { 1970u, 7u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_VOID_RETURN), -1 }, // srandom
  { 1977u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_VARIADIC | HEX_CALL_FLAG_FMT_SCANF | HEX_CALL_FLAG_STD_DECLARED), 1 }, // sscanf
  { 1983u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // stat
  { 1987u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // stpcpy
  { 1993u, 7u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // stpncpy
  { 2000u, 10u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strcasecmp
  { 2010u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strcat
  { 2016u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strchr
  { 2022u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strcmp
  { 2028u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strcpy
  { 2034u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strcspn
  { 2041u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strdup
  { 2047u, 8u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // strerror
  { 2055u, 8u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // strftime
  { 2063u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strlen
  { 2069u, 11u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strncasecmp
  { 2080u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strncat
  { 2087u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strncmp
  { 2094u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strncpy
  { 2101u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strndup
  { 2108u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strnlen
  { 2115u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strpbrk
  { 2122u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strrchr
  { 2129u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strspn
  { 2135u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strstr
  { 2141u, 6u, HEX_CALL_RET_D0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strtod
  { 2147u, 6u, HEX_CALL_RET_D0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strtof
  { 2153u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strtok
  { 2159u, 8u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strtok_r
  { 2167u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strtol
  { 2173u, 7u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // strtold
  { 2180u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strtoll
  { 2187u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strtoul
  { 2194u, 8u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // strtoull
  { 2202u, 6u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_VOID_RETURN), -1 }, // syslog
  { 2208u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // system
  { 2214u, 3u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // tan
  { 2217u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // tanf
  { 2221u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // tanh
  { 2225u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // tgamma
  { 2231u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // time
  { 2235u, 7u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // tmpfile
  { 2242u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // tolower
  { 2249u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // toupper
  { 2256u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // trunc
  { 2261u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // truncf
  { 2267u, 5u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_VOID_RETURN), -1 }, // tzset
  { 2272u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // ungetc
  { 2278u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // unlink
  { 2284u, 8u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // unsetenv
  { 2292u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // usleep
  { 2298u, 8u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // vfprintf
  { 2306u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_IN_LIBC_SPECS | HEX_CALL_FLAG_STD_DECLARED), -1 }, // vprintf
  { 2313u, 9u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // vsnprintf
  { 2322u, 8u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // vsprintf
  { 2330u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(HEX_CALL_FLAG_STD_DECLARED), -1 }, // write
};

static constexpr uint32_t kCallAbiCount = sizeof(kCallAbiTable) / sizeof(kCallAbiTable[0]);

constexpr int cmp_pool_entry(uint32_t idx_a, uint32_t idx_b) noexcept {
  const uint16_t oa = kCallAbiTable[idx_a].name_off;
  const uint8_t la = kCallAbiTable[idx_a].name_len;
  const uint16_t ob = kCallAbiTable[idx_b].name_off;
  const uint8_t lb = kCallAbiTable[idx_b].name_len;
  const uint8_t m = la < lb ? la : lb;
  for (uint8_t i = 0; i < m; ++i) {
    const unsigned char ca = static_cast<unsigned char>(kCallAbiNamePool[oa + i]);
    const unsigned char cb = static_cast<unsigned char>(kCallAbiNamePool[ob + i]);
    if (ca < cb) return -1;
    if (ca > cb) return 1;
  }
  return (la < lb) ? -1 : (la > lb ? 1 : 0);
}

consteval bool verify_call_abi_sorted() noexcept {
  for (uint32_t i = 1u; i < kCallAbiCount; ++i) {
    if (cmp_pool_entry(i - 1u, i) >= 0) return false;
  }
  return true;
}

static_assert(verify_call_abi_sorted(), "kCallAbiTable must be strictly sorted");

struct AliasEntry {
  const char* from;
  uint8_t from_len;
  const char* to;
  uint8_t to_len;
};

static constexpr AliasEntry kCallAbiAliases[] = {
  { "__isoc23_fscanf", 15u, "fscanf", 6u },
  { "__isoc23_scanf", 14u, "scanf", 5u },
  { "__isoc23_sscanf", 15u, "sscanf", 6u },
  { "__isoc23_strtol", 15u, "strtol", 6u },
  { "__isoc23_strtoll", 16u, "strtoll", 7u },
  { "__isoc23_strtoul", 16u, "strtoul", 7u },
  { "__isoc23_strtoull", 17u, "strtoull", 8u },
  { "__isoc99_fscanf", 15u, "fscanf", 6u },
  { "__isoc99_scanf", 14u, "scanf", 5u },
  { "__isoc99_sscanf", 15u, "sscanf", 6u },
};

inline bool is_ws(char c) noexcept {
  return c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '\v' || c == '\f';
}

inline int cmp_name_with_entry(const char* s, uint32_t slen, uint32_t idx) noexcept {
  const uint16_t off = kCallAbiTable[idx].name_off;
  const uint8_t elen = kCallAbiTable[idx].name_len;
  const uint32_t m = slen < elen ? slen : elen;
  for (uint32_t i = 0u; i < m; ++i) {
    const unsigned char ca = static_cast<unsigned char>(s[i]);
    const unsigned char cb = static_cast<unsigned char>(kCallAbiNamePool[off + i]);
    if (ca < cb) return -1;
    if (ca > cb) return 1;
  }
  return (slen < elen) ? -1 : (slen > elen ? 1 : 0);
}

int32_t bsearch_call_abi(const char* s, uint32_t slen) noexcept {
  uint32_t lo = 0u;
  uint32_t hi = kCallAbiCount;
  while (lo < hi) {
    const uint32_t mid = lo + ((hi - lo) >> 1);
    const int c = cmp_name_with_entry(s, slen, mid);
    if (c == 0) return static_cast<int32_t>(mid);
    if (c < 0) hi = mid;
    else lo = mid + 1u;
  }
  return -1;
}

bool eq_str(const char* a, uint32_t alen, const char* b, uint32_t blen) noexcept {
  if (alen != blen) return false;
  for (uint32_t i = 0u; i < alen; ++i) {
    if (a[i] != b[i]) return false;
  }
  return true;
}

bool starts_with(const char* s, uint32_t slen, const char* lit, uint32_t llen) noexcept {
  if (slen < llen) return false;
  for (uint32_t i = 0u; i < llen; ++i) {
    if (s[i] != lit[i]) return false;
  }
  return true;
}

bool is_objc_msgsend_stub(const char* s, uint32_t slen) noexcept {
  uint32_t p = 0u;
  if (p < slen && s[p] == '_') ++p;
  if (!starts_with(s + p, slen - p, "objc_msgSend", 12u)) return false;
  p += 12u;
  if (starts_with(s + p, slen - p, "Super2", 6u)) p += 6u;
  else if (starts_with(s + p, slen - p, "Super", 5u)) p += 5u;
  return p < slen && s[p] == '$';
}

}  // namespace

extern "C" {

HEX_WASM_EXPORT("hex_lookup_call_abi")
int32_t hex_lookup_call_abi(
    const char* name_ptr,
    uint32_t name_len,
    struct HexCallAbiSpec* out_spec) {
  if (!out_spec || (name_len > 0u && !name_ptr)) {
    return -static_cast<int32_t>(HEX_ERR_INVALID_ARG);
  }
  uint32_t lo = 0u;
  uint32_t hi = name_len;
  while (lo < hi && is_ws(name_ptr[lo])) ++lo;
  while (hi > lo && is_ws(name_ptr[hi - 1u])) --hi;
  const char* s = name_ptr + lo;
  uint32_t slen = hi - lo;
  if (slen == 0u) return 0;

  if (is_objc_msgsend_stub(s, slen)) {
    out_spec->name_off = 0xFFFFu;
    out_spec->name_len = 0u;
    out_spec->ret_kind = HEX_CALL_RET_X0;
    out_spec->fixed_int_args = 0u;
    out_spec->fixed_fp_args = 0u;
    out_spec->flags = HEX_CALL_FLAG_OBJC_MSGSEND_STUB;
    out_spec->format_arg_idx = -1;
    return 1;
  }

  for (uint32_t i = 1u; i < slen; ++i) {
    if (s[i] == '@') {
      slen = i;
      break;
    }
  }

  for (uint32_t i = 0u; i < sizeof(kCallAbiAliases) / sizeof(kCallAbiAliases[0]); ++i) {
    if (eq_str(s, slen, kCallAbiAliases[i].from, kCallAbiAliases[i].from_len)) {
      s = kCallAbiAliases[i].to;
      slen = kCallAbiAliases[i].to_len;
      break;
    }
  }

  int32_t idx = bsearch_call_abi(s, slen);
  if (idx >= 0) {
    *out_spec = kCallAbiTable[idx];
    return 1;
  }

  if (slen > 1u && s[0] == '_' && s[1] != '_') {
    idx = bsearch_call_abi(s + 1u, slen - 1u);
    if (idx >= 0) {
      *out_spec = kCallAbiTable[idx];
      return 1;
    }
  }

  if (starts_with(s, slen, "imp___stubs__", 13u)) {
    const char* sub = s + 13u;
    uint32_t sublen = slen - 13u;
    if (is_objc_msgsend_stub(sub, sublen)) {
      out_spec->name_off = 0xFFFFu;
      out_spec->name_len = 0u;
      out_spec->ret_kind = HEX_CALL_RET_X0;
      out_spec->fixed_int_args = 0u;
      out_spec->fixed_fp_args = 0u;
      out_spec->flags = HEX_CALL_FLAG_OBJC_MSGSEND_STUB;
      out_spec->format_arg_idx = -1;
      return 1;
    }
    for (uint32_t i = 0u; i < sizeof(kCallAbiAliases) / sizeof(kCallAbiAliases[0]); ++i) {
      if (eq_str(sub, sublen, kCallAbiAliases[i].from, kCallAbiAliases[i].from_len)) {
        sub = kCallAbiAliases[i].to;
        sublen = kCallAbiAliases[i].to_len;
        break;
      }
    }
    idx = bsearch_call_abi(sub, sublen);
    if (idx < 0 && sublen > 1u && sub[0] == '_' && sub[1] != '_') {
      idx = bsearch_call_abi(sub + 1u, sublen - 1u);
    }
    if (idx >= 0) {
      *out_spec = kCallAbiTable[idx];
      return 1;
    }
  }

  return 0;
}

}  // extern "C"
