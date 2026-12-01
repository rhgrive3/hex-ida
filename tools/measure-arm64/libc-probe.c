#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <ctype.h>
#include <math.h>
#include <time.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <pthread.h>
#include <regex.h>
static int cmp(const void *a, const void *b) { return *(const int *)a - *(const int *)b; }
static void *worker(void *p) { return (void *)(long)strlen((const char *)p); }
int main(int argc, char **argv) {
  char buf[256]; int v[64]; regex_t re; pthread_t th; void *ret;
  for (int i = 0; i < 64; i++) v[i] = rand() % 1000;
  qsort(v, 64, sizeof v[0], cmp);
  snprintf(buf, sizeof buf, "%s-%d-%f", argc > 1 ? argv[1] : "x", v[0], sqrt((double)v[63]));
  char *d = strdup(buf); char *t = strtok(d, "-"); while (t) { if (isdigit((unsigned char)*t)) printf("%ld\n", strtol(t, 0, 10)); t = strtok(0, "-"); }
  if (regcomp(&re, "^[a-z]+", REG_EXTENDED) == 0) { printf("%d\n", regexec(&re, buf, 0, 0, 0)); regfree(&re); }
  pthread_create(&th, 0, worker, buf); pthread_join(th, &ret);
  int fd = open("/dev/null", O_WRONLY); if (fd >= 0) { write(fd, buf, strlen(buf)); close(fd); } else perror("open");
  time_t now = time(0); struct tm tm; gmtime_r(&now, &tm); strftime(buf, sizeof buf, "%Y-%m-%d", &tm);
  char *m = malloc(1024); memset(m, 0, 1024); memcpy(m, buf, strlen(buf)); m = realloc(m, 4096); puts(m); free(m); free(d);
  return errno == 0 ? (int)(long)ret : 1;
}
