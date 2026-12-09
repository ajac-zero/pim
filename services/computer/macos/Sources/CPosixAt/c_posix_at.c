#include "c_posix_at.h"

#include <errno.h>
#include <fcntl.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

int pim_open_dir_nofollow(const char *path) {
	return open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
}

int pim_openat_dir_nofollow(int dirfd, const char *name) {
	return openat(dirfd, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
}

int pim_openat_file_ro_nofollow(int dirfd, const char *name) {
	return openat(dirfd, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
}

int pim_openat_file_create_excl_nofollow(int dirfd, const char *name, mode_t mode) {
	return openat(dirfd, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, mode);
}

const char *pim_dirent_name(const struct dirent *entry) {
	return entry->d_name;
}

int pim_peer_credentials(int sockfd, uid_t *euid, gid_t *egid, pid_t *pid) {
	if (getpeereid(sockfd, euid, egid) != 0) {
		return -1;
	}
#ifdef LOCAL_PEERPID
	pid_t peer_pid = -1;
	socklen_t len = sizeof(peer_pid);
	if (getsockopt(sockfd, SOL_LOCAL, LOCAL_PEERPID, &peer_pid, &len) == 0) {
		*pid = peer_pid;
	} else {
		*pid = -1;
	}
#else
	*pid = -1;
#endif
	return 0;
}
