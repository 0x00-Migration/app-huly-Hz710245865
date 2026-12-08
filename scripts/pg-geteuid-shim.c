/*
 * LAST RESORT only: make PostgreSQL see a non-root euid inside acdes bwrap.
 *
 * Why this exists (official Dopame OS Live, acdes bwrap --unshare-user
 * --cap-drop ALL, process is uid 0):
 * - initdb/postgres refuse geteuid() == 0 ("cannot be run as root").
 * - spawn({uid: 65534}) / setuid(nobody) fails with EPERM after --cap-drop ALL
 *   (uid 0 without CAP_SETUID cannot change uid). That is why the guest-only
 *   nobody patch produced no postgres.log: initdb never started.
 * - A nested user namespace (unshare --map-user=1000) also fails here:
 *   writing /proc/self/uid_map returns EPERM once capabilities are dropped
 *   in the parent userns. Confirmed on host with bwrap flags matching acdes.
 * - acde.config (SDK / acdev 1.2.3 schema) has no field to run the backend
 *   as a non-root user. Pending confirmation if a later acdes adds one.
 *
 * This library does not change real credentials (it cannot). It only:
 *   1. makes getuid/geteuid/getgid/getegid/getresuid/getresgid return 1000
 *      (or HULY_PG_FAKE_UID, if set and non-zero);
 *   2. makes stat/lstat/fstat/fstatat/statx report that same uid/gid for
 *      files actually owned by the real euid, so PostgreSQL's data-directory
 *      ownership check passes.
 *
 * Apply it only to postgres/initdb/psql/pg_* via LD_PRELOAD. Do not put
 * vendor/postgres/lib on LD_LIBRARY_PATH (Debian readline there crashes
 * Arch /bin/sh when initdb runs `postgres -V`).
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/sysmacros.h>
#include <sys/types.h>
#include <unistd.h>

#ifndef AT_EMPTY_PATH
#define AT_EMPTY_PATH 0x1000
#endif
#ifndef AT_NO_AUTOMOUNT
#define AT_NO_AUTOMOUNT 0x800
#endif
#ifndef STATX_BASIC_STATS
#define STATX_BASIC_STATS 0x000007ffU
#endif

struct kernel_statx_ts {
  __int64_t tv_sec;
  __uint32_t tv_nsec;
  __int32_t __reserved;
};

/* Layout matches linux/stat.h struct statx on x86_64. */
struct kernel_statx {
  __uint32_t stx_mask;
  __uint32_t stx_blksize;
  __uint64_t stx_attributes;
  __uint32_t stx_nlink;
  __uint32_t stx_uid;
  __uint32_t stx_gid;
  __uint16_t stx_mode;
  __uint16_t __spare0[1];
  __uint64_t stx_ino;
  __uint64_t stx_size;
  __uint64_t stx_blocks;
  __uint64_t stx_attributes_mask;
  struct kernel_statx_ts stx_atime;
  struct kernel_statx_ts stx_btime;
  struct kernel_statx_ts stx_ctime;
  struct kernel_statx_ts stx_mtime;
  __uint32_t stx_rdev_major;
  __uint32_t stx_rdev_minor;
  __uint32_t stx_dev_major;
  __uint32_t stx_dev_minor;
  __uint64_t stx_mnt_id;
  __uint32_t stx_dio_mem_align;
  __uint32_t stx_dio_offset_align;
  __uint64_t __spare3[12];
};

static uid_t fake_id(void) {
  static uid_t cached;
  static int once;
  if (!once) {
    const char *e = getenv("HULY_PG_FAKE_UID");
    long v = 1000;
    if (e && *e) {
      v = strtol(e, 0, 10);
      if (v <= 0) v = 1000;
    }
    cached = (uid_t)v;
    once = 1;
  }
  return cached;
}

static uid_t real_uid(void) {
  return (uid_t)syscall(SYS_getuid);
}

static gid_t real_gid(void) {
  return (gid_t)syscall(SYS_getgid);
}

uid_t getuid(void) { return fake_id(); }
uid_t geteuid(void) { return fake_id(); }
gid_t getgid(void) { return fake_id(); }
gid_t getegid(void) { return fake_id(); }

int getresuid(uid_t *r, uid_t *e, uid_t *s) {
  if (!r || !e || !s) {
    errno = EFAULT;
    return -1;
  }
  *r = *e = *s = fake_id();
  return 0;
}

int getresgid(gid_t *r, gid_t *e, gid_t *s) {
  if (!r || !e || !s) {
    errno = EFAULT;
    return -1;
  }
  *r = *e = *s = fake_id();
  return 0;
}

static void spoof_ids(uid_t *uid, gid_t *gid) {
  if (uid && *uid == real_uid()) *uid = fake_id();
  if (gid && *gid == real_gid()) *gid = fake_id();
}

