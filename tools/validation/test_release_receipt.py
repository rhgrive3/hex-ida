"""Offline release receipt checks with self-authored text fixtures."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).with_name('release-receipt.py')


class ReceiptTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / 'assets').mkdir()
        self.css = self.asset('style', 'css', b'body { color: #123; }')
        self.js = self.asset('loader', 'js', b'console.log("approved text");')
        self.manifest = {'buildId': 'a' * 24, 'runtimeVersion': '2.2.0.1'}
        (self.root / 'runtime-manifest.json').write_text(json.dumps(self.manifest))
        self.html = f'<link rel="stylesheet" href="{self.css}"><script src="{self.js}"></script>'
        (self.root / 'index.html').write_text(self.html)

    def asset(self, name, extension, contents):
        path = f'/assets/{name}.{hashlib.sha256(contents).hexdigest()[:12]}.{extension}'
        (self.root / path[1:]).write_bytes(contents)
        return path

    def cli(self, *args):
        return subprocess.run([sys.executable, str(SCRIPT), '--dist', str(self.root), *args],
                              capture_output=True, text=True)

    def receipt(self):
        output = self.cli()
        self.assertEqual(output.returncode, 0, output.stderr)
        return json.loads(output.stdout)

    def assert_rejected(self, reason):
        output = self.cli()
        self.assertNotEqual(output.returncode, 0)
        self.assertIn(reason, output.stderr)

    def test_approved_receipt_exact_bytes(self):
        receipt = self.receipt()
        for asset in (self.css, self.js):
            content = (self.root / asset[1:]).read_bytes()
            self.assertEqual(receipt['assets'][asset], {'sha256': hashlib.sha256(content).hexdigest(), 'bytes':len(content)})
        self.assertEqual(receipt['htmlSha256'], hashlib.sha256(self.html.encode()).hexdigest())
        self.assertEqual(receipt['manifestSha256'], hashlib.sha256((self.root / 'runtime-manifest.json').read_bytes()).hexdigest())
        approved = self.root / 'approved.json'
        approved.write_text(json.dumps(receipt))
        self.assertEqual(self.cli('--expect', str(approved)).returncode, 0)
        (self.root / 'index.html').write_text(self.html + '\n')
        self.assertNotEqual(self.cli('--expect', str(approved)).returncode, 0)

    def test_manifest_byte_change_does_not_match(self):
        approved = self.root / 'approved.json'
        approved.write_text(json.dumps(self.receipt()))
        (self.root / 'runtime-manifest.json').write_text(json.dumps(self.manifest, indent=2))
        self.assertNotEqual(self.cli('--expect', str(approved)).returncode, 0)

    def test_stale_bytes(self):
        (self.root / self.css[1:]).write_text('changed')
        self.assert_rejected('Filename hash')

    def test_duplicate_entry(self):
        (self.root / 'index.html').write_text(self.html + self.html)
        self.assert_rejected('exactly one')

    def test_missing_reference(self):
        (self.root / 'index.html').write_text(f'<script src="{self.js}"></script>')
        self.assert_rejected('exactly one')

    def test_external_reference_not_followed(self):
        (self.root / 'index.html').write_text(self.html.replace(self.js, 'https://example.invalid' + self.js))
        self.assert_rejected('Invalid generated loader')

    def test_invalid_manifest(self):
        for build_id in (['a'*24], None, 'short'):
            (self.root / 'runtime-manifest.json').write_text(json.dumps(dict(self.manifest, buildId=build_id)))
            self.assert_rejected('Invalid buildId')

    def test_missing_referenced_file(self):
        (self.root / self.js[1:]).unlink()
        self.assert_rejected('No such file')

    def test_only_matching_file_expected(self):
        approved = self.root / 'approved.json'
        approved.write_text(json.dumps(dict(self.receipt(), buildId='b'*24)))
        self.assertNotEqual(self.cli('--expect', str(approved)).returncode, 0)


if __name__ == '__main__':
    unittest.main()
