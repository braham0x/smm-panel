#!/bin/sh
# Run backend tests: supplier + Paystack/wallet + crypto + support (all mocked).
# Usage: sh test/run-tests.sh   (from ~/workspace/smm-panel/backend)
cd "$(dirname "$0")/.." || exit 1
node test/paystack-test.js && node test/crypto-test.js && node test/support-test.js && node test/test.js && node test/security-test.js
