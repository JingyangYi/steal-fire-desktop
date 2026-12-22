#!/usr/bin/env bash
# Runs on a machine with a started Android emulator: walks through the first start of the app against an SSH server and a page made for this test.
set -uo pipefail
APP=cn.stealfire.android; W=$(mktemp -d); OUT=${OUT:-$PWD/e2e-out}; mkdir -p "$OUT"; bad=0
say() { if [ "$1" = 0 ]; then echo "PASS - $2"; else echo "FAIL - $2"; bad=1; fi; }
shot() { adb exec-out screencap -p > "$OUT/$1.png"; }
screen() { adb shell uiautomator dump /sdcard/ui.xml >/dev/null 2>&1; adb shell cat /sdcard/ui.xml; }
until_screen() { for _ in $(seq 1 "$2"); do screen | grep -q "$1" && return 0; sleep 1; done; return 1; }
hits() { grep -c "$1" "$W/web.log" 2>/dev/null || true; }

# The page asks for /ping every second, so a gap shows when the connection is broken.
mkdir "$W/site"; echo '<!doctype html><meta name=viewport content="width=device-width"><meta name=theme-color content="#F3F7F5"><h1>TEST PAGE</h1><script>setInterval(()=>fetch("/ping").catch(()=>{}),1000);setInterval(()=>fetch("/color").then(r=>r.text()).then(c=>{document.querySelector("[name=theme-color]").content=c.trim()}).catch(()=>{}),1000)</script>' > "$W/site/index.html"; echo ok > "$W/site/ping"; echo "#F3F7F5" > "$W/site/color"
# The colour of the status bar, read between the clock and the signs at the right.
strip() { adb exec-out screencap | python3 -c 'import sys,struct; d=sys.stdin.buffer.read(); w,h=struct.unpack("<II",d[:8]); o=len(d)-w*h*4; i=o+(8*w+w//2)*4; print("#%02X%02X%02X"%tuple(d[i:i+3]))'; }
until_strip() { for _ in $(seq 1 15); do [ "$(strip)" = "$1" ] && return 0; sleep 1; done; echo "strip is $(strip), not $1"; return 1; }
(cd "$W/site" && exec python3 -u -m http.server 18888 --bind 127.0.0.1) > "$W/web.log" 2>&1 & WEB=$!
ssh-keygen -q -t ed25519 -N "" -f "$W/host"; : > "$W/keys"; chmod 600 "$W/keys"; sudo mkdir -p /run/sshd
printf '%s\n' "Port 2222" "HostKey $W/host" "AuthorizedKeysFile $W/keys" "StrictModes no" "PasswordAuthentication no" "KbdInteractiveAuthentication no" "UsePAM no" "PidFile $W/sshd.pid" "LogLevel VERBOSE" "PerSourcePenalties no" > "$W/sshd_config"
sudo usermod -p '*' "$(id -un)" # the account of a CI machine is locked, and sshd refuses locked accounts
server() { sudo /usr/sbin/sshd -f "$W/sshd_config" -E "$W/sshd.log"; }
server

adb install -r "$1"; say $? "installs"
adb logcat -c; adb shell am start -W -n $APP/.MainActivity >/dev/null
until_screen "先填写服务器" 40; say $? "first start asks for the server"; screen | grep -q "ssh-ed25519 "; say $? "and shows the public key"; shot 1-setup
KEY=$(adb exec-out run-as $APP cat files/id_ed25519.pub); echo "$KEY" | ssh-keygen -lf - ; say $? "OpenSSH accepts the public key"

adb shell am force-stop $APP
printf '<?xml version="1.0" encoding="utf-8"?><map><string name="host">10.0.2.2</string><int name="port" value="2222" /><string name="user">%s</string></map>' "$(id -un)" > "$W/prefs.xml"
adb push "$W/prefs.xml" /data/local/tmp/prefs.xml >/dev/null; adb shell chmod 644 /data/local/tmp/prefs.xml
adb shell "run-as $APP sh -c 'mkdir -p shared_prefs && cat /data/local/tmp/prefs.xml > shared_prefs/stealfire.xml'"
adb shell am start -W -n $APP/.MainActivity >/dev/null
until_screen "服务器还不认识这台手机" 40; say $? "a key that is not on the server is refused, with an explanation"; shot 2-refused

echo "restrict,port-forwarding,permitopen=\"127.0.0.1:18888\",command=\"/bin/false\" $KEY" >> "$W/keys"
for _ in $(seq 1 40); do [ "$(hits 'GET /ping')" -gt 2 ] && break; sleep 1; done
[ "$(hits 'GET /ping')" -gt 2 ]; say $? "connects by itself once the key is there, and the page runs"; sleep 2; shot 3-page
until_strip "#F3F7F5"; say $? "the status bar has the colour of a light page"; echo "#0C1220" > "$W/site/color"; until_strip "#0C1220"; say $? "and follows when the page changes to a dark skin"; shot 3-dark
[ "$(adb exec-out run-as $APP cat files/id_ed25519.pub)" = "$KEY" ]; say $? "the key stayed the same after a restart"

sudo pkill -F "$W/sshd.pid"; for p in $(sudo lsof -t -iTCP:2222 -sTCP:ESTABLISHED -c sshd -a 2>/dev/null); do sudo kill "$p"; done; sleep 4; A=$(hits 'GET /ping'); sleep 4; B=$(hits 'GET /ping')
[ "$A" = "$B" ]; say $? "the test really broke the connection ($A, $B)"
server; for _ in $(seq 1 40); do [ "$(hits 'GET /ping')" -gt $((B + 2)) ] && break; sleep 1; done
[ "$(hits 'GET /ping')" -gt $((B + 2)) ]; say $? "connects again without a restart of the app"

adb shell input keyevent KEYCODE_HOME; sleep 5; adb shell am start -W -n $APP/.MainActivity >/dev/null; C=$(hits 'GET /ping'); sleep 5; [ "$(hits 'GET /ping')" -gt "$C" ]; say $? "goes on after a visit to the home screen"; shot 4-back
adb shell am start -W -a $APP.SETTINGS -n $APP/.MainActivity >/dev/null; until_screen "SSH 直连" 15; say $? "the shortcut on the icon opens the settings"; shot 5-settings; adb shell input keyevent KEYCODE_BACK

adb shell am force-stop $APP; sudo pkill -F "$W/sshd.pid"; adb shell am start -W -n $APP/.MainActivity >/dev/null
until_screen "连不上服务器" 60; say $? "a server that is away is explained"; shot 6-away
D=$(hits 'GET /ping'); server; for _ in $(seq 1 40); do [ "$(hits 'GET /ping')" -gt $((D + 2)) ] && break; sleep 1; done
[ "$(hits 'GET /ping')" -gt $((D + 2)) ]; say $? "and the page opens by itself when it is back"
ssh-keygen -q -t ed25519 -N "" -f "$W/host2"; mv "$W/host2" "$W/host"; adb shell am force-stop $APP; sudo pkill -F "$W/sshd.pid"; sleep 1; server; adb shell am start -W -n $APP/.MainActivity >/dev/null
until_screen "服务器的身份变了" 40; say $? "another host key stops the app and asks"; shot 7-host
adb logcat -d > "$OUT/logcat.txt"; ! grep -A3 "FATAL EXCEPTION" "$OUT/logcat.txt"; say $? "no crash"
sudo cat "$W/sshd.log" > "$OUT/sshd.txt"; echo "--- sshd"; tail -15 "$OUT/sshd.txt"; cp "$W/web.log" "$OUT/web.txt"; kill $WEB; sudo pkill -F "$W/sshd.pid"; exit $bad
