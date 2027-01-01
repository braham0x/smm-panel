#!/usr/bin/env python3
"""Deploy zorva-api Worker + D1 via Cloudflare API.

Credential via dynamic_credentials surrogate (custom.cloudflare), never printed.
Steps: zone->account, create/find D1 zorva-db, apply migrations
(0001 always; 0002 only when users.google_sub is missing, since its
ALTER TABLE is not idempotent), upload src/index.js with D1+vars
bindings, set cron, enable workers.dev.
Secrets are NOT set here (values live in vaults/dashboard):
  SUPPLIER_API_KEY, PAYSTACK_SECRET_KEY, KORA_SECRET_KEY, ADMIN_TOKEN,
  TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID,
  GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GRIZZLY_API_KEY, FIVESIM_API_KEY
"""
import json, os, sys, urllib.error, urllib.request, uuid
sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

API = "https://api.cloudflare.com/client/v4"
HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = "zorva-api"
VARS = {
    "SUPPLIER_API_URL": "https://my.smmgen.com/api/v2",
    "SUPPLIER_API_FORMAT": "form",
    "MARKUP_MULTIPLIER": "2.0", "VN_MARKUP_MULTIPLIER": "2.2", "VN_FLOOR_CREDITS": "100", "USD_NGN_RATE": "1500", "PRICE_ROUND_NGN": "10",
    "CORS_ORIGIN": "https://zorvahub.org,https://www.zorvahub.org",
    "PAYSTACK_CALLBACK_URL": "https://zorvahub.org/wallet",
    "MIN_FUND_NGN": "100", "MAX_FUND_NGN": "1000000",
    "ZORVA_USDT_BEP20_ADDRESS": "0x0eaaa798b612c8eb3adfd9a0c3b7702fb94e3e01",
    "ZORVA_USDT_POLYGON_ADDRESS": "0x0eaaa798b612c8eb3adfd9a0c3b7702fb94e3e01",
    "ZORVA_USDT_SOLANA_ADDRESS": "FAAXsFNC2Y6xg7vYEtSPUoEoWBkFSW66iSmZcXXW3adc",
    "CRYPTO_CONFIRMATIONS": "15", "CRYPTO_CONFIRMATIONS_POLYGON": "64",
    "CRYPTO_CONFIRMATIONS_SOLANA": "32", "CRYPTO_INVOICE_EXPIRY_MINUTES": "30",
    # Balance alerts OFF until fully live/customers (Braham 2026-12-24).
    # Re-enable: set "true" here and redeploy.
    "BALANCE_ALERTS_ENABLED": "false",
    "BALANCE_ALERT_SMMGEN_USD": "2", "BALANCE_ALERT_GRIZZLY_USD": "1",
    "BALANCE_ALERT_FIVESIM": "1", "BALANCE_POLL_MINUTES": "60",
    # BillStack public key (safe; secret is a Worker secret, Braham adds it).
    "BILLSTACK_PUBLIC_KEY": "Bill_Stack-PUB-KEY-53dbe8e9929e13840cb31c21846b65e3",
    # Bank preference: 9PSB last (PalmPay fraud-flagged Braham's 9PSB
    # account 2027-01-01); PALMPAY needs customer NIN/BVN, excluded.
    "BILLSTACK_BANK": "PROVIDUS,SAFEHAVEN,9PSB",
    # Flat fee passed to customer per transfer (NGN53 evidence;
    # confirm vs dashboard settlement, adjust if actual differs).
    "BILLSTACK_FEE_KOBO": "5300",
    # Google consent shows the redirect domain; keep it on zorvahub.org,
    # never the workers.dev subdomain (contains Braham's personal name).
    # This exact URI must be registered in Google Cloud Console OAuth client.
    "GOOGLE_REDIRECT_URI": "https://api.zorvahub.org/api/auth/google/callback",
}

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        raise RuntimeError("redirect refused")

def call(method, path, body=None, multipart=None):
    data, headers = None, {}
    if multipart is not None:
        boundary = "----zorva" + uuid.uuid4().hex
        parts = []
        for name, filename, ctype, value in multipart:
            disp = f'form-data; name="{name}"' + (f'; filename="{filename}"' if filename else "")
            parts.append(f"--{boundary}\r\nContent-Disposition: {disp}\r\n"
                         f"Content-Type: {ctype}\r\n\r\n".encode() + value + b"\r\n")
        parts.append(f"--{boundary}--\r\n".encode())
        data = b"".join(parts)
        headers["Content-Type"] = f"multipart/form-data; boundary={boundary}"
    elif body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(API + path, data=data, method=method, headers=headers)
    add_surrogate_to_request(req, "custom.cloudflare", allowed_hosts=["api.cloudflare.com"])
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=120) as r:
            return r.status, read_json_response(r)
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"success": False, "raw": raw[:500]}

