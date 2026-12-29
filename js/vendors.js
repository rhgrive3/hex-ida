/*
 * 「そのクラスは、このアプリが書いたものか。それとも組み込んだ SDK か」。
 *
 * 現代のモバイルゲームには、広告・計測・課金の SDK が 10 個も 20 個も入っている。
 * そして困ったことに、**名前が残っているのはたいてい SDK のほうだけ**になる。
 * ゲーム本体が C++（Cocos2d-x / Unity）で書かれていると、Objective-C のクラス表に
 * 出てくるのは広告 SDK ばかりで、ゲームのクラスは 1 つも載らない。
 *
 * この状態で「所持金はどこ？」と名前で探すと、こうなる:
 *
 *     LPMReward._amount          … 89.6% 確からしい
 *
 * これは LevelPlay（広告 SDK）の「動画を見た報酬の数」であって、
 * ゲームの所持金ではない。名前だけを見ると完璧に一致しているので、
 * 何もしないと **自信満々で間違える**。黙って外すのがいちばん危ない。
 *
 * そこでここでは「そのクラスがどのライブラリのものか」を先に決める。
 * 決め方は 2 段階:
 *
 *   1. 誰が見ても分かる名前で当てる（ironsource / applovin / vungle …）。
 *   2. 1 で当たったクラスの **接頭辞を、このバイナリ自身から学ぶ**。
 *      `ISBannerAdapter` が IronSource だと分かれば、`IS` で始まる 200 個の
 *      クラスもまとめて IronSource だと分かる。表に無い SDK にも効く。
 *
 * 日本語は作らない。返すのは分類だけ。
 */

/*
 * 見ればそれと分かる名前。ここに挙げたものは、ゲーム本体のクラス名としては
 * まず使われない（"vungle" という名前の自作クラスを書く人はいない）。
 */
import { vendorBatch, trainVendors } from './analysis/auto-rank-vendors.js';
import { isGraphicsGoal, isRuntimeGoal } from './goals.js';

const TWO_CHAR_CORROBORATION_PATTERNS = [
    { vendor: 'AppLovin MAX', re: /^_?MA(?:Banner|Rewarded|Interstitial|Native|AppOpen|Ad(?:[A-Z]|$|View|Format|Info|Error|Load)?|Sdk|Mediation|Adapter|Error)/ },
    { vendor: 'Helpshift', re: /^_?HS(?:Chat|SDK|Session|Support|Core|FAQ|Conversation|Campaigns?|Api|Config|User)/ },
  ];
// #10241 (tests/vendors-cpp-libs.test.mjs): std::vector<int>::push_back
// is foldable and can influence ranking, but is not a third-party vendor.
const CXX_STDLIB = { vendor: 'C++ std', kind: 'stdlib', re: /^_?(?:_ZN?K?St|_ZSt|_ZNKSt|__cxa_|__gxx_|__cxxabiv1|_Unwind_|__clang_|__ubsan_|__asan_)|^(?:std::|__cxxabiv1::|__gnu_cxx::|operator (?:new|delete)\b)/ };

export function standardLibraryOf(name, owner, bareNamespace = false) {
  if (!CXX_STDLIB.re.test(name) && !(bareNamespace && name === 'std')) return null;
  return { vendor:CXX_STDLIB.vendor, kind:CXX_STDLIB.kind, confidence:'high', via:'name', owner };
}

