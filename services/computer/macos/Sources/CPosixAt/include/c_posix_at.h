#ifndef PIM_C_POSIX_AT_H
#define PIM_C_POSIX_AT_H

#include <dirent.h>
#include <sys/stat.h>
#include <sys/types.h>

// Non-variadic POSIX descriptor-relative wrappers for Swift (Swift cannot import C variadic openat).
int pim_open_dir_nofollow(const char *path);
int pim_openat_dir_nofollow(int dirfd, const char *name);
int pim_openat_file_ro_nofollow(int dirfd, const char *name);
int pim_openat_file_create_excl_nofollow(int dirfd, const char *name, mode_t mode);
const char *pim_dirent_name(const struct dirent *entry);

// Peer credentials for authenticated local Unix domain sockets on macOS.
int pim_peer_credentials(int sockfd, uid_t *euid, gid_t *egid, pid_t *pid);

#endif
