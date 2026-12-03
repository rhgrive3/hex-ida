import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  compareQualityReports,
  extractFunctionMetrics,
} from '../../tools/decompiler/ir-quality-compare.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const COMPARE_SCRIPT = path.join(REPO_ROOT, 'tools/decompiler/ir-quality-compare.mjs');

test('compareQualityReports computes per-function diffs and worse_functions/worse_ratio accurately', () => {
  const shadowReport = {
    schema_version: 1,
    functions: [
      {
        id: 'fn_b',
        name: 'beta',
        quality: {
          goto_count: 3,
          cast_count: 1,
          line_count: 20,
          partial_calls: 2,
          unknown_types: 1,
        },
      },
      {
        id: 'fn_a',
        name: 'alpha',
        quality: {
          goto_count: 0,
          cast_count: 1,
          line_count: 10,
          partial_calls: 0,
          unknown_types: 0,
        },
      },
      {
        id: 'fn_c',
        name: 'gamma',
        quality: {
          goto_count: 1,
          cast_count: 4,
          line_count: 15,
          partial_calls: 0,
          unknown_types: 2,
        },
      },
    ],
  };

  const adoptedReport = {
    schema_version: 1,
    functions: [
      {
        id: 'fn_c',
        name: 'gamma',
        quality: {
          goto_count: 1,
          cast_count: 4,
          line_count: 15,
          partial_calls: 0,
          unknown_types: 0,
        },
      },
      {
        id: 'fn_a',
        name: 'alpha',
        quality: {
          goto_count: 1,
          cast_count: 2,
          line_count: 12,
          partial_calls: 0,
          unknown_types: 0,
        },
      },
      {
        id: 'fn_b',
        name: 'beta',
        quality: {
          goto_count: 1,
          cast_count: 2,
          line_count: 18,
          partial_calls: 1,
          unknown_types: 1,
        },
      },
    ],
  };

  const result = compareQualityReports(shadowReport, adoptedReport);

  assert.equal(result.schema_version, 1);
  assert.equal(result.shadow_function_count, 3);
  assert.equal(result.adopted_function_count, 3);
  assert.equal(result.total_function_count, 3);
  assert.equal(result.comparable_function_count, 3);
  assert.equal(result.worse_function_count, 2);
  assert.equal(result.worse_ratio, 0.666667);

  // Deterministic order by id: fn_a, fn_b, fn_c
  assert.deepEqual(
    result.functions.map((f) => f.id),
    ['fn_a', 'fn_b', 'fn_c'],
  );

  // fn_a improved or equal across all metrics
  assert.equal(result.functions[0].worse, false);
  assert.deepEqual(result.functions[0].worse_metrics, []);
  assert.deepEqual(result.functions[0].diff, {
    goto: -1,
    cast: -1,
    lines: -2,
    partial_calls: 0,
    unknown_types: 0,
  });

  // fn_b regressed on goto (+2), lines (+2), partial_calls (+1)
  assert.equal(result.functions[1].worse, true);
  assert.deepEqual(result.functions[1].worse_metrics, ['goto', 'lines', 'partial_calls']);
  assert.deepEqual(result.functions[1].diff, {
    goto: 2,
    cast: -1,
    lines: 2,
    partial_calls: 1,
    unknown_types: 0,
  });

  // fn_c regressed on unknown_types (+2)
  assert.equal(result.functions[2].worse, true);
  assert.deepEqual(result.functions[2].worse_metrics, ['unknown_types']);
  assert.deepEqual(result.functions[2].diff, {
    goto: 0,
    cast: 0,
    lines: 0,
    partial_calls: 0,
    unknown_types: 2,
  });

  assert.deepEqual(
    result.worse_functions.map((f) => f.id),
    ['fn_b', 'fn_c'],
  );
});

