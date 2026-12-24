#!/usr/bin/env bash
# Runs on a machine with a started Android emulator: walks through the first start of the app against an SSH server and a page made for this test.
set -uo pipefail
APP=cn.stealfire.android; W=$(mktemp -d); OUT=${OUT:-$PWD/e2e-out}; mkdir -p "$OUT"; bad=0
say() { if [ "$1" = 0 ]; then echo "PASS - $2"; else echo "FAIL - $2"; bad=1; fi; }
shot() { adb exec-out screencap -p > "$OUT/$1.png"; }
screen() { adb shell uiautomator dump /sdcard/ui.xml >/dev/null 2>&1; adb shell cat /sdcard/ui.xml; }
until_screen() { for _ in $(seq 1 "$2"); do screen | has "$1" && return 0; sleep 1; done; return 1; }
# grep -q ends early, and with pipefail that counts as a failure of the command before it.
has() { [ "$(grep -c -- "$1")" -gt 0 ]; }
hits() { grep -c "$1" "$W/web.log" 2>/dev/null || true; }

# The page asks for /ping every second, so a gap shows when the connection is broken.
mkdir "$W/site"; echo '<!doctype html><meta name=viewport content="width=device-width"><meta name=theme-color content="#F3F7F5"><h1>TEST PAGE</h1><script>document.cookie="sf_session=test;path=/";setInterval(()=>fetch("/ping?at="+location.hash.slice(1),{cache:"no-store"}).catch(()=>{}),1000);setInterval(()=>fetch("/color",{cache:"no-store"}).then(r=>r.text()).then(c=>{document.querySelector("[name=theme-color]").content=c.trim()}).catch(()=>{}),1000)</script>' > "$W/site/index.html"; echo ok > "$W/site/ping"; echo "#F3F7F5" > "$W/site/color"
# The colour of the status bar, read between the clock and the signs at the right.
strip() { adb exec-out screencap | python3 -c 'import sys,struct; d=sys.stdin.buffer.read(); w,h=struct.unpack("<II",d[:8]); o=len(d)-w*h*4; i=o+(8*w+w//2)*4; print("#%02X%02X%02X"%tuple(d[i:i+3]))'; }
until_strip() { for _ in $(seq 1 15); do [ "$(strip)" = "$1" ] && return 0; sleep 1; done; echo "strip is $(strip), not $1"; return 1; }
(cd "$W/site" && exec python3 -u -m http.server 18888 --bind 127.0.0.1) > "$W/web.log" 2>&1 & WEB=$!
echo "[]" > "$W/items.json"; python3 -u "$(dirname "$0")/notices.py" 18889 "$W/items.json" > "$W/notices.log" 2>&1 & NOTICES=$!
ssh-keygen -q -t ed25519 -N "" -f "$W/host"; : > "$W/keys"; chmod 600 "$W/keys"; sudo mkdir -p /run/sshd
printf '%s\n' "Port 2222" "HostKey $W/host" "AuthorizedKeysFile $W/keys" "StrictModes no" "PasswordAuthentication no" "KbdInteractiveAuthentication no" "UsePAM no" "PidFile $W/sshd.pid" "LogLevel VERBOSE" "PerSourcePenalties no" > "$W/sshd_config"
sudo usermod -p '*' "$(id -un)" # the account of a CI machine is locked, and sshd refuses locked accounts
server() { sudo /usr/sbin/sshd -f "$W/sshd_config" -E "$W/sshd.log"; }
server

# After the first boot the Google services restart once, and Android then ends every app that uses their fonts. The test begins when they have kept one process for 100 s.
G0=; GT=$SECONDS; B0=$SECONDS; while [ $((SECONDS - GT)) -lt 100 ] && [ $((SECONDS - B0)) -lt 420 ]; do G1=$(adb shell pidof com.google.android.gms.persistent); [ "$G1" = "$G0" ] || { G0=$G1; GT=$SECONDS; }; sleep 3; done; echo "waited $((SECONDS - B0)) s for the Google services"
adb install -r "$1"; say $? "installs"
adb logcat -c; adb shell am start -W -n $APP/.MainActivity >/dev/null
until_screen "先填写服务器" 40; say $? "first start asks for the server"; screen | has "ssh-ed25519 "; say $? "and shows the public key"; shot 1-setup
KEY=$(adb exec-out run-as $APP cat files/id_ed25519.pub); echo "$KEY" | ssh-keygen -lf - ; say $? "OpenSSH accepts the public key"

