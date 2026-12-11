"""Adaptateur Supabase : le seul fichier de la fonction qui connaît le fournisseur.

Le handler ne voit que trois opérations (lire une réservation, déposer un QR code, marquer le
billet prêt). Changer de BaaS = réécrire ce fichier, pas le métier.
"""
import json
import os
import urllib.parse
import urllib.request

URL = os.environ["supabase_url"].rstrip("/")
with open("/var/openfaas/secrets/supabase-secret-key") as f:   # lu une fois par instance
    _KEY = f.read().strip()
TIMEOUT = 5  # secondes : échouer vite plutôt que bloquer la file


def _call(method, path, body=None, headers=None):
    req = urllib.request.Request(URL + path, data=body, method=method, headers={
        "apikey": _KEY, "Authorization": f"Bearer {_KEY}", **(headers or {})})
    with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
        raw = resp.read()
    return json.loads(raw) if raw else None


def get_reservation(reservation_id):
    q = urllib.parse.urlencode({"id": f"eq.{reservation_id}",
                                "select": "id,status,user_id,channel,tickets(status)"})
    rows = _call("GET", f"/rest/v1/reservations?{q}")
    return rows[0] if rows else None


def upload_qr(path, png):
    # x-upsert : rejouer le dépôt écrase le même fichier au lieu d'en créer un second.
    _call("POST", f"/storage/v1/object/tickets/{path}", png,
          {"Content-Type": "image/png", "x-upsert": "true"})


def mark_ready(reservation_id, path):
    q = urllib.parse.urlencode({"reservation_id": f"eq.{reservation_id}", "status": "in.(generating,failed)"})
    _call("PATCH", f"/rest/v1/tickets?{q}",
          json.dumps({"status": "ready", "qr_path": path, "ready_at": "now()"}).encode(),
          {"Content-Type": "application/json"})
