import os
import smtplib
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

# Allow testing backend.email_service in minimal Python environments without FastAPI installed.
if "fastapi" not in sys.modules:
    fastapi_stub = types.ModuleType("fastapi")
    fastapi_stub.Request = object
    sys.modules["fastapi"] = fastapi_stub

from backend.email_service import send_verification_email  # noqa: E402


class EmailServiceUnitTests(unittest.TestCase):
    def test_missing_smtp_host_reports_unconfigured(self) -> None:
        with patch.dict(
            os.environ,
            {
                "SMTP_HOST": "",
                "SMTP_USERNAME": "",
                "SMTP_USER": "",
                "SMTP_PASSWORD": "",
                "PARK_EMAIL_OUTBOX_DIR": "",
            },
        ):
            res = send_verification_email(
                to_email="driver@example.com",
                user_name="Driver",
                role="driver",
                raw_token="token-value-1234567890",
                ttl_minutes=60,
            )
        self.assertFalse(res["sent"])
        self.assertEqual(res["provider"], "unconfigured")
        self.assertIn("SMTP_HOST", res["error"])

    def test_incomplete_credentials_and_invalid_port_rejected(self) -> None:
        with patch.dict(
            os.environ,
            {
                "SMTP_HOST": "smtp.example.test",
                "SMTP_PORT": "notaport",
                "SMTP_USERNAME": "mailer",
                "SMTP_PASSWORD": "secret",
                "SMTP_FROM_EMAIL": "verify@parkpulse.test",
            },
        ):
            bad_port = send_verification_email(
                to_email="driver@example.com",
                user_name="Driver",
                role="driver",
                raw_token="token-value-1234567890",
                ttl_minutes=60,
            )
        self.assertFalse(bad_port["sent"])
        self.assertIn("SMTP_PORT", bad_port["error"])

        with patch.dict(
            os.environ,
            {
                "SMTP_HOST": "smtp.example.test",
                "SMTP_PORT": "587",
                "SMTP_USERNAME": "mailer",
                "SMTP_PASSWORD": "",
                "SMTP_FROM_EMAIL": "verify@parkpulse.test",
            },
        ):
            missing_pass = send_verification_email(
                to_email="driver@example.com",
                user_name="Driver",
                role="driver",
                raw_token="token-value-1234567890",
                ttl_minutes=60,
            )
        self.assertFalse(missing_pass["sent"])
        self.assertIn("Incomplete SMTP authentication configuration", missing_pass["error"])

    def test_smtp_success_with_username_and_from_name(self) -> None:
        sent = []

        class _FakeSMTP:
            def __init__(self, host, port, timeout=12):
                self.host = host
                self.port = port
                self.tls_started = False
                self.auth = None

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def ehlo(self):
                return None

            def starttls(self, context=None):
                self.tls_started = True

            def login(self, user, password):
                self.auth = (user, password)

            def send_message(self, msg):
                sent.append((self.tls_started, self.auth, msg.as_string()))
                return {}

        with patch.dict(
            os.environ,
            {
                "SMTP_HOST": "smtp.example.test",
                "SMTP_PORT": "587",
                "SMTP_USE_TLS": "true",
                "SMTP_USERNAME": "mailer-user",
                "SMTP_PASSWORD": "secret-password",
                "SMTP_FROM_EMAIL": "verify@parkpulse.test",
                "SMTP_FROM_NAME": "ParkPulse Security",
                "APP_URL": "https://parkpulse.example.com",
            },
        ), patch("backend.email_service.smtplib.SMTP", _FakeSMTP):
            res = send_verification_email(
                to_email="driver@example.com",
                user_name="Aarav",
                role="driver",
                raw_token="abc1234567890123456",
                ttl_minutes=60,
            )

        self.assertTrue(res["sent"])
        self.assertEqual(res["provider"], "smtp")
        self.assertIsNone(res["error"])
        self.assertEqual(len(sent), 1)
        tls_started, auth, raw_msg = sent[0]
        self.assertTrue(tls_started)
        self.assertEqual(auth, ("mailer-user", "secret-password"))
        self.assertIn("From: ParkPulse Security <verify@parkpulse.test>", raw_msg)
        self.assertIn("https://parkpulse.example.com/verify-email?token=abc1234567890123456", raw_msg.replace("=\n", "").replace("=3D", "="))

    def test_smtp_auth_failure_and_recipient_rejection(self) -> None:
        class _AuthFailSMTP:
            def __init__(self, *args, **kwargs):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def ehlo(self):
                return None

            def starttls(self, context=None):
                return None

            def login(self, user, password):
                raise smtplib.SMTPAuthenticationError(535, b"Invalid credentials")

        with patch.dict(
            os.environ,
            {
                "SMTP_HOST": "smtp.example.test",
                "SMTP_PORT": "587",
                "SMTP_USERNAME": "mailer-user",
                "SMTP_PASSWORD": "wrong-password",
                "SMTP_FROM_EMAIL": "verify@parkpulse.test",
            },
        ), patch("backend.email_service.smtplib.SMTP", _AuthFailSMTP):
            res_auth = send_verification_email(
                to_email="driver@example.com",
                user_name="Aarav",
                role="driver",
                raw_token="abc1234567890123456",
                ttl_minutes=60,
            )
        self.assertFalse(res_auth["sent"])
        self.assertIn("SMTP authentication failed", res_auth["error"])
        self.assertNotIn("wrong-password", res_auth["error"])

        class _RejectedRcptSMTP:
            def __init__(self, *args, **kwargs):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def ehlo(self):
                return None

            def starttls(self, context=None):
                return None

            def login(self, user, password):
                return None

            def send_message(self, msg):
                return {"driver@example.com": (550, b"User unknown")}

        with patch.dict(
            os.environ,
            {
                "SMTP_HOST": "smtp.example.test",
                "SMTP_PORT": "587",
                "SMTP_USERNAME": "mailer-user",
                "SMTP_PASSWORD": "secret",
                "SMTP_FROM_EMAIL": "verify@parkpulse.test",
            },
        ), patch("backend.email_service.smtplib.SMTP", _RejectedRcptSMTP):
            res_rcpt = send_verification_email(
                to_email="driver@example.com",
                user_name="Aarav",
                role="driver",
                raw_token="abc1234567890123456",
                ttl_minutes=60,
            )
        self.assertFalse(res_rcpt["sent"])
        self.assertIn("rejected", res_rcpt["error"])

    def test_connection_failure_and_multiple_recipient_domains(self) -> None:
        class _ConnFailSMTP:
            def __init__(self, *args, **kwargs):
                raise ConnectionRefusedError("Connection refused")

        with patch.dict(
            os.environ,
            {
                "SMTP_HOST": "127.0.0.1",
                "SMTP_PORT": "587",
                "SMTP_USE_TLS": "true",
                "SMTP_USERNAME": "sender@example.com",
                "SMTP_PASSWORD": "app-password",
                "SMTP_FROM_EMAIL": "sender@example.com",
                "SMTP_FROM_NAME": "ParkPulse",
                "APP_URL": "https://parkpulse.example.com",
            },
        ), patch("backend.email_service.smtplib.SMTP", _ConnFailSMTP):
            res_conn = send_verification_email(
                to_email="driver@outlook.com",
                user_name="Riya",
                role="driver",
                raw_token="token-conn-fail-123456",
                ttl_minutes=60,
            )
        self.assertFalse(res_conn["sent"])
        self.assertEqual(res_conn["provider"], "smtp")
        self.assertIn("Could not connect to SMTP server", res_conn["error"])

        delivered = []

        class _MultiDomainSMTP:
            def __init__(self, host, port, timeout=12):
                self.host = host
                self.port = port

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def ehlo(self):
                return None

            def starttls(self, context=None):
                return None

            def login(self, user, password):
                return None

            def send_message(self, msg):
                delivered.append((msg["From"], msg["To"], msg.as_string()))
                return {}

        recipients = [
            ("driver1@gmail.com", "driver"),
            ("driver2@outlook.com", "driver"),
            ("driver3@yahoo.com", "driver"),
            ("owner@smartpark-facilities.in", "owner"),
        ]
        with patch.dict(
            os.environ,
            {
                "SMTP_HOST": "smtp.gmail.com",
                "SMTP_PORT": "587",
                "SMTP_USE_TLS": "true",
                "SMTP_USERNAME": "sender-account@gmail.com",
                "SMTP_PASSWORD": "app-password-value",
                "SMTP_FROM_EMAIL": "sender-account@gmail.com",
                "SMTP_FROM_NAME": "ParkPulse",
                "APP_URL": "https://parkpulse.example.com",
            },
        ), patch("backend.email_service.smtplib.SMTP", _MultiDomainSMTP):
            for idx, (addr, role) in enumerate(recipients):
                res = send_verification_email(
                    to_email=addr,
                    user_name=f"User {idx}",
                    role=role,
                    raw_token=f"multi-token-{idx}-abcdef123456",
                    ttl_minutes=60,
                )
                self.assertTrue(res["sent"])
                self.assertIsNone(res["error"])

        self.assertEqual(len(delivered), 4)
        self.assertEqual([row[1] for row in delivered], [r[0] for r in recipients])
        for from_hdr, _to_hdr, raw_msg in delivered:
            self.assertEqual(from_hdr, "ParkPulse <sender-account@gmail.com>")
            self.assertIn("https://parkpulse.example.com/verify-email?token=multi-token-", raw_msg.replace("=\n", "").replace("=3D", "="))


if __name__ == "__main__":
    unittest.main(verbosity=2)
