import "jsr:@supabase/functions-js/edge-runtime.d.ts";
// ===================== Motor de prognósticos FOOTWIN (por liga) =====================
// Modelo de Poisson com:
//  - força de ataque e defesa de cada equipa calculada com os jogos DESTA época
//    (ajustada ao adversário), puxada para a média quando há poucos jogos;
//  - peso maior aos jogos recentes (forma), controlado por uma "meia-vida" em dias;
//  - vantagem de jogar em casa própria de cada liga;
//  - ajuste de tendência para empates/resultados curtos (Dixon-Coles, rho).
// Avaliação "desde a jornada 1": cada jogo passado é prognosticado só com os
// jogos anteriores a ele (como se estivéssemos nesse dia) e comparado com o real.

type Params = {
  half_life_days: number; // peso da forma recente (9999 = época toda igual)
  shrink_games: number;   // quantos "jogos médios" puxam cada equipa para a média
  home_factor: number;    // vantagem casa extra da liga (1 = só a média da liga)
  rho: number;            // tendência para empates/resultados curtos
  prior_spread: number;   // peso da força da época passada no ponto de partida (0 = todas iguais)
  lineup_att: number;     // peso do onze no ataque (0 = o onze não conta)
  lineup_def: number;     // peso do onze na defesa (0 = o onze não conta)
};

type Match = {
  match_id: string;
  home: string;
  away: string;
  kickoff: number; // ms
  hg: number | null;
  ag: number | null;
  lu?: { att_h: number; def_h: number; att_a: number; def_a: number }; // força do onze (1 = habitual)
};

type Metrics = {
  n: number;
  log_loss: number;
  brier: number;
  outcome_hits: number;
  prudent_hits: number;
  exact_hits: number;
};

type Prediction = {
  lambda_home: number;
  lambda_away: number;
  p_home: number;
  p_draw: number;
  p_away: number;
  most_likely_score: string;
  prudent: string;
};

const DEFAULT_PARAMS: Params = { half_life_days: 9999, shrink_games: 5, home_factor: 1.0, rho: 0, prior_spread: 0.4, lineup_att: 0, lineup_def: 0 };

// Força inicial (época passada) de cada equipa: ratings 0-100 de ataque e defesa
type Prior = { attack_rating: number; defence_rating: number };
let PRIORS = new Map<string, Prior>();
function setPriors(m: Map<string, Prior>) { PRIORS = m; }

// Grelha de valores que cada variável pode tomar (o motor anda um passo de cada vez)
const GRID: Record<keyof Params, number[]> = {
  half_life_days: [21, 30, 45, 60, 90, 120, 180, 365, 9999],
  shrink_games: [1, 2, 3, 5, 8, 12, 20, 30],
  home_factor: [0.85, 0.875, 0.9, 0.925, 0.95, 0.975, 1.0, 1.025, 1.05, 1.075, 1.1, 1.125, 1.15],
  rho: [-0.2, -0.175, -0.15, -0.125, -0.1, -0.075, -0.05, -0.025, 0, 0.025, 0.05, 0.075, 0.1],
  prior_spread: [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.8, 1.0],
  lineup_att: [0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2],
  lineup_def: [0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2],
};

const FALLBACK_HOME = 1.45;
const FALLBACK_AWAY = 1.15;
const PRIOR_GAMES = 20; // médias da liga puxadas para valores típicos no início da época
const MAX_GOALS = 10;
const DAY = 24 * 3600 * 1000;

function poissonRow(lambda: number): number[] {
  const out = new Array(MAX_GOALS + 1);
  let p = Math.exp(-lambda);
  out[0] = p;
  for (let k = 1; k <= MAX_GOALS; k++) { p = p * lambda / k; out[k] = p; }
  return out;
}

function tau(h: number, a: number, lh: number, la: number, rho: number): number {
  if (h === 0 && a === 0) return 1 - lh * la * rho;
  if (h === 0 && a === 1) return 1 + lh * rho;
  if (h === 1 && a === 0) return 1 + la * rho;
  if (h === 1 && a === 1) return 1 - rho;
  return 1;
}