const RANK_PATTERNS = [
  { vendor: 'IronSource LevelPlay', kind: 'ads', re: /levelplay|LPM_AD_FORMAT_|\bLPM[A-Z]/i },
  { vendor: 'IronSource', kind: 'ads', re: /ironsource|supersonic|IS_AD_UNIT_|\bIS(?:Prog|Banner|Rewarded|Interstitial|Adapter|Mediation|DemandOnly|Expired)[A-Z]/i },
  { vendor: 'Apple Swift/Foundation', kind: 'system', re: /^_?\$s(?:10Foundation|7SwiftUI|5UIKit|12CoreGraphics|7Combine|10ObjectiveC|8Dispatch|So\d+|ST|s\d+)/, textRe: /NSFoundation|SwiftUI/i },
  { vendor: 'Abseil', kind: 'system', re: /\babsl::|\babsl_|low_level_alloc/i },
  { vendor: 'Apple Security', kind: 'crypto', re: /^_+Sec(?:Key|Trust|Item|Random|Certificate|Policy)/ },
  { vendor: 'Crypto++', kind: 'crypto', re: /\bCryptoPP::/ },
  { vendor: 'Apple StoreKit', kind: 'purchase', re: /^_?\$s8StoreKit|^_+SK(?:Payment|Product|Receipt|Storefront|Store)/ },
  { vendor: 'AppLovin', kind: 'ads', re: /applovin|\bmax(mediation|adview|reward)/i },
  { vendor: 'AppLovin MAX', kind: 'ads', re: /^_?MA(?:Banner|Rewarded|Interstitial|AppOpen|NativeAd|AdView|AdFormat|AdLoader|Mediation)\w*/, textRe: /applovin\s*max/i },
  /* Meta's FB-prefixed ad classes (FBInterstitialAd, FBAdView …) must not fall into the generic `interstitialad` rule below. */
  { vendor: 'Meta Audience Network', kind: 'ads', re: /^_?FB(?:Ad[A-Z]|NativeAd|NativeBannerAd|InterstitialAd|RewardedVideoAd|RewardedInterstitialAd|MediaView|AudienceNetwork)/ },
  { vendor: 'Google Mobile Ads', kind: 'ads', re: /admob|googlemobileads|gadmob|interstitialad|\bgad(?:rewarded|interstitial|banner|native|appopen|ad[a-z])/i, textRe: /admob|googlemobileads|gadmob/i },
  { vendor: 'Google Mobile Ads', kind: 'ads', re: /\bGAD(?:Ad[A-Z]|Rewarded|Interstitial|Banner|Native|AppOpen|MobileAds|Request)/ },
  { vendor: 'Unity Ads', kind: 'ads', re: /unityads|unityservices|unityanalytics/i },
  { vendor: 'Vungle', kind: 'ads', re: /vungle|liftoff/i },
  { vendor: 'Tapjoy', kind: 'ads', re: /tapjoy/i },
  { vendor: 'AdColony', kind: 'ads', re: /adcolony/i },
  { vendor: 'Chartboost', kind: 'ads', re: /chartboost/i },
  { vendor: 'Mintegral', kind: 'ads', re: /mintegral|mtgsdk/i },
  { vendor: 'Pangle', kind: 'ads', re: /pangle|bytedance|pangrowth/i },
  // PAG_AFURLSessionManager is Pangle's own copy of a network library. It must
  // not reach the AFNetworking rule below (REG-OWN-CODE-FIRST).
  { vendor: 'Pangle', kind: 'ads', re: /^_?PAG_[A-Z]/ },
  { vendor: 'Pangle', kind: 'ads', re: /\bPAG(?:Ad|App|Banner|Interstitial|Rewarded|Native|Open|Video|Sdk|Config|Logo)(?:[A-Z]|\b)/ },
  { vendor: 'InMobi', kind: 'ads', re: /inmobi/i },
  { vendor: 'Fyber', kind: 'ads', re: /fyber|digitalturbine/i },
  { vendor: 'Smaato', kind: 'ads', re: /smaato/i },
  { vendor: 'PubMatic', kind: 'ads', re: /pubmatic|openwrap/i },
  { vendor: 'PubMatic', kind: 'ads', re: /\bPOB(?:Location|Banner|Ad|Bid|Interstitial|Rewarded|Monitor|Manager|Looper|Vast|Video|Native|Audio|Resizable)(?:[A-Z]|\b)/ },
  { vendor: 'Moloco', kind: 'ads', re: /moloco/i },
  { vendor: 'BidMachine', kind: 'ads', re: /bidmachine/i },
  { vendor: 'Ogury', kind: 'ads', re: /ogury/i },
  { vendor: 'Criteo', kind: 'ads', re: /criteo/i },
  { vendor: 'Meta Audience Network', kind: 'ads', re: /audiencenetwork|fbaudience|fbnativead|fbadwebkit/i },
  { vendor: 'Yandex Ads', kind: 'ads', re: /yandexmobileads/i },
  { vendor: 'FiveAd', kind: 'ads', re: /fivead/i },
  { vendor: 'FiveAd', kind: 'ads', re: /\bFAD(?:Ad|Beacon|Global|Http|Loaded|FullScreen|PartialCache|Timer|Video|Custom|Interstitial|Config)(?:[A-Z]|\b)/ },

  // #10174: keep the exact Adjust class (audit-track-6 T6-P1-4) without
  // learning ADJMatrix as an SDK or treating "Adjust volume" as SDK text.
  { vendor: 'Adjust', kind: 'analytics', re: /^_*Adjust$|\badjust(?:sdk|attribution|event|config|tracker)\b/i, textRe: /\badjust(?:sdk|attribution|event|config|tracker)\b|adjust\.com|com\.adjust\./i },
  // A bare ADJ prefix also occurs in ordinary app classes (e.g. ADJMatrix).
  { vendor: 'Adjust', kind: 'analytics', re: /^_*ADJ(?:ActivityHandler|AdRevenue|Attribution|Config|Deeplink|Event|LinkResolution|PackageBuilder|PackageHandler|PurchaseVerification|Session|Subscription|Tracker)(?=[^A-Za-z0-9]|$)/, textRe: /\badjust(?:sdk|attribution|event|config|tracker)\b|adjust\.com|com\.adjust\./i },
  { vendor: 'AppsFlyer', kind: 'analytics', re: /appsflyer/i },
  { vendor: 'Branch', kind: 'analytics', re: /branchsdk|branchuniversal/i },
  { vendor: 'Singular', kind: 'analytics', re: /singularsdk/i },
  { vendor: 'Kochava', kind: 'analytics', re: /kochava/i },
  { vendor: 'Tenjin', kind: 'analytics', re: /tenjin/i },
  { vendor: 'Amplitude', kind: 'analytics', re: /amplitude(?:sdk|analytics|client|ios|android|::)|^_?AMP[A-Z]/i, textRe: /amplitude(?:\.com|[\s._-]?(?:sdk|analytics|client|api|event|ios|android))|com\.amplitude\./i },
  { vendor: 'Mixpanel', kind: 'analytics', re: /mixpanel/i },
  { vendor: 'GameAnalytics', kind: 'analytics', re: /gameanalytics/i },
  { vendor: 'Flurry', kind: 'analytics', re: /flurry(?:sdk|analytics|session|agent|ad|::)|^_?Flurry(?:[A-Z]|$)/i, textRe: /flurry(?:\.com|[\s._-]?(?:sdk|analytics|session|agent|ad))|com\.flurry\./i },
  { vendor: 'Adobe', kind: 'analytics', re: /adobemobile|adbmobile/i },
  { vendor: 'Firebase', kind: 'analytics', re: /firebase|\bfirapp\b|firanalytics|googleutilities|googledatatransport/i },
  { vendor: 'Crashlytics', kind: 'analytics', re: /crashlytics/i },
  { vendor: 'Sentry', kind: 'analytics', re: /sentrysdk|sentryclient/i },
  { vendor: 'Bugsnag', kind: 'analytics', re: /bugsnag/i },

  { vendor: 'Braze', kind: 'marketing', re: /\bappboy\b|brazekit/i },
  { vendor: 'Leanplum', kind: 'marketing', re: /leanplum/i },
  { vendor: 'Swrve', kind: 'marketing', re: /swrve/i },
  { vendor: 'OneSignal', kind: 'marketing', re: /onesignal/i },
  { vendor: 'Helpshift', kind: 'support', re: /helpshift/i },
  { vendor: 'Helpshift', kind: 'support', re: /^_?HS(?:SDK|Chat|Support|Campaigns|Faq|Conversation)\w*/, textRe: /helpshift/i },
  { vendor: 'Zendesk', kind: 'support', re: /zendesk/i },

  { vendor: 'Google App Check', kind: 'library', re: /^_?GAC(?:AppCheck|AppAttest|DeviceCheck|URLSession)/ },
  { vendor: 'Google Sign-In', kind: 'library', re: /^_?GID(?:SignIn|GoogleUser|Authentication|Callback|EMM|Profile|Token|Configuration)/ },
  { vendor: 'Google Toolbox', kind: 'library', re: /gtmsession|gtmapp|googletoolbox/i },
  { vendor: 'AppAuth', kind: 'library', re: /^_?OID(?:Authorization|Token|EndSession|Registration|ServiceConfiguration|ServiceDiscovery|ExternalUserAgent|Auth(?:State|Session))/ },
  { vendor: 'Protocol Buffers', kind: 'library', re: /swiftprotobuf|google_protobuf/i },
  { vendor: 'Protocol Buffers', kind: 'library', re: /\bgoogle::protobuf\b|_ZN6google8protobuf|(?:^_?|\b)upb_/ },
  { vendor: 'AFNetworking', kind: 'library', re: /afnetworking|afhttp|afurl/i },
  { vendor: 'Alamofire', kind: 'library', re: /alamofire/i },
  { vendor: 'Realm', kind: 'library', re: /realmswift|rlmobject/i },

  /* C++ 標準ライブラリ / ABI ランタイム */
  CXX_STDLIB,
  /* 非衝突 C/C++ サードパーティライブラリ */
  // REG-SHARED-POINTER-OWNER (tests/goal-own-code.test.mjs): Boost's smart pointers
  // are compiled into the application's functions. The control block
  // sp_counted_impl_p<NetRouterAdministratorLogin> and the assertion text of
  // shared_ptr<T>::operator->() made glob2's own YOGLoginScreen "Boost" code.
  { vendor: 'Boost', kind: 'library', re: /\bboost::(?!detail(?:$|::(?:$|sp_))|(?:shared|scoped|weak|intrusive)_ptr\b)|_ZN5boost(?!6detail\d+sp_)/ },
  { vendor: 'FFmpeg', kind: 'library', re: /\blibav[a-z]*\b|^_?(?:av(?:codec|format|filter|util|io|packet|frame|dict|opt|log|pix|sample|hw|buf|mem)_|sws_|swr_|swri_)/ },
  { vendor: 'Qt', kind: 'library', re: /\b(?:QtCore|QtGui|QtWidgets|QtNetwork|QCoreApplication|QWidget|QSaveFile|QAbstract\w+|QXmlStream\w+|QIOS[A-Z][a-z]\w*|QUI[A-Z][a-z]\w*)\b|\bQtPrivate::/ },
  { vendor: 'SDL', kind: 'library', re: /^_?(?:SDL_|HIDAPI_)/ },
  { vendor: 'FreeType', kind: 'library', re: /^_?FTC?_/ },
  { vendor: 'SQLite', kind: 'library', re: /^_?sqlite3_/ },
  { vendor: 'OpenSSL', kind: 'library', re: /^_?(?:SSL|EVP|CRYPTO|OPENSSL|X509|ASN1|BIO|PEM|HMAC|OSSL|BORINGSSL)_|\bbssl::/ },
  // REG-EMBEDDED-LIBRARY (tests/rust-v0-goal-names.test.mjs). Statically linked
  // internals reach the goals too: ossl_qrl_enc_level_set_key_update was a
  // "likely" player level and ZSTD_litLengthPrice a purchase price. Only
  // prefixes owned by the library itself, matched with their case.
  { vendor: 'OpenSSL', kind: 'library', re: /^_?(?:ossl|openssl|ssl3|tls1|dtls1|OCSP|PKCS7|PKCS12|i2d|d2i)_/ },
  { vendor: 'Zstandard', kind: 'library', re: /^_?(?:ZSTD|ZSTDMT|ZDICT|HUF|FSE)_/ },
  { vendor: 'LZ4', kind: 'library', re: /^_?(?:LZ4|LZ4F|LZ4HC)_/ },
  { vendor: 'Mbed TLS', kind: 'library', re: /^_?mbedtls_/ },
  // REG-LIBRARY-TEXT (tests/goal-own-code.test.mjs). Stripped code of these
  // libraries is only known by the paths and messages it was built with.
  { vendor: 'Rust', kind: 'runtime', re: /^_?rust_(?:eh_personality|begin_unwind|panic)/, textRe: /\/rust\/deps\/|\.cargo\/registry\/|\/rustc\/[0-9a-f]{8}|\blibrary\/(?:std|core|alloc)\/src\// },
  { vendor: 'Chipmunk', kind: 'library', re: /^_?cp(?:Space|Body|Shape|PolyShape|CircleShape|SegmentShape|Arbiter|Constraint|SpaceHash|BBTree)[A-Z]/, textRe: /\bcpConvexHull\b|\bCP_CONVEX_HULL\b/ },
  { vendor: 'libpng', kind: 'library', re: /^_?png_(?:create|destroy|read|write|set|get)/ },
  { vendor: 'Skia', kind: 'library', re: /\bSk(?:Canvas|Paint|Bitmap|Image|Surface|Shader|Path)\b/ },
  { vendor: 'ICU', kind: 'library', re: /\bicu(?:_\d+)?::/ },
  { vendor: 'libcurl', kind: 'library', re: /^_?curl_(?:easy|multi|share|global)_/ },
  { vendor: 'gRPC', kind: 'library', re: /^_?grpc_|\bgrpc::/ },
  { vendor: 'double-conversion', kind: 'library', re: /\bdouble_conversion::/ },
  { vendor: 'TBB', kind: 'library', re: /\btbb::/ },
  { vendor: 'Unity', kind: 'engine', re: /\bUnityEngine(?:::|\.)|_ZN11UnityEngine|\bUnity(?:Player|AppController|View|Main|SendMessage)\b/ },
  { vendor: 'IL2CPP', kind: 'runtime', re: /^_?il2cpp_|\bil2cpp::|_ZN6il2cpp/ },
  { vendor: 'Unreal Engine', kind: 'engine', re: /\b(?:FEngineLoop|UGameEngine|UEngine|UWorld|AActor|UObjectBase|FMemory|FName|FString|TArray)::|_ZN(?:11FEngineLoop|11UGameEngine|7UEngine|11UObjectBase)|\bUnrealEngine\b/ },
  { vendor: 'Cocos2d-x', kind: 'engine', re: /\bcocos2d::|_ZN7cocos2d|\bCC(?:Director|Scene|Layer|Sprite|Node|Action|Texture2D|Application)\b/ },
  { vendor: 'Spine', kind: 'media', re: /\bspine::|_ZN5spine|^_?sp(?:Skeleton|AnimationState|TrackEntry|Atlas|Bone|Slot)_/ },
  { vendor: 'Box2D', kind: 'library', re: /\bb2(?:World|Body|Fixture|Shape|PolygonShape|CircleShape|Joint|Contact|BroadPhase|DynamicTree)\b|_ZN\d+b2(?:World|Body|Fixture|Shape|Joint|Contact)/ },
  { vendor: 'Lua', kind: 'runtime', re: /^_?lua(?:L)?_(?:open|close|newstate|pcall|call|push|to|get|set|raw|load|do|check|opt|register|error|next|type|typename|gc|sethook)/ },
  { vendor: 'V8', kind: 'runtime', re: /\bv8::(?:internal::)?(?:Isolate|Context|Local|Value|Object|Function|String|Script|Heap|Handle)|_ZN2v88internal|_ZN2v87Isolate/ },
  { vendor: 'nlohmann::json', kind: 'library', re: /\bnlohmann::|_ZN8nlohmann/ },
  { vendor: 'RapidJSON', kind: 'library', re: /\brapidjson::|_ZN9rapidjson/ },
  { vendor: 'FlatBuffers', kind: 'library', re: /\bflatbuffers::|_ZN11flatbuffers/ },
  { vendor: 'GoogleTest', kind: 'test', re: /\btesting::(?:Test|AssertionResult|UnitTest|internal::)|_ZN7testing(?:4Test|8internal|8UnitTest)/ },
  { vendor: 'XCTest', kind: 'test', re: /\bXCTest(?:Case|Suite|Expectation|Run|Observer)?\b|_XCT(?:Assert|Fail|RegisterFailure)/ },

  /* Apple システム FW（C++ の C* クラスや UI* と衝突しない明示 API 列挙のみ） */
  { vendor: 'CoreFoundation', kind: 'library', re: /^_?CF(?:String|Array|Dictionary|Data|Number|URL|Bundle|RunLoop|Allocator|Release|Retain|Equal|Hash|Copy|GetTypeID|Preferences|Stream|ReadStream|WriteStream|Socket|NotificationCenter|Error|Date|TimeZone|Locale|Calendar|Set|Bag|Tree|BitVector|BinaryHeap|UUID|PlugIn|MachPort|MessagePort|FileDescriptor)\w*/ },
  { vendor: 'Metal', kind: 'library', re: /^_?MTL(?:Device|CommandQueue|CommandBuffer|CommandEncoder|RenderPipeline|ComputePipeline|Buffer|Texture|Sampler|Library|Function|Heap|Fence|Event)\w*/ },
  { vendor: 'CoreGraphics', kind: 'library', re: /^_?(?:CGContext|CGImage|CGColor|CGPath|CGBitmapContext)\w*/ },
  { vendor: 'AVFoundation', kind: 'library', re: /^_?AVAudio(?:Player|Engine|Session|Node|Format|PCMBuffer|Unit)\w*/ },
  { vendor: 'Darwin Runtime', kind: 'runtime', re: /^_?(?:dispatch_(?:async|sync|once|after|queue|group|semaphore|source|main)|objc_(?:msgSend|retain|release|autorelease|alloc|init|destroyWeak|loadWeak|storeWeak|copyWeak|getClass|lookUpClass|getAssociatedObject|setAssociatedObject)|pthread_(?:create|join|mutex|cond|rwlock|key|once|self|exit|attr))\w*/ },
  { vendor: 'Apple System', kind: 'system', re: /^_+(?:nw_|objc_|swift_|SCNetwork|UIScrollView|UIView|UIApplication|NSLocale|NSDate|NSURL|NSTemporary|CFRunLoop|kCF|CGContext|CGRect|CGPoint|CGSize|CGImage|kCG|CAAnimation|CMTime|CMClock|dispatch_|SKAdNetwork)/, textRe: /nw_path_enumerate_interfaces/i },
];

/*
 * よく使われる接頭辞。Objective-C には名前空間が無いので、ライブラリは
 * ぶつからないように 2〜4 文字の大文字を全クラスに付ける、という決まりが定着している。
 * その決まりを逆に使う。ここに挙げたものは、実際に配布されている SDK のもの。
 *
 * ただし接頭辞は短く、偶然ぶつかりやすい（`IS` で始まる自作クラスはありうる）。
 * そこで **同じ接頭辞のクラスが 3 個以上あるとき** だけ SDK とみなす。
 */
const VENDOR_PREFIXES = {
  GAD: { vendor: 'Google Mobile Ads', kind: 'ads' },
  GAM: { vendor: 'Google Mobile Ads', kind: 'ads' },
  GADU: { vendor: 'Google Mobile Ads', kind: 'ads' },
  FIR: { vendor: 'Firebase', kind: 'analytics' },
  FIRCLS: { vendor: 'Crashlytics', kind: 'analytics' },
  GUL: { vendor: 'Firebase', kind: 'analytics' },
  GDT: { vendor: 'Firebase', kind: 'analytics' },
  APM: { vendor: 'Google App Measurement', kind: 'analytics' },
  GTM: { vendor: 'Google Toolbox', kind: 'library' },
  GTMR: { vendor: 'Google Toolbox', kind: 'library' },
  GIN: { vendor: 'Google Sign-In', kind: 'library' },
  GTLR: { vendor: 'Google API Client', kind: 'library' },
  GPB: { vendor: 'Protocol Buffers', kind: 'library' },
  FB: { vendor: 'Meta', kind: 'library' },
  FBSDK: { vendor: 'Meta', kind: 'library' },
  FBAD: { vendor: 'Meta Audience Network', kind: 'ads' },
  IS: { vendor: 'IronSource', kind: 'ads' },
  ISN: { vendor: 'IronSource', kind: 'ads' },
  ISA: { vendor: 'IronSource', kind: 'ads' },
  LPM: { vendor: 'IronSource LevelPlay', kind: 'ads' },
  AL: { vendor: 'AppLovin', kind: 'ads' },
  MA: { vendor: 'AppLovin MAX', kind: 'ads' },
  ALG: { vendor: 'AppLovin', kind: 'ads' },
  UAD: { vendor: 'Unity Ads', kind: 'ads' },
  UADS: { vendor: 'Unity Ads', kind: 'ads' },
  USRV: { vendor: 'Unity Services', kind: 'ads' },
  UMP: { vendor: 'Google User Messaging', kind: 'ads' },
  SSA: { vendor: 'IronSource', kind: 'ads' },
  UMON: { vendor: 'Unity Monetization', kind: 'ads' },
  VG: { vendor: 'Vungle', kind: 'ads' },
  VNG: { vendor: 'Vungle', kind: 'ads' },
  TJ: { vendor: 'Tapjoy', kind: 'ads' },
  CB: { vendor: 'Chartboost', kind: 'ads' },
  CHB: { vendor: 'Chartboost', kind: 'ads' },
  MTG: { vendor: 'Mintegral', kind: 'ads' },
  BU: { vendor: 'Pangle', kind: 'ads' },
  PAG: { vendor: 'Pangle', kind: 'ads' },
  IM: { vendor: 'InMobi', kind: 'ads' },
  FY: { vendor: 'Fyber', kind: 'ads' },
  POB: { vendor: 'PubMatic', kind: 'ads' },
  SML: { vendor: 'Smaato', kind: 'ads' },
  OMID: { vendor: 'IAB Open Measurement', kind: 'ads' },
  OM: { vendor: 'IAB Open Measurement', kind: 'ads' },
  ADJ: { vendor: 'Adjust', kind: 'analytics' },
  AF: { vendor: 'AppsFlyer', kind: 'analytics' },
  BNC: { vendor: 'Branch', kind: 'analytics' },
  ADB: { vendor: 'Adobe', kind: 'analytics' },
  ABK: { vendor: 'Braze', kind: 'marketing' },
  OS: { vendor: 'OneSignal', kind: 'marketing' },
  LP: { vendor: 'Leanplum', kind: 'marketing' },
  HS: { vendor: 'Helpshift', kind: 'support' },
  BSG: { vendor: 'Bugsnag', kind: 'analytics' },
  SNTR: { vendor: 'Sentry', kind: 'analytics' },
  AMP: { vendor: 'Amplitude', kind: 'analytics' },
  AFN: { vendor: 'AFNetworking', kind: 'library' },
  RLM: { vendor: 'Realm', kind: 'library' },
  SD: { vendor: 'SDWebImage', kind: 'library' },
  MB: { vendor: 'MBProgressHUD', kind: 'library' },
};

/** ゲームの数値を探しているのに、SDK の値を答えてはいけない目的。 */
const GAME_VALUE_GOALS = new Set([
  'hp', 'attack', 'defense', 'damage', 'money', 'level', 'stamina',
  'item', 'score', 'gacha', 'speed', 'cooldown', 'mp', 'ammo', 'lives', 'resource',
]);

/** 広告以外の目的（自由入力を含む）で衝突とみなす SDK 種別。 */
const NON_ADS_CONFLICT_KINDS = new Set([
  'ads', 'analytics', 'marketing', 'support', 'media', 'ui', 'test', 'system', 'stdlib',
]);

/**
 * Swift の記号名から、それが属するモジュール（フレームワーク）名を取り出す。
 *
 *   _TtC12VungleAdsSDK14FirstPartyData  →  VungleAdsSDK
 *   $s12VungleAdsSDK14FirstPartyDataC   →  VungleAdsSDK
 *   $S10IronSource12AdControllerC       →  IronSource
 *   _T012VungleAdsSDK14FirstPartyDataC  →  VungleAdsSDK
 *
 * プレフィックスのあとは「長さ＋名前」の繰り返しになっている。最初の 1 個がモジュール。
 * 読めない形なら null（当てずっぽうの名前は返さない）。
 */
export function swiftModuleOf(name) {
  if (typeof name !== 'string') return null;
  const s = name;
  const m = /^(?:_TtC[VOP]?|_?\$[sS]|_?_T0)(\d+)/.exec(s);
  if (!m) return null;
  const len = Number(m[1]);
  if (!(len > 0) || len > 64) return null;
  const start = m[0].length;
  const mod = s.slice(start, start + len);
  return mod.length === len ? mod : null;
}

/**
 * 接頭辞になりうる並びを、長いほうから全部返す。
 *
 * `ISLWSProgRvManager` は `ISLWS` とも `IS` とも読める。片方だけ見ていると
 * IronSource の `IS` を取り逃がすので、2〜5 文字を全部候補に出して、
 * どれが実際にまとまっているかは数で決める。
 *
 * 先頭 `_` は剥がし、`UPPER_` 形式（例: `SDL_Init`）は `_` 手前を単一トークン（`SDL_`）
 * 扱いにして `SD` → `SDWebImage` のような誤分割や `SDLoader` との混同を防ぐ。
 */
function buildPrefilter(patterns, forText) {
  const ciSources = [];
  const csSources = [];
  for (const p of patterns) {
    const rx = forText && p.textRe ? p.textRe : p.re;
    const flags = rx.flags;
    if ((flags && flags !== 'i') || /\\[1-9]/.test(rx.source)) return null;
    if (flags === 'i') ciSources.push(`(?:${rx.source})`);
    else csSources.push(`(?:${rx.source})`);
  }
  return {
    ci: ciSources.length ? new RegExp(ciSources.join('|'), 'i') : null,
    cs: csSources.length ? new RegExp(csSources.join('|')) : null,
  };
}

// #10244 (vendors-cpp-libs, wasm-auto-rank): std::vector is relevant
// to ranking noise but is not a third-party SDK or a training example.
const VENDOR_PATTERNS = RANK_PATTERNS.filter(p => p.kind !== 'stdlib');
const NAME_PREFILTER = buildPrefilter(RANK_PATTERNS, false);
const TEXT_PREFILTER = buildPrefilter(RANK_PATTERNS, true);

function prefixesOf(name) {
  if (typeof name !== 'string') return [];
  const totalLen = name.length;
  let start = 0;
  while (start < totalLen && name.charCodeAt(start) === 95) start++;
  const len = totalLen - start;
  if (len < 2) return [];
  let upperLen = 0;
  while (start + upperLen < totalLen) {
    const c = name.charCodeAt(start + upperLen);
    if (c < 65 || c > 90) break;
    upperLen++;
  }
  if (upperLen < 2) return [];
  if (start + upperLen < totalLen && name.charCodeAt(start + upperLen) === 95) {
    return upperLen <= 5 ? [name.slice(start, start + upperLen) + '_'] : [];
  }
  const out = [];
  for (let n = Math.min(5, upperLen, len - 1); n >= 2; n--) {
    const next = name.charCodeAt(start + n);
    // 接頭辞の直後は「大文字＋小文字」か「大文字の続き」。数字始まりは採らない。
    if (!((next >= 65 && next <= 90) || (next >= 97 && next <= 122))) continue;
    out.push(name.slice(start, start + n));
  }
  return out;
}

/** 名前そのものから当てる（第 1 段階）。 */
function matchPattern(name, opts) {
  if (typeof name !== 'string') return null;
  const s = name;
  const forText = !!(opts && opts.forText);
  const pf = forText ? TEXT_PREFILTER : NAME_PREFILTER;
  if (pf && !(pf.ci && pf.ci.test(s)) && !(pf.cs && pf.cs.test(s))) return null;
  for (const p of opts?.ranking ? RANK_PATTERNS : VENDOR_PATTERNS) {
    const rx = forText && p.textRe ? p.textRe : p.re;
    if (rx.test(s)) return { vendor: p.vendor, kind: p.kind, via: 'name' };
  }
  return null;
}

/** Itanium C++ マングル名の入れ子テンプレート引数 `I...E` を安全にスキップする。 */
function skipItaniumTemplate(s, pos) {
  if (s[pos] !== 'I') return pos;
  let i = pos + 1;
  let depth = 1;
  while (i < s.length && depth > 0) {
    const ch = s[i];
    if (ch >= '0' && ch <= '9') {
      let len = 0;
      while (i < s.length && s[i] >= '0' && s[i] <= '9') {
        len = len * 10 + (s.charCodeAt(i) - 48);
        i++;
      }
      if (len <= 0 || i + len > s.length) return -1;
      i += len;
      continue;
    }
    if (ch === 'L') {
      depth++;
      i++;
      if (i < s.length && s[i] >= 'a' && s[i] <= 'z') {
        i++;
        if (i < s.length && s[i] === 'n') i++;
        while (i < s.length && s[i] >= '0' && s[i] <= '9') i++;
      }
      continue;
    }
    if (ch === 'S' || ch === 'T') {
      i++;
      if (i < s.length && (s[i] === '_' || (ch === 'S' && s[i] >= 'a' && s[i] <= 'z'))) {
        i++;
      } else {
        while (i < s.length && s[i] !== '_') i++;
        if (i < s.length && s[i] === '_') i++;
      }
      continue;
    }
    if (ch === 'I' || ch === 'N' || ch === 'X' || ch === 'J') {
      depth++;
      i++;
      continue;
    }
    if (ch === 'E') {
      depth--;
      i++;
      continue;
    }
    i++;
  }
  return depth === 0 ? i : -1;
}

const ITANIUM_OPERATOR_CODES = new Set([
  'nw', 'na', 'dl', 'da', 'aw',
  'ps', 'ng', 'ad', 'de', 'co',
  'pl', 'mi', 'ml', 'dv', 'rm',
  'an', 'or', 'eo',
  'aS', 'pL', 'mI', 'mL', 'dV', 'rM', 'aN', 'oR', 'eO',
  'ls', 'rs', 'lS', 'rS',
  'eq', 'ne', 'lt', 'gt', 'le', 'ge', 'ss',
  'nt', 'aa', 'oo',
  'pp', 'mm',
  'cm', 'pm', 'pt', 'cl', 'ix', 'qu',
  'cv', 'li',
]);

/** Itanium C++ マングル名 `_ZN...` / `__ZN...` から所有者クラス名を取り出す。 */
function itaniumOwnerOf(name) {
  const m = /^_?_ZN[rVK]*[RO]?/.exec(name);
  if (!m) return null;
  let i = m[0].length;
  const parts = [];
  let isSpecialMember = false;
  while (i < name.length) {
    const ch = name[i];
    if (ch === 'E') break;
    if (ch === 'S' && name[i + 1] === 't') {
      parts.push('std');
      i += 2;
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      let len = 0;
      while (i < name.length && name[i] >= '0' && name[i] <= '9') {
        len = len * 10 + (name.charCodeAt(i) - 48);
        i++;
      }
      if (len <= 0 || i + len > name.length) return null;
      parts.push(name.slice(i, i + len));
      i += len;
      while (i < name.length && name[i] === 'B') {
        i++;
        let tagLen = 0;
        while (i < name.length && name[i] >= '0' && name[i] <= '9') {
          tagLen = tagLen * 10 + (name.charCodeAt(i) - 48);
          i++;
        }
        if (tagLen <= 0 || i + tagLen > name.length) return null;
        i += tagLen;
      }
      if (i < name.length && name[i] === 'I') {
        i = skipItaniumTemplate(name, i);
        if (i < 0) return null;
      }
      continue;
    }
    if ((ch === 'C' && (name[i + 1] === '1' || name[i + 1] === '2' || name[i + 1] === '3')) ||
        (ch === 'D' && (name[i + 1] === '0' || name[i + 1] === '1' || name[i + 1] === '2'))) {
      isSpecialMember = true;
      i += 2;
      if (i < name.length && name[i] === 'I') {
        i = skipItaniumTemplate(name, i);
        if (i < 0) return null;
      }
      break;
    }
    if (ch === 'C' && name[i + 1] === 'I' && (name[i + 2] === '1' || name[i + 2] === '2')) {
      isSpecialMember = true;
      i += 3;
      break;
    }
    if (i + 1 < name.length && ITANIUM_OPERATOR_CODES.has(name.slice(i, i + 2))) {
      isSpecialMember = true;
      i += 2;
      break;
    }
    if (ch === 'I') {
      i = skipItaniumTemplate(name, i);
      if (i < 0) return null;
      continue;
    }
    break;
  }
  if (isSpecialMember) return parts.length >= 1 ? parts.join('::') : null;
  return parts.length >= 2 ? parts.slice(0, -1).join('::') : null;
}

/** デマングル済み C++ 記号名 `ns::Cls::fn` から所有者クラス名を取り出す。 */
function demangledCxxOwnerOf(name) {
  if (!name.includes('::')) return null;
  let angle = 0;
  let paramStart = name.length;
  for (let i = 0; i < name.length; i++) {
    const ch = name[i];
    if (ch === '<') angle++;
    else if (ch === '>' && angle > 0) angle--;
    else if (ch === '(' && angle === 0) {
      const before = name.slice(0, i).trimEnd();
      if (before.endsWith('operator') && name[i + 1] === ')') {
        i++;
        continue;
      }
      paramStart = i;
      break;
    }
  }
  let head = name.slice(0, paramStart).trim();
  if (!head.includes('::')) return null;

  // 先頭の戻り値型・修飾子（例: `void `, `std::string `）を外す
  angle = 0;
  let splitWs = -1;
  for (let i = 0; i < head.length; i++) {
    const ch = head[i];
    if (ch === '<') angle++;
    else if (ch === '>' && angle > 0) angle--;
    else if ((ch === ' ' || ch === '\t') && angle === 0) {
      const before = head.slice(0, i).trimEnd();
      if (before.endsWith('operator')) continue;
      splitWs = i;
    }
  }
  if (splitWs >= 0) head = head.slice(splitWs + 1).trim();
  head = head.replace(/^[*&]+/, '');
  if (!head.includes('::')) return null;

  const parts = [];
  angle = 0;
  let segStart = 0;
  for (let i = 0; i < head.length; i++) {
    const ch = head[i];
    if (ch === '<') angle++;
    else if (ch === '>' && angle > 0) angle--;
    else if (ch === ':' && head[i + 1] === ':' && angle === 0) {
      const seg = head.slice(segStart, i).trim();
      if (seg) parts.push(seg);
      i++;
      segStart = i + 1;
    }
  }
  const last = head.slice(segStart).trim();
  if (last) parts.push(last);
  return parts.length >= 2 ? parts.slice(0, -1).join('::') : null;
}

/**
 * `-[BattleManager hp]` → `BattleManager`、`ns::Cls::fn` → `ns::Cls`、
 * `_ZN2ns3Cls2fnEv` → `ns::Cls`。Objective-C / C++ の記号名から持ち主を取る。
 * その形でなければ null（当てずっぽうは返さない）。
 */
export function classFromSymbol(name) {
  if (typeof name !== 'string') return null;
  const objc = /^[-+]\s*\[\s*([^\s\]]+)/.exec(name);
  if (objc) return objc[1];
  const itanium = itaniumOwnerOf(name);
  if (itanium) return itanium;
  return demangledCxxOwnerOf(name);
}

/** `-[UIView(FBAdUtils) level]` → `FBAdUtils`. Null for any other form. */
export function categoryFromSymbol(name) {
  return typeof name === 'string' ? /^[-+]\s*\[\s*[^\s\](]+\(([^\s\]]+)\)[\s\]]/.exec(name)?.[1] ?? null : null;
}

