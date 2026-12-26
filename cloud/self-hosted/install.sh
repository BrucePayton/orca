#!/bin/sh
set -eu
umask 077
cd /opt/orca-mobile
image=${1:-nginx:alpine}
test -f nginx.conf
if grep -q '__ROUTE__' nginx.conf; then
  echo "Render the configuration with mobile.mjs first." >&2
  exit 1
fi
run_nginx() {
  docker run --network host --read-only --tmpfs /tmp:rw,nosuid,nodev,noexec,size=16m \
    --pids-limit 32 --memory 96m --cap-drop ALL --cap-add NET_BIND_SERVICE \
    --cap-add SETUID --cap-add SETGID --cap-add CHOWN \
    --security-opt no-new-privileges -v "$PWD/nginx.conf:/etc/nginx/nginx.conf:ro" \
    --entrypoint nginx "$@"
}
run_nginx --rm "$image" -t
run_nginx -d --restart unless-stopped --name orca-mobile "$image" -g 'daemon off;'
