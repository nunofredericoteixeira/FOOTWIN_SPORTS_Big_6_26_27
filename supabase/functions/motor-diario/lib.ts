// ===================== Motor de prognósticos FOOTWIN (por liga) =====================
// Modelo de Poisson com:
//  - força de ataque e defesa de cada equipa calculada com os jogos DESTA época
//    (ajustada ao adversário), puxada para a média quando há poucos jogos;
//  - peso maior aos jogos recentes (forma), controlado por uma "meia-vida" em dias;
//  - vantagem de jogar em casa própria de cada liga;
//  - ajuste de tendência para empates/resultados curtos (Dixon-Coles, rho).
// Avaliação "desde a jornada 1": cada jogo passado é prognosticado só com os
// jogos anteriores a ele (como se estivéssemos nesse dia) e comparado com o real.

export type Params = {
  half_life_days: number; // peso da forma recente (9999 = época toda igual)
  shrink_games: number;   // quantos "jogos médios" puxam cada equipa para a média
  home_factor: number;    // vantagem casa extra da liga (1 = só a média da liga)
  rho: number;            // tendência para empates/resultados curtos
  prior_spread: number;   // peso da força da época passada no ponto de partida (0 = todas iguais)
  lineup_att: number;     // peso do onze no ataque (0 = o onze não conta)
  lineup_def: number;     // peso do onze na defesa (0 = o onze não conta)
};

export type Match = {
  match_id: string;
  home: string;
  away: string;
  kickoff: number; // ms
  hg: number | null;
  ag: number | null;
  lu?: { att_h: number; def_h: number; att_a: number; def_a: number }; // força do onze (1 = habitual)
};

export type Metrics = {
  n: number;
  log_loss: number;
  brier: number;
  outcome_hits: number;
  prudent_hits: number;
  exact_hits: number;
};

export type Prediction = {
  lambda_home: number;
  lambda_away: number;
  p_home: number;
  p_draw: number;
  p_away: number;
  most_likely_score: string;
  prudent: string;
};

export const DEFAULT_PARAMS: Params = { half_life_days: 9999, shrink_games: 5, home_factor: 1.0, rho: 0, prior_spread: 0.4, lineup_att: 0, lineup_def: 0 };

// Força inicial (época passada) de cada equipa: ratings 0-100 de ataque e defesa
export type Prior = { attack_rating: number; defence_rating: number };
let PRIORS = new Map<string, Prior>();
export function setPriors(m: Map<string, Prior>) { PRIORS = m; }

// Grelha de valores que cada variável pode tomar (o motor anda um passo de cada vez)
export const GRID: Record<keyof Params, number[]> = {
  half_life_days: [21, 30, 45, 60, 90, 120, 180, 365, 9999],
  shrink_games: [1, 2, 3, 5, 8, 12, 20, 30],
  home_factor: [0.85, 0.875, 0.9, 0.925, 0.95, 0.975, 1.0, 1.025, 1.05, 1.075, 1.1, 1.125, 1.15],
  rho: [-0.2, -0.175, -0.15, -0.125, -0.1, -0.075, -0.05, -0.025, 0, 0.025, 0.05, 0.075, 0.1],
  prior_spread: [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.8, 1.0],
  lineup_att: [0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2],
  lineup_def: [0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2],
};

export const FALLBACK_HOME = 1.45;
export const FALLBACK_AWAY = 1.15;
export const PRIOR_GAMES = 20; // médias da liga puxadas para valores típicos no início da época
export const MAX_GOALS = 10;
export const DAY = 24 * 3600 * 1000;

export function poissonRow(lambda: number): number[] {
  const out = new Array(MAX_GOALS + 1);
  let p = Math.exp(-lambda);
  out[0] = p;
  for (let k = 1; k <= MAX_GOALS; k++) { p = p * lambda / k; out[k] = p; }
  return out;
}

export function tau(h: number, a: number, lh: number, la: number, rho: number): number {
  if (h === 0 && a === 0) return 1 - lh * la * rho;
  if (h === 0 && a === 1) return 1 + lh * rho;
  if (h === 1 && a === 0) return 1 + la * rho;
  if (h === 1 && a === 1) return 1 - rho;
  return 1;
}

