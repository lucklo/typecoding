#!/bin/sh
cd  /usr/share/nginx/html

echo "use backend url ${MONKEYTYPE_BACKENDURL}"
sed -i "s/###MONKEYTYPE_BACKENDURL###/${MONKEYTYPE_BACKENDURL//\//\\/}/g" js/*.js
# Same backend origin into the CSP connect-src (nginx serves this conf). Runs in
# /docker-entrypoint.d/ before nginx starts, so the substituted conf is loaded.
sed -i "s/###MONKEYTYPE_BACKENDURL###/${MONKEYTYPE_BACKENDURL//\//\\/}/g" /etc/nginx/conf.d/default.conf

echo "use recaptcha ${RECAPTCHA_SITE_KEY}"
sed -i "s/###RECAPTCHA_SITE_KEY###/${RECAPTCHA_SITE_KEY//\//\\/}/g" js/*.js
