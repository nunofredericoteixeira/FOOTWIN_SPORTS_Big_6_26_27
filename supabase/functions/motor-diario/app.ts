import { DEFAULT_PARAMS, setPriors, GRID, FALLBACK_HOME, FALLBACK_AWAY, PRIOR_GAMES, MAX_GOALS, DAY, poissonRow, tau, prudentPrediction, indexMatches, ratingsIx, scoreGrid, predictIx, predict, evaluate, accept, score, learn, RATING_PRIOR, HISTORY, group, computeLineupRatios } from "./lib.ts";
import type { Params, Match, Metrics, Prediction, Prior, Indexed, PlayerRow, LineupRatios, PState, TState } from "./lib.ts";

// ===================== Execução diária (Supabase Edge Function) =====================
// Chamada uma vez por liga: ?league=POR1 (ENG1, ESP1, FRA1, ITA1, GER1).
// 1) avalia a versão ativa da liga em todos os jogos desde a jornada 1;
// 2) tenta melhorar as variáveis (uma de cada vez) segundo a regra de aceitação;
// 3) se melhorou, cria uma versão nova (V+1) e reforma a anterior;
// 4) escreve os prognósticos dos jogos dos próximos 10 dias com a versão ativa.

import { createClient } from "jsr:@supabase/supabase-js@2";

let sb: any;
const LEAGUES = ["POR1", "ENG1", "ESP1", "FRA1", "ITA1", "GER1"];
const SEASON_LABEL = "2026/27";

