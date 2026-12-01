#!/bin/sh
# Run the backend end-to-end tests against the mock supplier.
# Usage: sh test/run-tests.sh   (from ~/workspace/smm-panel/backend)
cd "$(dirname "$0")/.." || exit 1
node test/test.js
