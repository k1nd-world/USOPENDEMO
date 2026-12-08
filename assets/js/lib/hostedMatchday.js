const phases = { waiting:"Waiting to start", live:"Match live", finished:"Match finished" };

export function matchdayPhase(status) { return phases[status] || phases.waiting; }

export function hostedEventHref(slug) { return `/arena?${new URLSearchParams({event:slug})}`; }

export function matchdayStartTime(event) {
  if (!event.startsAt || !event.timeZone) return "";
  try {
    return new Intl.DateTimeFormat("en-GB", {
      weekday:"short", day:"numeric", month:"long", year:"numeric", hour:"2-digit", minute:"2-digit",
      timeZone:event.timeZone, timeZoneName:"short",
    }).format(new Date(event.startsAt));
  } catch (_) { return ""; }
}