// Regra do "prognóstico prudente" igual à do site
function prudentPrediction(ph: number, pd: number, pa: number, score: string | null): string {
  const order: Record<string, number> = { "1": 0, "X": 1, "2": 2 };
  const probs: [string, number][] = [["1", ph], ["X", pd], ["2", pa]];
  probs.sort((x, y) => y[1] - x[1]);
  const [l1, v1] = probs[0];
  const [l2, v2] = probs[1];
  let sign = (v1 - v2) <= 0.10 ? [l1, l2].sort((a, b) => order[a] - order[b]).join("") : l1;
  if (score) {
    const [h, a] = score.split("-").map(Number);
    const s = h > a ? "1" : h < a ? "2" : "X";
    if (!sign.includes(s)) sign = [...new Set([l1, s])].sort((a, b) => order[a] - order[b]).join("");
  }
  return sign;
}

// Forças das equipas a partir dos jogos jogados antes do instante "asOf".
// "count" = quantos jogos (já ordenados por data) entram no cálculo.
type Indexed = { hi: Int32Array; ai: Int32Array; hg: Float64Array; ag: Float64Array; ko: Float64Array; teams: Map<string, number> };

function indexMatches(played: Match[], extraTeams: string[] = []): Indexed {
  const teams = new Map<string, number>();
  const id = (t: string) => { if (!teams.has(t)) teams.set(t, teams.size); return teams.get(t) as number; };
  const n = played.length;
  const ix: Indexed = { hi: new Int32Array(n), ai: new Int32Array(n), hg: new Float64Array(n), ag: new Float64Array(n), ko: new Float64Array(n), teams };
  played.forEach((m, i) => { ix.hi[i] = id(m.home); ix.ai[i] = id(m.away); ix.hg[i] = m.hg as number; ix.ag[i] = m.ag as number; ix.ko[i] = m.kickoff; });
  extraTeams.forEach(id);
  return ix;
}