def main():
    out = {}
    s, r = call("GET", "/zones?name=zorvahub.org")
    zones = r.get("result") or []
    if not zones:
        print(json.dumps({"error": "zone not found", "status": s, "response": r})); return 1
    acct = zones[0]["account"]["id"]
    out["account_id"] = acct
    # D1: find or create
    s, r = call("GET", f"/accounts/{acct}/d1/database?name=zorva-db")
    out["d1_list"] = {"status": s, "success": r.get("success"), "errors": r.get("errors")}
    db_id = None
    for db in r.get("result") or []:
        if db.get("name") == "zorva-db":
            db_id = db.get("uuid") or db.get("id")
    if not db_id:
        s, r = call("POST", f"/accounts/{acct}/d1/database", {"name": "zorva-db"})
        out["d1_create"] = {"status": s, "success": r.get("success"), "errors": r.get("errors")}
        if r.get("success"):
            db_id = (r.get("result") or {}).get("uuid")
    if not db_id:
        out["blocker"] = ("D1 access denied. Add to Cloudflare token: Account -> "
                          "Workers Scripts Edit, Account -> D1 Edit "
                          "(+ Zone -> Workers Routes Edit for api.zorvahub.org).")
        print(json.dumps(out, indent=2)); return 2
    out["d1_database_id"] = db_id
    # schema
    sql = open(os.path.join(HERE, "migrations", "0001_init.sql")).read()
    s, r = call("POST", f"/accounts/{acct}/d1/database/{db_id}/query", {"sql": sql})
    out["d1_schema"] = {"status": s, "success": r.get("success"), "errors": r.get("errors")}
    if not r.get("success"):
        print(json.dumps(out, indent=2)); return 3
    # 0002 google auth: apply only if google_sub column is missing
    s, r = call("POST", f"/accounts/{acct}/d1/database/{db_id}/query",
                {"sql": "PRAGMA table_info(users)"})
    cols = []
    try:
        cols = [row.get("name") for row in r["result"][0]["results"]]
    except Exception:
        pass
    if "google_sub" in cols:
        out["d1_schema_0002"] = {"skipped": "google_sub already present"}
    else:
        sql2 = open(os.path.join(HERE, "migrations", "0002_google_auth.sql")).read()
        s, r = call("POST", f"/accounts/{acct}/d1/database/{db_id}/query", {"sql": sql2})
        out["d1_schema_0002"] = {"status": s, "success": r.get("success"),
                                 "errors": r.get("errors")}
        if not r.get("success"):
            print(json.dumps(out, indent=2)); return 3
    # 0003 manual requests (idempotent CREATE IF NOT EXISTS)
    sql3 = open(os.path.join(HERE, "migrations", "0003_manual_requests.sql")).read()
    s, r = call("POST", f"/accounts/{acct}/d1/database/{db_id}/query", {"sql": sql3})
    out["d1_schema_0003"] = {"status": s, "success": r.get("success"),
                             "errors": r.get("errors")}
    if not r.get("success"):
        print(json.dumps(out, indent=2)); return 3
    # 0004 virtual numbers (idempotent CREATE IF NOT EXISTS)
    sql4 = open(os.path.join(HERE, "migrations", "0004_virtual_numbers.sql")).read()
    s, r = call("POST", f"/accounts/{acct}/d1/database/{db_id}/query", {"sql": sql4})
    out["d1_schema_0004"] = {"status": s, "success": r.get("success"),
                             "errors": r.get("errors")}
    if not r.get("success"):
        print(json.dumps(out, indent=2)); return 3
    # 0005 supplier balances (idempotent CREATE IF NOT EXISTS)
    sql5 = open(os.path.join(HERE, "migrations", "0005_supplier_balances.sql")).read()
    s, r = call("POST", f"/accounts/{acct}/d1/database/{db_id}/query", {"sql": sql5})
    out["d1_schema_0005"] = {"status": s, "success": r.get("success"),
                             "errors": r.get("errors")}
    if not r.get("success"):
        print(json.dumps(out, indent=2)); return 3
    # 0006 zpay merchants: tables idempotent; ALTERs only if merchant_id missing
    s, r = call("POST", f"/accounts/{acct}/d1/database/{db_id}/query",
                {"sql": "PRAGMA table_info(crypto_invoices)"})
    cols = []
    try:
        cols = [row.get("name") for row in r["result"][0]["results"]]
    except Exception:
        pass
    if "merchant_id" in cols:
        out["d1_schema_0006"] = {"skipped": "merchant_id already present"}
    else:
        sql6 = open(os.path.join(HERE, "migrations", "0006_zpay_merchants.sql")).read()
        s, r = call("POST", f"/accounts/{acct}/d1/database/{db_id}/query", {"sql": sql6})
        out["d1_schema_0006"] = {"status": s, "success": r.get("success"),
                                 "errors": r.get("errors")}
        if not r.get("success"):
            print(json.dumps(out, indent=2)); return 3
    # 0007 gateway payments/accounts (idempotent CREATE IF NOT EXISTS)
    sql7 = open(os.path.join(HERE, "migrations", "0007_gateway_payments.sql")).read()
    s, r = call("POST", f"/accounts/{acct}/d1/database/{db_id}/query", {"sql": sql7})
    out["d1_schema_0007"] = {"status": s, "success": r.get("success"),
                             "errors": r.get("errors")}
    if not r.get("success"):
        print(json.dumps(out, indent=2)); return 3
    # 0008 webhook events log (idempotent CREATE IF NOT EXISTS)
    sql8 = open(os.path.join(HERE, "migrations", "0008_webhook_events.sql")).read()
    s, r = call("POST", f"/accounts/{acct}/d1/database/{db_id}/query", {"sql": sql8})
    out["d1_schema_0008"] = {"status": s, "success": r.get("success"),
                             "errors": r.get("errors")}
    if not r.get("success"):
        print(json.dumps(out, indent=2)); return 3
    # 0009 zpay payouts: table idempotent; ALTERs only if payout_network missing
    s, r = call("POST", f"/accounts/{acct}/d1/database/{db_id}/query",
                {"sql": "PRAGMA table_info(zpay_merchants)"})
    cols = []
    try:
        cols = [row.get("name") for row in r["result"][0]["results"]]
    except Exception:
        pass
    if "payout_network" in cols:
        # still ensure payout table exists (idempotent part only)
        sql9 = open(os.path.join(HERE, "migrations", "0009_zpay_payouts.sql")).read().split("ALTER TABLE")[0]
        s, r = call("POST", f"/accounts/{acct}/d1/database/{db_id}/query", {"sql": sql9})
        out["d1_schema_0009"] = {"status": s, "success": r.get("success"), "errors": r.get("errors")}
    else:
        sql9 = open(os.path.join(HERE, "migrations", "0009_zpay_payouts.sql")).read()
        s, r = call("POST", f"/accounts/{acct}/d1/database/{db_id}/query", {"sql": sql9})
        out["d1_schema_0009"] = {"status": s, "success": r.get("success"), "errors": r.get("errors")}
        if not r.get("success"):
            print(json.dumps(out, indent=2)); return 3
    # 0010 zpay hardening: ALTERs only if country missing
    s, r = call("POST", f"/accounts/{acct}/d1/database/{db_id}/query",
                {"sql": "PRAGMA table_info(zpay_merchants)"})
    cols = []
    try:
        cols = [row.get("name") for row in r["result"][0]["results"]]
    except Exception:
        pass
    if "country" in cols:
        out["d1_schema_0010"] = {"skipped": "country already present"}
    else:
        sql10 = open(os.path.join(HERE, "migrations", "0010_zpay_hardening.sql")).read()
        s, r = call("POST", f"/accounts/{acct}/d1/database/{db_id}/query", {"sql": sql10})
        out["d1_schema_0010"] = {"status": s, "success": r.get("success"), "errors": r.get("errors")}
        if not r.get("success"):
            print(json.dumps(out, indent=2)); return 3
    # upload script
    code = open(os.path.join(HERE, "src", "index.js"), "rb").read()
    metadata = {"main_module": "index.js", "compatibility_date": "2025-01-01",
                "bindings": [{"type": "d1", "name": "DB", "id": db_id}] +
                            [{"type": "plain_text", "name": k, "text": v} for k, v in VARS.items()]}
    s, r = call("PUT", f"/accounts/{acct}/workers/scripts/{SCRIPT}", multipart=[
        ("metadata", None, "application/json", json.dumps(metadata).encode()),
        ("index.js", "index.js", "application/javascript+module", code)])
    out["script_upload"] = {"status": s, "success": r.get("success"), "errors": r.get("errors")}
    if not r.get("success"):
        print(json.dumps(out, indent=2)); return 4
    # cron every minute
    s, r = call("PUT", f"/accounts/{acct}/workers/scripts/{SCRIPT}/schedules",
                [{"cron": "* * * * *"}])
    out["cron"] = {"status": s, "success": r.get("success"), "errors": r.get("errors")}
    # workers.dev subdomain
    s, r = call("POST", f"/accounts/{acct}/workers/scripts/{SCRIPT}/subdomain",
                {"enabled": True})
    out["subdomain_enable"] = {"status": s, "success": r.get("success"), "errors": r.get("errors")}
    s, r = call("GET", f"/accounts/{acct}/workers/subdomain")
    sub = (r.get("result") or {}).get("subdomain")
    out["url"] = f"https://{SCRIPT}.{sub}.workers.dev" if sub else None
    out["secrets_still_needed"] = ["SUPPLIER_API_KEY", "PAYSTACK_SECRET_KEY", "KORA_SECRET_KEY",
                                   "ADMIN_TOKEN", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID",
                                   "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GRIZZLY_API_KEY",
                                   "BILLSTACK_SECRET_KEY", "POCKETFI_SECRET_KEY", "POCKETFI_BUSINESS_ID"]
    print(json.dumps(out, indent=2))
    return 0

if __name__ == "__main__":
    sys.exit(main())
