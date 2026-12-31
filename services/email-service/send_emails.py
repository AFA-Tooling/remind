#!/usr/bin/env python3
"""Sends the emails given as JSON on stdin, from AutoRemind's Gmail account.

Called by the website (src/services/accessEmails.js):
    stdin:  [{"to", "subject", "text", "html"}]
    stdout: {"failed": ["address that could not be emailed", ...]}
"""
import json
import logging
import sys
from pathlib import Path

SERVICES_DIR = Path(__file__).resolve().parent.parent
if str(SERVICES_DIR) not in sys.path:
    sys.path.append(str(SERVICES_DIR))

from shared import settings
from gmail_service import _send_with_retry, create_gmail_service, create_message

logging.basicConfig(level=logging.INFO, stream=sys.stderr)
logger = logging.getLogger(__name__)


def gmail():
    # Without a saved sign-in the Gmail code would open a browser window and wait for it.
    if not Path(settings.TOKEN_PATH).exists():
        raise RuntimeError("Gmail is not set up on this server (no saved sign-in).")
    return create_gmail_service(
        credentials_path=str(settings.OAUTH_CLIENT_SECRET_PATH),
        sender_email=None,
        token_path=str(settings.TOKEN_PATH),
    )


def send_all(messages, service) -> list:
    """Sends each one and returns the addresses that failed. One failure never stops the rest."""
    failed = []
    for item in messages:
        try:
            # "me" is the signed-in account; Gmail fills in its address.
            message = create_message("me", item["to"], item["subject"], item["text"], item.get("html"))
            _send_with_retry(service, message, max_attempts=2)
        except Exception as error:  # noqa: BLE001 - reported to the caller
            logger.error("An email could not be sent: %s", error)
            failed.append(item["to"])
    return failed


def main():
    settings.refuse_if_emulator("send emails")
    messages = json.load(sys.stdin)
    print(json.dumps({"failed": send_all(messages, gmail())}))


if __name__ == "__main__":
    main()