static int sys_statx(int dirfd, const char *path, int flags, unsigned mask,
                     struct kernel_statx *sx) {
  return (int)syscall(SYS_statx, dirfd, path, flags, mask, sx);
}

static void stx_to_stat(const struct kernel_statx *sx, struct stat *st) {
  memset(st, 0, sizeof(*st));
  st->st_dev = makedev(sx->stx_dev_major, sx->stx_dev_minor);
  st->st_ino = sx->stx_ino;
  st->st_mode = sx->stx_mode;
  st->st_nlink = sx->stx_nlink;
  st->st_uid = sx->stx_uid;
  st->st_gid = sx->stx_gid;
  st->st_rdev = makedev(sx->stx_rdev_major, sx->stx_rdev_minor);
  st->st_size = (off_t)sx->stx_size;
  st->st_blksize = (blksize_t)sx->stx_blksize;
  st->st_blocks = (blkcnt_t)sx->stx_blocks;
  st->st_atim.tv_sec = sx->stx_atime.tv_sec;
  st->st_atim.tv_nsec = sx->stx_atime.tv_nsec;
  st->st_mtim.tv_sec = sx->stx_mtime.tv_sec;
  st->st_mtim.tv_nsec = sx->stx_mtime.tv_nsec;
  st->st_ctim.tv_sec = sx->stx_ctime.tv_sec;
  st->st_ctim.tv_nsec = sx->stx_ctime.tv_nsec;
}

static int fill_stat(int dirfd, const char *path, int flags, struct stat *st) {
  struct kernel_statx sx;
  int rc;
  if (!st) {
    errno = EFAULT;
    return -1;
  }
  memset(&sx, 0, sizeof(sx));
  rc = sys_statx(dirfd, path, flags, STATX_BASIC_STATS, &sx);
  if (rc != 0) return -1;
  stx_to_stat(&sx, st);
  spoof_ids(&st->st_uid, &st->st_gid);
  return 0;
}

int stat(const char *path, struct stat *st) {
  return fill_stat(AT_FDCWD, path, AT_NO_AUTOMOUNT, st);
}

int lstat(const char *path, struct stat *st) {
  return fill_stat(AT_FDCWD, path, AT_NO_AUTOMOUNT | AT_SYMLINK_NOFOLLOW, st);
}

int fstat(int fd, struct stat *st) {
  return fill_stat(fd, "", AT_EMPTY_PATH, st);
}

int fstatat(int dirfd, const char *path, struct stat *st, int flags) {
  return fill_stat(dirfd, path, flags, st);
}

int stat64(const char *path, struct stat64 *st) {
  return stat(path, (struct stat *)st);
}

int lstat64(const char *path, struct stat64 *st) {
  return lstat(path, (struct stat *)st);
}

int fstat64(int fd, struct stat64 *st) {
  return fstat(fd, (struct stat *)st);
}

int fstatat64(int dirfd, const char *path, struct stat64 *st, int flags) {
  return fstatat(dirfd, path, (struct stat *)st, flags);
}

int statx(int dirfd, const char *path, int flags, unsigned int mask, struct statx *sx) {
  struct kernel_statx ksx;
  int rc;
  if (!sx) {
    errno = EFAULT;
    return -1;
  }
  memset(&ksx, 0, sizeof(ksx));
  rc = sys_statx(dirfd, path, flags, mask ? mask : STATX_BASIC_STATS, &ksx);
  if (rc != 0) return -1;
  memcpy(sx, &ksx, sizeof(ksx) < sizeof(*sx) ? sizeof(ksx) : sizeof(*sx));
  if (ksx.stx_uid == real_uid()) {
    /* Also patch the public struct in case sizes differ slightly. */
    sx->stx_uid = fake_id();
  }
  if (ksx.stx_gid == real_gid()) {
    sx->stx_gid = fake_id();
  }
  return 0;
}

int __xstat(int ver, const char *path, struct stat *st) {
  (void)ver;
  return stat(path, st);
}

int __lxstat(int ver, const char *path, struct stat *st) {
  (void)ver;
  return lstat(path, st);
}

int __fxstat(int ver, int fd, struct stat *st) {
  (void)ver;
  return fstat(fd, st);
}

int __fxstatat(int ver, int dirfd, const char *path, struct stat *st, int flags) {
  (void)ver;
  return fstatat(dirfd, path, st, flags);
}

int __xstat64(int ver, const char *path, struct stat64 *st) {
  (void)ver;
  return stat64(path, st);
}

int __lxstat64(int ver, const char *path, struct stat64 *st) {
  (void)ver;
  return lstat64(path, st);
}

int __fxstat64(int ver, int fd, struct stat64 *st) {
  (void)ver;
  return fstat64(fd, st);
}

int __fxstatat64(int ver, int dirfd, const char *path, struct stat64 *st, int flags) {
  (void)ver;
  return fstatat64(dirfd, path, st, flags);
}
