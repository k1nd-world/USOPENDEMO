function pair(value) {
  return Array.isArray(value) && value.length === 2 && value.every(number => Number.isInteger(number) && number >= 0 && number <= 99);
}
function completedSet(games) {
  const high = Math.max(...games), low = Math.min(...games);
  return (high >= 6 && high - low >= 2) || (high === 7 && low === 6);
}

// The explicit fixture model supplies games in completed/current sets. Older
// fixtures are accepted only when their compact string is unambiguous; no point
// score, server, live clock or next set is invented.
export function matchdayScore(score = {}) {
  let completed, current;
  if (score.completedSets !== undefined || score.currentSet !== undefined) {
    completed = score.completedSets;
    current = score.currentSet;
    if (!Array.isArray(completed) || completed.length > 5 || !completed.every(games => pair(games) && completedSet(games))) return null;
    if (current != null && (!pair(current.games) || current.number !== completed.length + 1)) return null;
  } else {
    const raw = String(score.sets || "").trim();
    if (!/^\d[–-]\d(?:\s+\d[–-]\d){0,4}$/u.test(raw)) return null;
    const games = raw.split(/\s+/u).map(token => token.split(/[–-]/u).map(Number));
    if (games.some(values => values.some(value => value > 7))) return null;
    completed = [];
    for (let index = 0; index < games.length; index++) {
      if (completedSet(games[index])) completed.push(games[index]);
      else if (index === games.length - 1 && games[index].every(value => value <= 6)) current = {number:index + 1, games:games[index]};
      else return null;
    }
  }
  const setsWon = [0, 0];
  completed.forEach(games => setsWon[games[0] > games[1] ? 0 : 1]++);
  return {completed, current:current || null, setsWon};
}

export function reactionDelivery(decision = {}, hosted = false) {
  const destination = hosted ? "the match room" : "the athlete stream";
  if (decision.deliveredToAthlete === true) return {
    key:"delivered", label:"Delivered", icon:"✓",
    detail:hosted ? "Added to the match conversation." : "Added to the protected athlete stream in this preview.",
  };
  if (decision.category === "athlete_reply_boundary") return {
    key:"withheld", label:"Withheld", icon:"⊘",
    detail:"Not delivered because of the athlete’s reply settings.",
  };
  if (decision.outcome === "review") return {
    key:"review", label:"Needs review", icon:"⊘", detail:`Not delivered to ${destination}.`,
  };
  return {key:"withheld", label:"Withheld", icon:"⊘", detail:`Not delivered to ${destination}.`};
}
