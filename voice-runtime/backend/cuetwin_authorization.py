"""Short-lived desktop capabilities for paid voice operations.

The key stays on disk beside this service and is never exposed to the renderer.
Instant cloning stays free. A renderer-supplied mode/engine cannot turn a saved
professional profile into an instant one.
"""
import base64
import hashlib
import hmac
import json
import re
import secrets
import time
from pathlib import Path

AUTH_VERSION = 1
MAX_AGE_SECONDS = 300
ROOT = Path(__file__).resolve().parent.parent
HEADER = "X-CueTwin-Voice-Authorization"


def _json(file: Path, optional=False):
    try:
        return json.loads(file.read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        if optional:
            return None
        raise ValueError("The selected voice profile is missing.") from None
    except (OSError, ValueError):
        raise ValueError("The selected voice profile is unreadable.") from None


def professional_voice(root: Path, voice_id: str) -> bool:
    if not isinstance(voice_id, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}", voice_id):
        raise ValueError("Select a saved voice before generating speech.")
    directory = root / "voices" / voice_id
    profile = _json(directory / "voice.json")
    if not isinstance(profile, dict):
        raise ValueError("The selected voice profile is invalid.")
    qwen = _json(directory / "qwen3.json", optional=True) or {}
    if not isinstance(qwen, dict):
        raise ValueError("The selected voice profile is invalid.")
    adapter = qwen.get("adapter") or {}
    return (profile.get("mode") not in ("instant", "designed")
            or profile.get("engine") == "gptsovits"
            or bool(profile.get("qwen_training"))
            or bool(adapter.get("weights"))
            or (directory / "model.pt").exists())


def verify_capability(token: str, route: str, body: bytes, key: bytes, now=None) -> bool:
    try:
        if not isinstance(token, str) or len(token) > 4096 or len(key) != 32:
            return False
        claims_text, signature = token.split(".")
        expected = base64.urlsafe_b64encode(hmac.new(key, claims_text.encode("ascii"), hashlib.sha256).digest()).decode().rstrip("=")
        if not hmac.compare_digest(signature, expected):
            return False
        claims = json.loads(base64.urlsafe_b64decode(claims_text + "=" * (-len(claims_text) % 4)))
        timestamp = time.time() if now is None else now
        expiry = claims.get("expiresAt")
        return (claims.get("version") == AUTH_VERSION and claims.get("creator") is True
                and claims.get("route") == route
                and claims.get("bodySha256") == hashlib.sha256(body).hexdigest()
                and isinstance(expiry, (int, float)) and not isinstance(expiry, bool)
                and timestamp < expiry <= timestamp + MAX_AGE_SECONDS + 5)
    except (ValueError, TypeError, AttributeError, UnicodeError):
        return False


def _require_creator(request, body):
    from fastapi import HTTPException
    try:
        hex_key = (ROOT / "backend" / ".cuetwin-auth-key").read_text().strip()
        key = bytes.fromhex(hex_key)
    except (OSError, ValueError):
        key = b""
    if not verify_capability(request.headers.get(HEADER, ""), request.url.path, body, key):
        raise HTTPException(403, "Professional voice cloning requires authorization from CueTwin with an active Creator license. Instant cloning is free.")


def engine_headers(route: str, body: bytes, root=ROOT) -> dict:
    """Trusted gateway-to-engine capability, after gateway profile authorization."""
    if route not in ("/tts", "/tts_batch"):
        raise ValueError("Unsupported internal voice route")
    key = bytes.fromhex((root / "backend" / ".cuetwin-auth-key").read_text().strip())
    if len(key) != 32:
        raise ValueError("Invalid voice authorization key")
    claims = dict(version=AUTH_VERSION, creator=True, route=route,
                  bodySha256=hashlib.sha256(body).hexdigest(),
                  expiresAt=int(time.time()) + MAX_AGE_SECONDS, nonce=secrets.token_hex(16))
    encoded = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=")
    signature = base64.urlsafe_b64encode(hmac.new(key, encoded.encode(), hashlib.sha256).digest()).decode().rstrip("=")
    return {HEADER: encoded + "." + signature}


async def require_training(request):
    _require_creator(request, await request.body())


async def require_generation(request):
    from fastapi import HTTPException
    body = await request.body()
    try:
        params = json.loads(body)
        paid = professional_voice(ROOT, params.get("voice"))
    except (ValueError, TypeError, AttributeError) as error:
        raise HTTPException(400, str(error)) from None
    if paid:
        _require_creator(request, body)