/**
 * The library that a function name belongs to, or null.
 * REG-IMPORTED-CATEGORY-VENDOR (tests/objc-imported-category-names.test.mjs):
 * -[UIView(FBViewpointOcclusionDetectingTrackable) vp_level] extends a class of
 * the system. Only its category says that the code belongs to an SDK. Same rule
 * as VendorSymbol in cpp/src/analysis/auto_rank_text.cpp.
 */
export function vendorOfSymbol(name, learned, options) {
  const owner = classFromSymbol(name);
  return vendorOf(owner || name, learned, options) || vendorOf(categoryFromSymbol(name), learned, options)
    || namespaceVendor(name, owner, options);
}

/*
 * REG-NAMESPACE-OWNER (tests/goal-own-code.test.mjs): the owner of the class
 * CryptoPP::BlockPaddingSchemeDef is the bare namespace, and `CryptoPP::` does
 * not occur in "CryptoPP". That class was listed for defence. A name with ::
 * therefore also matches the patterns as `CryptoPP::`. boost::shared_ptr<Game>
 * lost its exception that way (REG-SHARED-POINTER-OWNER): the namespace with the
 * class name has to match as well.
 */
function namespaceVendor(name, owner, options) {
  if (!owner || !name.includes('::') || /^[-+]/.test(name)) return null;
  const space = owner + '::', at = name.indexOf(space);
  const leaf = at < 0 ? '' : /^\w*/.exec(name.slice(at + space.length))[0];
  const hit = matchPattern(space, options);
  return hit && matchPattern(space + leaf, options) ? Object.assign({ confidence: 'high' }, hit) : null;
}

