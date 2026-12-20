"""
Sincroniza o calendário local (SQLite) com a tabela public_matches do Supabase.

A tabela public_matches é mantida automaticamente pela Edge Function
`sync-jogos-odds` (API-Football): horas reais dos jogos, estado e
resultado final das 6 ligas. Este serviço copia essa informação para a
base SQLite que o site usa, ligando os jogos pela liga + equipa da casa +
equipa de fora (par único numa época).

Também guarda o código do jogo em public_matches para cada jogo local,
porque as odds (match_bwin_odds) estão gravadas com esse código.
"""

from __future__ import annotations

import os
import sqlite3
import threading
from datetime import datetime, timezone
from typing import Any

import requests
from dotenv import load_dotenv

load_dotenv()

SUPABASE_URL = os.getenv("SUPABASE_URL", "").rstrip("/")
SUPABASE_SERVICE_ROLE_KEY = os.getenv("SUPABASE_SERVICE_ROLE_KEY", "")
REQUEST_TIMEOUT = 20
PAGE_SIZE = 1000

# Estados de public_matches -> estados aceites pela tabela local
_STATUS_MAP = {
    "SCHEDULED": "SCHEDULED",
    "LIVE": "SCHEDULED",
    "POSTPONED": "POSTPONED",
    "PLAYED": "PLAYED",
    "CANCELLED": "CANCELLED",
}

_id_map_lock = threading.Lock()
_public_id_by_local_id: dict[str, str] = {}
_local_id_by_public_id: dict[str, str] = {}


class SupabasePublicMatchesError(RuntimeError):
    pass


def _headers() -> dict[str, str]:
    if not SUPABASE_URL or not SUPABASE_SERVICE_ROLE_KEY:
        raise SupabasePublicMatchesError(
            "SUPABASE_URL ou SUPABASE_SERVICE_ROLE_KEY não configurados."
        )

    return {
        "apikey": SUPABASE_SERVICE_ROLE_KEY,
        "Authorization": f"Bearer {SUPABASE_SERVICE_ROLE_KEY}",
    }


def load_public_matches(season_label: str) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    offset = 0

    while True:
        response = requests.get(
            f"{SUPABASE_URL}/rest/v1/public_matches",
            headers=_headers(),
            params={
                "select": (
                    "match_id,league_id,home_team_id,away_team_id,"
                    "kickoff_at,status,home_goals,away_goals"
                ),
                "season_label": f"eq.{season_label}",
                "home_team_id": "not.is.null",
                "order": "match_id",
                "limit": str(PAGE_SIZE),
                "offset": str(offset),
            },
            timeout=REQUEST_TIMEOUT,
        )

        if response.status_code >= 400:
            raise SupabasePublicMatchesError(
                f"public_matches HTTP {response.status_code}: {response.text[:300]}"
            )

        page = response.json()
        rows.extend(page)

        if len(page) < PAGE_SIZE:
            return rows

        offset += PAGE_SIZE


def _to_sqlite_utc(value: str) -> str:
    parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))

    if parsed.tzinfo is not None:
        parsed = parsed.astimezone(timezone.utc).replace(tzinfo=None)

    return parsed.strftime("%Y-%m-%d %H:%M:%S")


