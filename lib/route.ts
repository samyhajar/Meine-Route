import defaultConfig from '../route.config.json' with { type: 'json' }
import stopList from './stops.json' with { type: 'json' }
import { savedPlace } from './places.ts'

export type Config = { stop: string; diva: string; walkMinutes: number }
/** What a timer needs later. Kept in the Alexa session, never on the server. */
export type Timer = { leaveAt: number; line: string; walkMinutes: number }
export type Answer = {
  text: string // plain text: the skill XML-escapes it
  retry?: true // nothing found, so keep listening for another destination
  timer?: Timer // only when there is enough time left to offer one
  found?: string // for `npm run route`: the place and the raw legs behind the sentence
  legs?: string[]
}

// Only the parts of the planner response that we read. A list with one entry can arrive as a single object.
type OneOrMany<T> = T | T[] | null | undefined
type Point = { name: string; dateTime: { date: string; time: string; rtDate?: string; rtTime?: string } }
type Mode = { name: string; number: string; product: string }
type Leg = { timeMinute: string; points: Point[]; mode: Mode }
type Candidate = {
  name: string
  anyType?: string
  object?: string
  street?: string
  buildingNumber?: string
  postcode?: string
  ref?: { place?: string; coords?: string }
}
type Plan = {
  destination?: {
    points?: Candidate[] | { point?: OneOrMany<Candidate> } | null
    itdOdvAssignedStops?: OneOrMany<{ stopID: string; distanceTime: string }>
  }
  trips?: OneOrMany<{ legs: OneOrMany<Leg> }>
}
type Journey = { legs: Leg[]; rides: Leg[]; start: number; arrive: number }
/** When I have to be there, for a route planned by arrival time. */
type Deadline = { at: number; tomorrow: boolean }

const PLANNER = 'https://www.wienerlinien.at/ogd_routing/XML_TRIP_REQUEST2'
const NOMINATIM = 'https://nominatim.openstreetmap.org/search'
// Nominatim wants to know which app is asking and where to find it. Never a personal address.
const USER_AGENT = `meine-route/1.0 (+https://${process.env.VERCEL_PROJECT_PRODUCTION_URL ?? 'github.com/samyhajar/Meine-Route'})`
const VIENNA_BOX = '16.18,48.33,16.58,48.11'
const WALK = 'Fussweg'

const NOT_FOUND = 'Das habe ich nicht gefunden. Sag mir am besten die Straße mit Hausnummer.'
const NOT_SAVED = 'Diesen Ort habe ich nicht gespeichert.'
const NO_ROUTE = 'Dafür finde ich gerade keine Verbindung.'
const DOWN = 'Ich erreiche den Routenplaner gerade nicht. Versuch es gleich noch einmal.'

const list = <T>(x: OneOrMany<T>): T[] => (x == null ? [] : Array.isArray(x) ? x : [x])
export const minutes = (n: number) => (n === 1 ? '1 Minute' : `${n} Minuten`)
export const inMinutes = (n: number) => (n === 1 ? 'in einer Minute' : `in ${n} Minuten`)
// "in 48 Minuten", "in 2 Stunden", "in 3 Stunden und 7 Minuten"
const inTime = (n: number) =>
  n < 60
    ? inMinutes(n)
    : `in ${n < 120 ? 'einer Stunde' : `${Math.floor(n / 60)} Stunden`}${n % 60 ? ` und ${n % 60 === 1 ? 'einer Minute' : minutes(n % 60)}` : ''}`

// "Mariahilfer Str. 42", "mariahilferstrasse 42" and "Mariahilfer Straße (Neubau) 42" all get the same key,
// and so do "Bhf. Meidling" and "bahnhof meidling".
const key = (text: string) =>
  text
    .toLowerCase()
    .replace(/\(.*?\)/g, '')
    .replace(/ß/g, 'ss')
    .replace(/str\./g, 'strasse')
    .replace(/bhf\./g, 'bahnhof')
    .replace(/\bst\./g, 'sankt')
    .replace(/[^a-z0-9äöü]/g, '')
const words = (text: string) => text.split(/[\s,/-]+/).map(key).filter(Boolean)