function ratingsIx(ix: Indexed, count: number, asOf: number, p: Params) {
  const T = ix.teams.size;
  const w = new Float64Array(count);
  let sw = 0, swh = 0, swa = 0;
  for (let i = 0; i < count; i++) {
    const wi = p.half_life_days >= 9999 ? 1 : Math.pow(0.5, (asOf - ix.ko[i]) / DAY / p.half_life_days);
    w[i] = wi; sw += wi; swh += wi * ix.hg[i]; swa += wi * ix.ag[i];
  }
  const muH = (swh + PRIOR_GAMES * FALLBACK_HOME) / (sw + PRIOR_GAMES);
  const muA = (swa + PRIOR_GAMES * FALLBACK_AWAY) / (sw + PRIOR_GAMES);
  // ponto de partida de cada equipa (época passada), normalizado para média 1
  const pa = new Float64Array(T).fill(1), pd = new Float64Array(T).fill(1);
  if (p.prior_spread > 0 && PRIORS.size) {
    let ma = 0, md = 0, c = 0;
    for (const t of ix.teams.keys()) { const pr = PRIORS.get(t); if (pr) { ma += pr.attack_rating; md += pr.defence_rating; c++; } }
    if (c) {
      ma /= c; md /= c;
      let sa = 0, sd = 0;
      for (const [t, i] of ix.teams) {
        const pr = PRIORS.get(t);
        if (!pr) continue;
        pa[i] = Math.max(0.3, 1 + p.prior_spread * (pr.attack_rating - ma) / 50);
        pd[i] = 1 / Math.max(0.3, 1 + p.prior_spread * (pr.defence_rating - md) / 50); // >1 = sofre mais
      }
      for (let i = 0; i < T; i++) { sa += pa[i]; sd += pd[i]; }
      for (let i = 0; i < T; i++) { pa[i] /= sa / T; pd[i] /= sd / T; }
    }
  }
  const att = Float64Array.from(pa), def = Float64Array.from(pd);
  const seen = new Uint8Array(T);
  for (let i = 0; i < count; i++) { seen[ix.hi[i]] = 1; seen[ix.ai[i]] = 1; }
  const k = p.shrink_games, mbar = (muH + muA) / 2;
  const gf = new Float64Array(T), ef = new Float64Array(T), ga = new Float64Array(T), ea = new Float64Array(T);
  for (let it = 0; it < 4; it++) {
    gf.fill(0); ef.fill(0); ga.fill(0); ea.fill(0);
    for (let i = 0; i < count; i++) {
      const h = ix.hi[i], a = ix.ai[i], wi = w[i];
      gf[h] += wi * ix.hg[i]; ef[h] += wi * muH * def[a];
      gf[a] += wi * ix.ag[i]; ef[a] += wi * muA * def[h];
      ga[h] += wi * ix.ag[i]; ea[h] += wi * muA * att[a];
      ga[a] += wi * ix.hg[i]; ea[a] += wi * muH * att[h];
    }
    let sa = 0, sd = 0, ns = 0;
    const na = new Float64Array(T).fill(1), nd = new Float64Array(T).fill(1);
    for (let t = 0; t < T; t++) {
      if (!seen[t]) continue;
      na[t] = (gf[t] + k * mbar * pa[t]) / (ef[t] + k * mbar);
      nd[t] = (ga[t] + k * mbar * pd[t]) / (ea[t] + k * mbar);
      sa += na[t]; sd += nd[t]; ns++;
    }
    const aa = ns ? sa / ns : 1, dd = ns ? sd / ns : 1;
    for (let t = 0; t < T; t++) { att[t] = seen[t] ? na[t] / aa : pa[t]; def[t] = seen[t] ? nd[t] / dd : pd[t]; }
  }
  return { muH, muA, att, def };
}

function scoreGrid(lh: number, la: number, rho: number): Prediction {
  const ph = poissonRow(lh), pa = poissonRow(la);
  let H = 0, D = 0, A = 0, tot = 0, best = -1, bestScore = "1-1";
  for (let i = 0; i <= MAX_GOALS; i++) {
    for (let j = 0; j <= MAX_GOALS; j++) {
      const v = Math.max(0, ph[i] * pa[j] * tau(i, j, lh, la, rho));
      tot += v;
      if (i > j) H += v; else if (i === j) D += v; else A += v;
      if (v > best) { best = v; bestScore = `${i}-${j}`; }
    }
  }
  H /= tot; D /= tot; A /= tot;
  return { lambda_home: lh, lambda_away: la, p_home: H, p_draw: D, p_away: A, most_likely_score: bestScore,
    prudent: prudentPrediction(H, D, A, bestScore) };
}

function predictIx(ix: Indexed, count: number, asOf: number, h: number, a: number, p: Params, lu?: Match["lu"]): Prediction {
  const r = ratingsIx(ix, count, asOf, p);
  // onze: ataque mais fraco marca menos; defesa mais fraca deixa o adversário marcar mais
  const ka = p.lineup_att ?? 0, kd = p.lineup_def ?? 0;
  const fh = lu ? Math.pow(lu.att_h, ka) * Math.pow(lu.def_a, -kd) : 1;
  const fa = lu ? Math.pow(lu.att_a, ka) * Math.pow(lu.def_h, -kd) : 1;
  const lh = Math.min(6, Math.max(0.05, r.muH * r.att[h] * r.def[a] * p.home_factor * fh));
  const la = Math.min(6, Math.max(0.05, r.muA * r.att[a] * r.def[h] / p.home_factor * fa));
  return scoreGrid(lh, la, p.rho);
}