/**
 * 名前でも文字列でもいいから、SDK の名前が中に出てくるか。
 *
 * クラス名が取れない相手（`sub_100B602CC` が `com.ironsource.healthcheck` を
 * 参照しているだけ、というよくある形）でも持ち主を言えるようにするための入口。
 * 当てるのは第 1 段階（誰が見ても分かる名前）だけ。接頭辞での推測はここではしない
 * ——「文字列の中にたまたま `IS` が入っていた」で SDK 扱いされては困るため。
 */
export function vendorInText(text, { ranking = false } = {}) {
  const direct = matchPattern(text, { forText: true, ranking });
  return direct ? Object.assign({ confidence: 'high' }, direct) : null;
}

/**
 * このバイナリに入っているクラス名の一覧から、SDK の見分け方を学ぶ。
 *
 * 表に載っている名前で当たったクラスの接頭辞・モジュール名を集めて、
 * 「その接頭辞を持つクラスは、その SDK のもの」という規則をこのファイル用に作る。
 * ここが効くので、表に無い SDK でもクラスがまとまって除ける。
 *
 * @param {Iterable<string>} classNames
 * @returns {{prefixes:Map<string,object>, modules:Map<string,object>}}
 */
const PREFIX_MIN = 3;        // 名前の分かっている SDK を接頭辞で広げる下限
const CLUSTER_MIN = 10;      // 名前の分からないライブラリを、まとまりだけで見分ける下限

