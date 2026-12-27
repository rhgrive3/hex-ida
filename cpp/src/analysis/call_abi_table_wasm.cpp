// Auto-generated from js/core/hex-engine-bridge.js call ABI tables (Phase 1 WASM migration).
#include "hex_bridge_phase1.hpp"
#include "objc_identifier_data.hpp"

namespace {

static constexpr char kCallAbiNamePool[] =
  "_Exit_ZdaPv_ZdlPv_Znam_Znwm__ZdaPv__ZdlPv__Znam__Znwm__assert_fail__ctyp"
  "e_b_loc__ctype_tolower_loc__ctype_toupper_loc__errno_location__fprintf_c"
  "hk__memcpy_chk__memmove_chk__memset_chk__printf_chk__snprintf_chk__sprin"
  "tf_chk__stack_chk_fail__stpcpy_chk__strcat_chk__strcpy_chk__strncat_chk_"
  "_strncpy_chk__uflow__vsnprintf_chk__vsprintf_chk_exitabortabsacceptacces"
  "sacosacosfacoshacoshfacoshlacoslalarmaligned_allocarc4randomarc4random_b"
  "ufarc4random_uniformasinasinfasinhasinhfasinhlasinlasprintfassertatanata"
  "n2atan2fatan2latanfatanhatanhfatanhlatanlatexitatofatoiatolatollbcmpbcop"
  "ybindbsearchbzerocabscabsfcabslcacoscacoshcalloccargcargfcarglcasincasin"
  "hcatancatanhcbrtcbrtfcbrtlccosccosfccoshccoslceilceilfceillcexpcexpfcexp"
  "lcimagcimagfcimaglclearerrclockclogclogfcloglclosecloselogconjconjfconjl"
  "connectcopysigncopysignfcopysignlcoscosfcoshcoshfcoshlcoslcpowcpowfcpowl"
  "cprojcprojfcprojlcrealcrealfcreallcsincsinfcsinhcsinlcsqrtcsqrtfcsqrtlct"
  "anctanfctanhctanldifftimedivdprintfdupdup2erferfcerfcferfclerfferflexecl"
  "execlpexecvexecveexecvpexitexpexp2exp2fexp2lexpfexplexpm1expm1fexpm1lfab"
  "sfabsffabslfclosefdimfdimffdimlfdopenfeofferrorfflushffsfgetcfgetposfget"
  "sfilenofloorfloorffloorlfmafmaffmalfmaxfmaxffmaxlfminfminffminlfmodfmodf"
  "fmodlfopenforkfpclassifyfprintffputcfputsfreadfreefreeaddrinfofreopenfre"
  "xpfrexpffrexplfscanffseekfseekofsetposfstatftellftelloftokfwritegai_stre"
  "rrorgetaddrinfogetcgetchargetdelimgetegidgetenvgeteuidgetgidgethostbyadd"
  "rgethostbynamegetlinegetoptgetpidgetppidgetprotobynamegetservbynamegetso"
  "ckoptgetuidgmtimehtonlhtonshypothypotfhypotlilogbilogbfilogblinet_addrin"
  "et_ntoainet_ntopinet_ptonisalnumisalphaisasciiisattyisblankiscntrlisdigi"
  "tisfiniteisgraphisinfislowerisnanisprintispunctisspaceisupperisxdigitlab"
  "sldexpldexpfldexplldivlgammalgammaflgammallistenllabslldivllrintllrintfl"
  "lrintlllroundllroundfllroundllocaltimeloglog10log10flog10llog1plog1pflog"
  "1pllog2log2flog2llogblogbflogbllogflogllongjmplrintlrintflrintllroundlro"
  "undflroundllseekmallocmblenmbstowcsmbtowcmemchrmemcmpmemcpymemmovememrch"
  "rmemsetmktimemmapmodfmodffmodflmprotectmunmapnannanfnanlnearbyintnearbyi"
  "ntfnearbyintlnextafternextafterfnextafterlntohlntohsobjc_destroyWeakobjc"
  "_loadWeakRetainedobjc_msgSendobjc_releaseobjc_retainobjc_storeStrongobjc"
  "_storeWeakopenopenlogpcloseperrorpipepopenposix_memalignpowpowfpowlprint"
  "fpthread_cancelpthread_cond_broadcastpthread_cond_destroypthread_cond_in"
  "itpthread_cond_signalpthread_cond_waitpthread_createpthread_joinpthread_"
  "mutex_destroypthread_mutex_initpthread_mutex_lockpthread_mutex_unlockput"
  "cputcharputsqsortqsort_rquick_exitraiserandreadreallocrecvrecvfromregcom"
  "pregerrorregexecregfreeremainderremainderfremainderlremoveremquoremquofr"
  "emquolrenamerewindrintrintfrintlroundroundfroundlscalbnscalbnfscalbnlsca"
  "nfsendsendtosetbufsetenvsetjmpsetsockoptsetvbufshmatshmctlshmdtshmgetshu"
  "tdownsiglongjmpsignalsignbitsinsinfsinhsinhfsinhlsinlsleepsnprintfsocket"
  "sprintfsqrtsqrtfsqrtlsrandsrandomsscanfstatstpcpystpncpystrcasecmpstrcat"
  "strchrstrcmpstrcollstrcpystrcspnstrdupstrerrorstrftimestrlenstrncasecmps"
  "trncatstrncmpstrncpystrndupstrnlenstrpbrkstrrchrstrspnstrstrstrtodstrtof"
  "strtokstrtok_rstrtolstrtoldstrtollstrtoulstrtoullstrxfrmsysconfsyslogsys"
  "temtantanftanhtanhftanhltanltgammatgammaftgammaltimetmpfiletmpnamtoascii"
  "tolowertouppertrunctruncftruncltzsetungetcunlinkunsetenvusleepvasprintfv"
  "dprintfvfprintfvfscanfvprintfvscanfvsnprintfvsprintfvsscanfwaitwaitpidwc"
  "stombswctombwrite";

// C2-004/005 (tests/decompiler/part3-c2.test.mjs): AAPCS64 complex values
// occupy two FP registers each (four argument registers for cpow). The ABI
// descriptor records the first return register, V0, as D0. Both asprintf
// and syslog have two fixed arguments with the format at index 1.
static constexpr HexCallAbiSpec kCallAbiTable[] = {
  { 0u, 5u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(24u), -1 }, // _Exit
  { 5u, 6u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(48u), -1 }, // _ZdaPv
  { 11u, 6u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(48u), -1 }, // _ZdlPv
  { 17u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(32u), -1 }, // _Znam
  { 22u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(32u), -1 }, // _Znwm
  { 27u, 7u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(48u), -1 }, // __ZdaPv
  { 34u, 7u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(48u), -1 }, // __ZdlPv
  { 41u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(32u), -1 }, // __Znam
  { 47u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(32u), -1 }, // __Znwm
  { 53u, 13u, HEX_CALL_RET_VOID, 4u, 0u, static_cast<uint8_t>(16u), -1 }, // __assert_fail
  { 66u, 13u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // __ctype_b_loc
  { 79u, 19u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // __ctype_tolower_loc
  { 98u, 19u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // __ctype_toupper_loc
  { 117u, 16u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // __errno_location
  { 133u, 13u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(43u), 2 }, // __fprintf_chk
  { 146u, 12u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(40u), -1 }, // __memcpy_chk
  { 158u, 13u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(40u), -1 }, // __memmove_chk
  { 171u, 12u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(40u), -1 }, // __memset_chk
  { 183u, 12u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(43u), 1 }, // __printf_chk
  { 195u, 14u, HEX_CALL_RET_X0, 5u, 0u, static_cast<uint8_t>(43u), 4 }, // __snprintf_chk
  { 209u, 13u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(43u), 3 }, // __sprintf_chk
  { 222u, 16u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(48u), -1 }, // __stack_chk_fail
  { 238u, 12u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // __stpcpy_chk
  { 250u, 12u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // __strcat_chk
  { 262u, 12u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // __strcpy_chk
  { 274u, 13u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(40u), -1 }, // __strncat_chk
  { 287u, 13u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(40u), -1 }, // __strncpy_chk
  { 300u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(32u), -1 }, // __uflow
  { 307u, 15u, HEX_CALL_RET_X0, 6u, 0u, static_cast<uint8_t>(8u), -1 }, // __vsnprintf_chk
  { 322u, 14u, HEX_CALL_RET_X0, 5u, 0u, static_cast<uint8_t>(8u), -1 }, // __vsprintf_chk
  { 336u, 5u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(56u), -1 }, // _exit
  { 341u, 5u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(56u), -1 }, // abort
  { 346u, 3u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // abs
  { 349u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(8u), -1 }, // accept
  { 355u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // access
  { 361u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // acos
  { 365u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // acosf
  { 370u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // acosh
  { 375u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // acoshf
  { 381u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // acoshl
  { 387u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // acosl
  { 392u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // alarm
  { 397u, 13u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(8u), -1 }, // aligned_alloc
  { 410u, 10u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(8u), -1 }, // arc4random
  { 420u, 14u, HEX_CALL_RET_VOID, 2u, 0u, static_cast<uint8_t>(8u), -1 }, // arc4random_buf
  { 434u, 18u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(8u), -1 }, // arc4random_uniform
  { 452u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // asin
  { 456u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // asinf
  { 461u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // asinh
  { 466u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // asinhf
  { 472u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // asinhl
  { 478u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // asinl
  { 483u, 8u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(11u), 1 }, // asprintf
  { 491u, 6u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(16u), -1 }, // assert
  { 497u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // atan
  { 501u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // atan2
  { 506u, 6u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // atan2f
  { 512u, 6u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // atan2l
  { 518u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // atanf
  { 523u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // atanh
  { 528u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // atanhf
  { 534u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // atanhl
  { 540u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // atanl
  { 545u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(8u), -1 }, // atexit
  { 551u, 4u, HEX_CALL_RET_D0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // atof
  { 555u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // atoi
  { 559u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // atol
  { 563u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // atoll
  { 568u, 4u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(8u), -1 }, // bcmp
  { 572u, 5u, HEX_CALL_RET_VOID, 3u, 0u, static_cast<uint8_t>(56u), -1 }, // bcopy
  { 577u, 4u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // bind
  { 581u, 7u, HEX_CALL_RET_X0, 5u, 0u, static_cast<uint8_t>(40u), -1 }, // bsearch
  { 588u, 5u, HEX_CALL_RET_VOID, 2u, 0u, static_cast<uint8_t>(56u), -1 }, // bzero
  { 593u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // cabs
  { 597u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // cabsf
  { 602u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // cabsl
  { 607u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // cacos
  { 612u, 6u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // cacosh
  { 618u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // calloc
  { 624u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // carg
  { 628u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // cargf
  { 633u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // cargl
  { 638u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // casin
  { 643u, 6u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // casinh
  { 649u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // catan
  { 654u, 6u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // catanh
  { 660u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // cbrt
  { 664u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // cbrtf
  { 669u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // cbrtl
  { 674u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // ccos
  { 678u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // ccosf
  { 683u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // ccosh
  { 688u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // ccosl
  { 693u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // ceil
  { 697u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // ceilf
  { 702u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // ceill
  { 707u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // cexp
  { 711u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // cexpf
  { 716u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // cexpl
  { 721u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // cimag
  { 726u, 6u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // cimagf
  { 732u, 6u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // cimagl
  { 738u, 8u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(56u), -1 }, // clearerr
  { 746u, 5u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // clock
  { 751u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // clog
  { 755u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // clogf
  { 760u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // clogl
  { 765u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // close
  { 770u, 8u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(16u), -1 }, // closelog
  { 778u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // conj
  { 782u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // conjf
  { 787u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // conjl
  { 792u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(8u), -1 }, // connect
  { 799u, 8u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // copysign
  { 807u, 9u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // copysignf
  { 816u, 9u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // copysignl
  { 825u, 3u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // cos
  { 828u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // cosf
  { 832u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // cosh
  { 836u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // coshf
  { 841u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // coshl
  { 846u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // cosl
  { 850u, 4u, HEX_CALL_RET_D0, 0u, 4u, static_cast<uint8_t>(8u), -1 }, // cpow
  { 854u, 5u, HEX_CALL_RET_D0, 0u, 4u, static_cast<uint8_t>(8u), -1 }, // cpowf
  { 859u, 5u, HEX_CALL_RET_D0, 0u, 4u, static_cast<uint8_t>(8u), -1 }, // cpowl
  { 864u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // cproj
  { 869u, 6u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // cprojf
  { 875u, 6u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // cprojl
  { 881u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // creal
  { 886u, 6u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // crealf
  { 892u, 6u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // creall
  { 898u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // csin
  { 902u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // csinf
  { 907u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // csinh
  { 912u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // csinl
  { 917u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // csqrt
  { 922u, 6u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // csqrtf
  { 928u, 6u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // csqrtl
  { 934u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // ctan
  { 938u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // ctanf
  { 943u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // ctanh
  { 948u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // ctanl
  { 953u, 8u, HEX_CALL_RET_D0, 2u, 0u, static_cast<uint8_t>(8u), -1 }, // difftime
  { 961u, 3u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(8u), -1 }, // div
  { 964u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(43u), 1 }, // dprintf
  { 971u, 3u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // dup
  { 974u, 4u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // dup2
  { 978u, 3u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // erf
  { 981u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // erfc
  { 985u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // erfcf
  { 990u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // erfcl
  { 995u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // erff
  { 999u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // erfl
  { 1003u, 5u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(9u), -1 }, // execl
  { 1008u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(9u), -1 }, // execlp
  { 1014u, 5u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // execv
  { 1019u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // execve
  { 1025u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // execvp
  { 1031u, 4u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(56u), -1 }, // exit
  { 1035u, 3u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // exp
  { 1038u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // exp2
  { 1042u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // exp2f
  { 1047u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // exp2l
  { 1052u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // expf
  { 1056u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // expl
  { 1060u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // expm1
  { 1065u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // expm1f
  { 1071u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // expm1l
  { 1077u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // fabs
  { 1081u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // fabsf
  { 1086u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // fabsl
  { 1091u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // fclose
  { 1097u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // fdim
  { 1101u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // fdimf
  { 1106u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // fdiml
  { 1111u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // fdopen
  { 1117u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // feof
  { 1121u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // ferror
  { 1127u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // fflush
  { 1133u, 3u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(8u), -1 }, // ffs
  { 1136u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // fgetc
  { 1141u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(8u), -1 }, // fgetpos
  { 1148u, 5u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // fgets
  { 1153u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // fileno
  { 1159u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // floor
  { 1164u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // floorf
  { 1170u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // floorl
  { 1176u, 3u, HEX_CALL_RET_D0, 0u, 3u, static_cast<uint8_t>(40u), -1 }, // fma
  { 1179u, 4u, HEX_CALL_RET_D0, 0u, 3u, static_cast<uint8_t>(8u), -1 }, // fmaf
  { 1183u, 4u, HEX_CALL_RET_D0, 0u, 3u, static_cast<uint8_t>(8u), -1 }, // fmal
  { 1187u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // fmax
  { 1191u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // fmaxf
  { 1196u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // fmaxl
  { 1201u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // fmin
  { 1205u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // fminf
  { 1210u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // fminl
  { 1215u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // fmod
  { 1219u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // fmodf
  { 1224u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // fmodl
  { 1229u, 5u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // fopen
  { 1234u, 4u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // fork
  { 1238u, 10u, HEX_CALL_RET_X0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // fpclassify
  { 1248u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(43u), 1 }, // fprintf
  { 1255u, 5u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // fputc
  { 1260u, 5u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // fputs
  { 1265u, 5u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(40u), -1 }, // fread
  { 1270u, 4u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(56u), -1 }, // free
  { 1274u, 12u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(24u), -1 }, // freeaddrinfo
  { 1286u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // freopen
  { 1293u, 5u, HEX_CALL_RET_D0, 1u, 1u, static_cast<uint8_t>(8u), -1 }, // frexp
  { 1298u, 6u, HEX_CALL_RET_D0, 1u, 1u, static_cast<uint8_t>(8u), -1 }, // frexpf
  { 1304u, 6u, HEX_CALL_RET_D0, 1u, 1u, static_cast<uint8_t>(8u), -1 }, // frexpl
  { 1310u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(45u), 1 }, // fscanf
  { 1316u, 5u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // fseek
  { 1321u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // fseeko
  { 1327u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(8u), -1 }, // fsetpos
  { 1334u, 5u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // fstat
  { 1339u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // ftell
  { 1344u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // ftello
  { 1350u, 4u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // ftok
  { 1354u, 6u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(40u), -1 }, // fwrite
  { 1360u, 12u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(8u), -1 }, // gai_strerror
  { 1372u, 11u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(8u), -1 }, // getaddrinfo
  { 1383u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // getc
  { 1387u, 7u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // getchar
  { 1394u, 8u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(8u), -1 }, // getdelim
  { 1402u, 7u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // getegid
  { 1409u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // getenv
  { 1415u, 7u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // geteuid
  { 1422u, 6u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // getgid
  { 1428u, 13u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(8u), -1 }, // gethostbyaddr
  { 1441u, 13u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(8u), -1 }, // gethostbyname
  { 1454u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(8u), -1 }, // getline
  { 1461u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(8u), -1 }, // getopt
  { 1467u, 6u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // getpid
  { 1473u, 7u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // getppid
  { 1480u, 14u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(8u), -1 }, // getprotobyname
  { 1494u, 13u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(8u), -1 }, // getservbyname
  { 1507u, 10u, HEX_CALL_RET_X0, 5u, 0u, static_cast<uint8_t>(8u), -1 }, // getsockopt
  { 1517u, 6u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // getuid
  { 1523u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(8u), -1 }, // gmtime
  { 1529u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // htonl
  { 1534u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // htons
  { 1539u, 5u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // hypot
  { 1544u, 6u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // hypotf
  { 1550u, 6u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // hypotl
  { 1556u, 5u, HEX_CALL_RET_X0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // ilogb
  { 1561u, 6u, HEX_CALL_RET_X0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // ilogbf
  { 1567u, 6u, HEX_CALL_RET_X0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // ilogbl
  { 1573u, 9u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(8u), -1 }, // inet_addr
  { 1582u, 9u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(8u), -1 }, // inet_ntoa
  { 1591u, 9u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(8u), -1 }, // inet_ntop
  { 1600u, 9u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(8u), -1 }, // inet_pton
  { 1609u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // isalnum
  { 1616u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // isalpha
  { 1623u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(8u), -1 }, // isascii
  { 1630u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // isatty
  { 1636u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // isblank
  { 1643u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // iscntrl
  { 1650u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // isdigit
  { 1657u, 8u, HEX_CALL_RET_X0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // isfinite
  { 1665u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // isgraph
  { 1672u, 5u, HEX_CALL_RET_X0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // isinf
  { 1677u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // islower
  { 1684u, 5u, HEX_CALL_RET_X0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // isnan
  { 1689u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // isprint
  { 1696u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // ispunct
  { 1703u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // isspace
  { 1710u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // isupper
  { 1717u, 8u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // isxdigit
  { 1725u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // labs
  { 1729u, 5u, HEX_CALL_RET_D0, 1u, 1u, static_cast<uint8_t>(40u), -1 }, // ldexp
  { 1734u, 6u, HEX_CALL_RET_D0, 1u, 1u, static_cast<uint8_t>(8u), -1 }, // ldexpf
  { 1740u, 6u, HEX_CALL_RET_D0, 1u, 1u, static_cast<uint8_t>(8u), -1 }, // ldexpl
  { 1746u, 4u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(8u), -1 }, // ldiv
  { 1750u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // lgamma
  { 1756u, 7u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // lgammaf
  { 1763u, 7u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // lgammal
  { 1770u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // listen
  { 1776u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // llabs
  { 1781u, 5u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(8u), -1 }, // lldiv
  { 1786u, 6u, HEX_CALL_RET_X0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // llrint
  { 1792u, 7u, HEX_CALL_RET_X0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // llrintf
  { 1799u, 7u, HEX_CALL_RET_X0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // llrintl
  { 1806u, 7u, HEX_CALL_RET_X0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // llround
  { 1813u, 8u, HEX_CALL_RET_X0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // llroundf
  { 1821u, 8u, HEX_CALL_RET_X0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // llroundl
  { 1829u, 9u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(8u), -1 }, // localtime
  { 1838u, 3u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // log
  { 1841u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // log10
  { 1846u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // log10f
  { 1852u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // log10l
  { 1858u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // log1p
  { 1863u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // log1pf
  { 1869u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // log1pl
  { 1875u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // log2
  { 1879u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // log2f
  { 1884u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // log2l
  { 1889u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // logb
  { 1893u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // logbf
  { 1898u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // logbl
  { 1903u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // logf
  { 1907u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // logl
  { 1911u, 7u, HEX_CALL_RET_VOID, 2u, 0u, static_cast<uint8_t>(24u), -1 }, // longjmp
  { 1918u, 5u, HEX_CALL_RET_X0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // lrint
  { 1923u, 6u, HEX_CALL_RET_X0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // lrintf
  { 1929u, 6u, HEX_CALL_RET_X0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // lrintl
  { 1935u, 6u, HEX_CALL_RET_X0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // lround
  { 1941u, 7u, HEX_CALL_RET_X0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // lroundf
  { 1948u, 7u, HEX_CALL_RET_X0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // lroundl
  { 1955u, 5u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // lseek
  { 1960u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // malloc
  { 1966u, 5u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(8u), -1 }, // mblen
  { 1971u, 8u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(8u), -1 }, // mbstowcs
  { 1979u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(8u), -1 }, // mbtowc
  { 1985u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // memchr
  { 1991u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // memcmp
  { 1997u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // memcpy
  { 2003u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // memmove
  { 2010u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(8u), -1 }, // memrchr
  { 2017u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // memset
  { 2023u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(8u), -1 }, // mktime
  { 2029u, 4u, HEX_CALL_RET_X0, 6u, 0u, static_cast<uint8_t>(40u), -1 }, // mmap
  { 2033u, 4u, HEX_CALL_RET_D0, 1u, 1u, static_cast<uint8_t>(8u), -1 }, // modf
  { 2037u, 5u, HEX_CALL_RET_D0, 1u, 1u, static_cast<uint8_t>(8u), -1 }, // modff
  { 2042u, 5u, HEX_CALL_RET_D0, 1u, 1u, static_cast<uint8_t>(8u), -1 }, // modfl
  { 2047u, 8u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // mprotect
  { 2055u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // munmap
  { 2061u, 3u, HEX_CALL_RET_D0, 1u, 0u, static_cast<uint8_t>(8u), -1 }, // nan
  { 2064u, 4u, HEX_CALL_RET_D0, 1u, 0u, static_cast<uint8_t>(8u), -1 }, // nanf
  { 2068u, 4u, HEX_CALL_RET_D0, 1u, 0u, static_cast<uint8_t>(8u), -1 }, // nanl
  { 2072u, 9u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // nearbyint
  { 2081u, 10u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // nearbyintf
  { 2091u, 10u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // nearbyintl
  { 2101u, 9u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // nextafter
  { 2110u, 10u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // nextafterf
  { 2120u, 10u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // nextafterl
  { 2130u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // ntohl
  { 2135u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // ntohs
  { 2140u, 16u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(48u), -1 }, // objc_destroyWeak
  { 2156u, 21u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(32u), -1 }, // objc_loadWeakRetained
  { 2177u, 12u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(33u), -1 }, // objc_msgSend
  { 2189u, 12u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(48u), -1 }, // objc_release
  { 2201u, 11u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(32u), -1 }, // objc_retain
  { 2212u, 16u, HEX_CALL_RET_VOID, 2u, 0u, static_cast<uint8_t>(48u), -1 }, // objc_storeStrong
  { 2228u, 14u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(32u), -1 }, // objc_storeWeak
  { 2242u, 4u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(9u), -1 }, // open
  { 2246u, 7u, HEX_CALL_RET_VOID, 3u, 0u, static_cast<uint8_t>(16u), -1 }, // openlog
  { 2253u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // pclose
  { 2259u, 6u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(56u), -1 }, // perror
  { 2265u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // pipe
  { 2269u, 5u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // popen
  { 2274u, 14u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(8u), -1 }, // posix_memalign
  { 2288u, 3u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // pow
  { 2291u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // powf
  { 2295u, 4u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // powl
  { 2299u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(43u), 0 }, // printf
  { 2305u, 14u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // pthread_cancel
  { 2319u, 22u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // pthread_cond_broadcast
  { 2341u, 20u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // pthread_cond_destroy
  { 2361u, 17u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // pthread_cond_init
  { 2378u, 19u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // pthread_cond_signal
  { 2397u, 17u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // pthread_cond_wait
  { 2414u, 14u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(40u), -1 }, // pthread_create
  { 2428u, 12u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // pthread_join
  { 2440u, 21u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // pthread_mutex_destroy
  { 2461u, 18u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // pthread_mutex_init
  { 2479u, 18u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // pthread_mutex_lock
  { 2497u, 20u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // pthread_mutex_unlock
  { 2517u, 4u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(8u), -1 }, // putc
  { 2521u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // putchar
  { 2528u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // puts
  { 2532u, 5u, HEX_CALL_RET_VOID, 4u, 0u, static_cast<uint8_t>(56u), -1 }, // qsort
  { 2537u, 7u, HEX_CALL_RET_VOID, 5u, 0u, static_cast<uint8_t>(24u), -1 }, // qsort_r
  { 2544u, 10u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(24u), -1 }, // quick_exit
  { 2554u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // raise
  { 2559u, 4u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // rand
  { 2563u, 4u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // read
  { 2567u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // realloc
  { 2574u, 4u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(8u), -1 }, // recv
  { 2578u, 8u, HEX_CALL_RET_X0, 6u, 0u, static_cast<uint8_t>(8u), -1 }, // recvfrom
  { 2586u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // regcomp
  { 2593u, 8u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(40u), -1 }, // regerror
  { 2601u, 7u, HEX_CALL_RET_X0, 5u, 0u, static_cast<uint8_t>(40u), -1 }, // regexec
  { 2608u, 7u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(56u), -1 }, // regfree
  { 2615u, 9u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(40u), -1 }, // remainder
  { 2624u, 10u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // remainderf
  { 2634u, 10u, HEX_CALL_RET_D0, 0u, 2u, static_cast<uint8_t>(8u), -1 }, // remainderl
  { 2644u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // remove
  { 2650u, 6u, HEX_CALL_RET_D0, 1u, 2u, static_cast<uint8_t>(8u), -1 }, // remquo
  { 2656u, 7u, HEX_CALL_RET_D0, 1u, 2u, static_cast<uint8_t>(8u), -1 }, // remquof
  { 2663u, 7u, HEX_CALL_RET_D0, 1u, 2u, static_cast<uint8_t>(8u), -1 }, // remquol
  { 2670u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // rename
  { 2676u, 6u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(56u), -1 }, // rewind
  { 2682u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // rint
  { 2686u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // rintf
  { 2691u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // rintl
  { 2696u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // round
  { 2701u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // roundf
  { 2707u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // roundl
  { 2713u, 6u, HEX_CALL_RET_D0, 1u, 1u, static_cast<uint8_t>(8u), -1 }, // scalbn
  { 2719u, 7u, HEX_CALL_RET_D0, 1u, 1u, static_cast<uint8_t>(8u), -1 }, // scalbnf
  { 2726u, 7u, HEX_CALL_RET_D0, 1u, 1u, static_cast<uint8_t>(8u), -1 }, // scalbnl
  { 2733u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(45u), 0 }, // scanf
  { 2738u, 4u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(8u), -1 }, // send
  { 2742u, 6u, HEX_CALL_RET_X0, 6u, 0u, static_cast<uint8_t>(8u), -1 }, // sendto
  { 2748u, 6u, HEX_CALL_RET_VOID, 2u, 0u, static_cast<uint8_t>(56u), -1 }, // setbuf
  { 2754u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(8u), -1 }, // setenv
  { 2760u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(8u), -1 }, // setjmp
  { 2766u, 10u, HEX_CALL_RET_X0, 5u, 0u, static_cast<uint8_t>(40u), -1 }, // setsockopt
  { 2776u, 7u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(40u), -1 }, // setvbuf
  { 2783u, 5u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // shmat
  { 2788u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // shmctl
  { 2794u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // shmdt
  { 2799u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // shmget
  { 2805u, 8u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(8u), -1 }, // shutdown
  { 2813u, 10u, HEX_CALL_RET_VOID, 2u, 0u, static_cast<uint8_t>(24u), -1 }, // siglongjmp
  { 2823u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // signal
  { 2829u, 7u, HEX_CALL_RET_X0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // signbit
  { 2836u, 3u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // sin
  { 2839u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // sinf
  { 2843u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // sinh
  { 2847u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // sinhf
  { 2852u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // sinhl
  { 2857u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // sinl
  { 2861u, 5u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // sleep
  { 2866u, 8u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(43u), 2 }, // snprintf
  { 2874u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // socket
  { 2880u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(43u), 1 }, // sprintf
  { 2887u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // sqrt
  { 2891u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // sqrtf
  { 2896u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // sqrtl
  { 2901u, 5u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(56u), -1 }, // srand
  { 2906u, 7u, HEX_CALL_RET_VOID, 1u, 0u, static_cast<uint8_t>(16u), -1 }, // srandom
  { 2913u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(45u), 1 }, // sscanf
  { 2919u, 4u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // stat
  { 2923u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // stpcpy
  { 2929u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(8u), -1 }, // stpncpy
  { 2936u, 10u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strcasecmp
  { 2946u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strcat
  { 2952u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strchr
  { 2958u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strcmp
  { 2964u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(8u), -1 }, // strcoll
  { 2971u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strcpy
  { 2977u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strcspn
  { 2984u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // strdup
  { 2990u, 8u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(8u), -1 }, // strerror
  { 2998u, 8u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(8u), -1 }, // strftime
  { 3006u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // strlen
  { 3012u, 11u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // strncasecmp
  { 3023u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // strncat
  { 3030u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // strncmp
  { 3037u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // strncpy
  { 3044u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strndup
  { 3051u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strnlen
  { 3058u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strpbrk
  { 3065u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strrchr
  { 3072u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strspn
  { 3078u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strstr
  { 3084u, 6u, HEX_CALL_RET_D0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strtod
  { 3090u, 6u, HEX_CALL_RET_D0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strtof
  { 3096u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // strtok
  { 3102u, 8u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // strtok_r
  { 3110u, 6u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // strtol
  { 3116u, 7u, HEX_CALL_RET_D0, 2u, 0u, static_cast<uint8_t>(8u), -1 }, // strtold
  { 3123u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // strtoll
  { 3130u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // strtoul
  { 3137u, 8u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // strtoull
  { 3145u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(8u), -1 }, // strxfrm
  { 3152u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // sysconf
  { 3159u, 6u, HEX_CALL_RET_VOID, 2u, 0u, static_cast<uint8_t>(19u), 1 }, // syslog
  { 3165u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(8u), -1 }, // system
  { 3171u, 3u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // tan
  { 3174u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // tanf
  { 3178u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // tanh
  { 3182u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // tanhf
  { 3187u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // tanhl
  { 3192u, 4u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // tanl
  { 3196u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // tgamma
  { 3202u, 7u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // tgammaf
  { 3209u, 7u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // tgammal
  { 3216u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // time
  { 3220u, 7u, HEX_CALL_RET_X0, 0u, 0u, static_cast<uint8_t>(40u), -1 }, // tmpfile
  { 3227u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(8u), -1 }, // tmpnam
  { 3233u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(8u), -1 }, // toascii
  { 3240u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // tolower
  { 3247u, 7u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // toupper
  { 3254u, 5u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // trunc
  { 3259u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(40u), -1 }, // truncf
  { 3265u, 6u, HEX_CALL_RET_D0, 0u, 1u, static_cast<uint8_t>(8u), -1 }, // truncl
  { 3271u, 5u, HEX_CALL_RET_VOID, 0u, 0u, static_cast<uint8_t>(16u), -1 }, // tzset
  { 3276u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // ungetc
  { 3282u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // unlink
  { 3288u, 8u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(8u), -1 }, // unsetenv
  { 3296u, 6u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // usleep
  { 3302u, 9u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(8u), -1 }, // vasprintf
  { 3311u, 8u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(8u), -1 }, // vdprintf
  { 3319u, 8u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(8u), -1 }, // vfprintf
  { 3327u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(8u), -1 }, // vfscanf
  { 3334u, 7u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(40u), -1 }, // vprintf
  { 3341u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(8u), -1 }, // vscanf
  { 3347u, 9u, HEX_CALL_RET_X0, 4u, 0u, static_cast<uint8_t>(8u), -1 }, // vsnprintf
  { 3356u, 8u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(8u), -1 }, // vsprintf
  { 3364u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(8u), -1 }, // vsscanf
  { 3371u, 4u, HEX_CALL_RET_X0, 1u, 0u, static_cast<uint8_t>(40u), -1 }, // wait
  { 3375u, 7u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // waitpid
  { 3382u, 8u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(8u), -1 }, // wcstombs
  { 3390u, 6u, HEX_CALL_RET_X0, 2u, 0u, static_cast<uint8_t>(8u), -1 }, // wctomb
  { 3396u, 5u, HEX_CALL_RET_X0, 3u, 0u, static_cast<uint8_t>(40u), -1 }, // write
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

// Consume one non-ASCII UTF-8 scalar. Reject malformed names before
// inferring a selector stub, since that inference removes x1 from the ABI.
bool selector_scalar(const char* s, uint32_t n, uint32_t& p, bool first) noexcept {
  const auto lead = static_cast<unsigned char>(s[p]);
  if (lead < 0xc2 || lead > 0xf4) return false;
  const unsigned count = lead < 0xe0 ? 1 : lead < 0xf0 ? 2 : 3;
  if (n - p <= count) return false;
  uint32_t cp = lead & (0x3fu >> count);
  for (unsigned i = 0; i < count; ++i) {
    const auto next = static_cast<unsigned char>(s[++p]);
    if ((next & 0xc0u) != 0x80u) return false;
    cp = (cp << 6) | (next & 0x3fu);
  }
  if ((count == 2 && cp < 0x800) || (count == 3 && cp < 0x10000) ||
      (cp >= 0xd800 && cp <= 0xdfff) || cp > 0x10ffff) return false;
  uint32_t lo = 0, hi = sizeof(kSelectorClasses) / sizeof(kSelectorClasses[0]);
  while (lo + 1 < hi) {
    const uint32_t mid = (lo + hi) / 2;
    if ((kSelectorClasses[mid] >> 2) <= cp) lo = mid;
    else hi = mid;
  }
  return (kSelectorClasses[lo] & 3u) >= (first ? 2u : 1u);
}

bool is_objc_msgsend_stub(const char* s, uint32_t slen) noexcept {
  uint32_t p = 0u;
  if (p < slen && s[p] == '_') ++p;
  if (!starts_with(s + p, slen - p, "objc_msgSend", 12u)) return false;
  p += 12u;
  if (starts_with(s + p, slen - p, "Super2", 6u)) p += 6u;
  else if (starts_with(s + p, slen - p, "Super", 5u)) p += 5u;
  // C2-CAND-001 (tests/decompiler/part3-c2.test.mjs): a Mach-O selector
  // stub needs a selector, and never has an ELF @GLIBC version suffix.
  if (p == slen || s[p] != '$' || p + 1u == slen) return false;
  // #10201 (part3-c2.test.mjs): foo-bar must not discard x1, even
  // for direct WASM callers. Match isObjcMsgSendStubName.
  const uint32_t start = ++p;
  for (; p < slen; ++p) {
    const unsigned char ch = static_cast<unsigned char>(s[p]);
    if (ch >= 0x80u) {
      if (!selector_scalar(s, slen, p, p == start || s[p - 1u] == ':')) return false;
      continue;
    }
    if (ch == '_' || (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z')) continue;
    if (ch >= '0' && ch <= '9' && p != start && s[p - 1u] != ':') continue;
    if (ch == ':' && s[slen - 1u] == ':') continue;
    return false;
  }
  return true;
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

  const uint32_t stub_prefix = starts_with(s, slen, "imp___stubs__", 13u) ? 13u : 0u;
  if (is_objc_msgsend_stub(s + stub_prefix, slen - stub_prefix)) {
    out_spec->name_off = 0xFFFFu;
    out_spec->name_len = 0u;
    out_spec->ret_kind = HEX_CALL_RET_X0;
    out_spec->fixed_int_args = 1u; // caller supplies x0, stub materializes _cmd in x1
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
