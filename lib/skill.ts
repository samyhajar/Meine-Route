import type { Intent, RequestEnvelope, ResponseEnvelope } from 'ask-sdk-model'
import { clock, inMinutes, minutes, route, type Timer } from './route.ts'

const HINT = 'Wohin möchtest du? Sag zum Beispiel: nach Gerngross.'
const OFFER = 'Soll ich dir Timer stellen?'
const BEFORE = 'Wie viele Minuten vorher soll ich dich zuerst erinnern?'
const WHEN = 'Wann musst du dort sein?'
const WHEN_HINT = `${WHEN} Sag zum Beispiel: um vierzehn Uhr.`
const WHERE = 'Wohin musst du? Sag zum Beispiel: nach Gerngross.'
const AT_ONCE = 'Du musst jetzt sofort los.'
const TIMERS = 'alexa::alerts:timers:skill:readwrite'
// The hosts of the Alexa API, from Amazon's Timers API reference. The access token is sent nowhere else.
const ALEXA_API_HOSTS = ['api.amazonalexa.com', 'api.eu.amazonalexa.com', 'api.fe.amazon.com']

type System = RequestEnvelope['context']['System']
/** A route's timer data, and how many minutes before leaving the first reminder comes. 0 or nothing: only the timer for leaving. */
type Saved = Timer & { before?: number }

