#!/bin/bash
set -euo pipefail
[[ "$(uname -s)" == Darwin && $EUID == 0 ]]
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
umask 022
cd "$(dirname "$0")"
label=local.orca.mobile-power
state="/private/var/db/$label"
helper="/Library/PrivilegedHelperTools/$label"
plist="/Library/LaunchDaemons/$label.plist"
[[ ${SUDO_UID:-} =~ ^[1-9][0-9]*$ ]]
[[ ! -L "$state" && ! -L "$helper" && ! -L "$plist" ]]
if [[ -e "$state" ]]; then
  [[ $(stat -f '%u:%Lp' "$state") == '0:755' ]]
  if [[ -e "$state/request" && $(stat -f '%u' "$state/request") != "$SUDO_UID" ]]; then
    echo "Another account owns the Orca power service." >&2
    exit 1
  fi
fi
case "${1:-}" in
  install) /usr/bin/codesign --verify ./orca-mobile-power ;;
  uninstall) ;;
  *) exit 2 ;;
esac
if launchctl print "system/$label" >/dev/null 2>&1; then
  launchctl bootout "system/$label"
  for attempt in {1..50}; do
    launchctl print "system/$label" >/dev/null 2>&1 || break
    sleep 0.1
  done
fi
if [[ -x "$helper" ]]; then "$helper" release; fi
if [[ "$1" == uninstall ]]; then
  for item in "$state/request" "$plist" "$helper"; do
    if [[ -f "$item" ]]; then unlink "$item"; fi
  done
  if [[ -d "$state" ]]; then rmdir "$state"; fi
  exit 0
fi
install -d -m 755 -o root -g wheel "$state"
install -m 755 -o root -g wheel ./orca-mobile-power "$helper"
# Only the timestamp of this file is used. Its parent and the recovery record are root-owned.
if [[ -e "$state/request" ]]; then unlink "$state/request"; fi
touch -t 200001010000 "$state/request"
chmod 600 "$state/request"
chown "$SUDO_UID" "$state/request"
cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key><array><string>$helper</string><string>apply</string></array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>5</integer>
  <key>ThrottleInterval</key><integer>5</integer>
</dict></plist>
PLIST
plutil -lint "$plist"
launchctl bootstrap system "$plist"