export function learnVendors(classNames) {
  const names = Array.from(classNames || []);
  const prefixCount = new Map();
  const moduleCount = new Map();
  for (const n of names) {
    for (const p of prefixesOf(n)) prefixCount.set(p, (prefixCount.get(p) || 0) + 1);
    const mod = swiftModuleOf(n);
    if (mod) moduleCount.set(mod, (moduleCount.get(mod) || 0) + 1);
  }

  const prefixes = new Map();
  const modules = new Map();

  /* 1. 名前の分かっている SDK。接頭辞の表と、実際に当たったクラスの両方から。 */
  const seed = (p, hit) => {
    if (!p || prefixes.has(p)) return;
    if ((prefixCount.get(p) || 0) < PREFIX_MIN) return;
    prefixes.set(p, Object.assign({}, hit, { via: 'prefix', prefix: p, confidence: 'high' }));
  };
  const corroboratedVendors = new Set();
  for (const n of names) {
    const hit = matchPattern(n);
    if (hit && hit.vendor) corroboratedVendors.add(hit.vendor);
  }
  for (const rule of TWO_CHAR_CORROBORATION_PATTERNS) {
    if (corroboratedVendors.has(rule.vendor)) continue;
    let matches = 0;
    for (const n of names) {
      if (typeof n === 'string' && rule.re.test(n)) {
        matches++;
        if (matches >= 2) {
          corroboratedVendors.add(rule.vendor);
          break;
        }
      }
    }
  }
  for (const [p, hit] of Object.entries(VENDOR_PREFIXES)) {
    if (p.length <= 2 && !corroboratedVendors.has(hit.vendor)) continue;
    seed(p, hit);
  }
  for (const n of names) {
    const hit = matchPattern(n);
    if (!hit) continue;
    const mod = swiftModuleOf(n);
    if (mod && !modules.has(mod)) {
      modules.set(mod, Object.assign({}, hit, { via: 'module', confidence: 'high' }));
    }
    // 未登録の2文字接頭辞は誤爆源（CF / FT / QU 等）になるため3文字以上のみ自動昇格
    for (const p of prefixesOf(n)) {
      const baseLen = p.endsWith('_') ? p.length - 1 : p.length;
      if (baseLen < 3 && !Object.hasOwn(VENDOR_PREFIXES, p)) continue;
      seed(p, hit);
    }
  }
  for (const [mod, n] of moduleCount) {
    if (n < 4 || modules.has(mod)) continue;
    const hit = matchPattern(mod);
    if (hit) modules.set(mod, Object.assign({}, hit, { via: 'module', confidence: 'high' }));
  }

  /*
   * 2. 名前は分からないが、**まとまり方がライブラリのそれ** であるもの。
   *
   * Objective-C には名前空間が無い。だから配布されるライブラリは、ぶつからないよう
   * 全クラスに同じ 2〜4 文字の大文字を付ける。アプリが自分のクラス 10 個以上に
   * 同じ接頭辞を律儀に付けることは、まず無い。この偏りだけで見分けられる。
   *
   * ただし名前で裏が取れていないぶん、確信は下げておく（打ち消しも弱くする）。
   */
  for (const [p, n] of prefixCount) {
    const baseLen = p.endsWith('_') ? p.length - 1 : p.length;
    if (n < CLUSTER_MIN || prefixes.has(p) || baseLen > 4) continue;
    prefixes.set(p, {
      vendor: p, kind: 'library', via: 'cluster', prefix: p,
      classes: n, confidence: 'low',
    });
  }
  return { prefixes, modules };
}

