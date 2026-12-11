"""Génère le billet (QR code) d'une réservation confirmée.

Appelée en asynchrone par le webhook Postgres (pg_net -> /async-function/ticket-generator).
Idempotente : un déclenchement reçu deux fois donne le même fichier et la même ligne `tickets`.
"""
import hashlib
import hmac
import io
import json
import re
import time

import segno

from . import backend


def _secret(name):
    with open(f"/var/openfaas/secrets/{name}", "rb") as f:
        return f.read().strip()


WEBHOOK_SECRET = _secret("ticket-webhook-secret")
SIGNING_SECRET = _secret("ticket-signing-secret")
UUID = re.compile(r"^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$", re.I)
MAX_AGE = 300  # secondes : au-delà, la requête signée est refusée (anti-rejeu)


def _reply(code, **body):
    return {"statusCode": code, "body": json.dumps(body), "headers": {"Content-Type": "application/json"}}


def _authentic(event):
    ts = event.headers.get("X-Timestamp", "")
    expected = hmac.new(WEBHOOK_SECRET, ts.encode() + b"." + event.body, hashlib.sha256).hexdigest()
    return (hmac.compare_digest(event.headers.get("X-Signature", "").encode(), expected.encode())
            and ts.isdigit() and abs(time.time() - int(ts)) <= MAX_AGE)


def handle(event, context):
    if not _authentic(event):
        return _reply(401, error="signature invalide")
    try:
        reservation_id = json.loads(event.body)["reservation_id"]
    except (ValueError, KeyError, TypeError):
        return _reply(400, error="corps invalide")
    if not isinstance(reservation_id, str) or not UUID.match(reservation_id):
        return _reply(400, error="reservation_id invalide")

    reservation = backend.get_reservation(reservation_id)
    ticket = (reservation or {}).get("tickets")
    if not reservation or reservation["status"] != "confirmed" or not ticket:
        return _reply(200, status="ignored")           # annulée entre-temps : rien à produire
    if ticket["status"] not in ("generating", "failed"):   # un billet en échec peut encore aboutir
        return _reply(200, status=f"already_{ticket['status']}")   # déclenchement en double

    # Contenu du QR : identifiant + signature. La signature prouve que le billet a été émis ici ;
    # le contrôle d'accès doit encore vérifier en base que la réservation est toujours confirmée.
    proof = hmac.new(SIGNING_SECRET, reservation_id.encode(), hashlib.sha256).hexdigest()[:32]
    png = io.BytesIO()
    segno.make(f"{reservation_id}.{proof}", error="m").save(png, kind="png", scale=6, border=2)

    # Chemin déterministe : un rejeu concurrent écrit le même objet.
    path = f"{reservation['user_id'] or reservation['channel']}/{reservation_id}.png"
    backend.upload_qr(path, png.getvalue())
    backend.mark_ready(reservation_id, path)
    print(f"billet pret reservation={reservation_id}")  # pas de donnée personnelle dans les logs
    return _reply(200, status="ready")
