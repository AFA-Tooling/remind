"""Tests for the emails the website sends: one failure never stops the others."""
import base64
from email import message_from_bytes
from email.header import decode_header, make_header

import pytest

import send_emails


class FakeGmail:
    """Stands in for the Gmail service; refuses the addresses in `broken`."""

    def __init__(self, broken=()):
        self.broken, self.sent = set(broken), []

    def users(self):
        return self

    messages = users

    def send(self, userId, body):
        self.message = message_from_bytes(base64.urlsafe_b64decode(body["raw"]))
        return self

    def execute(self):
        if self.message["to"] in self.broken:
            raise RuntimeError("refused")
        self.sent.append(self.message)
        return {"id": "1"}


def _item(to, subject="You’ve been added"):
    return {"to": to, "subject": subject, "text": "Hi José", "html": "<p>Hi José</p>"}


def test_each_person_gets_their_own_email_and_failures_are_reported():
    service = FakeGmail(broken=["bo@b.edu"])
    assert send_emails.send_all([_item("ana@b.edu"), _item("bo@b.edu"), _item("cy@b.edu")], service) == ["bo@b.edu"]
    assert [m["to"] for m in service.sent] == ["ana@b.edu", "cy@b.edu"]
    assert str(make_header(decode_header(service.sent[0]["subject"]))) == "You’ve been added"
    plain, html = service.sent[0].get_payload()
    assert plain.get_payload(decode=True).decode() == "Hi José"
    assert html.get_content_type() == "text/html"


def test_without_a_saved_sign_in_it_stops_instead_of_opening_a_browser(monkeypatch, tmp_path):
    monkeypatch.setattr(send_emails.settings, "TOKEN_PATH", tmp_path / "token.json")
    with pytest.raises(RuntimeError, match="not set up"):
        send_emails.gmail()