// "Wien Schottentor (Tiefgeschoß)" becomes "Schottentor", "Wien Ottakring S U" becomes "Ottakring".
const clean = (name: string) =>
  name
    .replace(/\(.*?\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^Wien\b[\s,]*/, '')
    .replace(/(\s[SU])+$/, '')

// Stop names that exist exactly once. A name shared by two stops is not an exact match for either.
const STOPS = new Map<string, { name: string; diva: string } | null>()
for (const [name, diva] of stopList) STOPS.set(key(name), STOPS.has(key(name)) ? null : { name: name.replace('Bhf.', 'Bahnhof'), diva })

// Every German number word from 1 to 999, so that "zweiundvierzig" is looked up instead of parsed.
const ONES = ' ein zwei drei vier fünf sechs sieben acht neun zehn elf zwölf dreizehn vierzehn fünfzehn sechzehn siebzehn achtzehn neunzehn'.split(' ')
const TENS = '  zwanzig dreißig vierzig fünfzig sechzig siebzig achtzig neunzig'.split(' ')
// 0 to 99 in words, 0 as "". "eins" on its own, "ein" only inside "einundzwanzig": the article "ein" is not a house number.
const numeral = (n: number) => (n === 1 ? 'eins' : n < 20 ? ONES[n] : (n % 10 ? `${ONES[n % 10]}und` : '') + TENS[Math.floor(n / 10)])
const NUMBER_WORDS = new Map<string, number>()
for (let n = 1; n < 1000; n++) {
  const word = numeral(n % 100)
  if (n < 100) NUMBER_WORDS.set(word, n)
  else for (const hundreds of n < 200 ? ['hundert', 'einhundert'] : [`${ONES[Math.floor(n / 100)]}hundert`]) NUMBER_WORDS.set(hundreds + word, n)
}
const numberWord = (word: string) => NUMBER_WORDS.get(word.toLowerCase().replace('dreissig', 'dreißig'))

/** Splits "mariahilfer straße zweiundvierzig" into street and house number. Undefined without a house number. */
export function address(text: string): { street: string; number: string } | undefined {
  const parts = text.trim().split(/\s+/)
  // The number comes after the street: "Zwölf Apostelkeller" and "25hours Hotel" are places, not addresses.
  const i = parts.findIndex((part, i) => i > 0 && (/^\d+[a-z]?$/i.test(part) || numberWord(part) !== undefined))
  if (i < 0) return
  const letter = /^[a-z]$/i.test(parts[i + 1] ?? '') ? parts[i + 1] : ''
  return { street: parts.slice(0, i).join(' '), number: `${numberWord(parts[i]) ?? parts[i]}${letter}`.toLowerCase() }
}

/** Whether the house number I asked for ("42", "81b") is the planner's "42-48", "81B/3" or "2H (Stadthallenbad)". */
function sameNumber(asked: string, found = ''): boolean {
  const [, number, letter] = /^(\d+)([a-z]?)$/.exec(asked) ?? []
  const [, from, foundLetter, to] = /^(\d+)([a-z]?)(?:-(\d+))?/i.exec(found.trim()) ?? []
  if (!number || !from) return false
  if (letter || foundLetter) return number === from && letter === foundLetter.toLowerCase()
  return Number(number) >= Number(from) && Number(number) <= Number(to ?? from)
}

// "die Linie 41", "die U3", "die S45", "den Bus 10A". As the subject of a sentence: "der Bus 10A".
function vehicle({ number, name, product }: Mode, subject = false): string {
  const line = number || name
  if (/bus/i.test(product)) return `${subject ? 'der' : 'den'} Bus ${line}`
  return /^[US]\d/.test(line) ? `die ${line}` : `die Linie ${line}`
}

const vienna = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Vienna',
  hourCycle: 'h23',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
})
/** The Vienna wall clock at an instant, to the minute, written as if it were UTC. */
function wallClock(instant: number): number {
  const part = Object.fromEntries(vienna.formatToParts(instant).map((p) => [p.type, Number(p.value)]))
  return Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute)
}
/** The instant of a planner time such as "16.12.2026" "23:58". Live times win over planned ones. */
function when({ dateTime: t }: Point, offset: number): number {
  const [day, month, year] = (t.rtDate || t.date).split('.').map(Number)
  const [hour, minute] = (t.rtTime || t.time).split(':').map(Number)
  return Date.UTC(year, month - 1, day, hour, minute) - offset
}
/**
 * The Vienna clock time in words: "zehn Uhr dreißig", "elf Uhr vier", "null Uhr". Not in digits: Alexa read
 * "11 Uhr 38" as "11.38 Uhr achtunddreißig", with the minutes twice.
 */
