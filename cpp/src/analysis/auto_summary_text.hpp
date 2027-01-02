#pragma once

#include "hex_abi.hpp"

namespace hex::summary {

// Rows and scores use JS UTF-16 units. Fold only ASCII as in non-/u /i
// regexes: e.g. the Kelvin sign cannot stand in for a literal ASCII K.
using Unit = char16_t;
constexpr Unit fold(Unit c) { return c >= 'A' && c <= 'Z' ? c + 32 : c; }
constexpr bool alpha(Unit c) { return fold(c) >= 'a' && fold(c) <= 'z'; }
constexpr bool word(Unit c) { return alpha(c) || (c >= '0' && c <= '9') || c == '_'; }
constexpr bool space(Unit c) {
  return (c >= 9 && c <= 13) || c == ' ' || c == 0xa0 || c == 0x1680 ||
      (c >= 0x2000 && c <= 0x200a) || c == 0x2028 || c == 0x2029 ||
      c == 0x202f || c == 0x205f || c == 0x3000 || c == 0xfeff;
}
constexpr bool sep(Unit c) { return space(c) || c == '_' || c == '-'; }
constexpr bool japanese(Unit c) {
  return (c >= u'ぁ' && c <= u'ん') || (c >= u'ァ' && c <= u'ヶ') || (c >= u'一' && c <= u'龥');
}

struct Text {
  const Unit* p;
  uint32_t n;
  Unit at(uint32_t i) const { return i < n ? p[i] : 0; }
  bool starts(uint32_t i, const Unit* key, bool exact = false) const {
    for (; *key; ++key, ++i) if ((exact ? at(i) : fold(at(i))) != *key) return false;
    return true;
  }
  template <unsigned N>
  bool before(uint32_t i, const Unit (&key)[N]) const {
    return i >= N - 1 && starts(i - (N - 1), key);
  }
  bool ordinal(uint32_t i) const {
    return before(i,u"third") || before(i,u"first") || before(i,u"second") ||
           before(i,u"1st") || before(i,u"2nd") || before(i,u"3rd");
  }
};

enum Rule {
  Any, Whole, FeatureWord, BeginWord, EndWord, EndText, Auth, Draw, Present, Progress, Buff, UnitName,
  Mission, Clan, Party, Version, Frida, Adjust, Url, Path, Rewarded, Todo,
  Player, ClassParty, Bag, App, Coin, Gem, Api, Ad, Pinning, Hash, Guard, Se, Guide, View, Table,
};

// REG-SUMMARY-LITERAL (wasm-auto-summary.test.mjs). The exclusions apply
// to the *current occurrence*. "drawer ... draw" is still a positive hit.
inline bool accepts(Text s, uint32_t i, uint32_t j, Rule rule, const Unit* key) {
  const auto next = s.at(j);
  const auto prev = s.at(i - 1);
  const auto tail = j + sep(next);
  switch (rule) {
    case Any: return true;
    case Whole: return !word(prev) && !word(next);
    // REG-FEATURE-SOURCES (wasm-auto-summary.test.mjs): GADRewardedAd
    // is not a reward word. Keep underscore-separated resource keys.
    case FeatureWord: return (!word(prev) || prev == '_') && (!word(next) || next == '_');
    case BeginWord: return !word(prev);
    case EndWord: return !word(next);
    case EndText: return j == s.n;
    case Auth: return !s.starts(j,u"or");
    case Draw: return !(s.starts(j,u"er") || s.starts(j,u"able") || s.starts(j,u"ing") ||
                        s.starts(j,u"call") || s.starts(j,u"rect"));
    case Present: return !(s.starts(j,u"er") || s.starts(j,u"ation") || s.starts(j,u"view") ||
                           s.starts(j,u"controller") || s.starts(j,u"modal") ||
                           s.starts(j,u"sheet") || s.starts(j,u"dialog"));
    case Progress:
      if (sep(prev) && s.before(i - 1,u"in")) return false;
      while (sep(s.at(j)) || s.at(j) == '/' || s.at(j) == '\\') ++j;
      return !(s.starts(j,u"bar") || s.starts(j,u"meter") || s.starts(j,u"view") ||
               s.starts(j,u"indicator") || s.starts(j,u"hud") || s.starts(j,u"dialog"));
    case Buff: return !s.starts(j,u"er");
    case UnitName: return !(s.starts(j,u"y") || s.starts(j,u"test"));
    case Mission: return !(s.before(i,u"per") || s.before(i,u"sub") || s.before(i,u"trans") ||
                           s.before(i,u"ad") || s.before(i,u"com") || s.before(i,u"inter"));
    case Clan: return !s.starts(j,u"g");
    case Party: return !(sep(prev) && s.ordinal(i - 1));
    case Version: return next >= '0' && next <= '9' && s.at(j + 1) == '/';
    case Frida: return !s.starts(j,u"y");
    case Adjust: return s.starts(j,u".com") || s.starts(tail,u"sdk") || s.starts(tail,u"event") ||
        s.starts(tail,u"token") || s.starts(tail,u"config") || s.starts(tail,u"tracker") ||
        s.starts(tail,u"attribution") || s.starts(tail,u"analytics");
    case Url: case Path:
      if (i || j + 4 > s.n || (rule == Path && !s.starts(i,key,true))) return false;
      for (unsigned k = j; k < j + 4; ++k) if (space(s.p[k]) || s.p[k] == '"' || s.p[k] == '\'') return false;
      return true;
    case Rewarded: return s.starts(tail,u"ad") || s.starts(tail,u"video") || s.starts(tail,u"interstitial");
    case Todo: return !word(prev) && !word(next) && s.starts(i,u"TODO",true);
    case Player: return !s.starts(j,u"prefs");
    case ClassParty: return !s.ordinal(i) && !(sep(prev) && s.ordinal(i - 1));
    case Bag: return !s.before(i,u"gar");
    case App: return s.starts(tail,u"app");
    case Coin: return !s.starts(j,u"cid");
    case Gem: return !s.starts(j,u"ent");
    case Api: case Ad: case View:
      if (rule == Ad && word(prev)) return false;
      for (unsigned k = j; k <= j + 24; ++k) {
        if (rule == Api && (s.starts(k,u"client") || s.starts(k,u"manager") || s.starts(k,u"service"))) return true;
        if (rule == Ad && (s.starts(k,u"manager") || s.starts(k,u"helper") || s.starts(k,u"view") || s.starts(k,u"unit"))) return true;
        if (rule == View && (s.starts(k,u"controller") || s.starts(k,u"model"))) return true;
        if (!alpha(s.at(k))) break;
      }
      return false;
    case Pinning: return s.starts(tail,u"pinning");
    case Hash: return !(s.starts(j,u"map") || s.starts(j,u"table") || s.starts(j,u"set") || s.starts(j,u"code"));
    case Guard: return !s.starts(j,u"ian");
    case Se: return !word(prev) && ((s.starts(tail,u"manager") && !word(s.at(tail + 7))) ||
                                    (s.starts(tail,u"player") && !word(s.at(tail + 6))));
    case Guide: return !s.before(i,u"layout");
    case Table: return !s.before(i,u"mu");
  }
  return false;
}

struct Term { uint32_t id; const Unit* key; Rule rule = Any; };
// Bits 0..17 are features in presentation order, 18..21 are engines
// (highest precedence first), 22..28 are finding signals.
constexpr Term terms[] = {
  {0,u"login"},{0,u"logout"},{0,u"signin"},{0,u"sign_in"},{0,u"sign-up"},{0,u"signup"},
  {0,u"account"},{0,u"auth",Auth},{0,u"oauth"},{0,u"token"},{0,u"password"},{0,u"passwd"},
  {0,u"credential"},{0,u"session"},{0,u"ログイン"},{0,u"ログアウト"},{0,u"アカウント"},
  {0,u"パスワード"},{0,u"認証"},{0,u"会員"},{0,u"引き継ぎ"},{0,u"連携"},
  {1,u"purchase"},{1,u"payment"},{1,u"billing"},{1,u"receipt"},{1,u"storekit"},{1,u"skproduct"},
  {1,u"transaction"},{1,u"subscription"},{1,u"restore"},{1,u"price"},{1,u"checkout"},
  {1,u"課金"},{1,u"購入"},{1,u"決済"},{1,u"レシート"},{1,u"支払"},{1,u"有料"},
  {1,u"ストア"},{1,u"石"},{1,u"ジェム"},{1,u"コイン"},
  {2,u"gacha",FeatureWord},{2,u"lottery",FeatureWord},{2,u"draw",FeatureWord},{2,u"reward",FeatureWord},{2,u"bonus",FeatureWord},{2,u"present",FeatureWord},
  {2,u"loginbonus",FeatureWord},{2,u"gift",FeatureWord},{2,u"ガチャ"},{2,u"抽選"},{2,u"報酬"},{2,u"ボーナス"},{2,u"プレゼント"},
  {2,u"received",FeatureWord},{2,u"受け取"},{2,u"排出"},{2,u"確率"},{2,u"レア"},
  {3,u"save"},{3,u"progress",Progress},{3,u"checkpoint"},{3,u"userdefault"},{3,u"preference"},
  {3,u"realm"},{3,u"sqlite"},{3,u".db",EndWord},{3,u"セーブ"},{3,u"保存"},{3,u"データ"},
  {3,u"進行"},{3,u"記録"},
  {4,u"battle"},{4,u"combat"},{4,u"damage"},{4,u"attack"},{4,u"defence"},{4,u"defense"},
  {4,u"hp",Whole},{4,u"mp",Whole},{4,u"skill"},{4,u"buff",Buff},{4,u"debuff"},{4,u"critical"},
  {4,u"enemy"},{4,u"boss"},{4,u"バトル"},{4,u"戦闘"},{4,u"ダメージ"},{4,u"攻撃"},
  {4,u"防御"},{4,u"敵"},{4,u"ボス"},{4,u"スキル"},{4,u"必殺"},{4,u"勝利"},{4,u"敗北"},
  {5,u"chara"},{5,u"hero"},{5,u"unit",UnitName},{5,u"avatar"},{5,u"levelup"},{5,u"level_up"},
  {5,u"exp",EndWord},{5,u"evolve"},{5,u"awaken"},{5,u"キャラ"},{5,u"ユニット"},
  {5,u"育成"},{5,u"レベル"},{5,u"経験値"},{5,u"進化"},{5,u"覚醒"},{5,u"強化"},
  {6,u"inventory"},{6,u"itemid"},{6,u"item_id"},{6,u"equip"},{6,u"consume"},{6,u"material"},
  {6,u"アイテム"},{6,u"装備"},{6,u"所持"},{6,u"素材"},{6,u"消費"},{6,u"倉庫"},
  {7,u"quest"},{7,u"stage"},{7,u"mission",Mission},{7,u"chapter"},{7,u"dungeon"},
  {7,u"areaid"},{7,u"area_id"},{7,u"difficulty"},{7,u"クエスト"},{7,u"ステージ"},
  {7,u"ミッション"},{7,u"章"},{7,u"難易度"},{7,u"挑戦"},
  {8,u"friend"},{8,u"guild"},{8,u"clan",Clan},{8,u"party",Party},{8,u"chat"},{8,u"message"},
  {8,u"mail"},{8,u"follow"},{8,u"フレンド"},{8,u"ギルド"},{8,u"チャット"},
  {8,u"メッセージ"},{8,u"メール"},{8,u"仲間"},
  {9,u"ranking"},{9,u"leaderboard"},{9,u"score"},{9,u"rankid"},{9,u"rank_id"},{9,u"gamecenter"},
  {9,u"achievement"},{9,u"ランキング"},{9,u"スコア"},{9,u"順位"},{9,u"実績"},
  {10,u"http://"},{10,u"https://"},{10,u"api/"},{10,u"api_"},{10,u"api."},{10,u"endpoint"},
  {10,u"/v",Version},{10,u"request"},{10,u"response"},{10,u"websocket"},{10,u"grpc"},
  {10,u"json"},{10,u"maintenance"},{10,u"通信"},{10,u"サーバー"},{10,u"メンテナンス"},{10,u"接続"},
  {11,u"cheat"},{11,u"jailbreak"},{11,u"jailbroken"},{11,u"cydia"},{11,u"frida",Frida},
  {11,u"substrate"},{11,u"tamper"},{11,u"integrity"},{11,u"debugger"},{11,u"emulator"},
  {11,u"rootdetect"},{11,u"root_detect"},{11,u"不正"},{11,u"改造"},{11,u"チート"},{11,u"検知"},
  {12,u"admob"},{12,u"unityads"},{12,u"applovin"},{12,u"ironsource"},{12,u"adcolony"},
  {12,u"vungle"},{12,u"tapjoy"},{12,u"adjust",Adjust},{12,u"appsflyer"},{12,u"firebaseanalytics"},
  {12,u"firebase_analytics"},{12,u"bannerad"},{12,u"banner_ad"},{12,u"interstitial"},{12,u"rewarded"},{12,u"広告"},
  {13,u"viewcontroller"},{13,u"scene",Whole},{13,u"screen"},{13,u"dialog"},{13,u"popup"},
  {13,u"button"},{13,u"canvas"},{13,u"prefab"},{13,u"画面"},{13,u"ボタン"},{13,u"ダイアログ"},
  {13,u"表示"},{13,u"タップ"},
  {14,u"bgm",Whole},{14,u"se_",BeginWord},{14,u"sound"},{14,u"audio"},{14,u"volume"},
  {14,u"music"},{14,u"voice"},{14,u"音量"},{14,u"効果音"},{14,u"ボイス"},
  {15,u"tutorial"},{15,u"onboarding"},{15,u"guidestep"},{15,u"guide_step"},{15,u"firstlaunch"},
  {15,u"first_launch"},{15,u"チュートリアル"},{15,u"はじめて"},{15,u"案内"},
  {16,u"error"},{16,u"failed"},{16,u"failure"},{16,u"exception"},{16,u"invalid"},{16,u"timeout"},
  {16,u"retry"},{16,u"warning"},{16,u"エラー"},{16,u"失敗"},{16,u"できません"},{16,u"ください"},
  {16,u"通知"},{16,u"お知らせ"},
  {17,u"setting"},{17,u"config"},{17,u"option"},{17,u"preference"},{17,u"language"},
  {17,u"locale"},{17,u"notification"},{17,u"設定"},{17,u"オプション"},{17,u"言語"},{17,u"通知設定"},
  // REG-ENGINE-MONO (wasm-auto-summary): mono_audio and Mono APIs are
  // not Unity evidence. Match the same specific markers as features.js.
  {18,u"il2cpp"},{18,u"unityengine"},{18,u"libunity"},{18,u"unityframework"},{18,u"assembly-csharp"},
  {19,u"unrealengine"},{19,u"ue4",Whole},{19,u"fengineloop"},{19,u".uasset"},
  {20,u"flutter"},{20,u"dart_vm"},{20,u"libapp.so"},
  {21,u"reactnative"},{21,u"react-native"},{21,u"jsbundle"},{21,u"hermes"},
  {22,u"http://",Url},{22,u"https://",Url},
  {23,u"cheat"},{23,u"jailbr"},{23,u"cydia"},{23,u"frida",Frida},{23,u"substrate"},
  {23,u"tamper"},{23,u"integrity"},{23,u"debugger"},{23,u"ptrace"},{23,u"sandboxcheck"},
  {23,u"sandbox_check"},{23,u"不正"},{23,u"改造"},{23,u"チート"},
  {24,u"aes",Whole},{24,u"sha1",Whole},{24,u"sha256",Whole},{24,u"sha512",Whole},
  {24,u"hmac",Whole},{24,u"rsa",Whole},{24,u"encrypt"},{24,u"decrypt"},{24,u"cipher"},
  {24,u"keychain"},{24,u"privatekey"},{24,u"private_key"},
  {25,u"admob"},{25,u"applovin"},{25,u"unityads"},{25,u"ironsource"},{25,u"vungle"},
  {25,u"tapjoy"},{25,u"adjust.com"},{25,u"appsflyer"},{25,u"interstitial"},{25,u"rewarded",Rewarded},
  {26,u"storekit"},{26,u"skpayment"},{26,u"receipt"},{26,u"subscription"},{26,u"inapppurchase"},
  {26,u"in_apppurchase"},{26,u"inapp_purchase"},{26,u"in_app_purchase"},
  {27,u"debug",Whole},{27,u"verbose"},{27,u"assert"},{27,u"fixme"},{27,u"todo",Todo},
  {28,u"/Users/",Path},{28,u"/var/",Path},{28,u"/private/",Path},{28,u"/tmp/",Path},{28,u"/Applications/",Path},
};

// Class name hints have their own order and word exclusions; using the
// string masks here would incorrectly boost playerPrefs or a hashMap.
constexpr Term class_terms[] = {
  {0,u"battle"},{0,u"combat"},{0,u"damage"},{0,u"attack"},{0,u"skill"},{0,u"buff",Buff},
  {0,u"enemy"},{0,u"monster"},{0,u"boss"},{0,u"weapon"},{0,u"bullet"},{0,u"hitbox"},{0,u"hp",Whole},
  {1,u"chara"},{1,u"hero"},{1,u"avatar"},{1,u"actor"},{1,u"unit",UnitName},{1,u"player",Player},
  {1,u"party",ClassParty},{1,u"team"},
  {2,u"item"},{2,u"inventory"},{2,u"equip"},{2,u"bag",Bag},{2,u"gear"},{2,u"material"},{2,u"consumable"},
  {3,u"gacha"},{3,u"lottery"},{3,u"draw",Draw},{3,u"reward"},{3,u"bonus"},{3,u"present",Present},
  {3,u"gift"},{3,u"loot"},{3,u"treasure"},
  {4,u"shop"},{4,u"store"},{4,u"purchase"},{4,u"payment"},{4,u"billing"},{4,u"iap",Whole},
  {4,u"in",App},{4,u"sku",Whole},{4,u"entitlement"},{4,u"receipt"},{4,u"product"},{4,u"price"},
  {4,u"checkout"},{4,u"wallet"},{4,u"currency"},{4,u"coin",Coin},{4,u"gem",Gem},{4,u"diamond"},{4,u"crystal"},{4,u"gold"},
  {5,u"login"},{5,u"logout"},{5,u"auth",Auth},{5,u"account"},{5,u"credential"},{5,u"token"},
  {5,u"signin"},{5,u"signup"},{5,u"register"},
  {6,u"session"},{6,u"profile"},{6,u"user",Whole},
  {7,u"api",Whole},{7,u"api",Api},{7,u"http"},{7,u"network"},{7,u"request"},{7,u"response"},
  {7,u"socket"},{7,u"connection"},{7,u"endpoint"},{7,u"url",Whole},{7,u"urlsession"},
  {7,u"sessiontask"},{7,u"sessionmanager"},{7,u"sessiondelegate"},{7,u"sessionconfig"},
  {7,u"download"},{7,u"upload"},{7,u"sync"},
  {8,u"save"},{8,u"persist"},{8,u"database"},{8,u"db",Whole},{8,u"realm"},{8,u"coredata"},
  {8,u"sqlite"},{8,u"cache"},{8,u"archive"},{8,u"userdefault"},{8,u"storage"},
  {9,u"quest"},{9,u"stage"},{9,u"mission",Mission},{9,u"chapter"},{9,u"dungeon"},
  {9,u"mapdata"},{9,u"mapmanager"},{9,u"world"},
  {10,u"friend"},{10,u"guild"},{10,u"clan"},{10,u"chat"},{10,u"message"},{10,u"mail"},{10,u"social"},
  {10,u"invite"},{10,u"follow"},
  {11,u"rank"},{11,u"leaderboard"},{11,u"score"},{11,u"record"},{11,u"achievement"},
  {12,u"admob"},{12,u"applovin"},{12,u"unityads"},{12,u"ironsource"},{12,u"vungle"},
  {12,u"tapjoy"},{12,u"adcolony"},{12,u"interstitial"},{12,u"rewarded"},{12,u"banner"},
  {12,u"ad",Ad},{12,u"ads",Ad},
  {13,u"jailbreak"},{13,u"frida",Frida},{13,u"magisk"},{13,u"ptrace"},{13,u"ssl",Pinning},
  {13,u"rootdetect"},{13,u"rootcheck"},{13,u"rooted"},{13,u"rootguard"},{13,u"rootjail"},
  {13,u"tamper"},{13,u"integrity"},{13,u"antichea"},{13,u"cheat"},{13,u"security"},{13,u"crypt"},
  {13,u"cipher"},{13,u"hash",Hash},{13,u"keychain"},{13,u"obfusc"},{13,u"protect"},{13,u"guard",Guard},
  {14,u"audio"},{14,u"sound"},{14,u"bgm",Whole},{14,u"music"},{14,u"voice"},{14,u"se",Se},
  {15,u"tutorial"},{15,u"onboard"},{15,u"guide",Guide},{15,u"walkthrough"},
  {16,u"setting"},{16,u"config"},{16,u"option"},{16,u"preference"},{16,u"locale"},{16,u"language"},
  {17,u"error"},{17,u"exception"},{17,u"crash"},{17,u"report"},{17,u"logger"},{17,u"logging"},
  {18,u"view",EndText},{18,u"view",View},{18,u"button"},{18,u"label"},{18,u"cell"},
  {18,u"scene"},{18,u"screen"},{18,u"dialog"},{18,u"popup"},{18,u"hud",Whole},{18,u"layout"},
  {18,u"animation"},{18,u"widget"},{18,u"window"},{18,u"navigation"},{18,u"table",Table},{18,u"collection"},
  {19,u"manager",EndText},{19,u"helper"},{19,u"util"},{19,u"common"},{19,u"base",EndText},
  {19,u"core",EndText},{19,u"delegate"},{19,u"factory"},{19,u"builder"},{19,u"observer"},
  {19,u"handler"},{19,u"bridge"},{19,u"wrapper"},{19,u"adapter"},
};

// Two-character prefix lists keep the hot loop linear in text size.
// Single-unit Japanese terms use a separate last-unit-safe bucket.
template <unsigned N>
struct Index {
  uint16_t heads[1025]{}, next[N]{};
  const Term* terms;
  static constexpr unsigned hash(Unit a, Unit b) { return (fold(a) * 37u + fold(b)) & 1023; }
  constexpr explicit Index(const Term (&list)[N]) : terms(list) {
    for (unsigned i = 0; i < N; ++i) {
      const auto* p = list[i].key;
      const auto b = p[1] ? hash(p[0],p[1]) : 1024u;
      next[i] = heads[b];
      heads[b] = i + 1;
    }
  }
  uint32_t match(Text s) const {
    uint32_t mask = 0;
    for (unsigned i = 0; i < s.n; ++i) {
      if (s.p[i] >= 128) {
        for (unsigned q = heads[1024]; q; q = next[q - 1]) {
          const auto& term = terms[q - 1];
          if (term.key[0] == s.p[i]) mask |= 1u << term.id;
        }
      }
      if (i + 1 >= s.n) break;
      for (unsigned q = heads[hash(s.p[i],s.p[i + 1])]; q; q = next[q - 1]) {
        const auto& term = terms[q - 1];
        const auto bit = 1u << term.id;
        if (mask & bit) continue;
        unsigned j = 0;
        while (term.key[j] && fold(s.at(i + j)) == fold(term.key[j])) ++j;
        if (!term.key[j] && accepts(s,i,i + j,term.rule,term.key)) mask |= bit;
      }
    }
    return mask;
  }
};
constexpr Index dictionary(terms);
constexpr Index names(class_terms);

inline bool weak(unsigned feature) { return feature == 13 || feature == 16 || feature == 17; }

// #5698 (wasm-auto-summary.test.mjs): a displayed \t can be one raw
// control or two literal bytes. A forged byte count must not authorize
// an xref to an adjacent string. Count UTF-8 without replacing UTF-16.
inline uint32_t span(Text s, uint32_t carried) {
  unsigned low = 0, high = 0;
  for (unsigned i = 0; i < s.n; ++i) {
    auto c = s.p[i], next = s.at(i + 1);
    if (c == '\\' && (next == 't' || next == 'n' || next == 'r')) {
      ++i; ++low; high += 2;
    } else {
      unsigned bytes = c < 128 ? 1 : c < 2048 ? 2 : 3;
      if (c >= 0xd800 && c <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) { ++i; bytes = 4; }
      low += bytes; high += bytes;
    }
  }
  return carried == ~0u ? low : carried >= low && carried <= high ? carried : 0;
}

struct Features {
  uint32_t engine, sample, order[18], count[18], index[18][200];
  double scores[18][200];

