#!/usr/bin/env python3
"""Fits cpp/src/analysis/member_shape_table.hpp, the points of Scanner::shape().

  python3 -I scripts/fit-member-shape.py --cache <dir> [--check] [--write]

Input: the open source games of the sets `development` and `training2` in
tests/fixtures/pinpoint-public-apps.json (downloaded and verified by
build-pinpoint-corpus.py; about 1.5 GB). Their public symbols say which
functions change an amount: AddCredits, takeDamage, change_exp. The facts about
each function come from the engine source itself (HEX_SHAPE_FACTS), so the
fitted numbers and the running engine cannot disagree. Names, text, addresses
and the holdout sets are never an input of the fit.

Each point value is a one-split regression tree, summed per fact and limit, so
the table is a plain sum that can be read and explained. --check prints how the
answers of the fixture rank when their own game is left out (6 folds by name).
Needs g++, llvm-nm, llvm-cxxfilt, and the Python packages lief, numpy, lightgbm.
"""
import argparse
import hashlib
import importlib.util
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

import lief
import lightgbm
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
TABLE = ROOT / 'cpp/src/analysis/member_shape_table.hpp'
FACTS = ('stores updates words calls width offset changed plusArg minusArg minusOne arguments '
         'byFirst bySecond loads writes zeros global objectArg element').split()
FOLDS, NEGATIVES, LEAST = 6, 2000, .08
TREE = dict(objective='binary', num_leaves=2, learning_rate=.07, n_estimators=300, min_child_samples=8, colsample_bytree=.6,
            subsample=.8, subsample_freq=1, reg_lambda=5, max_bin=24, verbosity=-1, n_jobs=1)

HARNESS = r'''
#include <cstdint>
#include <cstdio>
#include <vector>
static FILE* sink;
#define HEX_SHAPE_FACTS(fn, i, x) do { uint32_t h = fn; fwrite(&h, 4, 1, sink); fwrite(x, 4, kFacts, sink); } while (0)
#include "analysis/member_scan.cpp"
template <class T> std::vector<T> read(FILE* f) {
  uint64_t n = 0;
  if (fread(&n, 8, 1, f) != 1) return {};
  std::vector<T> v(n);
  if (n && fread(v.data(), sizeof(T), n, f) != n) v.clear();
  return v;
}
int main(int, char** a) {
  FILE* f = fopen(a[1], "rb");
  const auto code = read<U>(f); const auto starts = read<V>(f); const auto ranges = read<Range>(f);
  fclose(f);
  std::vector<Function> functions;
  for (size_t i = 0; i < starts.size(); ++i)
    functions.push_back({U((starts[i] - starts[0]) / 4), i + 1 < starts.size() ? U((starts[i + 1] - starts[0]) / 4) : U(code.size()), starts[i]});
  std::vector<U> counts(kOffsets);
  std::vector<Row> rows(65536);
  static Work work;
  Input in{};
  in.code = code.data(); in.counts = counts.data();
  in.functions = functions.data(); in.function_count = U(functions.size());
  in.ranges = ranges.data(); in.range_count = U(ranges.size());
  sink = fopen(a[2], "wb");
  for (U i = 0; i < functions.size(); ++i) if (functions[i].last - functions[i].first <= kMaxWords) {
    Output out{rows.data(), U(rows.size())};
    Scanner(in, work, out, i).run();
  }
  return fclose(sink);
}
'''

# ---- which symbol names say that a function changes an amount ----
AMOUNT = set('''money gold coin coins cash credit credits funds wealth currency bucks resource resources power hp health hitpoints
hitpoint life damage heal hurt energy hull hits mp mana magic sp psp exp xp experience level lvl levels score scores lives ammo bullets
ammunition fuel timer countdown timeleft timelimit food hunger nutrition satiety stamina fatigue moves shield shields armor armour
reputation fame karma piety alignment'''.split())
VERB = set('''add gain give earn inc increase incr change set award reward spend pay lose take modify adjust mod do heal heals hurt hit
damage deduct use consume withdraw subtract sub dec decrease decr update advance drain restore pickup collect recover boost bump apply
inflict up raise grant remove reduce regen regenerate refill cure injure tick step'''.split())
OTHER = set('''get is has draw show print render load save parse format test menu init create make find check can calc compute display read
write str string to from operator on handle parsexml toggle color text label bar widget dialog window sound play anim effect icon name list
map file script lua cmd parsecfg select sort compare cmp send receive recv packet net msg message help info descr desc describe option config
cfg editor edit ai estimate predict expected max min default cost price value rate required needed table screen page panel tooltip generate
gen spawn build new delete free destroy alloc register unregister tile image sprite texture font settings'''.split())
LIBRARY = re.compile(r'^(std::|__gnu|void std|boost|non-virtual|virtual|vtable|typeinfo|guard|GLOBAL|_?SDL_|_?png|_?FT_|_?lua|_?av_|fmt::'
                     r'|Im[A-Z]|irr::|sq_|_?Sq|asio)|lambda|_GLOBAL|operator|\{')


