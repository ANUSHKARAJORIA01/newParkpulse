from datetime import datetime, timezone
from email.message import EmailMessage
from email.utils import formataddr
import html
import json
import os
from pathlib import Path
import smtplib
import socket
import ssl
from typing import Optional

from backend.security import is_production_environment, logger


def _load_dotenv_defaults() -> None:
    env_path = Path(__file__).resolve().parent.parent / ".env"
    if not env_path.is_file():
        return
    try:
        for raw_line in env_path.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            if line.startswith("export "):
                line = line[7:].strip()
            key, val = line.split("=", 1)
            key = key.strip()
            if not key:
                continue
            val = val.strip()
            if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
                val = val[1:-1]
            os.environ.setdefault(key, val)
    except OSError:
        return


_load_dotenv_defaults()


def get_email_verification_ttl_minutes() -> int:
    raw = (os.environ.get("EMAIL_VERIFICATION_TTL_MINUTES") or "").strip()
    if not raw:
        return 60
    try:
        val = int(raw)
        return max(5, min(1440, val))
    except ValueError:
        return 60


def _build_verification_url(raw_token: str, app_base_url: Optional[str] = None) -> str:
    configured = (os.environ.get("APP_URL") or "").strip().rstrip("/")
    base = configured or (app_base_url or "").strip().rstrip("/") or "http://localhost:3000"
    return f"{base}/verify-email?token={raw_token}"


def _write_non_prod_outbox_record(
    *,
    to_email: str,
    user_name: str,
    role: str,
    verification_url: str,
    raw_token: str,
    ttl_minutes: int,
    subject: str,
) -> Optional[dict]:
    if is_production_environment():
        return None
    outbox_dir_raw = (os.environ.get("PARK_EMAIL_OUTBOX_DIR") or "").strip()
    if not outbox_dir_raw:
        return None
    base_dir = Path(outbox_dir_raw).resolve()
    base_dir.mkdir(parents=True, exist_ok=True)
    safe_name = f"verify_{int(datetime.now(timezone.utc).timestamp() * 1000)}_{os.getpid()}.json"
    target = (base_dir / safe_name).resolve()
    if not str(target).startswith(str(base_dir) + os.sep):
        raise ValueError("Invalid outbox file path.")
    payload = {
        "to": to_email,
        "name": user_name,
        "role": role,
        "subject": subject,
        "verification_url": verification_url,
        "token": raw_token,
        "expires_in_minutes": ttl_minutes,
        "sent_at": datetime.now(timezone.utc).isoformat(),
    }
    target.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    return {
        "sent": True,
        "provider": "outbox_capture",
        "error": None,
    }


def _is_valid_email_address(value: str) -> bool:
    if not value or any(ch in value for ch in ("\r", "\n", " ", "\t")):
        return False
    if "@" not in value:
        return False
    local, domain = value.split("@", 1)
    return bool(local) and "." in domain and not domain.startswith(".") and not domain.endswith(".")


def _classify_smtp_error(exc: Exception, smtp_host: str, smtp_port: int) -> str:
    if isinstance(exc, smtplib.SMTPAuthenticationError):
        return (
            "SMTP authentication failed. Check SMTP_USERNAME and SMTP_PASSWORD "
            "(use an app password if required by your mail provider)."
        )
    if isinstance(exc, (smtplib.SMTPRecipientsRefused, smtplib.SMTPSenderRefused)):
        return (
            "SMTP server rejected the sender or recipient address. "
            "Verify SMTP_FROM_EMAIL and the recipient email address."
        )
    if isinstance(exc, (ssl.SSLError, smtplib.SMTPNotSupportedError)):
        return (
            f"SMTP TLS/STARTTLS handshake failed on {smtp_host}:{smtp_port}. "
            "Verify SMTP_PORT (587 for STARTTLS, 465 for SSL/TLS) and SMTP_USE_TLS."
        )
    if isinstance(exc, (TimeoutError, socket.timeout)):
        return (
            f"Timed out connecting to SMTP server {smtp_host}:{smtp_port}. "
            "Check SMTP_HOST, SMTP_PORT, and outbound network connectivity."
        )
    if isinstance(exc, (ConnectionRefusedError, socket.gaierror, OSError)):
        return (
            f"Could not connect to SMTP server {smtp_host}:{smtp_port}. "
            "Verify SMTP_HOST, SMTP_PORT, and network access."
        )
    if isinstance(exc, smtplib.SMTPResponseException):
        return (
            f"SMTP server returned error code {exc.smtp_code}. "
            "Verify your SMTP sender configuration and account permissions."
        )
    return f"SMTP email delivery failed ({type(exc).__name__})."


