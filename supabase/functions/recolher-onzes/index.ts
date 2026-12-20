// ===================== Recolha de onzes e estatísticas de jogadores =====================
// ?mode=backfill&limit=200 : jogos já terminados ainda sem estatísticas de jogadores
// ?mode=lineups            : jogos que começam nos próximos 90 min e ainda sem onze guardado
//                            (e também os jogos terminados nas últimas horas sem estatísticas)
import { createClient } from "jsr:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const KEY = Deno.env.get("API_FOOTBALL_KEY")!;
const API = "https://v3.football.api-sports.io";
let calls = 0;
const debug: string[] = [];

async function api(path: string) {
  calls++;
  const r = await fetch(API + path, { headers: { "x-apisports-key": KEY } });
  const j = await r.json();
  if (j.errors && Object.keys(j.errors).length) throw new Error("API-Football: " + JSON.stringify(j.errors));
  return j.response ?? [];
}

type PM = { match_id: string; provider_fixture_id: number; home_team_id: string; away_team_id: string; status: string };

async function processFixtures(rows: PM[], withStats: boolean) {
  const byFx = new Map(rows.map((r) => [Number(r.provider_fixture_id), r]));
  let players = 0, lineups = 0, stats = 0;
  const ids = [...byFx.keys()];
  for (let i = 0; i < ids.length; i += 20) {
    const chunk = ids.slice(i, i + 20);
    const resp = await api("/fixtures?ids=" + chunk.join("-"));
    for (const fx of resp) {
      const pm = byFx.get(Number(fx.fixture?.id));
      if (!pm) continue;
      const teamOf = (apiTeamId: number) => apiTeamId === fx.teams?.home?.id ? pm.home_team_id : apiTeamId === fx.teams?.away?.id ? pm.away_team_id : null;
      const rowsOut = new Map<number, any>();
      const starters = new Set<number>();
      let lineupsArr = fx.lineups ?? [];
      // antes do jogo: se o pedido geral ainda não traz o onze, pergunta diretamente pelo onze
      if (!withStats && lineupsArr.length < 2) { lineupsArr = await api("/fixtures/lineups?fixture=" + fx.fixture.id); debug.push(`${pm.match_id}: ${lineupsArr.length} equipas com onze`); }
      for (const lu of lineupsArr) {
        const team = teamOf(lu.team?.id); if (!team) continue;
        for (const s of lu.startXI ?? []) {
          const p = s.player; if (!p?.id) continue;
          starters.add(p.id);
          rowsOut.set(p.id, { match_id: pm.match_id, team_id: team, player_id: p.id, player_name: p.name, position: p.pos ?? null, is_starter: true });
        }
      }
      let hasStats = false;
      for (const tp of fx.players ?? []) {
        const team = teamOf(tp.team?.id); if (!team) continue;
        for (const pl of tp.players ?? []) {
          const p = pl.player, st = pl.statistics?.[0] ?? {};
          if (!p?.id) continue;
          const g = st.games ?? {};
          const minutes = g.minutes == null ? 0 : Number(g.minutes);
          if (g.minutes != null) hasStats = true;
          const prev = rowsOut.get(p.id) ?? {};
          rowsOut.set(p.id, {
            match_id: pm.match_id, team_id: team, player_id: p.id, player_name: p.name ?? prev.player_name,
            position: prev.position ?? g.position ?? null,
            is_starter: starters.has(p.id) || g.substitute === false,
            minutes, rating: g.rating == null ? null : Number(g.rating),
            goals: Number(st.goals?.total ?? 0), assists: Number(st.goals?.assists ?? 0),
          });
        }
      }
      const out = [...rowsOut.values()].map((r) => ({ minutes: null, rating: null, goals: null, assists: null, ...r, updated_at: new Date().toISOString() }));
      if (out.length) {
        const { error } = await sb.from("match_players").upsert(out, { onConflict: "match_id,player_id" });
        if (error) throw new Error("match_players: " + error.message);
        players += out.length;
      }
      const upd: Record<string, string> = {};
      if (starters.size >= 20) { upd.lineups_at = new Date().toISOString(); lineups++; }
      if (withStats && hasStats && pm.status === "PLAYED") { upd.players_at = new Date().toISOString(); stats++; }
      if (Object.keys(upd).length) await sb.from("public_matches").update(upd).eq("match_id", pm.match_id);
    }
  }
  return { players, lineups, stats };
}

const COLS = "match_id, provider_fixture_id, home_team_id, away_team_id, status";

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const mode = url.searchParams.get("mode") ?? "lineups";
  const limit = Math.min(600, Number(url.searchParams.get("limit") ?? 200));
  try {
    let result: any;
    if (mode === "backfill") {
      const { data, error } = await sb.from("public_matches").select(COLS)
        .eq("status", "PLAYED").is("players_at", null).not("provider_fixture_id", "is", null)
        .order("kickoff_at").limit(limit);
      if (error) throw new Error(error.message);
      const r = await processFixtures((data ?? []) as PM[], true);
      const { count } = await sb.from("public_matches").select("match_id", { count: "exact", head: true })
        .eq("status", "PLAYED").is("players_at", null).not("provider_fixture_id", "is", null);
      result = { mode, jogos: data?.length ?? 0, ...r, faltam: count };
    } else {
      const now = Date.now();
      const { data: soon, error: e1 } = await sb.from("public_matches").select(COLS)
        .is("lineups_at", null).not("provider_fixture_id", "is", null)
        .gte("kickoff_at", new Date(now - 15 * 60e3).toISOString()).lte("kickoff_at", new Date(now + 90 * 60e3).toISOString());
      if (e1) throw new Error(e1.message);
      const { data: done, error: e2 } = await sb.from("public_matches").select(COLS)
        .eq("status", "PLAYED").is("players_at", null).not("provider_fixture_id", "is", null)
        .gte("kickoff_at", new Date(now - 3 * 24 * 3600e3).toISOString()).limit(60);
      if (e2) throw new Error(e2.message);
      const r1 = await processFixtures((soon ?? []) as PM[], false);
      const r2 = await processFixtures((done ?? []) as PM[], true);
      result = { mode, proximos: soon?.length ?? 0, onzes_guardados: r1.lineups, terminados: done?.length ?? 0, estatisticas_guardadas: r2.stats };
    }
    return Response.json({ ...result, chamadas_api: calls, detalhe: debug.slice(0, 20) });
  } catch (e) {
    return Response.json({ error: String(e), chamadas_api: calls }, { status: 500 });
  }
});