function predict(played: Match[], asOf: number, home: string, away: string, p: Params, lu?: Match["lu"]): Prediction {
  const sorted = played.filter((m) => m.hg !== null && m.ag !== null && m.kickoff < asOf).sort((a, b) => a.kickoff - b.kickoff);
  const ix = indexMatches(sorted, [home, away]);
  return predictIx(ix, sorted.length, asOf, ix.teams.get(home) as number, ix.teams.get(away) as number, p, lu);
}

// Avalia os parâmetros em todos os jogos jogados (desde a jornada 1), em ordem cronológica
function evaluate(all: Match[], p: Params): Metrics {
  const played = all.filter((m) => m.hg !== null && m.ag !== null).sort((a, b) => a.kickoff - b.kickoff);
  const ix = indexMatches(played);
  let ll = 0, br = 0, oh = 0, ph = 0, ex = 0, n = 0, cut = 0;
  for (let i = 0; i < played.length; i++) {
    const m = played[i];
    while (cut < i && ix.ko[cut] < m.kickoff) cut++;
    const pr = predictIx(ix, cut, m.kickoff, ix.hi[i], ix.ai[i], p, m.lu);
    const res = (m.hg as number) > (m.ag as number) ? "1" : (m.hg as number) < (m.ag as number) ? "2" : "X";
    const probs: Record<string, number> = { "1": pr.p_home, "X": pr.p_draw, "2": pr.p_away };
    ll += -Math.log(Math.max(1e-12, probs[res]));
    br += ["1", "X", "2"].reduce((s, o) => s + Math.pow(probs[o] - (o === res ? 1 : 0), 2), 0);
    const top = Object.entries(probs).sort((a, b) => b[1] - a[1])[0][0];
    if (top === res) oh++;
    if (pr.prudent.includes(res)) ph++;
    if (pr.most_likely_score === `${m.hg}-${m.ag}`) ex++;
    n++;
  }
  return { n, log_loss: n ? ll / n : 0, brier: n ? br / n : 0, outcome_hits: oh, prudent_hits: ph, exact_hits: ex };
}

// Regra de aceitação pedida:
//  - melhora: probabilidades melhores (log-loss e Brier) SEM perder acertos (1X2 e prudente);
//  - "bem maior": pode perder no máximo 1 acerto se as probabilidades melhorarem claramente (≥ 2% no log-loss).
function accept(active: Metrics, cand: Metrics): { ok: boolean; reason: string } {
  const llGain = (active.log_loss - cand.log_loss) / active.log_loss;
  const brGain = active.brier - cand.brier;
  const dOut = cand.outcome_hits - active.outcome_hits;
  const dPru = cand.prudent_hits - active.prudent_hits;
  if (llGain > 0 && brGain > 0 && dOut >= 0 && dPru >= 0) {
    return { ok: true, reason: `Melhora o conjunto desde a J1 sem perder acertos (log-loss −${(llGain * 100).toFixed(2)}%, 1X2 ${dOut >= 0 ? "+" : ""}${dOut}, prudente ${dPru >= 0 ? "+" : ""}${dPru}).` };
  }
  if (llGain >= 0.02 && brGain > 0 && dOut >= -1 && dPru >= -1) {
    return { ok: true, reason: `Bem maior: probabilidades claramente melhores (log-loss −${(llGain * 100).toFixed(2)}%) com perda máxima de 1 acerto (1X2 ${dOut}, prudente ${dPru}).` };
  }
  return { ok: false, reason: `Não melhora o conjunto desde a J1 (log-loss ${llGain >= 0 ? "−" : "+"}${Math.abs(llGain * 100).toFixed(2)}%, 1X2 ${dOut}, prudente ${dPru}).` };
}

function score(m: Metrics): number { return m.log_loss; }