  void retain(unsigned f, unsigned row, double score) {
    auto& n = count[f];
    if (n == 200 && score <= scores[f][199]) return;
    unsigned lo = 0, hi = n;
    while (lo < hi) {
      unsigned mid = (lo + hi) / 2;
      if (score > scores[f][mid]) hi = mid;
      else lo = mid + 1;
    }
    if (n < 200) ++n;
    for (unsigned i = n - 1; i > lo; --i) {
      index[f][i] = index[f][i - 1];
      scores[f][i] = scores[f][i - 1];
    }
    index[f][lo] = row;
    scores[f][lo] = score;
  }

  void rank() {
    for (unsigned f = 0; f < 18; ++f) {
      unsigned k = f;
      while (k && count[order[k - 1]] < count[f]) { order[k] = order[k - 1]; --k; }
      order[k] = f;
    }
  }
};
static_assert(sizeof(Features) == 10838 * 4);

struct StringRow { uint32_t start, length, carried, features, signals, bytes, hints, map_bytes; };

inline bool scan(uint32_t* buf, unsigned size, unsigned count, unsigned first, unsigned mode) {
  const unsigned header = mode == 0 ? sizeof(Features) / 4 : 0;
  if (size < header || count > (size - header) / 8 || mode > 3) return false;
  auto* state = reinterpret_cast<Features*>(buf);
  if (!mode) for (auto n : state->count) if (n > 200) return false;
  auto* rows = reinterpret_cast<StringRow*>(buf + header);
  auto* text = reinterpret_cast<const Unit*>(buf + header + 8 * count);
  unsigned units = 2 * (size - header - 8 * count);
  for (unsigned k = 0; k < count; ++k) {
    auto& r = rows[k];
    if (r.start > units || r.length > units - r.start) return false;
    const Text s{text + r.start,r.length};
    // PR #10225: graphics matches have their own dictionary. Apply the
    // same raw-byte authority as signals, even for a non-signal string.
    // See tests/analysis/auto-depth-state-wasm.test.mjs (forged length).
    if (mode == 3) {
      const unsigned extent = span(s, r.carried);
      r.bytes = extent > 256 ? 256 : extent;
      continue;
    }
    const auto hits = dictionary.match(s);
    r.features = hits & 0x3ffff;
    r.signals = hits >> 22;
    if (mode == 2) r.hints = names.match(s);
    const auto engines = (hits >> 18) & 15;
    if (!mode && engines) {
      const unsigned engine = __builtin_ctz(engines) + 1;
      if (!state->engine || engine < state->engine) { state->engine = engine; state->sample = first + k; }
    }
    if (r.signals || (mode == 1 && r.features)) {
      const unsigned extent = span(s,r.carried);
      r.bytes = extent > 256 ? 256 : extent;
      r.map_bytes = extent > 128 ? 128 : extent;
    }
    if (!r.features) continue;
    unsigned lo = 0, hi = s.n;
    while (lo < hi && space(s.p[lo])) ++lo;
    while (hi > lo && space(s.p[hi - 1])) --hi;
    if (hi - lo < 2 || (hi - lo == 2 && !japanese(s.p[lo]) && !japanese(s.p[lo + 1]))) {
      r.features = 0; continue;
    }
    if (mode) continue;
    bool ja = false, ws = false, alnum = true;
    for (unsigned i = 0; i < s.n; ++i) {
      ja |= japanese(s.p[i]); ws |= space(s.p[i]); alnum &= word(s.p[i]);
    }
    // Every term contains an alphanumeric or a Japanese unit, so a
    // symbol-only row cannot reach the scoring branch.
    for (unsigned mask = r.features; mask; mask &= mask - 1) {
      const unsigned f = __builtin_ctz(mask);
      double score = weak(f) ? 0.35 : 0.6;
      if (s.n >= 6 && s.n <= 60) score += 0.15;
      if (ja) score += 0.15;
      if (ws) score += 0.05;
      if (alnum && s.n < 8) score -= 0.1;
      if (s.n > 120) score -= 0.2;
      state->retain(f,first + k,score < 0.1 ? 0.1 : score > 0.95 ? 0.95 : score);
    }
  }
  if (!mode) state->rank();
  return true;
}

}  // namespace hex::summary
