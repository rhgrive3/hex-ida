// Auto-generated from js/core/hex-engine-bridge.js call ABI tables (Phase 1 WASM migration).
#include "hex_bridge_phase1.hpp"

namespace {

static constexpr char kCallAbiNamePool[] =
  "_Exit_ZdaPv_ZdlPv_Znam_Znwm__ZdaPv__ZdlPv__Znam__Znwm__assert_fail__ctyp"
  "e_b_loc__ctype_tolower_loc__ctype_toupper_loc__errno_location__fprintf_c"
  "hk__memcpy_chk__memmove_chk__memset_chk__printf_chk__snprintf_chk__sprin"
  "tf_chk__stack_chk_fail__stpcpy_chk__strcat_chk__strcpy_chk__strncat_chk_"
  "_strncpy_chk__uflow_exitabortabsacceptaccessacosacosfacoshalarmaligned_a"
  "llocasinasinfasinhassertatanatan2atan2fatanfatanhatofatoiatolatollbcopyb"
  "indbsearchbzerocabscabsfcabslcacoscacoshcalloccargcargfcarglcasincasinhc"
  "atancatanhcbrtcbrtfccosccosfccoshccoslceilceilfcexpcexpfcexplcimagcimagf"
  "cimaglclearerrclockclogclogfcloglclosecloselogconjconjfconjlconnectcopys"
  "igncopysignfcoscosfcoshcpowcpowfcpowlcprojcprojfcprojlcrealcrealfcreallc"
  "sincsinfcsinhcsinlcsqrtcsqrtfcsqrtlctanctanfctanhctanldifftimedivdupdup2"
  "erferfcexecvpexitexpexp2exp2fexpfexpm1fabsfabsffclosefdopenfeofferrorffl"
  "ushfgetcfgetsfilenofloorfloorffmafmaxfmaxffminfminffmodfmodffopenforkfpr"
  "intffputcfputsfreadfreefreeaddrinfofreopenfrexpfscanffseekfseekofstatfte"
  "llftelloftokfwritegai_strerrorgetaddrinfogetcgetchargetdelimgetenvgethos"
  "tbyaddrgethostbynamegetlinegetoptgetpidgetprotobynamegetservbynamegetsoc"
  "koptgmtimehtonlhtonshypothypotfinet_addrinet_ntoainet_ntopinet_ptonisaln"
  "umisalphaisattyisblankiscntrlisdigitisgraphislowerisprintispunctisspacei"
  "supperisxdigitlabsldexpldivlgammalistenllabslldivllroundlocaltimeloglog1"
  "0log10flog1plog2log2flogflongjmplroundlseekmallocmemchrmemcmpmemcpymemmo"
  "vememrchrmemsetmktimemmapmodfmprotectmunmapnearbyintntohlntohsobjc_destr"
  "oyWeakobjc_loadWeakRetainedobjc_msgSendobjc_releaseobjc_retainobjc_store"
  "Strongobjc_storeWeakopenopenlogpcloseperrorpipepopenposix_memalignpowpow"
  "fprintfpthread_cancelpthread_cond_signalpthread_cond_waitpthread_createp"
  "thread_joinpthread_mutex_destroypthread_mutex_initpthread_mutex_lockpthr"
  "ead_mutex_unlockputcputcharputsqsortqsort_rquick_exitraiserandreadreallo"
  "crecvrecvfromregcompregerrorregexecregfreeremainderremoverenamerewindrin"
  "trintfroundroundfscalbnscanfsendsendtosetbufsetenvsetjmpsetsockoptsetvbu"
  "fshmatshmctlshmdtshmgetshutdownsiglongjmpsignalsinsinfsinhsleepsnprintfs"
  "ocketsprintfsqrtsqrtfsrandsrandomsscanfstatstpcpystpncpystrcasecmpstrcat"
  "strchrstrcmpstrcpystrcspnstrdupstrerrorstrftimestrlenstrncasecmpstrncats"
  "trncmpstrncpystrndupstrnlenstrpbrkstrrchrstrspnstrstrstrtodstrtofstrtoks"
  "trtok_rstrtolstrtoldstrtollstrtoulstrtoullsysconfsyslogsystemtantanftanh"
  "tgammatimetmpfiletolowertouppertrunctruncftzsetungetcunlinkunsetenvuslee"
  "pvfprintfvprintfvsnprintfvsprintfwaitwaitpidwrite";

static constexpr HexCallAbiSpec kCallAbiTable[] = {
  { 0u, 5u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(24u), -1 }, // _Exit
  { 5u, 6u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(48u), -1 }, // _ZdaPv
  { 11u, 6u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(48u), -1 }, // _ZdlPv
  { 17u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(32u), -1 }, // _Znam
  { 22u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(32u), -1 }, // _Znwm
  { 27u, 7u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(48u), -1 }, // __ZdaPv
  { 34u, 7u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(48u), -1 }, // __ZdlPv
  { 41u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(32u), -1 }, // __Znam
  { 47u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(32u), -1 }, // __Znwm
  { 53u, 13u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(16u), -1 }, // __assert_fail
  { 66u, 13u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // __ctype_b_loc
  { 79u, 19u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // __ctype_tolower_loc
  { 98u, 19u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // __ctype_toupper_loc
  { 117u, 16u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // __errno_location
  { 133u, 13u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(35u), 2 }, // __fprintf_chk
  { 146u, 12u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(32u), -1 }, // __memcpy_chk
  { 158u, 13u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(32u), -1 }, // __memmove_chk
  { 171u, 12u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(32u), -1 }, // __memset_chk
  { 183u, 12u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(35u), 1 }, // __printf_chk
  { 195u, 14u, HEX_CALL_RET_X0, 5u, 0u, static_cast<uint8_t>(35u), 4 }, // __snprintf_chk
  { 209u, 13u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(35u), 3 }, // __sprintf_chk
  { 222u, 16u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(48u), -1 }, // __stack_chk_fail
  { 238u, 12u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(32u), -1 }, // __stpcpy_chk
  { 250u, 12u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(32u), -1 }, // __strcat_chk
  { 262u, 12u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(32u), -1 }, // __strcpy_chk
  { 274u, 13u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(32u), -1 }, // __strncat_chk
  { 287u, 13u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(32u), -1 }, // __strncpy_chk
  { 300u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(32u), -1 }, // __uflow
  { 307u, 5u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(56u), -1 }, // _exit
  { 312u, 5u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(56u), -1 }, // abort
  { 317u, 3u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // abs
  { 320u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // accept
  { 326u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // access
  { 332u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // acos
  { 336u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // acosf
  { 341u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // acosh
  { 346u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // alarm
  { 351u, 13u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // aligned_alloc
  { 364u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // asin
  { 368u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // asinf
  { 373u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // asinh
  { 378u, 6u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(16u), -1 }, // assert
  { 384u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // atan
  { 388u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // atan2
  { 393u, 6u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // atan2f
  { 399u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // atanf
  { 404u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // atanh
  { 409u, 4u, HEX_CALL_RET_D0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // atof
  { 413u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // atoi
  { 417u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // atol
  { 421u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // atoll
  { 426u, 5u, HEX_CALL_RET_VOID, 3u, 0u, static_cast<uint8_t>(56u), -1 }, // bcopy
  { 431u, 4u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // bind
  { 435u, 7u, HEX_CALL_RET_X0, 5u, 0u, static_cast<uint8_t>(40u), -1 }, // bsearch
  { 442u, 5u, HEX_CALL_RET_VOID, 2u, 0u, static_cast<uint8_t>(56u), -1 }, // bzero
  { 447u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // cabs
  { 451u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // cabsf
  { 456u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // cabsl
  { 461u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // cacos
  { 466u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // cacosh
  { 472u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // calloc
  { 478u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // carg
  { 482u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // cargf
  { 487u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // cargl
  { 492u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // casin
  { 497u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // casinh
  { 503u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // catan
  { 508u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // catanh
  { 514u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // cbrt
  { 518u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // cbrtf
  { 523u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // ccos
  { 527u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // ccosf
  { 532u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // ccosh
  { 537u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // ccosl
  { 542u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // ceil
  { 546u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // ceilf
  { 551u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // cexp
  { 555u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // cexpf
  { 560u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // cexpl
  { 565u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // cimag
  { 570u, 6u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // cimagf
  { 576u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // cimagl
  { 582u, 8u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(56u), -1 }, // clearerr
  { 590u, 5u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // clock
  { 595u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // clog
  { 599u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // clogf
  { 604u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // clogl
  { 609u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // close
  { 614u, 8u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(16u), -1 }, // closelog
  { 622u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // conj
  { 626u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // conjf
  { 631u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // conjl
  { 636u, 7u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // connect
  { 643u, 8u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // copysign
  { 651u, 9u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // copysignf
  { 660u, 3u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // cos
  { 663u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // cosf
  { 667u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // cosh
  { 671u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // cpow
  { 675u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // cpowf
  { 680u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // cpowl
  { 685u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // cproj
  { 690u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // cprojf
  { 696u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // cprojl
  { 702u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // creal
  { 707u, 6u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // crealf
  { 713u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // creall
  { 719u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // csin
  { 723u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // csinf
  { 728u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // csinh
  { 733u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // csinl
  { 738u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // csqrt
  { 743u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // csqrtf
  { 749u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // csqrtl
  { 755u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // ctan
  { 759u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // ctanf
  { 764u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // ctanh
  { 769u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // ctanl
  { 774u, 8u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // difftime
  { 782u, 3u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // div
  { 785u, 3u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // dup
  { 788u, 4u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // dup2
  { 792u, 3u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // erf
  { 795u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // erfc
  { 799u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // execvp
  { 805u, 4u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(56u), -1 }, // exit
  { 809u, 3u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // exp
  { 812u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // exp2
  { 816u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // exp2f
  { 821u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // expf
  { 825u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // expm1
  { 830u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // fabs
  { 834u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // fabsf
  { 839u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // fclose
  { 845u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // fdopen
  { 851u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // feof
  { 855u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // ferror
  { 861u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // fflush
  { 867u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // fgetc
  { 872u, 5u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // fgets
  { 877u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // fileno
  { 883u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // floor
  { 888u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // floorf
  { 894u, 3u, HEX_CALL_RET_D0, 0u, 3u, static_cast<uint8_t>(40u), -1 }, // fma
  { 897u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // fmax
  { 901u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // fmaxf
  { 906u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // fmin
  { 910u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // fminf
  { 915u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // fmod
  { 919u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // fmodf
  { 924u, 5u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // fopen
  { 929u, 4u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // fork
  { 933u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(43u), 1 }, // fprintf
  { 940u, 5u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // fputc
  { 945u, 5u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // fputs
  { 950u, 5u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(40u), -1 }, // fread
  { 955u, 4u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(56u), -1 }, // free
  { 959u, 12u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(24u), -1 }, // freeaddrinfo
  { 971u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // freopen
  { 978u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // frexp
  { 983u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(45u), 1 }, // fscanf
  { 989u, 5u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // fseek
  { 994u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // fseeko
  { 1000u, 5u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // fstat
  { 1005u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // ftell
  { 1010u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // ftello
  { 1016u, 4u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // ftok
  { 1020u, 6u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(40u), -1 }, // fwrite
  { 1026u, 12u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // gai_strerror
  { 1038u, 11u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // getaddrinfo
  { 1049u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // getc
  { 1053u, 7u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // getchar
  { 1060u, 8u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // getdelim
  { 1068u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // getenv
  { 1074u, 13u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // gethostbyaddr
  { 1087u, 13u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // gethostbyname
  { 1100u, 7u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // getline
  { 1107u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // getopt
  { 1113u, 6u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // getpid
  { 1119u, 14u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // getprotobyname
  { 1133u, 13u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // getservbyname
  { 1146u, 10u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // getsockopt
  { 1156u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // gmtime
  { 1162u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // htonl
  { 1167u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // htons
  { 1172u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // hypot
  { 1177u, 6u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // hypotf
  { 1183u, 9u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // inet_addr
  { 1192u, 9u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // inet_ntoa
  { 1201u, 9u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // inet_ntop
  { 1210u, 9u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // inet_pton
  { 1219u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // isalnum
  { 1226u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // isalpha
  { 1233u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // isatty
  { 1239u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // isblank
  { 1246u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // iscntrl
  { 1253u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // isdigit
  { 1260u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // isgraph
  { 1267u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // islower
  { 1274u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // isprint
  { 1281u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // ispunct
  { 1288u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // isspace
  { 1295u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // isupper
  { 1302u, 8u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // isxdigit
  { 1310u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // labs
  { 1314u, 5u, HEX_CALL_RET_D0, 1u, 1u, static_cast<uint8_t>(40u), -1 }, // ldexp
  { 1319u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // ldiv
  { 1323u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // lgamma
  { 1329u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // listen
  { 1335u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // llabs
  { 1340u, 5u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // lldiv
  { 1345u, 7u, HEX_CALL_RET_X0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // llround
  { 1352u, 9u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // localtime
  { 1361u, 3u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // log
  { 1364u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // log10
  { 1369u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // log10f
  { 1375u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // log1p
  { 1380u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // log2
  { 1384u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // log2f
  { 1389u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // logf
  { 1393u, 7u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(24u), -1 }, // longjmp
  { 1400u, 6u, HEX_CALL_RET_X0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // lround
  { 1406u, 5u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // lseek
  { 1411u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // malloc
  { 1417u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // memchr
  { 1423u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // memcmp
  { 1429u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // memcpy
  { 1435u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // memmove
  { 1442u, 7u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // memrchr
  { 1449u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // memset
  { 1455u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // mktime
  { 1461u, 4u, HEX_CALL_RET_X0, 6u, 0u, static_cast<uint8_t>(40u), -1 }, // mmap
  { 1465u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // modf
  { 1469u, 8u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // mprotect
  { 1477u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // munmap
  { 1483u, 9u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // nearbyint
  { 1492u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // ntohl
  { 1497u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // ntohs
  { 1502u, 16u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(48u), -1 }, // objc_destroyWeak
  { 1518u, 21u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(32u), -1 }, // objc_loadWeakRetained
  { 1539u, 12u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(33u), -1 }, // objc_msgSend
  { 1551u, 12u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(48u), -1 }, // objc_release
  { 1563u, 11u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(32u), -1 }, // objc_retain
  { 1574u, 16u, HEX_CALL_RET_VOID, 2u, 0u, static_cast<uint8_t>(48u), -1 }, // objc_storeStrong
  { 1590u, 14u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(32u), -1 }, // objc_storeWeak
  { 1604u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // open
  { 1608u, 7u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(16u), -1 }, // openlog
  { 1615u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // pclose
  { 1621u, 6u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(56u), -1 }, // perror
  { 1627u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // pipe
  { 1631u, 5u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // popen
  { 1636u, 14u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // posix_memalign
  { 1650u, 3u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // pow
  { 1653u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // powf
  { 1657u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(43u), 0 }, // printf
  { 1663u, 14u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // pthread_cancel
  { 1677u, 19u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // pthread_cond_signal
  { 1696u, 17u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // pthread_cond_wait
  { 1713u, 14u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(40u), -1 }, // pthread_create
  { 1727u, 12u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // pthread_join
  { 1739u, 21u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // pthread_mutex_destroy
  { 1760u, 18u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // pthread_mutex_init
  { 1778u, 18u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // pthread_mutex_lock
  { 1796u, 20u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // pthread_mutex_unlock
  { 1816u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // putc
  { 1820u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // putchar
  { 1827u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // puts
  { 1831u, 5u, HEX_CALL_RET_VOID, 4u, 0u, static_cast<uint8_t>(56u), -1 }, // qsort
  { 1836u, 7u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(24u), -1 }, // qsort_r
  { 1843u, 10u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(24u), -1 }, // quick_exit
  { 1853u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // raise
  { 1858u, 4u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // rand
  { 1862u, 4u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // read
  { 1866u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // realloc
  { 1873u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // recv
  { 1877u, 8u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // recvfrom
  { 1885u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // regcomp
  { 1892u, 8u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(40u), -1 }, // regerror
  { 1900u, 7u, HEX_CALL_RET_X0, 5u, 0u, static_cast<uint8_t>(40u), -1 }, // regexec
  { 1907u, 7u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(56u), -1 }, // regfree
  { 1914u, 9u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // remainder
  { 1923u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // remove
  { 1929u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // rename
  { 1935u, 6u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(56u), -1 }, // rewind
  { 1941u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // rint
  { 1945u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // rintf
  { 1950u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // round
  { 1955u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // roundf
  { 1961u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // scalbn
  { 1967u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(45u), 0 }, // scanf
  { 1972u, 4u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // send
  { 1976u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // sendto
  { 1982u, 6u, HEX_CALL_RET_VOID, 2u, 0u, static_cast<uint8_t>(56u), -1 }, // setbuf
  { 1988u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // setenv
  { 1994u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // setjmp
  { 2000u, 10u, HEX_CALL_RET_X0, 5u, 0u, static_cast<uint8_t>(40u), -1 }, // setsockopt
  { 2010u, 7u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(40u), -1 }, // setvbuf
  { 2017u, 5u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // shmat
  { 2022u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // shmctl
  { 2028u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // shmdt
  { 2033u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // shmget
  { 2039u, 8u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // shutdown
  { 2047u, 10u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(24u), -1 }, // siglongjmp
  { 2057u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // signal
  { 2063u, 3u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // sin
  { 2066u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // sinf
  { 2070u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // sinh
  { 2074u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // sleep
  { 2079u, 8u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(43u), 2 }, // snprintf
  { 2087u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // socket
  { 2093u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(43u), 1 }, // sprintf
  { 2100u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // sqrt
  { 2104u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // sqrtf
  { 2109u, 5u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(56u), -1 }, // srand
  { 2114u, 7u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(16u), -1 }, // srandom
  { 2121u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(45u), 1 }, // sscanf
  { 2127u, 4u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // stat
  { 2131u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // stpcpy
  { 2137u, 7u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // stpncpy
  { 2144u, 10u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strcasecmp
  { 2154u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strcat
  { 2160u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strchr
  { 2166u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strcmp
  { 2172u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strcpy
  { 2178u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strcspn
  { 2185u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // strdup
  { 2191u, 8u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // strerror
  { 2199u, 8u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // strftime
  { 2207u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // strlen
  { 2213u, 11u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // strncasecmp
  { 2224u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // strncat
  { 2231u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // strncmp
  { 2238u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // strncpy
  { 2245u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strndup
  { 2252u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strnlen
  { 2259u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strpbrk
  { 2266u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strrchr
  { 2273u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strspn
  { 2279u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strstr
  { 2285u, 6u, HEX_CALL_RET_D0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strtod
  { 2291u, 6u, HEX_CALL_RET_D0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strtof
  { 2297u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strtok
  { 2303u, 8u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // strtok_r
  { 2311u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // strtol
  { 2317u, 7u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // strtold
  { 2324u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // strtoll
  { 2331u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // strtoul
  { 2338u, 8u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // strtoull
  { 2346u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // sysconf
  { 2353u, 6u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(16u), -1 }, // syslog
  { 2359u, 6u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // system
  { 2365u, 3u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // tan
  { 2368u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // tanf
  { 2372u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // tanh
  { 2376u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // tgamma
  { 2382u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // time
  { 2386u, 7u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // tmpfile
  { 2393u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // tolower
  { 2400u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // toupper
  { 2407u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // trunc
  { 2412u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // truncf
  { 2418u, 5u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(16u), -1 }, // tzset
  { 2423u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // ungetc
  { 2429u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // unlink
  { 2435u, 8u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // unsetenv
  { 2443u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // usleep
  { 2449u, 8u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // vfprintf
  { 2457u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // vprintf
  { 2464u, 9u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // vsnprintf
  { 2473u, 8u, HEX_CALL_RET_UNKNOWN, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // vsprintf
  { 2481u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // wait
  { 2485u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // waitpid
  { 2492u, 5u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // write
};

static constexpr uint32_t kCallAbiCount =
    static_cast<uint32_t>(sizeof(kCallAbiTable) / sizeof(kCallAbiTable[0]));

struct AliasEntry {
  const char* from;
  uint8_t from_len;
  const char* to;
  uint8_t to_len;
};

static constexpr AliasEntry kCallAbiAliases[] = {
  { "__isoc99_scanf", 14u, "scanf", 5u },
  { "__isoc99_sscanf", 15u, "sscanf", 6u },
  { "__isoc99_fscanf", 15u, "fscanf", 6u },
  { "__isoc23_scanf", 14u, "scanf", 5u },
  { "__isoc23_sscanf", 15u, "sscanf", 6u },
  { "__isoc23_fscanf", 15u, "fscanf", 6u },
  { "__isoc23_strtol", 15u, "strtol", 6u },
  { "__isoc23_strtoul", 16u, "strtoul", 7u },
  { "__isoc23_strtoll", 16u, "strtoll", 7u },
  { "__isoc23_strtoull", 17u, "strtoull", 8u },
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

  if (slen > 1u && s[0] == '_') {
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
    if (idx < 0 && sublen > 1u && sub[0] == '_') {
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