adb shell am force-stop $APP
printf '<?xml version="1.0" encoding="utf-8"?><map><string name="host">10.0.2.2</string><int name="port" value="2222" /><string name="user">%s</string><string name="url">http://127.0.0.1:18889/</string></map>' "$(id -un)" > "$W/prefs.xml"
adb push "$W/prefs.xml" /data/local/tmp/prefs.xml >/dev/null; adb shell chmod 644 /data/local/tmp/prefs.xml
adb shell "run-as $APP sh -c 'mkdir -p shared_prefs && cat /data/local/tmp/prefs.xml > shared_prefs/stealfire.xml'"
adb shell am start -W -n $APP/.MainActivity >/dev/null
until_screen "服务器还不认识这台手机" 40; say $? "a key that is not on the server is refused, with an explanation"; shot 2-refused

echo "restrict,port-forwarding,permitopen=\"127.0.0.1:18888\",command=\"/bin/false\" $KEY" >> "$W/keys"
for _ in $(seq 1 90); do [ "$(hits 'GET /ping')" -gt 2 ] && break; sleep 1; done
[ "$(hits 'GET /ping')" -gt 2 ]; say $? "connects by itself once the key is there, and the page runs"; sleep 2; shot 3-page

# Notices. The app asks once, then Android asks twice.
tap() { local at; at=$(screen | python3 -c 'import re,sys; t=sys.stdin.read(); m=re.search(r"<node[^>]*text=\"(?:%s)\"[^>]*bounds=\"\[(\d+),(\d+)\]\[(\d+),(\d+)\]\""%sys.argv[1],t,re.I); print("%d %d"%((int(m[1])+int(m[3]))//2,(int(m[2])+int(m[4]))//2) if m else "")' "$1"); [ -n "$at" ] && adb shell input tap $at; }
until_tap() { for _ in $(seq 1 20); do tap "$1" && return 0; sleep 1; done; return 1; }
told() { adb shell dumpsys notification --noredact | has "android.title=String ($1)"; }
until_told() { for _ in $(seq 1 "$2"); do told "$1" && return 0; sleep 1; done; return 1; }
item() { printf '[{"id":"%s","title":"%s","kind":"%s","at":%s000}]' "$1" "$2" "$3" "$(date +%s)" > "$W/items.new"; mv "$W/items.new" "$W/items.json"; }
ID1=11111111-1111-4111-8111-111111111111; ID2=22222222-2222-4222-8222-222222222222
adb reverse tcp:18889 tcp:18889
until_screen "任务完成时通知你" 20; say $? "asks once whether to tell about finished tasks"; shot n1-offer
until_tap "开启"; until_tap "Allow"; say $? "Android asks for the permission to show notices"; sleep 1; shot n2-battery; until_tap "Allow" || { echo "the system closed the app in between, so it is opened again"; adb shell am start -W -n $APP/.MainActivity >/dev/null; until_tap "Allow"; }; say $? "and for leave to run in the background"; sleep 2
adb shell dumpsys activity services $APP | has "isForeground=true"; say $? "waits in a foreground service"
adb shell dumpsys deviceidle whitelist | has $APP; say $? "is free from battery limits"
adb shell input keyevent KEYCODE_HOME; sleep 2; item $ID1 "TASK ONE" done; until_told "TASK ONE" 15; say $? "a finished task is told while the app is not on the screen"
adb shell cmd statusbar expand-notifications; sleep 2; shot n3-shade; until_tap "TASK ONE"; for _ in $(seq 1 20); do [ "$(hits "s/$ID1")" -gt 0 ] && break; sleep 1; done
[ "$(hits "s/$ID1")" -gt 0 ]; say $? "a tap opens that conversation"; shot n4-opened
item $ID2 "TASK TWO" question; sleep 8; ! told "TASK TWO"; say $? "silent while the app is on the screen"
adb shell input keyevent KEYCODE_HOME; sleep 2; item $ID1 "TASK THREE" done; until_told "TASK THREE" 15; say $? "a later reply in the same conversation is told again"
echo "[]" > "$W/items.json"; for _ in $(seq 1 15); do told "TASK THREE" || break; sleep 1; done; ! told "TASK THREE"; say $? "goes away when it was read on another device"
adb shell input keyevent KEYCODE_SLEEP; sleep 2; adb shell dumpsys battery unplug; adb shell dumpsys deviceidle force-idle; sleep 5; item $ID1 "TASK FOUR" stopped; until_told "TASK FOUR" 40; say $? "is told while the phone sleeps"
adb shell dumpsys deviceidle unforce; adb shell dumpsys battery reset
P1=$(adb shell pidof $APP); adb shell run-as $APP kill -9 "$P1"; item $ID2 "TASK FIVE" ask; T0=$SECONDS
# Android restarts the service after a second, or after some minutes when the app was ended shortly before. The app's own alarm comes within about ten minutes.
while [ $((SECONDS - T0)) -lt 780 ]; do told "TASK FIVE" && break; sleep 2; done; told "TASK FIVE"; say $? "comes back after the system ended the app, and tells what it missed (after $((SECONDS - T0)) s)"
adb install -r "$1" >/dev/null; sleep 3; item $ID1 "TASK SIX" done; until_told "TASK SIX" 40; say $? "goes on after an update, without opening the app"
echo "[]" > "$W/items.json"; adb shell input keyevent KEYCODE_WAKEUP; adb shell wm dismiss-keyguard; adb shell am start -W -n $APP/.MainActivity >/dev/null
A=$(hits 'GET /ping'); for _ in $(seq 1 90); do [ "$(hits 'GET /ping')" -gt $((A + 4)) ] && break; sleep 1; done; ! screen | has "任务完成时通知你"; say $? "does not ask a second time"

