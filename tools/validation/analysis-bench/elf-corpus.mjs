import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const execFileAsync = promisify(execFile);

export const ELF_PROGRAMS = [
  {
    id: 'stdio_fmt',
    flags: [],
    source: `#include <stdio.h>
#include <stdlib.h>
int main(int argc, char **argv) {
  char buf[128];
  int v = argc > 1 ? (int)strtol(argv[1], NULL, 10) : 42;
  double d = strtod("3.14159", NULL);
  int n = snprintf(buf, sizeof(buf), "v=%d d=%.3f", v, d);
  int a = 0, b = 0;
  sscanf("10 20", "%d %d", &a, &b);
  fprintf(stdout, "%s (%d) sum=%d\\n", buf, n, a + b);
  return 0;
}
`,
  },
  {
    id: 'string_mem',
    flags: [],
    source: `#include <stdio.h>
#include <string.h>
int main(void) {
  char a[64] = "hello,world,test";
  char b[64];
  memcpy(b, a, strlen(a) + 1);
  memmove(b + 2, b, 5);
  memset(b + 12, 'x', 4);
  char *p = strchr(a, ',');
  char *q = strstr(a, "world");
  char *save = NULL;
  char *tok = strtok_r(a, ",", &save);
  printf("%zu %d %s %s %s\\n", strlen(b), strncmp(b, "he", 2), p ? p : "", q ? q : "", tok ? tok : "");
  return 0;
}
`,
  },
  {
    id: 'sort_search',
    flags: [],
    source: `#include <stdio.h>
#include <stdlib.h>
static int cmp_int(const void *a, const void *b) {
  int x = *(const int *)a, y = *(const int *)b;
  return (x > y) - (x < y);
}
int main(void) {
  int arr[16];
  srand(12345);
  for (int i = 0; i < 16; i++) arr[i] = rand() % 100;
  qsort(arr, 16, sizeof(int), cmp_int);
  int key = arr[7];
  int *found = (int *)bsearch(&key, arr, 16, sizeof(int), cmp_int);
  printf("%d %d\\n", arr[0], found ? *found : -1);
  return 0;
}
`,
  },
  {
    id: 'alloc_heap',
    flags: [],
    source: `#include <stdio.h>
#include <stdlib.h>
int main(void) {
  int *p = (int *)malloc(16 * sizeof(int));
  int *z = (int *)calloc(8, sizeof(int));
  for (int i = 0; i < 16; i++) p[i] = i * 3;
  p = (int *)realloc(p, 32 * sizeof(int));
  p[20] = z[3] + 7;
  printf("%d\\n", p[20]);
  free(p);
  free(z);
  return 0;
}
`,
  },
  {
    id: 'math_fp',
    flags: ['-lm'],
    source: `#include <stdio.h>
#include <math.h>
int main(void) {
  double x = 1.25;
  double r = sin(x) + cos(x) + exp(0.5) + log(2.0) + sqrt(17.0) + pow(2.0, 3.5) + atan2(1.0, 2.0) + floor(3.7) + ceil(3.2);
  printf("%.6f\\n", r);
  return 0;
}
`,
  },
  {
    id: 'regex_fnmatch',
    flags: [],
    source: `#include <stdio.h>
#include <regex.h>
#include <fnmatch.h>
int main(void) {
  regex_t re;
  int rc = regcomp(&re, "^[a-z]+_[0-9]+$", REG_EXTENDED);
  int m = (rc == 0) ? regexec(&re, "item_42", 0, NULL, 0) : -1;
  if (rc == 0) regfree(&re);
  int fn = fnmatch("*.bin", "firmware.bin", 0);
  printf("%d %d\\n", m, fn);
  return 0;
}
`,
  },
  {
    id: 'time_env',
    flags: [],
    source: `#include <stdio.h>
#include <stdlib.h>
#include <time.h>
int main(void) {
  setenv("HEX_BENCH_KEY", "ok", 1);
  const char *v = getenv("HEX_BENCH_KEY");
  time_t now = 1700000000;
  struct tm tm_buf;
  gmtime_r(&now, &tm_buf);
  char out[64];
  strftime(out, sizeof(out), "%Y-%m-%d", &tm_buf);
  printf("%s %s\\n", v ? v : "", out);
  return 0;
}
`,
  },
  {
    id: 'file_io',
    flags: [],
    source: `#include <stdio.h>
#include <unistd.h>
#include <fcntl.h>
int main(void) {
  FILE *fp = fopen("/dev/null", "wb");
  if (fp) {
    fwrite("abc", 1, 3, fp);
    fclose(fp);
  }
  int fd = open("/dev/null", O_RDONLY);
  char c = 0;
  if (fd >= 0) {
    (void)read(fd, &c, 1);
    close(fd);
  }
  printf("%d\\n", (int)c);
  return 0;
}
`,
  },
  {
    id: 'ctype_bits',
    flags: [],
    source: `#include <stdio.h>
#include <ctype.h>
int main(void) {
  const char *s = "Abc 123!";
  int cnt = 0;
  for (int i = 0; s[i]; i++) {
    unsigned char ch = (unsigned char)s[i];
    if (isalpha(ch) || isdigit(ch) || isspace(ch) || ispunct(ch)) {
      cnt += toupper(ch) - tolower(ch);
    }
  }
  printf("%d\\n", cnt);
  return 0;
}
`,
  },
  {
    id: 'complex_mix',
    flags: ['-lm'],
    source: `#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
static int cmp_d(const void *a, const void *b) {
  double x = *(const double *)a, y = *(const double *)b;
  return (x > y) - (x < y);
}
int main(void) {
  double *vals = (double *)calloc(12, sizeof(double));
  for (int i = 0; i < 12; i++) vals[i] = sqrt((double)(12 - i)) * cos((double)i * 0.25);
  qsort(vals, 12, sizeof(double), cmp_d);
  char msg[128];
  snprintf(msg, sizeof(msg), "min=%.4f max=%.4f", vals[0], vals[11]);
  printf("%zu:%s\\n", strlen(msg), msg);
  free(vals);
  return 0;
}
`,
  },
];

