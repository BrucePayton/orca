#!/bin/bash
set -euo pipefail
umask 077
[[ "$(uname -s)" == Darwin ]]
cd "$(dirname "$0")"
dir="$HOME/.orca-mobile"
label=local.orca.mobile-tunnel
agents="$HOME/Library/LaunchAgents"
plist="$agents/$label.plist"
domain="gui/$(id -u)"
test -f "$dir/relay.json"
mkdir -p "$agents"
binary=$(command -v node)
node --input-type=module -e 'if (!globalThis.WebSocket) process.exit(1)'
install -m 600 mobile.mjs nginx.conf "$dir/"
/usr/bin/plutil -create xml1 "$plist"
/usr/bin/plutil -insert Label -string "$label" "$plist"
/usr/bin/plutil -insert ProgramArguments -array "$plist"
/usr/bin/plutil -insert ProgramArguments.0 -string "$binary" "$plist"
/usr/bin/plutil -insert ProgramArguments.1 -string "$dir/mobile.mjs" "$plist"
/usr/bin/plutil -insert ProgramArguments.2 -string start "$plist"
/usr/bin/plutil -insert EnvironmentVariables -dictionary "$plist"
/usr/bin/plutil -insert EnvironmentVariables.ORCA_BACKGROUND_LAUNCH -string 1 "$plist"
/usr/bin/plutil -insert KeepAlive -bool YES "$plist"
/usr/bin/plutil -insert ThrottleInterval -integer 15 "$plist"
/usr/bin/plutil -lint "$plist"
printf '#!/bin/bash\nexport ORCA_BACKGROUND_LAUNCH=1\nexec %q %q pair\n' "$binary" "$dir/mobile.mjs" > "$dir/pair.command"
chmod 700 "$dir/pair.command"
if launchctl print "$domain/$label" >/dev/null 2>&1; then
  launchctl bootout "$domain/$label"
  # launchd can still own the old service label after bootout returns.
  for attempt in {1..50}; do
    launchctl print "$domain/$label" >/dev/null 2>&1 || break
    sleep 0.1
  done
fi
launchctl bootstrap "$domain" "$plist"
