#!/usr/bin/env python3
"""Rebuild the public-app corpus for eval-pinpoint-corpus.mjs.

  python3 -I scripts/build-pinpoint-corpus.py --out <dir> [--set development|training2|training3d|holdout|holdout2|holdout3|holdout4|holdout3d|all] \\
          [--only app,app] [--cache <dir>] [--fixture <json>]

Reads pinpoint-3d-apps.json for 3D sets or pinpoint-public-apps.json otherwise.
--set all selects the original pinpoint-public-apps.json only unless --fixture
is supplied, in which case it selects all apps in that fixture.
Downloads the pinned archives,
takes one binary out of each, finds the answer functions by symbol name, then
removes every symbol. Writes <out>/<set>/<app> and <app>.json (the table read by
eval-pinpoint-ground-truth.mjs). Any hash or address mismatch is an error.
Archives are kept in --cache (default <out>/cache). Nothing is executed.
Byte-identical output needs the LLVM version named in the fixture.

Informational: this does not gate CI. The holdout set must stay unseen: do not
inspect its binaries and do not use its results for tuning.
"""
import argparse, hashlib, io, json, os, re, shutil, struct, subprocess, sys, tarfile, tempfile, urllib.request
from pathlib import Path

MEMBER_LIMIT, UNPACKED_LIMIT = 512 << 20, 8 << 30
SETS = 'development', 'training2', 'training3d', 'holdout', 'holdout2', 'holdout3', 'holdout4', 'holdout3d'


def tool(name, *args, **kw):
    exe = shutil.which(name + '-18') or shutil.which(name) or sys.exit(f'{name} not found')
    return subprocess.run([exe, *map(str, args)], check=True, capture_output=True, text=True, **kw).stdout


