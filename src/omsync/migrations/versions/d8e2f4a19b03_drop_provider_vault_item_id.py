"""drop provider vault_item_id

Vault integration was removed in favor of the Chrome extension and manual drop folders.

Revision ID: d8e2f4a19b03
Revises: b4d9a17c52e3
Create Date: 2026-12-26 17:30:00.000000

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "d8e2f4a19b03"
down_revision: str | None = "b4d9a17c52e3"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.drop_column("provider", "vault_item_id")


def downgrade() -> None:
    op.add_column("provider", sa.Column("vault_item_id", sa.String(), nullable=True))