// Procura: altera uma variável de cada vez, um passo para cima ou para baixo,
// e só fica com a alteração se passar a regra de aceitação. Repete até não haver melhoria.
function learn(all: Match[], start: Params, maxRounds = 6) {
  let current = { ...start };
  let currentM = evaluate(all, current);
  const baseM = currentM;
  const steps: { param: string; from: number; to: number; reason: string }[] = [];
  let evals = 1;
  for (let round = 0; round < maxRounds; round++) {
    let bestCand: Params | null = null, bestM: Metrics | null = null, bestInfo: { param: string; from: number; to: number; reason: string } | null = null;
    for (const key of Object.keys(GRID) as (keyof Params)[]) {
      const grid = GRID[key];
      let idx = grid.indexOf(current[key]);
      if (idx < 0) idx = grid.reduce((bi, v, i) => Math.abs(v - current[key]) < Math.abs(grid[bi] - current[key]) ? i : bi, 0);
      // variáveis do onze: experimenta todos os valores (a melhoria pode só aparecer com peso maior)
      const tries = key.startsWith("lineup_") ? grid.map((_, j) => j).filter((j) => j !== idx) : [idx - 1, idx + 1];
      for (const j of tries) {
        if (j < 0 || j >= grid.length) continue;
        const cand = { ...current, [key]: grid[j] };
        const m = evaluate(all, cand); evals++;
        const a = accept(currentM, m);
        // também nunca pode ficar pior do que a versão ativa no início do dia
        if (a.ok && !accept(baseM, m).ok && (m.log_loss !== baseM.log_loss)) continue;
        if (a.ok && (!bestM || score(m) < score(bestM))) { bestCand = cand; bestM = m; bestInfo = { param: key, from: current[key], to: grid[j], reason: a.reason }; }
      }
    }
    if (!bestCand || !bestM || !bestInfo) break;
    current = bestCand; currentM = bestM; steps.push(bestInfo);
  }
  return { params: current, metrics: currentM, base: baseM, steps, evals };
}

// ===================== Força do onze (por jogo) =====================
// Para cada jogo e cada equipa calcula, só com informação ANTERIOR ao jogo:
//   - valor de cada jogador = (parte dos minutos da equipa que jogou) × (nota média, puxada para a média)
//   - força do onze = soma do valor dos titulares, separada em ataque (médios + avançados)
//     e defesa (guarda-redes + defesas)
//   - rácio = força do onze deste jogo ÷ força média dos últimos onzes da equipa
// Rácio 1 = onze habitual; abaixo de 1 = faltam jogadores importantes.

type PlayerRow = { match_id: string; team_id: string; player_id: number; position: string | null; is_starter: boolean; minutes: number | null; rating: number | null };
type LineupRatios = { att_h: number; def_h: number; att_a: number; def_a: number };

const RATING_PRIOR = 6.6, RATING_PRIOR_N = 3, RATING_FLOOR = 5.0;
const HISTORY = 8, MIN_GAMES = 3, LO = 0.6, HI = 1.3;

type PState = { min: number; rsum: number; rn: number; pos: string | null };
type TState = { games: number; players: Map<number, PState>; hAtt: number[]; hDef: number[] };

const group = (pos: string | null) => (pos === "G" || pos === "D") ? "def" : (pos === "M" || pos === "F") ? "att" : null;

