"""API des revendeurs partenaires. Ils ne parlent jamais à la base : ils passent par ici.

  GET    /events                      événements à venir et places restantes
  POST   /reservations                {event_id, buyer} + en-tête Idempotency-Key -> option de 10 min
  POST   /reservations/{id}/confirm   confirme la vente (déclenche le billet)
  DELETE /reservations/{id}           annule, la place revient en stock
  GET    /reservations/{id}/ticket    URL signée du QR code
  GET    /sales                       ventes du revendeur appelant, et seulement les siennes

Authentification : en-tête X-API-Key. Seule l'empreinte SHA-256 de la clé part vers la base.
"""
import hashlib
import json
import re

from . import backend

UUID = re.compile(r"^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$", re.I)
HTTP = {"reserved": 201, "replayed": 200, "ok": 200, "pending": 200, "confirmed": 200, "cancelled": 200,
        "generating": 200, "ready": 200, "failed": 200, "revoked": 409, "unauthorized": 401, "not_found": 404, "sold_out": 409,
        "event_closed": 409, "expired": 409, "key_conflict": 422, "invalid_idempotency_key": 400}


def _reply(code, body):
    return {"statusCode": code, "body": json.dumps(body), "headers": {"Content-Type": "application/json"}}


def _route(event, key_hash):
    parts = [p for p in event.path.split("/") if p]
    method = event.method
    if parts and parts[0] == "reservations" and len(parts) > 1 and not UUID.match(parts[1]):
        return {"status": "not_found"}

    if method == "GET" and parts == ["events"]:
        return backend.rpc("reseller_events", p_api_key_hash=key_hash)
    if method == "GET" and parts == ["sales"]:
        return backend.rpc("reseller_sales", p_api_key_hash=key_hash)
    if method == "POST" and parts == ["reservations"]:
        try:
            body = json.loads(event.body or b"{}")
            event_id, buyer = body["event_id"], body.get("buyer", "")
        except (ValueError, KeyError, TypeError):
            return None
        if not (isinstance(event_id, str) and UUID.match(event_id) and isinstance(buyer, str)
                and len(buyer) <= 200 and (buyer.isprintable() or not buyer)):
            return None
        result = backend.rpc("reseller_reserve", p_api_key_hash=key_hash, p_event_id=event_id,
                             p_idempotency_key=event.headers.get("Idempotency-Key", ""), p_buyer=buyer)
        # Rejeu d'une demande dont la réservation a depuis été annulée ou a expiré : le client ne tient plus de place.
        if result["status"] == "replayed" and result["reservation"]["status"] not in ("pending", "confirmed"):
            result["http"] = 409
        return result
    if method == "POST" and len(parts) == 3 and parts[0] == "reservations" and parts[2] == "confirm":
        result = backend.rpc("reseller_confirm", p_api_key_hash=key_hash, p_reservation_id=parts[1])
        if result["status"] == "cancelled":         # on ne confirme pas une vente annulée
            result["http"] = 409
        return result
    if method == "DELETE" and len(parts) == 2 and parts[0] == "reservations":
        return backend.rpc("reseller_cancel", p_api_key_hash=key_hash, p_reservation_id=parts[1])
    if method == "GET" and len(parts) == 3 and parts[0] == "reservations" and parts[2] == "ticket":
        result = backend.rpc("reseller_ticket", p_api_key_hash=key_hash, p_reservation_id=parts[1])
        path = result.pop("qr_path", None)
        if result["status"] == "ready":
            result["url"] = backend.signed_url(path)
        return result
    return {"status": "not_found"}


def handle(event, context):
    api_key = event.headers.get("X-API-Key", "")
    if not api_key:
        return _reply(401, {"status": "unauthorized"})
    try:
        result = _route(event, hashlib.sha256(api_key.encode()).hexdigest())
    except OSError as exc:                      # base injoignable ou en erreur : le client peut rejouer sans risque
        print(f"backend indisponible: {exc}")
        return _reply(502, {"status": "backend_unavailable"})
    if result is None:
        return _reply(400, {"status": "bad_request"})
    return _reply(result.pop("http", None) or HTTP.get(result["status"], 500), result)
