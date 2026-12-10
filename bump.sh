#!/bin/sh
# Bump the cache-busting version on the script tags before each deploy.
V=$(date +%Y%m%d%H%M%S)
sed -i -E "s#<script src=\"core.js[^\"]*\"></script>#<script src=\"core.js?v=$V\"></script>#; s#<script src=\"app.js[^\"]*\"></script>#<script src=\"app.js?v=$V\"></script>#" index.html
echo "version $V"