def sha256(path):
    with open(path, 'rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def fetch(archive, cache):
    path = cache / archive['sha256']
    if path.exists():
        if sha256(path) != archive['sha256']:
            raise ValueError(f'cached archive is damaged: {path}')
        return path
    problems = []
    for url in filter(None, (archive['url'], archive.get('mirror'))):
        part = path.with_suffix('.part')
        try:
            request = urllib.request.Request(url)
            repo = re.match(r'https://ghcr\.io/v2/(.+)/blobs/', url)
            if repo:  # anonymous read token, not forwarded to the redirect target
                with urllib.request.urlopen(f'https://ghcr.io/token?scope=repository:{repo[1]}:pull', timeout=60) as r:
                    request.add_unredirected_header('Authorization', 'Bearer ' + json.load(r)['token'])
            with urllib.request.urlopen(request, timeout=60) as r, open(part, 'wb') as f:
                if not r.url.startswith('https://'):
                    raise ValueError('redirected away from https')
                left = archive['size'] + 1
                while left and (block := r.read(min(left, 1 << 20))):
                    f.write(block)
                    left -= len(block)
            if sha256(part) != archive['sha256']:
                raise ValueError('sha256 mismatch')
            os.replace(part, path)
            return path
        except (OSError, ValueError) as error:
            part.unlink(missing_ok=True)
            problems.append(f'{url}: {error}')
    raise ValueError('download failed\n  ' + '\n  '.join(problems))


def deb_data(f):
    """Positions f at the data.tar.* member of a .deb (an ar archive, magic already read)."""
    while len(head := f.read(60)) == 60:
        name, size = head[:16].decode().strip().rstrip('/'), int(head[48:58])
        if name.startswith('data.tar'):
            return
        f.seek(size + size % 2, io.SEEK_CUR)
    raise ValueError('no data.tar in .deb')


def extract(archive, member, out):
    """Copies one regular file. Names in the archive never become paths on disk."""
    with open(archive, 'rb') as f:
        if f.read(8) == b'!<arch>\n':
            deb_data(f)
        else:
            f.seek(0)
        total = 0
        with tarfile.open(fileobj=f, mode='r|*') as tar:
            for m in tar:
                total += m.size
                if total > UNPACKED_LIMIT:
                    raise ValueError('archive unpacks to too much data')
                if m.name.removeprefix('./') != member:
                    continue
                if not m.isreg() or m.size > MEMBER_LIMIT:
                    raise ValueError(f'{member}: not a regular file of acceptable size')
                with open(out, 'wb') as o:
                    shutil.copyfileobj(tar.extractfile(m), o)
                return
    raise ValueError(f'{member}: not in archive')


def functions(path):
    rows = [r for l in tool('llvm-nm', '--defined-only', path).split('\n') if len(r := l.split(None, 2)) == 3 and r[1] in 'TtWw']
    names = tool('llvm-cxxfilt', input='\n'.join(r[2][1:] if r[2].startswith('__Z') else r[2] for r in rows)).split('\n')
    found = {}
    for name, row in zip(names, rows):
        found.setdefault(name, hex(int(row[0], 16)))
    return found


def scrub_macho(z):
    """Clears the export trie, which llvm-strip keeps."""
    o = 32
    for _ in range(struct.unpack_from('<I', z, 16)[0]):
        cmd, size = struct.unpack_from('<II', z, o)
        field = {0x80000033: 8, 0x22: 40, 0x80000022: 40}.get(cmd)  # LC_DYLD_EXPORTS_TRIE, LC_DYLD_INFO(_ONLY)
        if field:
            at, n = struct.unpack_from('<II', z, o + field)
            z[at:at + n] = bytes(n)
            struct.pack_into('<II', z, o + field, at, 0)
        o += size


def macho_strings(z):
    """Load command lookup, plus (nlist offset, raw name, name offset, defined) for each symbol."""
    commands, o, rows = {}, 32, []
    for _ in range(struct.unpack_from('<I', z, 16)[0]):
        cmd, size = struct.unpack_from('<II', z, o)
        commands[cmd] = o
        o += size
    at, n, text, _ = struct.unpack_from('<IIII', z, commands[2] + 8)  # LC_SYMTAB
    for o in range(at, at + n * 16, 16):
        name, kind = struct.unpack_from('<IB', z, o)
        if name and not kind & 0xe0:
            rows.append((o, bytes(z[text + name:z.index(0, text + name)]), text + name, bool(kind & 0x0e)))
    return commands, rows


def scrub_macho_defined(z, source):
    """Clears names of defined symbols that llvm-strip keeps for weak binding: symbol table, chained fixups, bind opcodes."""
    names = {r[1] for r in macho_strings(source)[1] if r[3] and not r[1].startswith(b'__mh_')}
    commands, rows = macho_strings(z)
    keep = {i for r in rows if r[1] not in names for i in range(r[2], r[2] + len(r[1]))}
    for o, name, at, _ in rows:
        if name in names:
            struct.pack_into('<I', z, o, 0)
            for i in range(at, at + len(name)):
                if i not in keep:
                    z[i] = 0
    if o := commands.get(0x80000034):  # LC_DYLD_CHAINED_FIXUPS
        at, size = struct.unpack_from('<II', z, o + 8)
        _, _, imports, text, n, form, _ = struct.unpack_from('<7I', z, at)
        step = {1: 4, 2: 8, 3: 16}[form]
        for i in range(n):
            entry = struct.unpack_from('<Q' if form == 3 else '<I', z, at + imports + i * step)[0]
            start = at + text + (entry >> 32 if form == 3 else entry >> 9)
            end = z.index(0, start)
            if bytes(z[start:end]) in names:
                z[start:end] = b'_' * (end - start)
    for cmd in (0x22, 0x80000022):  # LC_DYLD_INFO(_ONLY): bind, weak bind, lazy bind
        for field in (16, 24, 32) if cmd in commands else ():
            at, size = struct.unpack_from('<II', z, commands[cmd] + field)
            for m in re.finditer(rb'[\x40-\x4f]([!-~]+)\0', bytes(z[at:at + size])):
                if m[1] in names:
                    z[at + m.start(1):at + m.end(1)] = b'_' * len(m[1])


def scrub_elf(z):
    """Clears the names of defined dynamic symbols. Imports, needed libraries and versions stay."""
    base, (entry, count) = struct.unpack_from('<Q', z, 40)[0], struct.unpack_from('<HH', z, 58)
    sections = [struct.unpack_from('<IIQQQQIIQQ', z, base + i * entry) for i in range(count)]
    for table in sections:
        if table[1] != 11:  # SHT_DYNSYM
            continue
        text, keep, drop = sections[table[6]][4], set(), []
        span = lambda name: range(name, z.index(0, text + name) - text)
        for o in range(table[4], table[4] + table[5], 24):
            name, _, _, section = struct.unpack_from('<IBBH', z, o)
            if section and name:
                drop.append(span(name))
                struct.pack_into('<I', z, o, 0)
            else:
                keep.update(span(name))
        for s in sections:
            if s[1] == 6:  # SHT_DYNAMIC
                for o in range(s[4], s[4] + s[5], 16):
                    tag, value = struct.unpack_from('<QQ', z, o)
                    if tag in (1, 14, 15, 29):  # NEEDED, SONAME, RPATH, RUNPATH
                        keep.update(span(value))
            if s[1] == 0x6ffffffe:  # SHT_GNU_verneed
                o = s[4]
                for _ in range(s[7]):
                    _, n, file, aux, following = struct.unpack_from('<HHIII', z, o)
                    keep.update(span(file))
                    a = o + aux
                    for _ in range(n):
                        name, step = struct.unpack_from('<II', z, a + 8)
                        keep.update(span(name))
                        a += step
                    o += following
        for names in drop:
            for i in names:
                if i not in keep:
                    z[text + i] = 0


def build(app, out, cache):
    name, elf = app['name'], app['format'] == 'ELF'
    if not re.fullmatch(r'\w[\w.+-]*', name) or app['set'] not in SETS:
        raise ValueError('bad name or set')
    folder = out / app['set']
    folder.mkdir(parents=True, exist_ok=True)
    archives = [fetch(a, cache) for a in app['archives']]
    with tempfile.TemporaryDirectory(dir=out) as tmp:
        source, symbols, final = Path(tmp, 'source'), Path(tmp, 'symbols'), Path(tmp, 'out', name)
        extract(archives[0], app['member'], source)
        if elf:  # already stripped by Debian, the symbols are in the -dbgsym package
            extract(archives[1], app['symbols'], symbols)
        known, targets = functions(symbols if elf else source), []
        for i, q in enumerate(app['questions']):
            for f, address in zip(q['functions'], q['addresses'], strict=True):
                if known.get(f) != address:
                    raise ValueError(f'{f}: expected {address}, found {known.get(f)}')
                targets.append({'id': f'q{i}.{f.split("(")[0].strip("_")}', 'label': q['label'], 'vmAddress': address, 'symbol': f})
        final.parent.mkdir()
        if elf:
            shutil.copyfile(source, final)
        else:  # llvm-strip writes the output file name into the code signature
            tool('llvm-strip', '-o', final, source)
        z = bytearray(final.read_bytes())
        (scrub_elf if elf else scrub_macho)(z)
        if app.get('scrubDefined'):
            scrub_macho_defined(z, source.read_bytes())
        final.write_bytes(z)
        if (got := sha256(final)) != app['sha256']:
            raise ValueError(f'final sha256 {got}, expected {app["sha256"]} (LLVM version?)')
        final.chmod(0o644)
        table = Path(tmp, 'table')
        table.write_text(json.dumps({'binary': name, 'targets': targets}, ensure_ascii=False, indent=1), encoding='utf-8')
        os.replace(table, folder / f'{name}.json')
        os.replace(final, folder / name)


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--out', type=Path, required=True)
    p.add_argument('--set', choices=(*SETS, 'all'), default='development')
    p.add_argument('--only', help='comma separated app names')
    p.add_argument('--cache', type=Path)
    p.add_argument('--fixture', type=Path)
    o = p.parse_args()
    default = 'pinpoint-3d-apps.json' if o.set.endswith('3d') else 'pinpoint-public-apps.json'
    source = o.fixture or Path(__file__).resolve().parent.parent / 'tests/fixtures' / default
    fixture = json.loads(source.read_text(encoding='utf-8'))
    apps = [a for a in fixture['apps'] if o.set in ('all', a['set'])]
    if o.only:
        only = set(o.only.split(','))
        if missing := only - {a['name'] for a in apps}:
            sys.exit(f'not in set {o.set}: {", ".join(sorted(missing))}')
        apps = [a for a in apps if a['name'] in only]
    if f'version {fixture["llvm"]}' not in tool('llvm-strip', '--version'):
        print(f'warning: hashes were made with LLVM {fixture["llvm"]}', file=sys.stderr)
    cache = o.cache or o.out / 'cache'
    cache.mkdir(parents=True, exist_ok=True)
    failed = 0
    for app in apps:
        try:
            build(app, o.out, cache)
            print(f'ok      {app["set"]}/{app["name"]}  {app["sha256"]}', flush=True)
        except (OSError, ValueError, LookupError, struct.error, tarfile.TarError, subprocess.CalledProcessError) as error:
            failed += 1
            print(f'FAILED  {app["set"]}/{app["name"]}: {error}', flush=True)
    print(f'{len(apps) - failed}/{len(apps)} built')
    return failed > 0


if __name__ == '__main__':
    sys.exit(main())