const XML: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }
const esc = (text: string) => text.replace(/[&<>"']/g, (c) => XML[c])

// Everything Alexa says goes through here, so every name from outside is XML-escaped.
// A reprompt keeps the session open; without one the session ends.
function say(text: string, { reprompt, attributes = {} }: { reprompt?: string; attributes?: Record<string, unknown> } = {}): ResponseEnvelope {
  const speak = (plain: string) => ({ type: 'SSML' as const, ssml: `<speak>${esc(plain)}</speak>` })
  return {
    version: '1.0',
    // Always sent, also when empty: an offer or a question must not outlive the answer it belongs to.
    sessionAttributes: attributes,
    response: {
      outputSpeech: speak(text),
      ...(reprompt && { reprompt: { outputSpeech: speak(reprompt) } }),
      shouldEndSession: !reprompt,
    },
  }
}

/** Minutes as the answer to "how many minutes before": a whole number, a day at most. */
const whole = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 1440
/** A time as AMAZON.TIME sends it, "14:00". Not "AF" for the afternoon, and not what a session gave back changed. */
const time = (value: unknown) => (typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : undefined)

/** The saved timer data if it is what this skill saves. It comes back from outside (session or token), so check it first. */
function checked(data: unknown, now: number): Saved | undefined {
  const { leaveAt, line, walkMinutes, before } = (data ?? {}) as Partial<Saved>
  const ok =
    typeof leaveAt === 'number' &&
    Number.isFinite(leaveAt) &&
    leaveAt - now <= 2 * 60 * 60_000 && // Alexa's longest timer
    typeof line === 'string' &&
    /^(die|der) [\p{L}\p{N} .-]{1,30}$/u.test(line) &&
    Number.isInteger(walkMinutes) &&
    walkMinutes! >= 0 &&
    walkMinutes! <= 120 &&
    (before === undefined || whole(before))
  return ok ? { leaveAt, line, walkMinutes: walkMinutes!, ...(before !== undefined && { before }) } : undefined
}

/** The answer to "how many minutes before": a number, or a phrase ("eine Viertelstunde", "keine") that the model resolves to minutes. */
function minutesBefore(slots: Intent['slots']): number | undefined {
  const phrase = slots?.vorlauf?.resolutions?.resolutionsPerAuthority?.find((r) => r.status.code === 'ER_SUCCESS_MATCH')
  const n = Number(phrase?.values[0]?.value.id ?? (slots?.minuten?.value || NaN)) // "" and "?" are not numbers
  return whole(n) ? n : undefined
}

/** Asks the Alexa Timers API for a timer. Returns the HTTP status, or 0 if the API was not reached. Never logs the token. */
async function createTimer(system: System, seconds: number, label: string, text: string, signal: AbortSignal): Promise<number> {
  try {
    const { protocol, hostname } = new URL(system.apiEndpoint)
    if (protocol !== 'https:' || !ALEXA_API_HOSTS.includes(hostname)) throw new Error('Unexpected Alexa API endpoint')
    const res = await fetch(`https://${hostname}/v1/alerts/timers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${system.apiAccessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        duration: `PT${Math.floor(seconds / 60)}M${seconds % 60}S`,
        timerLabel: label,
        creationBehavior: { displayExperience: { visibility: 'VISIBLE' } },
        triggeringBehavior: {
          operation: { type: 'ANNOUNCE', textToAnnounce: [{ locale: 'de-DE', text }] },
          // false: Alexa speaks the text when the timer ends. With true it rings and speaks only after "Alexa, stopp".
          notificationConfig: { playAudible: false },
        },
      }),
      signal,
    })
    if (res.status !== 200 && res.status !== 401) console.error(`The Timers API answered HTTP ${res.status}`)
    return res.status
  } catch (err) {
    console.error('The timer request failed:', String(err))
    return 0
  }
}

/**
 * Sets the timers for one saved route: one for leaving and, `before` minutes earlier, a first reminder.
 * `mayAsk`: ask for the permission by voice if it is missing.
 */
async function setTimers(saved: Saved, system: System, now: number, mayAsk: boolean): Promise<ResponseEnvelope> {
  // The exact leaving time was saved, so the time that passed since the route was read out is already taken off.
  const seconds = Math.floor((saved.leaveAt - now) / 1000)
  if (seconds < 60) return say(AT_ONCE)
  const left = Math.floor(seconds / 60)
  const signal = AbortSignal.timeout(4000) // for both timers together
  // The timer for leaving comes first: a first reminder alone would promise a second one that never comes.
  const status = await createTimer(system, seconds, 'Jetzt losgehen', `Geh jetzt los, ${saved.line} kommt ${inMinutes(saved.walkMinutes)}.`, signal)
  // 401 means the Timers permission is missing. Alexa asks for it and comes back with a Connections.Response
  // that carries this token, so the timers are set for exactly this route.
  if (status === 401 && mayAsk)
    return {
      version: '1.0',
      sessionAttributes: {},
      response: {
        directives: [
          {
            type: 'Connections.SendRequest',
            name: 'AskFor',
            payload: {
              '@type': 'AskForPermissionsConsentRequest',
              '@version': '2',
              permissionScopes: [{ permissionScope: TIMERS, consentLevel: 'ACCOUNT' }],
            },
            token: JSON.stringify(saved),
          },
        ],
        shouldEndSession: true,
      },
    }
  if (status !== 200) return say(`Den Timer konnte ich nicht stellen. Geh ${inMinutes(left)} los.`)

  const leaving = `um ${clock(saved.leaveAt)}, wenn du los musst.`
  const { before } = saved
  if (!before) return say(`Okay, ich erinnere dich ${leaving}`)
  if (before * 60 >= seconds) return say(`Bis zum Losgehen sind es nur noch ${minutes(left)}. Ich erinnere dich deshalb nur ${leaving}`)
  const first = await createTimer(system, seconds - before * 60, `In ${minutes(before)} losgehen`, `In ${minutes(before)} musst du los.`, signal)
  if (first !== 200) return say(`Die erste Erinnerung konnte ich nicht stellen. Ich erinnere dich ${leaving}`)
  return say(`Okay, ich erinnere dich um ${clock(saved.leaveAt - before * 60_000)} und dann ${leaving}`)
}

export async function handle({ request, session, context }: RequestEnvelope, now = Date.now()): Promise<ResponseEnvelope> {
  const ask = () => say(HINT, { reprompt: HINT })
  if (request.type === 'LaunchRequest') return ask()
  if (request.type === 'Connections.Response') {
    // The answer to the permission question from setTimers.
    if (request.payload?.status !== 'ACCEPTED') return say('Okay, ohne Timer. Gute Fahrt!')
    let token: unknown
    try {
      token = JSON.parse(request.token ?? '')
    } catch {}
    const saved = checked(token, now)
    return saved ? setTimers(saved, context.System, now, false) : ask()
  }
  if (request.type !== 'IntentRequest') return { version: '1.0', response: {} } // SessionEndedRequest

  // What the answer just before this one left open: see `say`. It comes back from outside, so every part is checked.
  const open = session?.attributes ?? {}
  const timer = checked(open.timer, now) // a route with a timer offer
  const asked = timer && open.asked === true // ... and the question for the minutes
  const ziel = typeof open.ziel === 'string' && open.ziel.trim().length <= 200 ? open.ziel.trim() : '' // a destination that waits for its arrival time
  const zeit = time(open.zeit) // an arrival time that waits for its destination

  const { name, slots } = request.intent
  const askBefore = () => say(BEFORE, { reprompt: BEFORE, attributes: { timer, asked: true } })
  // An answer that was not understood repeats the open question instead of ending the dialog.
  const again = () => (asked ? askBefore() : ziel ? say(WHEN_HINT, { reprompt: WHEN_HINT, attributes: { ziel } }) : ask())
  // The route from now, or with `by` the one that arrives by then, with the timer offer if there is time for one.
  const answer = async (to: string, by?: string) => {
    const { text, timer, retry } = await route(to, now, undefined, by)
    if (timer) return say(`${text} ${OFFER}`, { reprompt: OFFER, attributes: { timer } })
    // Not found: keep listening, and keep the arrival time for the next try.
    return say(text, retry && { reprompt: HINT, attributes: by ? { zeit: by } : {} })
  }

  switch (name) {
    case 'RouteIntent':
    case 'ArrivalIntent': {
      const to = slots?.ziel?.value?.trim()
      if (!to) return ask()
      // One sentence cannot carry a free-text destination and a time, so the time is a question of its own.
      if (name === 'ArrivalIntent' && !zeit) return say(WHEN, { reprompt: WHEN_HINT, attributes: { ziel: to } })
      return answer(to, zeit)
    }
    case 'ArrivalTimeIntent': {
      const by = time(slots?.zeit?.value)
      if (!by) return again()
      return ziel ? answer(ziel, by) : say(WHERE, { reprompt: WHERE, attributes: { zeit: by } })
    }
    case 'AMAZON.YesIntent':
    case 'AMAZON.NoIntent':
    case 'HeadsUpIntent': {
      if (!timer) return again()
      if (name === 'AMAZON.NoIntent' && !asked) return say('Okay, gute Fahrt!')
      if (timer.leaveAt - now < 60_000) return say(AT_ONCE)
      if (name === 'AMAZON.YesIntent') return askBefore()
      // No to the minutes question: only the timer for leaving.
      const before = name === 'AMAZON.NoIntent' ? 0 : minutesBefore(slots)
      return before === undefined ? askBefore() : setTimers({ ...timer, before }, context.System, now, true)
    }
    case 'AMAZON.StopIntent':
    case 'AMAZON.CancelIntent':
    case 'AMAZON.NavigateHomeIntent':
      return say('Tschüss!')
    case 'AMAZON.FallbackIntent':
      return again()
    default: // AMAZON.HelpIntent
      return ask()
  }
}