// Regra do "prognóstico prudente" igual à do site
export function prudentPrediction(ph: number, pd: number, pa: number, score: string | null): string {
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
export type Indexed = { hi: Int32Array; ai: Int32Array; hg: Float64Array; ag: Float64Array; ko: Float64Array; teams: Map<string, number> };

export function indexMatches(played: Match[], extraTeams: string[] = []): Indexed {
  const teams = new Map<string, number>();
  const id = (t: string) => { if (!teams.has(t)) teams.set(t, teams.size); return teams.get(t) as number; };
  const n = played.length;
  const ix: Indexed = { hi: new Int32Array(n), ai: new Int32Array(n), hg: new Float64Array(n), ag: new Float64Array(n), ko: new Float64Array(n), teams };
  played.forEach((m, i) => { ix.hi[i] = id(m.home); ix.ai[i] = id(m.away); ix.hg[i] = m.hg as number; ix.ag[i] = m.ag as number; ix.ko[i] = m.kickoff; });
  extraTeams.forEach(id);
  return ix;
}

export function ratingsIx(ix: Indexed, count: number, asOf: number, p: Params) {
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

export function scoreGrid(lh: number, la: number, rho: number): Prediction {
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

export function predictIx(ix: Indexed, count: number, asOf: number, h: number, a: number, p: Params, lu?: Match["lu"]): Prediction {
  const r = ratingsIx(ix, count, asOf, p);
  // onze: ataque mais fraco marca menos; defesa mais fraca deixa o adversário marcar mais
  const ka = p.lineup_att ?? 0, kd = p.lineup_def ?? 0;
  const fh = lu ? Math.pow(lu.att_h, ka) * Math.pow(lu.def_a, -kd) : 1;
  const fa = lu ? Math.pow(lu.att_a, ka) * Math.pow(lu.def_h, -kd) : 1;
  const lh = Math.min(6, Math.max(0.05, r.muH * r.att[h] * r.def[a] * p.home_factor * fh));
  const la = Math.min(6, Math.max(0.05, r.muA * r.att[a] * r.def[h] / p.home_factor * fa));
  return scoreGrid(lh, la, p.rho);
}

export function predict(played: Match[], asOf: number, home: string, away: string, p: Params, lu?: Match["lu"]): Prediction {
  const sorted = played.filter((m) => m.hg !== null && m.ag !== null && m.kickoff < asOf).sort((a, b) => a.kickoff - b.kickoff);
  const ix = indexMatches(sorted, [home, away]);
  return predictIx(ix, sorted.length, asOf, ix.teams.get(home) as number, ix.teams.get(away) as number, p, lu);
}

// Avalia os parâmetros em todos os jogos jogados (desde a jornada 1), em ordem cronológica
export function evaluate(all: Match[], p: Params): Metrics {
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
export function accept(active: Metrics, cand: Metrics): { ok: boolean; reason: string } {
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

export function score(m: Metrics): number { return m.log_loss; }

// Procura: altera uma variável de cada vez, um passo para cima ou para baixo,
// e só fica com a alteração se passar a regra de aceitação. Repete até não haver melhoria.
export function learn(all: Match[], start: Params, maxRounds = 6) {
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

export type PlayerRow = { match_id: string; team_id: string; player_id: number; position: string | null; is_starter: boolean; minutes: number | null; rating: number | null };
export type LineupRatios = { att_h: number; def_h: number; att_a: number; def_a: number };

export const RATING_PRIOR = 6.6, RATING_PRIOR_N = 3, RATING_FLOOR = 5.0;
export const HISTORY = 8, MIN_GAMES = 3, LO = 0.6, HI = 1.3;

export type PState = { min: number; rsum: number; rn: number; pos: string | null };
export type TState = { games: number; players: Map<number, PState>; hAtt: number[]; hDef: number[] };

export const group = (pos: string | null) => (pos === "G" || pos === "D") ? "def" : (pos === "M" || pos === "F") ? "att" : null;

export function computeLineupRatios(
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