test('missing, undefined, or null metrics do not throw and are treated as null', () => {
  assert.deepEqual(extractFunctionMetrics(undefined), {
    goto: null,
    cast: null,
    lines: null,
    partial_calls: null,
    unknown_types: null,
  });

  // Matches golden-snapshot.mjs --shadow-report shape (partial_calls / unknown_types absent)
  const shadowReport = {
    schema_version: 1,
    functions: [
      {
        id: 't0_01_add_pair',
        name: 'add_pair',
        quality: {
          goto_count: 0,
          cast_count: undefined,
          line_count: 5,
          unknown_insn_count: 0,
        },
      },
      {
        id: 't0_02_only_shadow',
        name: 'only_shadow',
        quality: {
          goto_count: 1,
          cast_count: 0,
          line_count: 4,
        },
      },
    ],
  };

  const adoptedReport = {
    schema_version: 1,
    functions: [
      {
        id: 't0_01_add_pair',
        name: 'add_pair',
        quality: {
          goto_count: 1,
          cast_count: null,
          line_count: 5,
          unknown_insn_count: 0,
        },
      },
      {
        id: 't0_03_no_quality',
        name: 'no_quality',
      },
    ],
  };

  const result = compareQualityReports(shadowReport, adoptedReport);

  assert.equal(result.total_function_count, 3);
  assert.equal(result.comparable_function_count, 1);
  assert.equal(result.worse_function_count, 0);
  assert.equal(result.worse_ratio, 0);

  const f1 = result.functions.find((f) => f.id === 't0_01_add_pair');
  assert.equal(f1.comparable, true);
  assert.deepEqual(f1.diff, {
    goto: -1,
    cast: null,
    lines: 0,
    partial_calls: null,
    unknown_types: null,
  });

  const f2 = result.functions.find((f) => f.id === 't0_02_only_shadow');
  assert.equal(f2.comparable, false);
  assert.deepEqual(f2.diff, {
    goto: null,
    cast: null,
    lines: null,
    partial_calls: null,
    unknown_types: null,
  });

  const f3 = result.functions.find((f) => f.id === 't0_03_no_quality');
  assert.equal(f3.comparable, false);
  assert.deepEqual(f3.adopted, {
    goto: null,
    cast: null,
    lines: null,
    partial_calls: null,
    unknown_types: null,
  });

  // Empty reports yield worse_ratio === null
  const emptyResult = compareQualityReports(null, undefined);
  assert.equal(emptyResult.comparable_function_count, 0);
  assert.equal(emptyResult.worse_function_count, 0);
  assert.equal(emptyResult.worse_ratio, null);
  assert.deepEqual(emptyResult.worse_functions, []);
});

test('CLI outputs valid JSON to stdout', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-ir-quality-compare-'));
  const shadowPath = path.join(tmpDir, 'shadow.json');
  const adoptedPath = path.join(tmpDir, 'adopted.json');

  try {
    fs.writeFileSync(
      shadowPath,
      JSON.stringify({
        schema_version: 1,
        functions: [
          {
            id: 'f1',
            name: 'func1',
            quality: { goto_count: 2, cast_count: 1, line_count: 12 },
          },
          {
            id: 'f2',
            name: 'func2',
            quality: { goto_count: 0, cast_count: 0, line_count: 5 },
          },
        ],
      }),
      'utf8',
    );

    fs.writeFileSync(
      adoptedPath,
      JSON.stringify({
        schema_version: 1,
        functions: [
          {
            id: 'f1',
            name: 'func1',
            quality: { goto_count: 1, cast_count: 1, line_count: 12 },
          },
          {
            id: 'f2',
            name: 'func2',
            quality: { goto_count: 0, cast_count: 0, line_count: 5 },
          },
        ],
      }),
      'utf8',
    );

    const stdout = execFileSync(process.execPath, [COMPARE_SCRIPT, shadowPath, adoptedPath], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });

    const parsed = JSON.parse(stdout);
    assert.equal(parsed.comparable_function_count, 2);
    assert.equal(parsed.worse_function_count, 1);
    assert.equal(parsed.worse_ratio, 0.5);
    assert.deepEqual(
      parsed.worse_functions.map((f) => f.id),
      ['f1'],
    );
    assert.equal(parsed.worse_functions[0].diff.goto, 1);
    assert.equal(parsed.worse_functions[0].diff.partial_calls, null);
    assert.equal(parsed.worse_functions[0].diff.unknown_types, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