def changes_amount(name):
    if LIBRARY.search(name):
        return False
    name = re.sub(r' \(\..*', '', name.replace('(anonymous namespace)::', '')).split('(')[0]
    for _ in range(2):
        name = re.sub(r'<[^<>]*>', '', name)
    name = re.sub(r'([a-z0-9])([A-Z])', r'\1_\2', name.split('::')[-1])
    words = [w for w in re.split(r'[^a-z]+', re.sub(r'([A-Z]+)([A-Z][a-z])', r'\1_\2', name).lower()) if w]
    if not words or len(words) > 6 or not AMOUNT & set(words) or OTHER & set(words):
        return False
    if words.count('damage') and AMOUNT & set(words) == {'damage'} and VERB & set(words) - {'damage'} == {'set'}:
        return False
    return bool(VERB & set(words))


# ---- facts of every function, from the engine ----
def symbols(corpus, path):
    rows = [r for l in corpus.tool('llvm-nm', '--defined-only', path).split('\n') if len(r := l.split(None, 2)) == 3 and r[1] in 'TtWw']
    names = corpus.tool('llvm-cxxfilt', input='\n'.join(r[2][1:] if r[2].startswith('__Z') else r[2] for r in rows)).split('\n')
    return {int(r[0], 16): n for n, r in zip(names, rows)}


def pack(out, *arrays):
    with open(out, 'wb') as f:
        for a, n in arrays:
            f.write(np.uint64(n).tobytes() + a.tobytes())


def facts(app, corpus, cache, tool, tmp):
    archives, elf = [corpus.fetch(a, cache) for a in app['archives']], app['format'] == 'ELF'
    image, named = tmp / 'image', tmp / 'named'
    corpus.extract(archives[0], app['member'], image)
    if elf:
        corpus.extract(archives[1], app['symbols'], named)
    known, binary = symbols(corpus, named if elf else image), lief.parse(str(image))
    text = max((s for s in binary.sections if s.name in ('.text', '__text')), key=lambda s: s.size)
    base, size = text.virtual_address, text.size & ~3
    code = np.frombuffer(image.read_bytes()[text.offset:text.offset + size], dtype='<u4')
    starts = np.array(sorted({base} | {a for a in known if base <= a < base + size and not a & 3}), dtype='<u8')
    ranges = []
    for s in binary.sections:
        name = s.name.strip('._')
        text_like = any(x in name for x in ('rodata', 'cstring')) and 'data.rel' not in name
        if s.size and s.virtual_address and s.name != text.name and (text_like or any(x in name for x in ('data', 'bss', 'common', 'got', 'const'))):
            ranges.append((1 if text_like else 2, s.virtual_address, s.virtual_address + s.size))
    ranges = np.array(ranges, dtype='<u8').reshape(-1, 3)
    pack(tmp / 'in', (code, len(code)), (starts, len(starts)), (ranges, len(ranges)))
    subprocess.run([tool, tmp / 'in', tmp / 'out'], check=True)
    rows = np.fromfile(tmp / 'out', dtype='<u4').reshape(-1, 1 + len(FACTS))
    index = {int(a): i for i, a in enumerate(starts)}
    questions = [[index[a] for x in q['addresses'] if (a := int(x, 16)) in index] for q in app['questions']]
    wanted = {index[a] for a, n in known.items() if a in index and changes_amount(n)}.union(*questions)
    return dict(name=app['name'], count=len(starts), fn=rows[:, 0].astype(int), x=rows[:, 1:].astype(np.float32),
                y=np.isin(rows[:, 0], list(wanted)), questions=questions)