def send_verification_email(
    *,
    to_email: str,
    user_name: str,
    role: str,
    raw_token: str,
    ttl_minutes: int,
    app_base_url: Optional[str] = None,
) -> dict:
    """
    Send an account email verification link via configured SMTP.
    Never logs raw verification tokens and never fakes delivery on failure.
    """
    verification_url = _build_verification_url(raw_token, app_base_url=app_base_url)
    role_label = "Parking Owner" if role == "owner" else "Driver"
    subject = "Verify your ParkPulse account email"

    smtp_host = (os.environ.get("SMTP_HOST") or "").strip()
    smtp_user = (os.environ.get("SMTP_USERNAME") or os.environ.get("SMTP_USER") or "").strip()
    smtp_password = os.environ.get("SMTP_PASSWORD") or ""
    smtp_from_email = (os.environ.get("SMTP_FROM_EMAIL") or "").strip() or (
        smtp_user if _is_valid_email_address(smtp_user) else ""
    )
    raw_from_name = os.environ.get("SMTP_FROM_NAME")
    if raw_from_name is None:
        smtp_from_name = "ParkPulse"
    else:
        smtp_from_name = raw_from_name.replace("\r", " ").replace("\n", " ").strip()
    smtp_use_tls = (os.environ.get("SMTP_USE_TLS") or "true").strip().lower() not in {"0", "false", "no"}

    if not smtp_host:
        captured = _write_non_prod_outbox_record(
            to_email=to_email,
            user_name=user_name,
            role=role,
            verification_url=verification_url,
            raw_token=raw_token,
            ttl_minutes=ttl_minutes,
            subject=subject,
        )
        if captured is not None:
            return captured
        return {
            "sent": False,
            "provider": "unconfigured",
            "error": (
                "Email delivery is not configured on this server "
                "(set SMTP_HOST, SMTP_PORT, SMTP_USERNAME, SMTP_PASSWORD, and SMTP_FROM_EMAIL)."
            ),
        }

    port_raw = (os.environ.get("SMTP_PORT") or "").strip()
    if not port_raw:
        smtp_port = 587
    else:
        try:
            smtp_port = int(port_raw)
        except ValueError:
            smtp_port = -1
        if smtp_port < 1 or smtp_port > 65535:
            return {
                "sent": False,
                "provider": "unconfigured",
                "error": (
                    "Invalid SMTP_PORT configuration. Set SMTP_PORT to a valid TCP port "
                    "(for example, 587 for STARTTLS or 465 for SSL/TLS)."
                ),
            }

    if (smtp_user and not smtp_password) or (smtp_password and not smtp_user):
        return {
            "sent": False,
            "provider": "unconfigured",
            "error": "Incomplete SMTP authentication configuration: set both SMTP_USERNAME and SMTP_PASSWORD.",
        }

    if not _is_valid_email_address(smtp_from_email):
        return {
            "sent": False,
            "provider": "unconfigured",
            "error": "SMTP sender address is missing or invalid. Set SMTP_FROM_EMAIL to a valid email address.",
        }

    if smtp_port == 465 and not smtp_use_tls:
        return {
            "sent": False,
            "provider": "unconfigured",
            "error": "SMTP port 465 requires TLS (set SMTP_USE_TLS=true, or use port 587 for STARTTLS).",
        }

    plain_body = (
        f"Hello {user_name},\n\n"
        f"Welcome to ParkPulse! Verify your email address to activate your {role_label} account "
        f"before reserving parking or listing facilities.\n\n"
        f"Verification link (expires in {ttl_minutes} minutes):\n"
        f"{verification_url}\n\n"
        f"If you did not create a ParkPulse account, you can safely ignore this email.\n"
    )
    safe_name = html.escape(user_name)
    safe_role = html.escape(role_label)
    safe_url = html.escape(verification_url, quote=True)
    html_body = (
        "<html><body style=\"font-family:sans-serif;color:#101828;line-height:1.5;\">"
        "<h2 style=\"color:#101828;\">Verify your ParkPulse email</h2>"
        f"<p>Hello {safe_name},</p>"
        f"<p>Please verify your email address to unlock full <strong>{safe_role}</strong> capabilities on ParkPulse.</p>"
        f"<p style=\"margin:20px 0;\"><a href=\"{safe_url}\" "
        "style=\"background:#101828;color:#ffffff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;\">"
        "Verify Email Address</a></p>"
        "<p style=\"font-size:13px;color:#475467;\">If the button does not open directly, copy and paste this verification link into your browser or the ParkPulse Verify Email screen:</p>"
        f"<p style=\"font-size:12px;word-break:break-all;color:#101828;\"><code>{safe_url}</code></p>"
        f"<p style=\"font-size:13px;color:#475467;\">This single-use link expires in {ttl_minutes} minutes.</p>"
        "</body></html>"
    )

    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = formataddr((smtp_from_name, smtp_from_email)) if smtp_from_name else smtp_from_email
    msg["To"] = to_email
    msg.set_content(plain_body)
    msg.add_alternative(html_body, subtype="html")

    try:
        context = ssl.create_default_context()
        if smtp_port == 465:
            with smtplib.SMTP_SSL(smtp_host, smtp_port, timeout=12, context=context) as server:
                server.ehlo()
                if smtp_user and smtp_password:
                    server.login(smtp_user, smtp_password)
                refused = server.send_message(msg)
        else:
            with smtplib.SMTP(smtp_host, smtp_port, timeout=12) as server:
                server.ehlo()
                if smtp_use_tls:
                    server.starttls(context=context)
                    server.ehlo()
                if smtp_user and smtp_password:
                    server.login(smtp_user, smtp_password)
                refused = server.send_message(msg)

        if refused:
            logger.warning("verification_email_rejected provider=smtp refused_count=%d", len(refused))
            return {
                "sent": False,
                "provider": "smtp",
                "error": "SMTP server rejected the recipient email address.",
            }

        logger.info("verification_email_sent provider=smtp role=%s", role)
        return {
            "sent": True,
            "provider": "smtp",
            "error": None,
        }
    except Exception as exc:
        logger.warning("verification_email_failed provider=smtp error_type=%s", type(exc).__name__)
        return {
            "sent": False,
            "provider": "smtp",
            "error": _classify_smtp_error(exc, smtp_host, smtp_port),
        }