/*
 * 学習の結果は、クラス表 1 つにつき 1 回で足りる。
 * 目的 16 個を総当たりするたびに 3,000 クラスを学び直さないための memo。
 */
const LEARNED = new WeakMap();

/** クラス表（FieldIndex）から、学習済みの見分け方を取る。表が無ければ null。 */
const AUTO_LEARNED = new WeakMap();
export function rankVendorBatch(names, learned, mode = 5) {
  return vendorBatch(names, learned, mode, RANK_PATTERNS, VENDOR_PREFIXES);
}
export function autoVendorBatch(names, learned, mode = 5) {
  return vendorBatch(names, learned, mode, VENDOR_PATTERNS, VENDOR_PREFIXES);
}
// REG-STARTER-NAMES (tests/v6-beginner-auto-guide.test.mjs). The classes in
// this function list that belong to a bundled SDK. The class table is only
// there for Objective-C files, so train on the listed names without it.
export function libraryClassesOf(functions, fields = null) {
  const categories = new Map();
  for (const fn of functions) {
    const owner = classFromSymbol(fn?.name);
    if (owner) categories.set(owner, categoryFromSymbol(fn.name));
  }
  const list = [...categories.keys()];
  if (!list.length) return new Set();
  const table = fields?.classes?.size ? fields : { classes: new Map(list.map(name => [name, null])) };
  const learned = vendorsOf(table, { autoWasm: true });
  const hits = autoVendorBatch(list, learned);
  const extensions = list.filter((owner, i) => !hits[i] && categories.get(owner));
  const more = autoVendorBatch(extensions.map(owner => categories.get(owner)), learned);
  return new Set([...list.filter((_, i) => hits[i]), ...extensions.filter((_, i) => more[i])]);
}
export function vendorsOf(fields, { autoWasm = false } = {}) {
  if (!fields || !fields.classes) return null;
  const cache = autoWasm ? AUTO_LEARNED : LEARNED;
  const previous = cache.get(fields);
  if (previous && !autoWasm) return previous;
  // REG-AUTO-VENDOR-EDIT (tests/wasm-auto-rank.test.mjs). Renaming a
  // tenth sibling to YZComponent9 changes the learned prefix for all
  // nine existing names. Compare the exact training input before reuse.
  let names = previous ? null : [];
  let count = 0;
  for (const [k, v] of fields.classes.entries()) {
    const name = typeof v?.name === 'string' ? v.name : (typeof k === 'string' ? k : null);
    if (!name) continue;
    if (!names && previous.names[count] !== name) names = previous.names.slice(0, count);
    if (names) names.push(name);
    ++count;
  }
  if (!names) {
    if (count === previous.names.length) return previous.learned;
    names = previous.names.slice(0, count);
  }
  const learned = autoWasm ? trainVendors(names, VENDOR_PATTERNS, VENDOR_PREFIXES, TWO_CHAR_CORROBORATION_PATTERNS) : learnVendors(names);
  cache.set(fields,autoWasm ? {names,learned} : learned);
  return learned;
}