export function clock(instant: number): string {
  const time = new Date(wallClock(instant))
  const hour = time.getUTCHours()
  return `${hour === 1 ? 'ein' : numeral(hour) || 'null'} Uhr${time.getUTCMinutes() ? ` ${numeral(time.getUTCMinutes())}` : ''}`
}

/** Asks the planner for trips that leave my stop from `wall` on ("dep"), or that arrive by `wall` ("arr"). */
async function plan(cfg: Config, wall: number, mode: 'dep' | 'arr', signal: AbortSignal, destination: Record<string, string>): Promise<Plan> {
  const at = new Date(wall).toISOString() // 2026-12-16T10:30:00.000Z, where "Z" is really Vienna time
  const params = new URLSearchParams({
    outputFormat: 'JSON',
    language: 'de',
    locationServerActive: '1',
    coordOutputFormat: 'WGS84[DD.ddddd]',
    type_origin: 'stopID',
    name_origin: cfg.diva,
    ...destination,
    itdDate: at.slice(0, 10).replaceAll('-', ''),
    itdTime: at.slice(11, 16).replace(':', ''),
    itdTripDateTimeDepArr: mode,
    calcNumberOfTrips: '2',
  })
  const res = await fetch(`${PLANNER}?${params}`, { cache: 'no-store', signal })
  if (!res.ok) throw new Error(`The planner answered HTTP ${res.status}`)
  return res.json()
}
const coord = (lon: string, lat: string) => ({ type_destination: 'coord', name_destination: `${lon}:${lat}:WGS84[DD.ddddd]` })

type Place = { name: string; lon: string; lat: string }
type Hit = { name?: string; category?: string; type?: string; lon: string; lat: string; address?: Record<string, string> }
// shortcut: this cache and the one-per-second gate live in one server instance, enough for one person asking
// by voice. Move both to a shared store if several instances ever send lookups at the same time.
const places = new Map<string, Place | null>()
let nextLookup = 0

/** A shop or place name in Vienna, found with Nominatim (OpenStreetMap). Null if nothing fits well. */
async function lookup(text: string): Promise<Place | null> {
  const cached = places.get(key(text))
  if (cached !== undefined) return cached
  const signal = AbortSignal.timeout(2500)
  // Nominatim's policy: at most one request per second.
  const wait = Math.max(nextLookup - Date.now(), 0)
  nextLookup = Date.now() + wait + 1000
  if (wait) await new Promise((resolve) => setTimeout(resolve, wait))
  nextLookup = Math.max(nextLookup, Date.now() + 1000) // a timer that fired late must not shorten the gap to the next request
  const params = new URLSearchParams({
    q: text,
    format: 'jsonv2',
    countrycodes: 'at',
    viewbox: VIENNA_BOX,
    bounded: '1',
    addressdetails: '1',
    'accept-language': 'de',
    limit: '5',
  })
  const res = await fetch(`${NOMINATIM}?${params}`, { headers: { 'User-Agent': USER_AGENT }, cache: 'no-store', signal })
  if (!res.ok) throw new Error(`Nominatim answered HTTP ${res.status}`)
  const hits = ((await res.json()) as Hit[]).filter(
    (hit) =>
      hit.name &&
      hit.address?.['ISO3166-2-lvl4'] === 'AT-9' && // the box above also covers towns around Vienna
      // A whole street or district is too vague to route to.
      hit.category !== 'boundary' &&
      (hit.category !== 'highway' || hit.type === 'pedestrian'),
  )
  const named = (hit: Hit) => words(hit.name!)
  const exact = hits.filter((hit) => key(hit.name!) === key(text))
  const fits = exact.length ? exact : hits.filter((hit) => words(text).every((word) => named(hit).includes(word)))
  const street = ({ address: a = {} }: Hit) => a.road ?? a.pedestrian ?? a.square ?? a.suburb ?? ''
  const [hit] = fits
  // Two branches of a chain in different streets: don't guess which one is meant.
  const place =
    hit && fits.every((other) => street(other) === street(hit))
      ? {
          name: street(hit) && !key(hit.name!).includes(key(street(hit))) ? `${hit.name}, ${street(hit)}` : hit.name!,
          lon: hit.lon,
          lat: hit.lat,
        }
      : null
  places.set(key(text), place)
  return place
}

