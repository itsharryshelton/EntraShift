"""Secrets providers: the dev .env fallback and cache invalidation."""

from __future__ import annotations

from typing import Any

import pytest

from entrashift_engine.secrets import (
    SECRET_ACCESS_CLIENT_ID,
    EnvSecrets,
    KeyVaultSecrets,
)


async def test_env_secrets_read_dotenv_file_when_not_exported(
    tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = tmp_path / ".env"
    env.write_text("CF_ACCESS_CLIENT_ID=from-file\n", encoding="utf-8")
    monkeypatch.delenv("CF_ACCESS_CLIENT_ID", raising=False)
    assert await EnvSecrets(str(env)).get(SECRET_ACCESS_CLIENT_ID) == "from-file"

    monkeypatch.setenv("CF_ACCESS_CLIENT_ID", "from-env")
    assert await EnvSecrets(str(env)).get(SECRET_ACCESS_CLIENT_ID) == "from-env"


async def test_env_secrets_missing_raises_key_error(
    tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("CF_QUEUE_API_TOKEN", raising=False)
    with pytest.raises(KeyError):
        await EnvSecrets(str(tmp_path / "absent.env")).get("cf-queue-api-token")


async def test_key_vault_invalidate_forces_reread() -> None:
    reads: list[str] = []

    class _Secret:
        def __init__(self, value: str) -> None:
            self.value = value

    class _Client:
        def get_secret(self, name: str) -> _Secret:
            reads.append(name)
            return _Secret(f"v{len(reads)}")

    kv = KeyVaultSecrets("https://kv.example", cache_ttl_sec=3600)
    kv._client = _Client()
    assert await kv.get("x") == "v1"
    assert await kv.get("x") == "v1"  # cached
    kv.invalidate("x")
    assert await kv.get("x") == "v2"