until_strip "#F3F7F5"; say $? "the status bar has the colour of a light page"; echo "#0C1220" > "$W/site/color"; until_strip "#0C1220"; say $? "and follows when the page changes to a dark skin"; shot 3-dark
[ "$(adb exec-out run-as $APP cat files/id_ed25519.pub)" = "$KEY" ]; say $? "the key stayed the same after a restart"

sudo pkill -F "$W/sshd.pid"; for p in $(sudo lsof -t -iTCP:2222 -sTCP:ESTABLISHED -c sshd -a 2>/dev/null); do sudo kill "$p"; done; sleep 4; A=$(hits 'GET /ping'); sleep 4; B=$(hits 'GET /ping')
[ "$A" = "$B" ]; say $? "the test really broke the connection ($A, $B)"
server; for _ in $(seq 1 90); do [ "$(hits 'GET /ping')" -gt $((B + 2)) ] && break; sleep 1; done
[ "$(hits 'GET /ping')" -gt $((B + 2)) ]; say $? "connects again without a restart of the app"

adb shell input keyevent KEYCODE_HOME; sleep 5; adb shell am start -W -n $APP/.MainActivity >/dev/null; C=$(hits 'GET /ping'); sleep 5; [ "$(hits 'GET /ping')" -gt "$C" ]; say $? "goes on after a visit to the home screen"; shot 4-back
adb shell am start -W -a $APP.SETTINGS -n $APP/.MainActivity >/dev/null; until_screen "SSH 直连" 15; say $? "the shortcut on the icon opens the settings"; shot 5-settings; adb shell input keyevent KEYCODE_BACK

adb shell am force-stop $APP; sudo pkill -F "$W/sshd.pid"; adb shell am start -W -n $APP/.MainActivity >/dev/null
until_screen "连不上服务器" 60; say $? "a server that is away is explained"; shot 6-away
D=$(hits 'GET /ping'); server; for _ in $(seq 1 90); do [ "$(hits 'GET /ping')" -gt $((D + 2)) ] && break; sleep 1; done
[ "$(hits 'GET /ping')" -gt $((D + 2)) ]; say $? "and the page opens by itself when it is back"
ssh-keygen -q -t ed25519 -N "" -f "$W/host2"; mv "$W/host2" "$W/host"; adb shell am force-stop $APP; sudo pkill -F "$W/sshd.pid"; sleep 1; server; adb shell am start -W -n $APP/.MainActivity >/dev/null
until_screen "服务器的身份变了" 40; say $? "another host key stops the app and asks"; shot 7-host
adb logcat -d > "$OUT/logcat.txt"; ! grep -A3 "FATAL EXCEPTION" "$OUT/logcat.txt"; say $? "no crash"
sudo cat "$W/sshd.log" > "$OUT/sshd.txt"; echo "--- sshd"; tail -15 "$OUT/sshd.txt"; cp "$W/web.log" "$OUT/web.txt"; cp "$W/notices.log" "$OUT/notices.txt"; kill $WEB $NOTICES; sudo pkill -F "$W/sshd.pid"; exit $bad
