#!/bin/sh
cd "$(dirname "$0")"
[ -d node_modules ] || npm install
while true; do node server.js; sleep 3; done