async function loadLeagueMatches(league: string): Promise<Match[]> {
  const rows: any[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from("public_matches")
      .select("match_id, home_team_id, away_team_id, kickoff_at, status, home_goals, away_goals, lineups_at, players_at")
      .eq("league_id", league).eq("season_label", SEASON_LABEL).not("home_team_id", "is", null)
      .order("match_id").range(from, from + 999);
    if (error) throw new Error("public_matches: " + error.message);
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return rows.map((r) => {
    const played = r.status === "PLAYED" && r.home_goals !== null && r.away_goals !== null;
    return {
      match_id: r.match_id, home: r.home_team_id, away: r.away_team_id,
      kickoff: new Date(r.kickoff_at).getTime(), status: r.status,
      hg: played ? Number(r.home_goals) : null, ag: played ? Number(r.away_goals) : null,
      has_players: !!(r.lineups_at || r.players_at),
    } as Match & { status: string; has_players: boolean };
  });
}

// Onzes/estatísticas dos jogadores desses jogos → força do onze de cada jogo (m.lu)
async function attachLineups(all: (Match & { has_players?: boolean })[]) {
  const ids = all.filter((m) => m.has_players).map((m) => m.match_id);
  const rows: PlayerRow[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    for (let from = 0; ; from += 1000) {
      const { data, error } = await sb.from("match_players")
        .select("match_id, team_id, player_id, position, is_starter, minutes, rating")
        .in("match_id", chunk).order("match_id").order("player_id").range(from, from + 999);
      if (error) throw new Error("match_players: " + error.message);
      rows.push(...((data ?? []) as PlayerRow[]));
      if (!data || data.length < 1000) break;
    }
  }
  const ratios = computeLineupRatios(all, rows);
  for (const m of all) { const r = ratios.get(m.match_id); if (r) m.lu = r; }
  return { jogos_com_onze: ratios.size, linhas: rows.length };
}

async function loadPriors(league: string) {
  const { data: pri, error: pe } = await sb.from("team_priors").select("team_id, attack_rating, defence_rating").eq("league_id", league);
  if (pe) throw new Error("team_priors: " + pe.message);
  setPriors(new Map((pri ?? []).map((r: any) => [r.team_id, { attack_rating: Number(r.attack_rating), defence_rating: Number(r.defence_rating) }])));
}

async function runLeague(league: string) {
  const t0 = Date.now();
  const all = await loadLeagueMatches(league);
  await loadPriors(league);
  const lineupInfo = await attachLineups(all);

  // versão ativa (cria a V1 da liga se ainda não existir)
  let { data: active } = await sb.from("league_models").select("*").eq("league_id", league).eq("status", "ACTIVE").maybeSingle();
  let created = false;
  if (!active) {
    const m = evaluate(all, DEFAULT_PARAMS);
    const { data, error } = await sb.from("league_models").insert({
      league_id: league, version: 1, params: DEFAULT_PARAMS, metrics: m, status: "ACTIVE",
      reason: "Versão inicial própria da liga (forma da época atual, sem ajustes).",
    }).select("*").single();
    if (error) throw new Error("league_models: " + error.message);
    active = data; created = true;
  }

  // versões antigas sem alguma variável nova recebem o valor de partida
  const startParams = { ...DEFAULT_PARAMS, ...(active.params as Partial<Params>) } as Params;
  if (Object.keys(startParams).length !== Object.keys(active.params ?? {}).length) {
    await sb.from("league_models").update({ params: startParams }).eq("id", active.id);
  }
  const L = learn(all, startParams);
  let version = active.version as number;
  let decision = created ? "CRIADO" : "MANTIDO";

  if (L.steps.length > 0) {
    version = version + 1;
    const reason = L.steps.map((s) => `${s.param}: ${s.from} → ${s.to}`).join("; ") + ". " + L.steps[L.steps.length - 1].reason;
    const { error: e1 } = await sb.from("league_models").update({ status: "RETIRED", retired_at: new Date().toISOString() }).eq("id", active.id);
    if (e1) throw new Error("retire: " + e1.message);
    const { error: e2 } = await sb.from("league_models").insert({
      league_id: league, version, params: L.params, metrics: L.metrics, status: "ACTIVE", reason,
    });
    if (e2) throw new Error("nova versão: " + e2.message);
    decision = created ? "CRIADO" : "MELHORADO";
  } else {
    await sb.from("league_models").update({ metrics: L.metrics }).eq("id", active.id);
  }

  // prognósticos dos jogos dos próximos 10 dias (jogos já começados nunca são alterados)
  const now = Date.now();
  const played = all.filter((m) => m.hg !== null);
  const upcoming = all.filter((m: any) => ["SCHEDULED", "POSTPONED"].includes(m.status) && m.kickoff > now + 90 * 60 * 1000 && m.kickoff < now + 10 * 24 * 3600 * 1000);
  const modelVersion = `${league}_V${version}`;
  const rows = upcoming.map((m) => {
    const p = predict(played, now, m.home, m.away, L.params, m.lu);
    return {
      match_id: m.match_id, league_id: league, model_version: modelVersion, predicted_at: new Date().toISOString(),
      lambda_home: p.lambda_home, lambda_away: p.lambda_away, p_home: p.p_home, p_draw: p.p_draw, p_away: p.p_away,
      most_likely_score: p.most_likely_score, prudent: p.prudent,
    };
  });
  if (rows.length) {
    const { error } = await sb.from("daily_predictions").upsert(rows, { onConflict: "match_id" });
    if (error) throw new Error("daily_predictions: " + error.message);
  }

  const summary = {
    league_id: league, active_version: active.version, new_version: version, decision,
    metrics_before: L.base, metrics_after: L.metrics, steps: L.steps, evaluations: L.evals,
    predictions_written: rows.length, duration_ms: Date.now() - t0, lineups: lineupInfo,
  };
  await sb.from("learning_runs").insert(summary);
  return summary;
}


// ===== Prognóstico final ~1 hora antes do jogo (chamado de 15 em 15 minutos) =====
// Jogos com o onze já guardado que começam nos próximos 90 min, ou (sem onze) nos próximos 30 min,
// e que ainda não têm prognóstico final. O prognóstico final nunca é refeito.
async function runFinal() {
  const now = Date.now();
  const { data: cand, error } = await sb.from("public_matches")
    .select("match_id, league_id, kickoff_at, lineups_at")
    .eq("season_label", SEASON_LABEL).in("status", ["SCHEDULED", "POSTPONED"])
    .gte("kickoff_at", new Date(now - 5 * 60e3).toISOString()).lte("kickoff_at", new Date(now + 90 * 60e3).toISOString());
  if (error) throw new Error(error.message);
  const ids = (cand ?? []).map((c: any) => c.match_id);
  if (!ids.length) return { finais: 0 };
  const { data: done } = await sb.from("daily_predictions").select("match_id").in("match_id", ids).not("final_at", "is", null);
  const doneSet = new Set((done ?? []).map((d: any) => d.match_id));
  const due = (cand ?? []).filter((c: any) => !doneSet.has(c.match_id) &&
    (c.lineups_at || new Date(c.kickoff_at).getTime() - now <= 30 * 60e3));
  const out: any[] = [];
  for (const league of [...new Set(due.map((d: any) => d.league_id))] as string[]) {
    if (!LEAGUES.includes(league)) continue;
    const all = await loadLeagueMatches(league);
    await loadPriors(league);
    await attachLineups(all);
    const { data: active } = await sb.from("league_models").select("*").eq("league_id", league).eq("status", "ACTIVE").maybeSingle();
    if (!active) continue;
    const params = { ...DEFAULT_PARAMS, ...(active.params as Partial<Params>) } as Params;
    const played = all.filter((m) => m.hg !== null);
    const rows = due.filter((d: any) => d.league_id === league).map((d: any) => {
      const m = all.find((x) => x.match_id === d.match_id)!;
      const withLineup = !!d.lineups_at && !!m.lu;
      const p = predict(played, now, m.home, m.away, params, withLineup ? m.lu : undefined);
      return {
        match_id: m.match_id, league_id: league, model_version: `${league}_V${active.version}${withLineup ? "+onze" : ""}`,
        predicted_at: new Date().toISOString(), final_at: new Date().toISOString(), lineup_based: withLineup,
        lambda_home: p.lambda_home, lambda_away: p.lambda_away, p_home: p.p_home, p_draw: p.p_draw, p_away: p.p_away,
        most_likely_score: p.most_likely_score, prudent: p.prudent,
      };
    });
    if (rows.length) {
      const { error: e } = await sb.from("daily_predictions").upsert(rows, { onConflict: "match_id" });
      if (e) throw new Error("daily_predictions: " + e.message);
      out.push(...rows.map((r) => ({ match_id: r.match_id, prudent: r.prudent, com_onze: r.lineup_based })));
    }
  }
  return { finais: out.length, jogos: out };
}


// ===================== Alertas no Telegram =====================
let TOKEN = "";
let TG = "";
export function init(url: string, key: string, bot: string) {
  sb = createClient(url, key, { auth: { persistSession: false } });
  TOKEN = bot;
  TG = "https://api.telegram.org/bot" + bot;
}

const LIGAS_TG: Record<string, string> = { POR1: "🇵🇹 Portugal", ENG1: "🏴 Inglaterra", ESP1: "🇪🇸 Espanha", FRA1: "🇫🇷 França", ITA1: "🇮🇹 Itália", GER1: "🇩🇪 Alemanha" };
const nome = (teamId: string) => teamId.replace(/^[A-Z]{3}\d_/, "").split("_").map((w) => w.charAt(0) + w.slice(1).toLowerCase()).join(" ");
const pct = (x: number) => `${Math.round(x * 100)}%`;
const num = (x: number) => x.toFixed(2).replace(".", ",");

async function tg(method: string, body: Record<string, unknown>) {
  const r = await fetch(`${TG}/${method}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!j.ok) throw new Error(`Telegram ${method}: ${j.description ?? r.status}`);
  return j.result;
}

// Quem escreve /start (ou qualquer mensagem) ao bot fica logo ativo e recebe boas-vindas; /stop desliga.
// Cada mensagem do Telegram é tratada uma só vez (guarda-se a última lida em telegram_state).
const BOAS_VINDAS = "✅ Alertas FOOTWIN ativados.\nVais receber aqui o prognóstico final de cada jogo cerca de 1 hora antes do início, com o onze confirmado e a odd desse momento.\nPara deixar de receber, escreve /stop.";
async function ligar() {
  const { data: st } = await sb.from("telegram_state").select("last_update_id").eq("id", 1).maybeSingle();
  let last = Number(st?.last_update_id ?? 0);
  const updates = await tg("getUpdates", { offset: last ? last + 1 : undefined, allowed_updates: ["message"] });
  let novos = 0, saidas = 0;
  for (const u of updates) {
    last = Math.max(last, u.update_id);
    const msg = u.message, c = msg?.chat;
    if (!c || c.type !== "private") continue;
    const txt = String(msg.text ?? "").trim().toLowerCase();
    const { data: ex } = await sb.from("telegram_subscribers").select("active").eq("chat_id", c.id).maybeSingle();
    if (txt.startsWith("/stop")) {
      if (ex?.active) {
        await sb.from("telegram_subscribers").update({ active: false }).eq("chat_id", c.id);
        await tg("sendMessage", { chat_id: c.id, text: "Alertas desligados. Para voltar a receber, escreve /start." });
        saidas++;
      }
      continue;
    }
    if (!ex?.active) {
      await sb.from("telegram_subscribers").upsert({ chat_id: c.id, first_name: c.first_name ?? null, username: c.username ?? null, active: true }, { onConflict: "chat_id" });
      await tg("sendMessage", { chat_id: c.id, text: BOAS_VINDAS });
      novos++;
    }
  }
  if (updates.length) await sb.from("telegram_state").upsert({ id: 1, last_update_id: last });
  const { count } = await sb.from("telegram_subscribers").select("chat_id", { count: "exact", head: true }).eq("active", true);
  return { novos, saidas, ativos: count };
}

async function ativar(chat: number) {
  const { error } = await sb.from("telegram_subscribers").update({ active: true }).eq("chat_id", chat);
  if (error) throw new Error(error.message);
  await tg("sendMessage", { chat_id: chat, text: BOAS_VINDAS });
  return { ativado: chat };
}

function mensagem(d: any, m: any, o: any) {
  const ko = new Date(m.kickoff_at).toLocaleTimeString("pt-PT", { timeZone: "Europe/Lisbon", hour: "2-digit", minute: "2-digit" });
  const casa = nome(m.home_team_id), fora = nome(m.away_team_id);
  const sel: string = d.prudent;
  const prob: Record<string, number> = { "1": d.p_home, "X": d.p_draw, "2": d.p_away };
  const pSel = [...sel].reduce((s, c) => s + (prob[c] ?? 0), 0);
  const oddKey: Record<string, string> = { "1": "odd_1", "X": "odd_x", "2": "odd_2", "1X": "odd_1x", "X2": "odd_x2", "12": "odd_12" };
  const odd = o ? Number(o[oddKey[sel]]) : NaN;
  const desc: Record<string, string> = { "1": `vitória do ${casa}`, "X": "empate", "2": `vitória do ${fora}`, "1X": `${casa} ou empate`, "X2": `empate ou ${fora}`, "12": "não há empate" };
  const linhas = [
    `${LIGAS_TG[d.league_id] ?? d.league_id} · ${ko}`,
    `⚽ ${casa} – ${fora}`,
    d.lineup_based ? "Onze confirmado ✅" : "Onze ainda não conhecido ⏳",
    "",
    `Prognóstico: ${sel} (${desc[sel] ?? sel})`,
    `Probabilidades: 1 ${pct(d.p_home)} · X ${pct(d.p_draw)} · 2 ${pct(d.p_away)}`,
  ];
  if (odd > 1) {
    const valor = pSel * odd - 1;
    linhas.push(`Odd Bet365 agora: ${num(odd)}`);
    linhas.push(valor >= 0 ? `Valor: +${Math.round(valor * 100)}% (a odd paga mais do que o modelo acha justo)` : `Valor: −${Math.round(-valor * 100)}% (a odd paga menos do que o modelo acha justo)`);
    linhas.push(sel.length === 1 ? `Aposta simples: 1 € → retorno ${num(odd)} € se acertar` : "Aposta dupla (fora da regra só simples)");
  } else {
    linhas.push("Odd ainda não disponível.");
  }
  return linhas.join("\n");
}

async function enviar() {
  const { data: subs } = await sb.from("telegram_subscribers").select("chat_id").eq("active", true);
  if (!subs?.length) return { enviados: 0, motivo: "sem destinatários ativos" };
  const { data: preds, error } = await sb.from("daily_predictions").select("*")
    .not("final_at", "is", null).is("alert_sent_at", null).gte("final_at", new Date(Date.now() - 2 * 3600e3).toISOString());
  if (error) throw new Error(error.message);
  let enviados = 0;
  for (const d of preds ?? []) {
    const { data: m } = await sb.from("public_matches").select("match_id, kickoff_at, home_team_id, away_team_id").eq("match_id", d.match_id).single();
    if (!m || new Date(m.kickoff_at).getTime() < Date.now()) { await sb.from("daily_predictions").update({ alert_sent_at: new Date().toISOString() }).eq("match_id", d.match_id); continue; }
    const { data: o } = await sb.from("match_bwin_odds").select("*").eq("match_id", d.match_id).maybeSingle();
    const text = mensagem(d, m, o);
    for (const s of subs) { await tg("sendMessage", { chat_id: s.chat_id, text }); }
    await sb.from("daily_predictions").update({ alert_sent_at: new Date().toISOString() }).eq("match_id", d.match_id);
    enviados++;
  }
  return { enviados };
}


export async function handler(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const mode = url.searchParams.get("mode");
  if (mode === "final") {
    try {
      const fin = await runFinal();
      let alertas: any = null;
      try { alertas = TOKEN ? { ...(await ligar()), ...(await enviar()) } : { enviados: 0, motivo: "bot sem código configurado" }; } catch (e) { alertas = { error: String(e).replace(TOKEN, "***") }; }
      return Response.json({ ...fin, alertas });
    } catch (e) { return Response.json({ error: String(e) }, { status: 500 }); }
  }
  if (mode === "ligar" || mode === "ativar") {
    try {
      if (!TOKEN) throw new Error("Falta o código do bot nos segredos");
      return Response.json(mode === "ligar" ? await ligar() : await ativar(Number(url.searchParams.get("chat"))));
    } catch (e) { return Response.json({ error: String(e).replace(TOKEN, "***") }, { status: 500 }); }
  }
  const league = (url.searchParams.get("league") ?? "").toUpperCase();
  if (!LEAGUES.includes(league)) {
    return Response.json({ error: "Indique ?league= uma de " + LEAGUES.join(", ") }, { status: 400 });
  }
  // proteção: a mesma liga não corre mais de uma vez a cada 30 minutos
  const { data: last } = await sb.from("learning_runs").select("run_at").eq("league_id", league).neq("decision", "ERRO")
    .order("run_at", { ascending: false }).limit(1);
  if (last?.length && Date.now() - new Date(last[0].run_at).getTime() < 30 * 60 * 1000) {
    return Response.json({ skipped: "Esta liga já correu há menos de 30 minutos." });
  }
  try {
    return Response.json(await runLeague(league));
  } catch (e) {
    await sb.from("learning_runs").insert({ league_id: league, decision: "ERRO", error: String(e) });
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
