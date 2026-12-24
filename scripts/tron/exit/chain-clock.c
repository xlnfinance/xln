// A private java-tron node has no command that moves its time, and a dispute lasts two days. This library is loaded into
// the node and adds the seconds stored in one shared file to the wall clock it reads. Monotonic clocks stay as they are.
#define _GNU_SOURCE
#include <fcntl.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#ifdef __APPLE__
#include <sys/time.h>
#else
#include <sys/syscall.h>
#endif

static const volatile int64_t *shift_seconds;

__attribute__((constructor)) static void open_clock(void) {
  const char *path = getenv("XLN_CHAIN_CLOCK");
  int file = path ? open(path, O_RDONLY) : -1;
  struct stat info;
  void *page = MAP_FAILED;
  if (file >= 0 && fstat(file, &info) == 0 && info.st_size == (off_t)sizeof(int64_t))
    page = mmap(NULL, sizeof(int64_t), PROT_READ, MAP_SHARED, file, 0);
  if (page == MAP_FAILED) {
    fputs("NATIVE_TRON_CLOCK_FILE_INVALID\n", stderr);
    abort();
  }
  close(file);
  shift_seconds = page;
}

static time_t shift(void) { return shift_seconds ? (time_t)*shift_seconds : 0; }

#ifdef __APPLE__
static int shifted_gettimeofday(struct timeval *now, void *zone) {
  int result = gettimeofday(now, zone);
  if (result == 0 && now) now->tv_sec += shift();
  return result;
}

// Built on gettimeofday, because the system clock_gettime may itself call the replaced function and add the shift twice.
static int shifted_clock_gettime(clockid_t clock, struct timespec *now) {
  if (clock != CLOCK_REALTIME) return clock_gettime(clock, now);
  struct timeval wall;
  if (shifted_gettimeofday(&wall, NULL) != 0) return -1;
  now->tv_sec = wall.tv_sec;
  now->tv_nsec = wall.tv_usec * 1000;
  return 0;
}

// The Java VM on macOS sleeps until a wall-clock time, and the kernel knows nothing of the shift.
static int shifted_timedwait(pthread_cond_t *condition, pthread_mutex_t *mutex, const struct timespec *until) {
  struct timespec real = *until;
  real.tv_sec -= shift();
  if (real.tv_sec < 0) real.tv_sec = 0;
  return pthread_cond_timedwait(condition, mutex, &real);
}

#define REPLACE(ours, theirs) \
  __attribute__((used, section("__DATA,__interpose"))) static const struct { \
    const void *replacement, *original; \
  } replace_##theirs = { (const void *)(uintptr_t)ours, (const void *)(uintptr_t)theirs }
REPLACE(shifted_gettimeofday, gettimeofday);
REPLACE(shifted_clock_gettime, clock_gettime);
REPLACE(shifted_timedwait, pthread_cond_timedwait);
#else
int clock_gettime(clockid_t clock, struct timespec *now) {
  int result = (int)syscall(SYS_clock_gettime, clock, now);
  if (result == 0 && clock == CLOCK_REALTIME) now->tv_sec += shift();
  return result;
}

// sys/time.h is not included, because its declaration of the second argument differs between C libraries.
int gettimeofday(struct timeval *now, void *zone) {
  struct timespec wall;
  (void)zone;
  if (clock_gettime(CLOCK_REALTIME, &wall) != 0) return -1;
  if (now) {
    now->tv_sec = wall.tv_sec;
    now->tv_usec = wall.tv_nsec / 1000;
  }
  return 0;
}
#endif
