"""Compare the ordinary public HTML/CSS/JS files with an approved build.

Produce a JSON receipt from a generated dist directory and separately from a
locally saved public snapshot containing index.html, runtime-manifest.json and
the two referenced assets. Compare using --expect APPROVED.json. This is a
read-only offline check, not a deploy command, and does not load/execute code
or establish source-commit or runtime-binary equivalence.
"""
import argparse
import hashlib
from html.parser import HTMLParser
import json
from pathlib import Path
import re
import sys

SCHEMA = 'public-static-receipt-v1'
ASSET_RE = {
    'style': re.compile(r'/assets/style\.([a-f0-9]{12})\.css'),
    'loader': re.compile(r'/assets/loader\.([a-f0-9]{12})\.js'),
}


class EntryAssets(HTMLParser):
    def __init__(self):
        super().__init__()
        self.assets = {'style': [], 'loader': []}

    def handle_starttag(self, tag, attrs):
        if tag == 'script':
            kind, attribute = 'loader', 'src'
        elif tag == 'link' and 'stylesheet' in (dict(attrs).get('rel') or '').lower().split():
            kind, attribute = 'style', 'href'
        else:
            return
        values = [v for k, v in attrs if k == attribute]
        if any(isinstance(v, str) and f'/assets/{kind}.' in v for v in values):
            if len(values) != 1 or not ASSET_RE[kind].fullmatch(values[0]):
                raise ValueError(f'Invalid generated {kind} reference')
            self.assets[kind].append(values[0])


def read_local(root, relative):
    path = (root / relative).resolve(strict=True)
    if not path.is_relative_to(root) or not path.is_file():
        raise ValueError(f'Not a local release file: {relative}')
    return path.read_bytes()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def make_receipt(dist):
    root = Path(dist).resolve(strict=True)
    html = read_local(root, 'index.html')
    manifest_bytes = read_local(root, 'runtime-manifest.json')
    manifest = json.loads(manifest_bytes)
    if not isinstance(manifest, dict):
        raise ValueError('Invalid runtime manifest')
    build_id, version = manifest.get('buildId'), manifest.get('runtimeVersion')
    if not isinstance(build_id, str) or not re.fullmatch('[a-f0-9]{24}', build_id):
        raise ValueError('Invalid buildId')
    if not isinstance(version, str) or not re.fullmatch(r'[0-9]+(?:\.[0-9]+)+', version):
        raise ValueError('Invalid runtimeVersion')
    parser = EntryAssets()
    parser.feed(html.decode('utf-8'))
    parser.close()
    assets = {}
    for kind, values in parser.assets.items():
        if len(values) != 1:
            raise ValueError(f'Expected exactly one generated {kind} reference, got {len(values)}')
        url = values[0]
        content = read_local(root, url.removeprefix('/'))
        sha256 = digest(content)
        if sha256[:12] != ASSET_RE[kind].fullmatch(url)[1]:
            raise ValueError(f'Filename hash does not match bytes: {url}')
        assets[url] = {'sha256': sha256, 'bytes': len(content)}
    return {'schema': SCHEMA, 'buildId': build_id, 'runtimeVersion': version,
            'htmlSha256': digest(html), 'manifestSha256': digest(manifest_bytes), 'assets': assets}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dist', required=True, type=Path)
    parser.add_argument('--expect', type=Path, help='JSON receipt from the approved dist directory')
    args = parser.parse_args()
    try:
        actual = make_receipt(args.dist)
        if args.expect is not None and json.loads(args.expect.read_text(encoding='utf-8')) != actual:
            raise ValueError('Public static files differ from the approved receipt')
    except (OSError, UnicodeError, ValueError) as exc:
        print(f'Release receipt: {exc}', file=sys.stderr)
        return 1
    print(json.dumps(actual, indent=2, sort_keys=True))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