function computeLineupRatios(
  matches: { match_id: string; home: string; away: string; kickoff: number; hg: number | null }[],
  rows: PlayerRow[],
): Map<string, LineupRatios> {
  const byMatch = new Map<string, PlayerRow[]>();
  for (const r of rows) { const a = byMatch.get(r.match_id); if (a) a.push(r); else byMatch.set(r.match_id, [r]); }
  const teams = new Map<string, TState>();
  const T = (t: string) => { let s = teams.get(t); if (!s) { s = { games: 0, players: new Map(), hAtt: [], hDef: [] }; teams.set(t, s); } return s; };
  const out = new Map<string, LineupRatios>();
  const sorted = matches.filter((m) => byMatch.has(m.match_id)).sort((a, b) => a.kickoff - b.kickoff);

  const sideRatios = (team: string, mrows: PlayerRow[]) => {
    const st = T(team);
    const starters = mrows.filter((r) => r.team_id === team && r.is_starter);
    if (starters.length < 9) return null;
    let sAtt = 0, sDef = 0;
    for (const r of starters) {
      const p = st.players.get(r.player_id);
      const share = p && st.games ? Math.min(1, p.min / (st.games * 90)) : 0;
      const rating = p ? (p.rsum + RATING_PRIOR * RATING_PRIOR_N) / (p.rn + RATING_PRIOR_N) : RATING_PRIOR;
      const q = share * Math.max(0.1, rating - RATING_FLOOR);
      const g = group(r.position ?? p?.pos ?? null);
      if (g === "att") sAtt += q; else if (g === "def") sDef += q;
    }
    const mean = (a: number[]) => a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0;
    const ok = st.games >= MIN_GAMES && st.hAtt.length >= 2;
    const ra = ok && mean(st.hAtt) > 0 ? Math.min(HI, Math.max(LO, sAtt / mean(st.hAtt))) : 1;
    const rd = ok && mean(st.hDef) > 0 ? Math.min(HI, Math.max(LO, sDef / mean(st.hDef))) : 1;
    return { sAtt, sDef, ra, rd };
  };

  for (const m of sorted) {
    const mrows = byMatch.get(m.match_id)!;
    const h = sideRatios(m.home, mrows), a = sideRatios(m.away, mrows);
    out.set(m.match_id, { att_h: h?.ra ?? 1, def_h: h?.rd ?? 1, att_a: a?.ra ?? 1, def_a: a?.rd ?? 1 });
    // depois do jogo: o histórico e as estatísticas passam a contar para os jogos seguintes
    if (m.hg === null) continue;
    for (const [team, side] of [[m.home, h], [m.away, a]] as const) {
      const st = T(team);
      if (side) {
        st.hAtt.push(side.sAtt); st.hDef.push(side.sDef);
        if (st.hAtt.length > HISTORY) { st.hAtt.shift(); st.hDef.shift(); }
      }
      let any = false;
      for (const r of mrows) {
        if (r.team_id !== team || r.minutes == null) continue;
        any = true;
        const p = st.players.get(r.player_id) ?? { min: 0, rsum: 0, rn: 0, pos: null };
        p.min += r.minutes;
        if (r.rating != null && r.minutes > 0) { p.rsum += r.rating; p.rn++; }
        if (r.position) p.pos = r.position;
        st.players.set(r.player_id, p);
      }
      if (any) st.games++;
    }
  }
  return out;
}

// ===================== Execução diária (Supabase Edge Function) =====================
// Chamada uma vez por liga: ?league=POR1 (ENG1, ESP1, FRA1, ITA1, GER1).
// 1) avalia a versão ativa da liga em todos os jogos desde a jornada 1;
// 2) tenta melhorar as variáveis (uma de cada vez) segundo a regra de aceitação;
// 3) se melhorou, cria uma versão nova (V+1) e reforma a anterior;
// 4) escreve os prognósticos dos jogos dos próximos 10 dias com a versão ativa.

import { createClient } from "jsr:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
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
const TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const TG = `https://api.telegram.org/bot${TOKEN}`;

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


Deno.serve(async (req) => {
  const url = new URL(req.url);
  const mode = url.searchParams.get("mode");
  if (mode === "final") {
    try {
      const fin = await runFinal();
      let alertas: any = null;
      try { alertas = TOKEN ? { ...(await ligar()), ...(await enviar()) } : { enviados: 0, motivo: "sem TELEGRAM_BOT_TOKEN" }; } catch (e) { alertas = { error: String(e).replace(TOKEN, "***") }; }
      return Response.json({ ...fin, alertas });
    } catch (e) { return Response.json({ error: String(e) }, { status: 500 }); }
  }
  if (mode === "ligar" || mode === "ativar") {
    try {
      if (!TOKEN) throw new Error("Falta o segredo TELEGRAM_BOT_TOKEN");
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
});
