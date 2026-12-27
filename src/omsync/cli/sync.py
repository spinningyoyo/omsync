"""`omsync sync` and `omsync sync-log`: sync a drop-folder provider and read the sync log."""

from typing import Annotated

import typer
from sqlalchemy import select

from omsync.cli.common import fail, load_settings_or_exit, parse_period, ready_session
from omsync.cli.groups import app
from omsync.cli.imports import echo_import_report
from omsync.ingest.connectors.base import ConnectorError, DateRange
from omsync.ingest.runs import SyncBusy
from omsync.ingest.sync import SyncResult
from omsync.ledger.models import Provider, ProviderKind, SyncRun, SyncStatus
from omsync.sync.run import plan_sync, sync_one


class TyperPrompt:
    """Terminal prompt stub for folder-backed connectors."""

    def ask(self, question: str, *, secret: bool = False, digits: int | None = None) -> str:
        return typer.prompt(question, hide_input=secret)

    def confirm(self, question: str, *, button: str) -> bool:
        typer.prompt(f"{question} Press Enter for {button}", default="", show_default=False)
        return True

    def show(self, message: str, *, image: str | None = None) -> None:
        if message:
            typer.echo(message)

    def cancelled(self) -> bool:
        return False


@app.command("sync")
def sync_command(
    provider: Annotated[str, typer.Argument(help="Provider key, such as chase_joint.")],
    from_date: Annotated[
        str | None, typer.Option("--from", help="First day to fetch, YYYY-MM-DD. Give with --to.")
    ] = None,
    to_date: Annotated[
        str | None, typer.Option("--to", help="Last day to fetch, YYYY-MM-DD. Give with --from.")
    ] = None,
) -> None:
    """Sync a drop-folder provider, or report how to sync a Chrome extension provider.

    Exits 1 if the sync failed or another is running.
    """
    period = _period(from_date, to_date)
    key = provider.strip().lower()
    settings = load_settings_or_exit()
    with ready_session() as (_settings, session):
        try:
            plan = plan_sync(session, key)
        except LookupError:
            plan = None
        if plan is not None and plan.refusal is not None:
            fail(plan.refusal)
        if (
            plan is not None
            and plan.extension_keys
            and not plan.bank_keys
            and not plan.receipt_keys
        ):
            fail(
                f"{key} syncs via the omsync Chrome extension; open Settings → Data sync "
                "in the web app or click the omsync extension on the site."
            )
        try:
            result = sync_one(
                session,
                settings,
                provider_key=key,
                prompt=TyperPrompt(),
                period=period,
            )
        except SyncBusy as exc:
            fail(f"{exc}. Try again when it finishes.")
        except ConnectorError as exc:
            fail(str(exc))

    _report_one(result, key)


@app.command("sync-log")
def sync_log(
    limit: Annotated[
        int, typer.Option("--limit", min=1, help="How many to show, newest first.")
    ] = 20,
) -> None:
    """List recent syncs: when each started, its provider, connector, status, and files."""
    with ready_session() as (_settings, session):
        rows = session.execute(
            select(SyncRun, Provider)
            .join(Provider, Provider.id == SyncRun.provider_id)
            .order_by(SyncRun.id.desc())
            .limit(limit)
        ).all()
        if not rows:
            typer.echo("No syncs yet.")
            return
        for run, provider in rows:
            when = run.started_at.strftime("%Y-%m-%d %H:%M UTC")
            items = _files(run.items_fetched, provider.kind)
            line = (
                f"{run.id:>5}  {when:<20}  {provider.key:<16}  {provider.connector_key:<12}  "
                f"{run.status.value:<18}  {items:<12}  {run.message or ''}"
            )
            typer.echo(line.rstrip())


def _report_one(result: SyncResult, provider_key: str) -> None:
    _echo_result(result, provider_key)
    if result.status is not SyncStatus.succeeded:
        fail(_failure(result))


def _echo_result(result: SyncResult, provider_key: str) -> None:
    """Say what was fetched and for which period, then each file's import. A failed fetch has
    nothing fetched to report, so only the failure, printed by the caller, is shown."""
    if result.report is None and result.status is not SyncStatus.succeeded:
        return
    window = result.period
    typer.echo(
        f"Fetched {_files(result.items_fetched, result.kind)} for {provider_key}, "
        f"{window.start.isoformat()} to {window.end.isoformat()}."
    )
    if result.report is not None:
        echo_import_report(result.report)
    if result.categorized:
        typer.echo(f"Categorized {result.categorized} transactions from keywords.")


def _failure(result: SyncResult) -> str:
    detail = f": {result.message}" if result.message else ""
    return f"sync {result.status.value}{detail}"


def _files(count: int, kind: ProviderKind = ProviderKind.bank) -> str:
    unit = "receipt" if kind is ProviderKind.receipt else "file"
    return f"{count} {unit}" if count == 1 else f"{count} {unit}s"


def _period(from_date: str | None, to_date: str | None) -> DateRange | None:
    period = parse_period(from_date, to_date, start_flag="--from", end_flag="--to")
    return None if period is None else DateRange(start=period[0], end=period[1])