def sync_sqlite_calendar_from_public_matches(
    *,
    database_path: str | os.PathLike[str],
    season_label: str,
) -> dict[str, int]:
    """Atualiza horas, estados e resultados locais. Devolve contagens."""

    public_rows = load_public_matches(season_label)

    by_pair = {
        (
            str(row["league_id"]),
            str(row["home_team_id"]),
            str(row["away_team_id"]),
        ): row
        for row in public_rows
    }

    connection = sqlite3.connect(str(database_path))
    connection.row_factory = sqlite3.Row

    linked = 0
    updated = 0
    new_id_map: dict[str, str] = {}

    try:
        local_rows = connection.execute(
            """
            SELECT match_id, league_id, home_team_id, away_team_id,
                   match_date, status, home_goals, away_goals
            FROM matches
            WHERE season_label = ?
            """,
            (season_label,),
        ).fetchall()

        connection.execute("BEGIN IMMEDIATE")

        for local in local_rows:
            public = by_pair.get(
                (
                    str(local["league_id"]),
                    str(local["home_team_id"]),
                    str(local["away_team_id"]),
                )
            )

            if public is None:
                continue

            linked += 1
            new_id_map[str(local["match_id"])] = str(public["match_id"])

            status = _STATUS_MAP.get(str(public["status"]), str(local["status"]))
            match_date = (
                _to_sqlite_utc(public["kickoff_at"])
                if public.get("kickoff_at")
                else local["match_date"]
            )

            if status == "PLAYED" and public.get("home_goals") is not None:
                home_goals = int(public["home_goals"])
                away_goals = int(public["away_goals"])
            elif status == "PLAYED":
                # sem golos ainda: não marca como jogado
                status = str(local["status"])
                home_goals = local["home_goals"]
                away_goals = local["away_goals"]
            else:
                home_goals = None
                away_goals = None

            if (
                match_date == local["match_date"]
                and status == local["status"]
                and home_goals == local["home_goals"]
                and away_goals == local["away_goals"]
            ):
                continue

            connection.execute(
                """
                UPDATE matches
                SET match_date = ?, status = ?, home_goals = ?, away_goals = ?,
                    updated_at = CURRENT_TIMESTAMP
                WHERE match_id = ?
                """,
                (
                    match_date,
                    status,
                    home_goals,
                    away_goals,
                    str(local["match_id"]),
                ),
            )
            updated += 1

        connection.commit()

    except Exception:
        connection.rollback()
        raise

    finally:
        connection.close()

    with _id_map_lock:
        _public_id_by_local_id.clear()
        _public_id_by_local_id.update(new_id_map)
        _local_id_by_public_id.clear()
        _local_id_by_public_id.update({v: k for k, v in new_id_map.items()})

    return {
        "public_matches": len(public_rows),
        "linked": linked,
        "updated": updated,
    }


def public_match_id_for(local_match_id: str) -> str:
    """Código do jogo em public_matches/match_bwin_odds (ou o próprio, se não houver ligação)."""

    with _id_map_lock:
        return _public_id_by_local_id.get(str(local_match_id), str(local_match_id))


def local_match_id_for(public_match_id: str) -> str:
    """Código local (SQLite) de um jogo de public_matches (ou o próprio, se não houver ligação)."""

    with _id_map_lock:
        return _local_id_by_public_id.get(str(public_match_id), str(public_match_id))


def load_daily_predictions(public_match_ids: list[str]) -> dict[str, dict[str, Any]]:
    """
    Prognósticos do motor diário (Edge Function motor-diario), por código de public_matches.
    Cada prognóstico fica congelado a partir do início do jogo.
    """

    ids = [str(i) for i in public_match_ids if str(i).strip()]
    result: dict[str, dict[str, Any]] = {}

    for start in range(0, len(ids), 40):
        chunk = ids[start:start + 40]
        quoted = ",".join(f'"{i}"' for i in chunk)
        response = requests.get(
            f"{SUPABASE_URL}/rest/v1/daily_predictions",
            headers=_headers(),
            params={
                "select": (
                    "match_id,model_version,predicted_at,lambda_home,lambda_away,"
                    "p_home,p_draw,p_away,most_likely_score,prudent"
                ),
                "match_id": f"in.({quoted})",
            },
            timeout=REQUEST_TIMEOUT,
        )

        if response.status_code >= 400:
            raise SupabasePublicMatchesError(
                f"daily_predictions HTTP {response.status_code}: {response.text[:300]}"
            )

        for row in response.json():
            result[str(row["match_id"])] = dict(row)

    return result