export const ELF_OPT_LEVELS = ['O0', 'O2', 'O3'];

export function buildElfCases() {
  const cases = [];
  for (const prog of ELF_PROGRAMS) {
    for (const opt of ELF_OPT_LEVELS) {
      cases.push({
        id: `${prog.id}-${opt}`,
        axis: 'elf',
        progId: prog.id,
        opt,
        flags: prog.flags,
        source: prog.source,
      });
    }
  }
  return cases;
}

export async function compileStaticElfPair(caseDef, workDir) {
  await mkdir(workDir, { recursive: true });
  const srcPath = path.join(workDir, `${caseDef.id}.c`);
  const unstrippedPath = path.join(workDir, `${caseDef.id}.unstripped`);
  const strippedPath = path.join(workDir, `${caseDef.id}.stripped`);
  await writeFile(srcPath, caseDef.source, 'utf8');

  await execFileAsync('aarch64-linux-gnu-gcc', [
    `-${caseDef.opt}`,
    '-static',
    srcPath,
    '-o',
    unstrippedPath,
    ...caseDef.flags,
  ]);
  await execFileAsync('aarch64-linux-gnu-strip', [
    '--strip-all',
    unstrippedPath,
    '-o',
    strippedPath,
  ]);
  return { srcPath, unstrippedPath, strippedPath };
}

export async function extractElfGroundTruth(unstrippedPath) {
  const [{ stdout: secOut }, { stdout: symOut }] = await Promise.all([
    execFileAsync('aarch64-linux-gnu-readelf', ['-SW', unstrippedPath]),
    execFileAsync('aarch64-linux-gnu-readelf', ['-sW', unstrippedPath], { maxBuffer: 16 * 1024 * 1024 }),
  ]);

  let textStart = 0n;
  let textEnd = 0n;
  for (const line of secOut.split('\n')) {
    const m = line.match(/\[\s*\d+\]\s+\.text\s+PROGBITS\s+([0-9a-fA-F]+)\s+[0-9a-fA-F]+\s+([0-9a-fA-F]+)/);
    if (m) {
      textStart = BigInt(`0x${m[1]}`);
      textEnd = textStart + BigInt(`0x${m[2]}`);
      break;
    }
  }

  // Prefer primary/non-alias names when multiple symbols share an address.
  const byAddr = new Map();
  for (const line of symOut.split('\n')) {
    const m = line.match(/^\s*\d+:\s+([0-9a-fA-F]+)\s+(\d+|0x[0-9a-fA-F]+)\s+FUNC\s+(\S+)\s+\S+\s+(\d+)\s+(\S+)/);
    if (!m) continue;
    const addr = BigInt(`0x${m[1]}`);
    const size = m[2].startsWith('0x') ? Number(BigInt(m[2])) : Number(m[2]);
    const bind = m[3];
    const name = m[5];
    if (addr === 0n || size <= 0) continue;
    if (textEnd > textStart && (addr < textStart || addr >= textEnd)) continue;

    const existing = byAddr.get(addr);
    const rank = (nm, b) => {
      let s = 0;
      if (b === 'GLOBAL') s += 4;
      else if (b === 'WEAK') s += 2;
      if (!nm.startsWith('__')) s += 2;
      else if (!nm.startsWith('___')) s += 1;
      return s;
    };
    const cand = {
      start: addr,
      end: addr + BigInt(size),
      size,
      name,
      bind,
      aliases: existing ? [...existing.aliases, name] : [name],
    };
    if (!existing || rank(name, bind) > rank(existing.name, existing.bind)) {
      byAddr.set(addr, cand);
    } else {
      existing.aliases.push(name);
    }
  }

  return {
    textStart,
    textEnd,
    functions: [...byAddr.values()].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0)),
  };
}
