#!/bin/bash
# Healthy when the public listener is up and its reserved health route answers 200. Until the first `celld deploy`, celld accepts connections but holds every request, the health route
# included, so no answer within two seconds counts as healthy: a stack that has no app yet must still come up (`up --wait`). A refused connection, a closed one or a non-200 answer is not.
# This is bash's own TCP because the image has no curl.
set -u
port="${CELLD_ADDR##*:}"
exec 3<>"/dev/tcp/127.0.0.1/${port:-8080}" || exit 1
printf 'GET /.well-known/celld/health HTTP/1.0\r\nHost: localhost\r\n\r\n' >&3
IFS= read -r -t 2 line <&3
status=$?
[ "$status" -gt 128 ] && exit 0
[ "$status" -eq 0 ] && case "$line" in *" 200 "*) exit 0 ;; esac
exit 1