/** The whole answer for one journey, after `lead` ("Zu Gersthof"). With `by`: for a route planned by arrival time. */
function describe(journey: Journey, lead: string, now: number, offset: number, cfg: Config, by?: Deadline): Answer {
  const { legs, rides, start, arrive } = journey
  const board = when(rides[0].points[0], offset)
  const leaveAt = start - cfg.walkMinutes * 60_000
  const leaveIn = Math.floor((leaveAt - now) / 60_000)
  let here = key(cfg.stop)
  const steps = rides.map((leg) => {
    const from = clean(leg.points[0].name)
    const to = clean(leg.points.at(-1)!.name)
    // A walk between two vehicles is not a step of its own: the next step says where to get on.
    const where = key(from) === here ? '' : `ab ${from} `
    here = key(to)
    return `${where}${vehicle(leg.mode)} bis ${to}`
  })
  const lastWalk = legs.at(-1)!.mode.product === WALK ? Number(legs.at(-1)!.timeMinute) : 0
  const ride = (steps.length > 4 ? steps.slice(0, 2) : steps).join(', dann ')
  const text = [
    `${lead}:`,
    ...(by
      ? [
          `Damit du ${by.tomorrow ? 'morgen ' : ''}um ${clock(by.at)} dort bist, ${leaveIn < 1 ? 'musst du jetzt sofort los.' : `geh um ${clock(leaveAt)} los, also ${inTime(leaveIn)}.`}`,
          `Nimm ${ride}.`,
        ]
      : [leaveIn > 0 ? `Geh ${inMinutes(leaveIn)} los.` : 'Geh jetzt los!', `Nimm um ${clock(board)} ${ride}.`]),
    steps.length > 4 ? `Danach steigst du noch ${steps.length - 2} Mal um.` : lastWalk >= 2 ? `Danach ${minutes(lastWalk)} zu Fuß.` : '',
    `Du bist um ${clock(arrive)} dort.`,
    // Planned hours ahead, there is no timer offer. Say why.
    by && leaveIn > 120 ? 'Timer kann ich erst zwei Stunden vorher stellen.' : '',
  ]
  return {
    text: text.filter(Boolean).join(' '),
    // A timer needs at least 2 minutes to be useful, and Alexa allows at most 2 hours.
    ...(leaveIn >= 2 &&
      leaveIn <= 120 && {
        // The minutes between leaving home and the vehicle: my walking minutes, unless the trip starts with a walk to another stop.
        timer: { leaveAt, line: vehicle(rides[0].mode, true), walkMinutes: Math.round((board - leaveAt) / 60_000) },
      }),
  }
}

/**
 * What Alexa should say for a destination. With `arriveBy`, a Vienna time such as "14:00": the latest
 * connection that is there by then. Never throws, and never logs the destination.
 */
