"""add provider remote_identity and remote_identity_label

Bind each provider to an opaque fingerprint of its signed-in account so extension sync can
auto-route to the right login and refuse cross-account receipt or statement uploads.

Revision ID: e4f1a8c20d71
Revises: d8e2f4a19b03
Create Date: 2026-12-26 18:10:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "e4f1a8c20d71"
down_revision: str | None = "d8e2f4a19b03"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("provider", sa.Column("remote_identity", sa.String(length=128), nullable=True))
    op.add_column(
        "provider", sa.Column("remote_identity_label", sa.String(length=120), nullable=True)
    )


def downgrade() -> None:
    op.drop_column("provider", "remote_identity_label")
    op.drop_column("provider", "remote_identity")