/**
 * クラス 1 つが、どのライブラリのものか。アプリ自身のものなら null。
 *
 * @param {string} className
 * @param {object} [learned] learnVendors の結果（あると精度が上がる）
 */
export function vendorOf(className, learned, { ranking = false } = {}) {
  if (typeof className !== 'string' || !className) return null;
  const name = className;
  const direct = matchPattern(name, { ranking });
  if (direct) return Object.assign({ confidence: 'high' }, direct);
  if (learned) {
    const mod = swiftModuleOf(name);
    if (mod && learned.modules && learned.modules.has(mod)) {
      return Object.assign({}, learned.modules.get(mod), { via: 'module', module: mod });
    }
    /*
     * `ISLWSProgRvManager` は `ISLWS` とも `IS` とも読める。どちらも当たったら、
     * 名前で裏の取れているほう（IronSource の `IS`）を採る。長さでは決めない。
     */
    let start = 0;
    while (start < name.length && name.charCodeAt(start) === 95) start++;
    let best = null;
    for (const p of prefixesOf(name)) {
      const hit = learned.prefixes ? learned.prefixes.get(p) : null;
      if (!hit) continue;
      if (!p.endsWith('_') && !Object.hasOwn(VENDOR_PREFIXES, p)) {
        let hasLower = false;
        for (let i = start + p.length; i < name.length; i++) {
          const c = name.charCodeAt(i);
          if (c >= 97 && c <= 122) { hasLower = true; break; }
        }
        if (!hasLower) continue;
      }
      if (!best || (best.confidence !== 'high' && hit.confidence === 'high')) {
        best = Object.assign({}, hit, { via: hit.via, prefix: p });
      }
    }
    if (best) return best;
  }
  return null;
}

