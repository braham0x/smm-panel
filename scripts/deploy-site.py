#!/usr/bin/env python3
"""Deploy site/ to Cloudflare Pages project zorva (direct upload API).

_headers/_redirects/_worker.js travel as filename multipart fields, NOT
manifest assets, or they silently stop applying (verified 2027-01-01).
Credential via custom.cloudflare surrogate, never printed.
"""
import base64, json, mimetypes, os, sys, urllib.error, urllib.request, uuid
sys.path.insert(0, "/home/hatch/workspace/custom-connectors/custom.cloudflare/bin")
sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from cloudflare import call, asset_hash
from dynamic_credentials import add_surrogate_to_request, read_json_response

ACCT = "96f4e4b929243be1a126436cd9bef930"
PROJECT = "zorva"
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "site")
SPECIAL = {"_headers", "_redirects", "_worker.js", "_routes.json"}
CTYPES = {".html": "text/html; charset=utf-8", ".txt": "text/plain; charset=utf-8",
          ".xml": "application/xml; charset=utf-8", ".png": "image/png",
          ".ico": "image/x-icon", ".js": "application/javascript; charset=utf-8"}

def deploy_request(fields):
    """fields: list of (name, filename_or_None, content_type, bytes)"""
    boundary = "----zorva" + uuid.uuid4().hex
    parts = []
    for name, filename, ctype, data in fields:
        disp = f'Content-Disposition: form-data; name="{name}"'
        if filename:
            disp += f'; filename="{filename}"'
        head = f"--{boundary}\r\n{disp}\r\n"
        if ctype:
            head += f"Content-Type: {ctype}\r\n"
        parts.append(head.encode() + b"\r\n" + data + b"\r\n")
    parts.append(f"--{boundary}--\r\n".encode())
    body = b"".join(parts)
    req = urllib.request.Request(
        f"https://api.cloudflare.com/client/v4/accounts/{ACCT}/pages/projects/{PROJECT}/deployments",
        data=body, method="POST",
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
    add_surrogate_to_request(req, "custom.cloudflare", allowed_hosts=["api.cloudflare.com"])
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return r.status, read_json_response(r)
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"success": False, "raw": raw[:500]}

def main():
    manifest, by_hash, special = {}, {}, {}
    for fn in sorted(os.listdir(ROOT)):
        full = os.path.join(ROOT, fn)
        if not os.path.isfile(full):
            continue
        data = open(full, "rb").read()
        if fn in SPECIAL:
            special[fn] = data
            continue
        ext = os.path.splitext(fn)[1].lower()
        h = asset_hash(data, ext.lstrip("."))
        manifest["/" + fn] = h
        by_hash[h] = (data, CTYPES.get(ext) or mimetypes.guess_type(fn)[0] or "text/plain")
    s, r = call("GET", f"/accounts/{ACCT}/pages/projects/{PROJECT}/upload-token")
    if not r.get("success"):
        print(json.dumps({"upload_token_error": s, "response": r})); return 1
    jwt = r["result"]["jwt"]
    hashes = list(by_hash)
    s, r = call("POST", "/pages/assets/check-missing", {"hashes": hashes}, jwt=jwt)
    missing = r.get("result") if r.get("result") is not None else hashes
    if missing:
        payload = [{"key": h, "value": base64.b64encode(by_hash[h][0]).decode(),
                    "metadata": {"contentType": by_hash[h][1]}, "base64": True}
                   for h in missing if h in by_hash]
        s, r = call("POST", "/pages/assets/upload", payload, jwt=jwt)
        if not r.get("success"):
            print(json.dumps({"asset_upload_error": s, "response": r})); return 1
    call("POST", "/pages/assets/upsert-hashes", {"hashes": hashes}, jwt=jwt)
    fields = [("manifest", None, None, json.dumps(manifest).encode()),
              ("branch", None, None, b"main")]
    for fn in ("_headers", "_redirects", "_routes.json", "_worker.js"):
        if fn in special:
            fields.append((fn, fn, "application/octet-stream", special[fn]))
    s, r = deploy_request(fields)
    res = r.get("result") or {}
    print(json.dumps({"status": s, "success": r.get("success"),
                      "deployment_id": res.get("id"), "url": res.get("url"),
                      "environment": res.get("environment"),
                      "latest_stage": res.get("latest_stage"),
                      "files": sorted(manifest), "special": sorted(special),
                      "errors": r.get("errors")}, indent=2))
    return 0 if r.get("success") else 1

if __name__ == "__main__":
    sys.exit(main())
