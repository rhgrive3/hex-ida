#!/usr/bin/env python3
"""Compare independent, serial before/after captures. Python 3; no dependencies.
Usage: python3 compare-results.py <evidence-directory> [output.json]
Raises rather than accepting missing cases, changed outputs or mixed sources.
"""
import gzip
import hashlib
import json
import math
import os
import re
from pathlib import Path
import statistics
import sys
import tempfile


def require(condition, message):
    if not condition:
        raise ValueError(message)


def publish_comparison(destination, chunks):
    """REG-COMPARE-PUBLISH (#10282): never expose a partially written report."""
    destination.parent.mkdir(parents=True, exist_ok=True)
    output = tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=destination.parent,
                                         prefix=f'.{destination.name}.{os.getpid()}.', delete=False)
    staging = Path(output.name)
    try:
        with output:
            output.writelines(chunks)
            output.write('\n')
        staging.replace(destination)
    finally:
        staging.unlink(missing_ok=True)


def main():
    if len(sys.argv) not in (2, 3):
        raise SystemExit(__doc__)
    root = Path(sys.argv[1]).resolve()
    destination = Path(sys.argv[2]) if len(sys.argv) == 3 else root / 'comparison.json'
    read = lambda name: json.loads((root / name).read_text(encoding='utf-8'))
    before = read('baseline-canonical.json')
    after = read('candidate-canonical.json')
    require(before['profile'] == after['profile'], 'measurement profile changed')
    for key in ('corpusSha256', 'profileSha256', 'node', 'v8', 'platform', 'arch', 'cpu', 'canonicalApi'):
        require(before['metadata'][key] == after['metadata'][key], f'metadata mismatch: {key}')
    for key in ('procedureVersion', 'repetitions', 'aggregate', 'publishedLedgers', 'runs'):
        require(before['result'][key] == after['result'][key], f'canonical mismatch: {key}')
    require(before['summaries'] == after['summaries'], 'case summaries changed')
    runs = before['result']['runs']
    require(len(runs) == before['result']['repetitions'], 'missing repetition')
    require(bool(runs) and all(run for run in runs), 'empty canonical run')
    # REG-PERF-CAPTURE-COVERAGE: identical truncated reports are not a complete comparison.
    # Each repetition must have the same unique population, not merely the same length.
    population = None
    for run in runs:
        ids = [item['id'] for item in run]
        require(all(isinstance(i, str) and i for i in ids) and len(set(ids)) == len(ids),
                'invalid or duplicate canonical case')
        if population is None:
            population = set(ids)
        require(set(ids) == population, 'canonical case set changed between repetitions')
    canonical_count = sum(len(run) for run in runs)
    # REG-CANONICAL-EVIDENCE: the producer publishes each duration rounded
    # to 0.001 ms but computes the median from the original observations.
    for label, doc in [('baseline', before), ('candidate', after)]:
        result = doc['result']
        require(type(result['repetitions']) is int and result['repetitions'] > 0 and
                result['aggregate'] == 'median', f'invalid canonical procedure: {label}')
        # REG-PERF-PROFILE-REPETITIONS: corpus-measure passes this declared
        # value directly to the canonical producer; two truncated reports
        # must not pass merely because both contain the same fewer samples.
        planned = doc['profile'].get('performance', {}).get('repetitions')
        require(type(planned) is int and planned == result['repetitions'],
                f'profile repetition count differs from observations: {label}')
        summaries = doc['summaries']
        require(isinstance(summaries, list) and len(summaries) == len(runs), 'missing run summary')
        for summary, run in zip(summaries, result['runs']):
            failures = [{'id': r['id'], 'failure': r['failure']} for r in run if r.get('failure')]
            require(type(summary['inputs']) is int and summary['inputs'] == len(run) and
                    type(summary['successful']) is int and summary['successful'] == len(run) - len(failures) and
                    summary['failures'] == failures and
                    type(summary['semantic']) is int and summary['semantic'] == sum(r.get('semantic') is True for r in run) and
                    type(summary['publishedLedgers']) is int and summary['publishedLedgers'] ==
                    sum((r.get('phase8') or {}).get('published') is True for r in run),
                    'run summary count differs from observations')
        observation = result['coldActiveFunctionMs']
        samples, median = observation['samples'], observation['medianMs']
        require(isinstance(samples, list) and len(samples) == len(runs) and
                all(type(x) in (int, float) and math.isfinite(x) and x >= 0 for x in samples),
                f'invalid canonical samples: {label}')
        require(type(median) in (int, float) and math.isfinite(median) and median > 0,
                f'invalid canonical median: {label}')
        rounded = statistics.median(samples)
        require(math.isfinite(rounded) and
                abs(median - rounded) <= 0.0005 + max(math.ulp(median), math.ulp(rounded)),
                f'canonical median differs from samples: {label}')
        rss = doc['metadata']['maxRssKiB']
        require(type(rss) is int and rss > 0, f'invalid canonical peak RSS: {label}')

    def metrics(b, a):
        return {'baselineMs': b, 'candidateMs': a, 'speedup': b / a,
                'reductionPercent': (1 - a / b) * 100, 'deltaMs': a - b}

    sources = {label: doc['metadata']['sourceManifest']['sha256']
               for label, doc in [('baseline', before), ('candidate', after)]}
    micro_docs = {}
    for label in sources:
        micro_docs[label] = [read(f'{label}-micro-round{round_no}.json') for round_no in (1, 2)]
        for doc in micro_docs[label]:
            # PERF-SETUP-COUNTS: a smoke report is not a timing experiment.
            require(doc.get('mode', 'timed') == 'timed', 'setup or unknown micro mode')
            require(doc['sourceManifest']['sha256'] == sources[label], 'micro source changed')
            for key in ('node', 'platform', 'arch', 'cpu'):
                require(doc[key] == before['metadata'][key], f'micro environment changed: {key}')
    names = [row['name'] for row in micro_docs['baseline'][0]['results']]
    require(len(names) == len(set(names)) and names, 'missing or duplicate micro cases')
    for docs in micro_docs.values():
        for doc in docs:
            require([row['name'] for row in doc['results']] == names, 'micro case set changed')
    micro = []
    for index, name in enumerate(names):
        rows = [doc['results'][index] for docs in micro_docs.values() for doc in docs]
        for key in ('iterations', 'warmupIterations', 'repetitions', 'outputSha256'):
            require(all(row[key] == rows[0][key] for row in rows), f'micro mismatch: {name}/{key}')
        # Validate each process independently: six samples plus eight is not two rounds of seven.
        for row in rows:
            require(isinstance(row['outputSha256'], str) and
                    re.fullmatch(r'[0-9a-f]{64}', row['outputSha256']) is not None,
                    f'invalid output SHA-256: {name}')
            require(type(row['repetitions']) is int and row['repetitions'] == 7,
                    f'expected seven timed repetitions: {name}')
            require(type(row['iterations']) is int and row['iterations'] > 0,
                    f'invalid timed iteration count: {name}')
            require(type(row['warmupIterations']) is int and
                    row['warmupIterations'] == min(5, row['iterations']),
                    f'invalid warmup count: {name}')
            require(isinstance(row['samplesMs'], list) and len(row['samplesMs']) == 7,
                    f'missing micro sample: {name}')
            require(all(type(v) in (int, float) and math.isfinite(v) and v >= 0 for v in row['samplesMs']),
                    f'invalid micro sample: {name}')
        samples = {label: [sample for doc in docs for sample in doc['results'][index]['samplesMs']]
                   for label, docs in micro_docs.items()}
        require(all(statistics.median(values) > 0 for values in samples.values()),
                f'no positive median for timing ratio: {name}')
        micro.append({'name': name,
                      **metrics(statistics.median(samples['baseline']), statistics.median(samples['candidate'])),
                      'samplesPerVariant': len(samples['baseline']), 'outputSha256': rows[0]['outputSha256']})

    captures = {}
    captures_hashes = {}
    for label in sources:
        doc = read(f'{label}-capture-hashes.json')
        require(doc['metadata']['sourceManifest']['sha256'] == sources[label], 'capture source changed')
        with gzip.open(root / f'{label}-capture.jsonl.gz', 'rt', encoding='utf-8') as stream:
            captures[label] = [json.loads(line) for line in stream]
        captures_hashes[label] = doc['records']
        # Python compares False equal to 0, so test the type on both sides and in each index.
        for group in (captures[label], doc['records']):
            require(all(type(row['phase8Optimize']) is bool for row in group), 'invalid capture mode')
            for row in group:
                if 'failure' in row:
                    failure, obs = row['failure'], row.get('observation') or {}
                    require(isinstance(failure, str) and failure and 'fields' not in row and
                            obs.get('id') == row['id'] and obs.get('failure') == failure and
                            (group is not captures[label] or row.get('values') == {}),
                            'invalid failed capture')
                    continue
                for desc in row['fields'].values():
                    require(isinstance(desc, dict) and type(desc.get('present')) is bool and
                            type(desc.get('bytes')) is int and desc['bytes'] >= 0, 'invalid captured field descriptor')
        require([{k: v for k, v in record.items() if k != 'values'} for record in captures[label]]
                == doc['records'], 'capture index differs from payload')
    require(captures['baseline'] == captures['candidate'], 'full captured output changed')
    require(captures_hashes['baseline'] == captures_hashes['candidate'], 'capture hash index changed')
    records = captures['baseline']
    expected_ids = {(case_id, optimize) for case_id in population for optimize in (False, True)}
    actual_ids = [(item['id'], item['phase8Optimize']) for item in records]
    require(len(actual_ids) == len(expected_ids) and set(actual_ids) == expected_ids, 'missing or duplicate capture case')
    present = absent = successes = failures = 0
    per_field = {}
    for record in records:
        if record.get('failure'):
            failures += 1
            continue
        successes += 1
        # corpus-capture emits one descriptor even for each field that is absent.
        # A blank descriptor map is therefore incomplete, not six deliberately absent values.
        fields, values = record['fields'], record['values']
        required = {'semanticAst', 'types', 'evidence', 'phase8', 'pseudocode', 'sourceMap'}
        require(isinstance(fields, dict) and isinstance(values, dict) and
                required <= fields.keys() and fields.keys() == values.keys(), 'incomplete captured fields')
        for field, descriptor in fields.items():
            counts = per_field.setdefault(field, {'present': 0, 'absent': 0})
            value = record['values'][field]
            if descriptor['present']:
                require(isinstance(value, str), f'invalid captured text: {field}')
                data = value.encode('utf-8')
                require(len(data) == descriptor['bytes'], f'byte size mismatch: {field}')
                require(hashlib.sha256(data).hexdigest() == descriptor['sha256'], f'bad capture hash: {field}')
                present += 1
                counts['present'] += 1
            else:
                require(value is None and descriptor['bytes'] == 0 and descriptor['sha256'] is None,
                        f'invalid absent field: {field}')
                absent += 1
                counts['absent'] += 1
    rss_b = before['metadata']['maxRssKiB'] / 1024
    rss_a = after['metadata']['maxRssKiB'] / 1024
    result = {
        'sourceManifests': sources,
        'profileSha256': before['metadata']['profileSha256'],
        'corpusSha256': before['metadata']['corpusSha256'],
        'canonical': {**metrics(before['result']['coldActiveFunctionMs']['medianMs'],
                               after['result']['coldActiveFunctionMs']['medianMs']),
                      'baselineSamplesMs': before['result']['coldActiveFunctionMs']['samples'],
                      'candidateSamplesMs': after['result']['coldActiveFunctionMs']['samples'],
                      'exactMatchingObservations': canonical_count,
                      'runs': [{'inputs': row['inputs'], 'successes': row['successful'],
                                'failures': len(row['failures']), 'semantic': row['semantic'],
                                'publishedLedgers': row['publishedLedgers']} for row in before['summaries']],
                      'includesExistingFailedInputsInDenominator': True,
                      'maxRss': {'baselineMiB': rss_b, 'candidateMiB': rss_a, 'deltaMiB': rss_a - rss_b,
                                 'increasePercent': (rss_a / rss_b - 1) * 100}},
        'capture': {'exactMatchingCases': len(records), 'successes': successes, 'unchangedFailures': failures,
                    'exactMatchingPresentFields': present, 'matchingAbsentFields': absent, 'perField': per_field},
        'microProcedure': 'Each variant: median of 14 samples from two reports, seven samples per report; process independence and run order not attested.',
        'micro': micro,
        'limitations': ['Synthetic micro workloads are not browser/UI frame-time measurements.',
                        'Equality is established for recorded outputs, not a proof for every possible input.',
                        'This comparison does not establish the status of the full test suite or build.']}
    encoder = json.JSONEncoder(ensure_ascii=False, indent=2, allow_nan=False)
    publish_comparison(destination, encoder.iterencode(result))
    print(f"PASS: {canonical_count} observations, {len(records)} full captures, {present} present fields; "
          f"{len(micro)} micro output hashes across four reports.")
    print(f"Canonical reduction: {result['canonical']['reductionPercent']:.3f}%; output: {destination}")


if __name__ == '__main__':
    main()