export async function route(ziel: string, now = Date.now(), cfg: Config = defaultConfig, arriveBy?: string): Promise<Answer> {
  try {
    const minute = Math.floor(now / 60_000) * 60_000
    // shortcut: one clock offset for the whole trip, so a trip across the night of a clock change, or an arrival
    // time on the day after one, is an hour off. Upgrade to Temporal when Node ships it.
    const offset = wallClock(now) - minute
    // I can be at my stop after my walking minutes, so only departures from then on count.
    const earliest = minute + cfg.walkMinutes * 60_000
    let by: Deadline | undefined
    if (arriveBy) {
      const [hour, min] = arriveBy.split(':').map(Number)
      const today = new Date(minute + offset).setUTCHours(hour, min) - offset
      // A time that has already passed today means tomorrow.
      by = today > now ? { at: today, tomorrow: false } : { at: today + 24 * 60 * 60_000, tomorrow: true }
    }
    // A saved place comes before every other search: its address is what I asked for.
    const saved = savedPlace(ziel)
    if (saved && !saved.address) return { text: NOT_SAVED }
    const target = saved?.address?.split(',')[0] ?? ziel // "Beispielgasse 1, 1010 Wien" is asked for as "Beispielgasse 1"
    const stop = STOPS.get(key(target))
    const house = stop ? undefined : address(target)
    // Only place names go to Nominatim: never a stop the planner knows, an address with a house number or a saved place.
    const place = stop || house || saved ? null : await lookup(ziel)
    const signal = AbortSignal.timeout(4000) // for all planner requests of this question together
    const ask = (destination: Record<string, string>) => plan(cfg, (by?.at ?? earliest) + offset, by ? 'arr' : 'dep', signal, destination)

    let name: string
    let found: Plan
    if (stop) {
      name = stop.name
      found = await ask({ type_destination: 'stopID', name_destination: stop.diva })
    } else if (place) {
      name = place.name
      found = await ask(coord(place.lon, place.lat))
    } else {
      // The planner's own search answers with loose matches ("Praterstraße 999" gives Praterstraße 9, "Gerngross"
      // gives Groß-Enzersdorf), so a candidate only counts if it is in Vienna and has the same street and house
      // number, or the same name.
      const text = house ? `${house.street} ${house.number}` : target
      const res = await ask({ type_destination: 'any', name_destination: `Wien, ${text}`, ...(house && { anyObjFilter_destination: '8' }) })
      const points = Array.isArray(res.destination?.points) ? res.destination.points : list(res.destination?.points?.point)
      const fits = points.filter(
        (p) =>
          p.ref?.place === 'Wien' &&
          p.ref.coords &&
          (house
            ? p.anyType === 'singlehouse' && key(p.street ?? '') === key(house.street) && sameNumber(house.number, p.buildingNumber)
            : (p.anyType === 'stop' || p.anyType === 'poi') && key(p.object ?? '') === key(target)),
      )
      // Several staircases of one house are fine. Two streets or two places of the same name are not.
      if (!fits.length || (house ? fits.some((p) => p.postcode !== fits[0].postcode) : fits.length > 1)) return { text: NOT_FOUND, retry: true }
      name = house ? `${clean(fits[0].street!)} ${house.number}` : clean(fits[0].name)
      const [lon, lat] = fits[0].ref!.coords!.split(',')
      // Several candidates come without trips, so ask again for the one that fits.
      found = points.length === 1 && res.trips ? res : await ask(coord(lon, lat))
    }
    // A saved place is called what I call it, not by its address.
    const lead = saved?.say ?? `Zu ${name}`
    if (saved) name = saved.name

    const journeys: Journey[] = list(found.trips)
      .map((trip) => list(trip.legs))
      .filter((legs) => legs.length)
      .map((legs) => ({
        legs,
        rides: legs.filter((leg) => leg.mode.product !== WALK),
        start: when(legs[0].points[0], offset),
        arrive: when(legs.at(-1)!.points.at(-1)!, offset),
      }))
      // The planner also returns one trip that has already left and, asked by arrival time, trips that come too late.
      .filter((journey) => journey.start >= earliest && (!by || journey.arrive <= by.at))
      .sort((a, b) => a.arrive - b.arrive)
    const best = by
      ? // By arrival time: the latest one that I can still catch.
        journeys.toSorted((a, b) => b.start - a.start)[0]
      : // The earliest arrival wins, but within 3 minutes of it fewer changes win.
        journeys.filter((journey) => journey.arrive - journeys[0].arrive <= 3 * 60_000).sort((a, b) => a.rides.length - b.rides.length)[0]

    // For a destination next to my stop the planner returns no trips, only the walking minutes from the stop.
    const near = list(found.destination?.itdOdvAssignedStops).find((s) => s.stopID === cfg.diva)
    const onFoot = best && !best.rides.length ? (best.arrive - best.start) / 60_000 : near ? Number(near.distanceTime) : undefined
    if (onFoot !== undefined && (!best || !best.rides.length || (!by && earliest + onFoot * 60_000 < best.arrive)))
      return { text: `${lead}: Zu Fuß bist du am schnellsten, etwa ${minutes(onFoot)} ab der Haltestelle ${cfg.stop}.`, found: name }
    if (!best) {
      // Trips, but none that I can catch and that is on time.
      const late = by && list(found.trips).length ? `${lead}: Ich finde keine Verbindung, mit der du ${by.tomorrow ? 'morgen ' : ''}um ${clock(by.at)} dort bist.` : NO_ROUTE
      return { text: late, found: name }
    }
    return {
      ...describe(best, lead, now, offset, cfg, by),
      found: name,
      legs: best.legs.map((leg) => {
        const [from, to] = [leg.points[0], leg.points.at(-1)!].map((p) => `${p.name} ${p.dateTime.rtTime || p.dateTime.time}`)
        return `${leg.mode.name || leg.mode.product} | ${from} → ${to} | ${leg.timeMinute} min`
      }),
    }
  } catch (err) {
    // Not `err` itself: an unreadable answer could carry text from the request.
    console.error('Route lookup failed:', err instanceof SyntaxError ? 'unreadable answer' : String(err))
    return { text: DOWN }
  }
}
