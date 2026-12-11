"""Adaptateur Supabase : le seul fichier de la fonction qui connaît le fournisseur.

Le handler ne voit que `rpc()` (règles métier en SQL) et `signed_url()`. Changer de BaaS = réécrire ce fichier.
"""
import json
import os
import urllib.request

URL = os.environ["supabase_url"].rstrip("/")
PUBLIC_URL = os.environ.get("supabase_public_url", URL).rstrip("/")
with open("/var/openfaas/secrets/supabase-secret-key") as f:   # lu une fois par instance
    _KEY = f.read().strip()
TIMEOUT = 10


def _post(path, payload):
    req = urllib.request.Request(URL + path, data=json.dumps(payload).encode(), method="POST", headers={
        "apikey": _KEY, "Authorization": f"Bearer {_KEY}", "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
        return json.loads(resp.read())


def rpc(name, **params):
    return _post(f"/rest/v1/rpc/{name}", params)


def signed_url(path, seconds=60):
    return PUBLIC_URL + "/storage/v1" + _post(f"/storage/v1/object/sign/tickets/{path}",
                                              {"expiresIn": seconds})["signedURL"]
