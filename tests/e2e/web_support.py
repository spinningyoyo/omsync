"""Helpers shared by the web tests: a fake owner check, a fake clock, and the sign-in call.

Nothing here shows a system prompt or touches the real data directory.
"""

from collections.abc import Callable
from dataclasses import dataclass

from fastapi.testclient import TestClient

EMAIL = "ana@example.test"
SESSION_COOKIE = "omsync_session"
MakeClient = Callable[..., TestClient]


@dataclass
class FakeOwnerCheck:
    """Stands in for the computer's owner check. passes decides the answer; calls counts prompts."""

    passes: bool = True
    calls: int = 0

    def confirm(self, reason: str) -> bool:
        self.calls += 1
        return self.passes


class FakeClock:
    def __init__(self, now: float = 0.0) -> None:
        self.now = now

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def sign_in(client: TestClient, next_path: str = "/") -> None:
    response = client.post("/sign-in", data={"next": next_path}, follow_redirects=False)
    assert response.status_code == 303, response.text