# ---- the fit ----
def fit(apps, seeds):
    table = {}
    for seed in seeds:
        random, x, y, w = np.random.default_rng(seed), [], [], []
        for a in apps:
            yes, no = np.flatnonzero(a['y']), np.flatnonzero(~a['y'])
            take = np.concatenate([yes, random.choice(no, min(len(no), NEGATIVES), replace=False)]).astype(int)
            fn, positive = a['fn'][take], a['y'][take]
            # Every game and every function counts alike, however large it is.
            each = min(1, 6 / max(1, len(set(a['fn'][yes])))) / np.bincount(fn)[fn]
            x.append(a['x'][take]); y.append(positive); w.append(np.where(positive, each, .03) * 30)
        model = lightgbm.LGBMClassifier(**TREE).fit(np.concatenate(x), np.concatenate(y), sample_weight=np.concatenate(w))
        for t in model.booster_.dump_model()['tree_info']:
            t = t['tree_structure']
            if 'split_feature' in t:
                key = t['split_feature'], int(np.floor(t['threshold']))
                table[key] = table.get(key, 0) + (t['right_child']['leaf_value'] - t['left_child']['leaf_value']) / len(seeds)
    return {k: round(v, 2) for k, v in sorted(table.items()) if abs(v) >= LEAST}


def ranks(app, table):
    score = sum(w * (app['x'][:, fact] > over) for (fact, over), w in table.items())
    best = np.full(app['count'], -np.inf)
    np.maximum.at(best, app['fn'], score)
    for q in app['questions']:
        top = max((best[i] for i in q), default=-np.inf)
        yield app['count'] if top == -np.inf else int((best > top).sum() + 1 + ((best == top).sum() - 1) // 2)


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--cache', type=Path, required=True)
    p.add_argument('--check', action='store_true')
    p.add_argument('--write', action='store_true')
    o = p.parse_args()
    spec = importlib.util.spec_from_file_location('corpus', ROOT / 'scripts/build-pinpoint-corpus.py')
    corpus = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(corpus)
    lief.logging.disable()
    listed = json.loads((ROOT / 'tests/fixtures/pinpoint-public-apps.json').read_text(encoding='utf-8'))['apps']
    o.cache.mkdir(parents=True, exist_ok=True)
    apps = []
    with tempfile.TemporaryDirectory() as folder:
        folder = Path(folder)
        (folder / 'harness.cpp').write_text(HARNESS)
        tool = folder / 'harness'
        subprocess.run(['g++', '-std=c++20', '-O2', '-w', f'-I{ROOT}/cpp/include', f'-I{ROOT}/cpp/src', folder / 'harness.cpp',
                        ROOT / 'cpp/src/targets/arm64_decode.cpp', '-o', tool], check=True)
        for app in listed:
            if app['set'] in ('development', 'training2'):
                with tempfile.TemporaryDirectory(dir=folder) as tmp:
                    apps.append(facts(app, corpus, o.cache, tool, Path(tmp)))
    print(f'{len(apps)} games, {sum(len(set(a["fn"][a["y"]])) for a in apps)} functions that change an amount')
    if o.check:
        found = []
        for f in range(FOLDS):
            own = [a for a in apps if int(hashlib.sha256(a['name'].encode()).hexdigest(), 16) % FOLDS == f]
            table = fit([a for a in apps if a not in own], range(4)) if own else {}
            found += [r for a in own for r in ranks(a, table)]
        v = np.array(found)
        print(f'{len(v)} questions, form alone, own game left out:', *(f'top{k} {np.mean(v <= k):.1%}' for k in (1, 3, 10, 40)), f'MRR {np.mean(1 / v):.3f}')
    table = fit(apps, range(8))
    lines = ['// Generated by scripts/fit-member-shape.py; do not edit. {fact, over, points}, facts as in Scanner::facts().',
             'constexpr float kShapeLeast = 0.0f;', 'constexpr Step kShape[] = {']
    for fact, name in enumerate(FACTS):
        if steps := [f'{{{fact}, {over}, {float(w)}f}},' for (g, over), w in table.items() if g == fact]:
            lines.append(f'  {" ".join(steps)}  // {name}')
    text = '\n'.join([*lines, '};', ''])
    if o.write:
        TABLE.write_text(text, encoding='utf-8')
    else:
        print(text)


if __name__ == '__main__':
    sys.exit(main())