/**
 * その目的にとって、そのライブラリのクラスは「答えになりうる」か。
 *
 * 広告の SDK は、広告のことを調べているなら正しい答えになる。
 * ゲームの数値（HP・攻撃力・所持金）を調べているときだけ外す。
 */
export function vendorConflicts(goalId, vendor, goalText = '') {
  if (!vendor) return false;
  if (vendor.kind === 'system') return true;
  if (isGraphicsGoal(goalText, goalId) && (vendor.kind === 'media' || vendor.kind === 'ui')) return false;
  if (isRuntimeGoal(goalText, goalId) && (vendor.kind === 'stdlib' || vendor.kind === 'runtime' || vendor.kind === 'library' || vendor.kind === 'engine')) return false;
  if (GAME_VALUE_GOALS.has(goalId)) return true;
  if (goalId === 'ads') return false;
  if (goalId === 'crypto' && vendor.kind === 'crypto') return false;
  if (goalId === 'purchase' && (vendor.kind === 'purchase' || vendor.kind === 'ads')) return false;
  return NON_ADS_CONFLICT_KINDS.has(vendor.kind);
}

/**
 * REG-LIBRARY-STATE (tests/rust-v0-goal-names.test.mjs). A known library can
 * implement a goal (OpenSSL for login), but the value it stores is its own
 * state. ossl_quic_handle_frames x28@1640 was the "likely" login value.
 */
export function vendorOwnsState(goalId, vendor, goalText = '') {
  if (!vendor) return false;
  if (isRuntimeGoal(goalText, goalId) && (vendor.kind === 'stdlib' || vendor.kind === 'runtime' || vendor.kind === 'library' || vendor.kind === 'engine')) return false;
  if (vendorConflicts(goalId, vendor, goalText)) return true;
  return vendor.confidence !== 'low' && ['library', 'engine', 'runtime'].includes(vendor.kind);
}

/** Goals about what the application does itself, which bundled libraries also do. */
const OWN_CODE_GOALS = new Set(['login', 'network', 'save', 'purchase']);
export function wantsOwnCode(goalId, goalText = '') {
  return OWN_CODE_GOALS.has(goalId) && !isRuntimeGoal(goalText, goalId);
}

/**
 * REG-OWN-CODE-FIRST (tests/goal-own-code.test.mjs). A known library may
 * implement login or networking, so vendorConflicts() keeps it. It must still
 * come after the application's own code: GTMSessionFetcher._session and
 * PAG_AFURLSessionManager._session were the answers for "server communication"
 * in games with their own request classes. Same rule as foreign() in
 * cpp/src/analysis/auto_rank_score.cpp.
 */
export function vendorYields(goalId, vendor, goalText = '') {
  if (!vendor) return false;
  if (vendorConflicts(goalId, vendor, goalText)) return true;
  return wantsOwnCode(goalId, goalText) && vendor.confidence !== 'low' && ['library', 'engine', 'runtime'].includes(vendor.kind);
}
