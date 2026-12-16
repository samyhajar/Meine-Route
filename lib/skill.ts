import type { RequestEnvelope, ResponseEnvelope } from 'ask-sdk-model'
import { inMinutes, route, type Timer } from './route.ts'

const HINT = 'Wohin möchtest du? Sag zum Beispiel: nach Gerngross.'
const OFFER = 'Soll ich dir einen Timer stellen?'
const TIMERS = 'alexa::alerts:timers:skill:readwrite'
// The hosts of the Alexa API, from Amazon's Timers API reference. The access token is sent nowhere else.
const ALEXA_API_HOSTS = ['api.amazonalexa.com', 'api.eu.amazonalexa.com', 'api.fe.amazon.com']

const XML: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }
const esc = (text: string) => text.replace(/[&<>"']/g, (c) => XML[c])

// Everything Alexa says goes through here, so every name from outside is XML-escaped.
// A reprompt keeps the session open; without one the session ends.
function say(text: string, { reprompt, timer }: { reprompt?: string; timer?: Timer } = {}): ResponseEnvelope {
  const speak = (plain: string) => ({ type: 'SSML' as const, ssml: `<speak>${esc(plain)}</speak>` })
  return {
    version: '1.0',
    // Always sent, also when empty: a timer offer must not outlive the answer it belongs to.
    sessionAttributes: timer ? { timer } : {},
    response: {
      outputSpeech: speak(text),
      ...(reprompt && { reprompt: { outputSpeech: speak(reprompt) } }),
      shouldEndSession: !reprompt,
    },
  }
}

/** The saved timer data if it is what `route` saves. It comes back from outside (session or token), so check it first. */
function checked(data: unknown, now: number): Timer | undefined {
  const { leaveAt, line, walkMinutes } = (data ?? {}) as Partial<Timer>
  const ok =
    typeof leaveAt === 'number' &&
    Number.isFinite(leaveAt) &&
    leaveAt - now <= 2 * 60 * 60_000 && // Alexa's longest timer
    typeof line === 'string' &&
    /^(die|der) [\p{L}\p{N} .-]{1,30}$/u.test(line) &&
    Number.isInteger(walkMinutes) &&
    walkMinutes! >= 0 &&
    walkMinutes! <= 120
  return ok ? { leaveAt, line, walkMinutes: walkMinutes! } : undefined
}

/** Asks the Alexa Timers API for a timer. Returns the HTTP status, or 0 if the API was not reached. Never logs the token. */
async function createTimer(system: RequestEnvelope['context']['System'], seconds: number, text: string): Promise<number> {
  try {
    const { protocol, hostname } = new URL(system.apiEndpoint)
    if (protocol !== 'https:' || !ALEXA_API_HOSTS.includes(hostname)) throw new Error('Unexpected Alexa API endpoint')
    const res = await fetch(`https://${hostname}/v1/alerts/timers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${system.apiAccessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        duration: `PT${Math.floor(seconds / 60)}M${seconds % 60}S`,
        creationBehavior: { displayExperience: { visibility: 'VISIBLE' } },
        triggeringBehavior: {
          operation: { type: 'ANNOUNCE', textToAnnounce: [{ locale: 'de-DE', text }] },
          // false: Alexa speaks the text when the timer ends. With true it rings and speaks only after "Alexa, stopp".
          notificationConfig: { playAudible: false },
        },
      }),
      signal: AbortSignal.timeout(4000),
    })
    if (res.status !== 200 && res.status !== 401) console.error(`The Timers API answered HTTP ${res.status}`)
    return res.status
  } catch (err) {
    console.error('The timer request failed:', String(err))
    return 0
  }
}

/** Sets the timer for one saved route. `mayAsk`: ask for the permission by voice if it is missing. */
async function setTimer(timer: Timer, system: RequestEnvelope['context']['System'], now: number, mayAsk: boolean): Promise<ResponseEnvelope> {
  // The exact leaving time was saved, so the time that passed since the route was read out is already taken off.
  const seconds = Math.floor((timer.leaveAt - now) / 1000)
  const left = Math.floor(seconds / 60)
  if (left < 1) return say('Geh jetzt los!')
  const status = await createTimer(system, seconds, `Geh jetzt los, ${timer.line} kommt ${inMinutes(timer.walkMinutes)}.`)
  if (status === 200) return say(`Alles klar, ich sage dir ${inMinutes(left)} Bescheid.`)
  // 401 means the Timers permission is missing. Alexa asks for it and comes back with a Connections.Response
  // that carries this token, so the timer is set for exactly this route.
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
            token: JSON.stringify(timer),
          },
        ],
        shouldEndSession: true,
      },
    }
  return say(`Den Timer konnte ich nicht stellen. Geh ${inMinutes(left)} los.`)
}

export async function handle({ request, session, context }: RequestEnvelope, now = Date.now()): Promise<ResponseEnvelope> {
  const ask = () => say(HINT, { reprompt: HINT })
  if (request.type === 'LaunchRequest') return ask()
  if (request.type === 'Connections.Response') {
    // The answer to the permission question from setTimer.
    if (request.payload?.status !== 'ACCEPTED') return say('Okay, ohne Timer. Gute Fahrt!')
    let saved: unknown
    try {
      saved = JSON.parse(request.token ?? '')
    } catch {}
    const timer = checked(saved, now)
    return timer ? setTimer(timer, context.System, now, false) : ask()
  }
  if (request.type !== 'IntentRequest') return { version: '1.0', response: {} } // SessionEndedRequest
  switch (request.intent.name) {
    case 'RouteIntent': {
      const ziel = request.intent.slots?.ziel?.value?.trim()
      if (!ziel) return ask()
      const answer = await route(ziel, now)
      if (answer.timer) return say(`${answer.text} ${OFFER}`, { reprompt: OFFER, timer: answer.timer })
      return say(answer.text, answer.retry && { reprompt: HINT })
    }
    case 'AMAZON.YesIntent':
    case 'AMAZON.NoIntent': {
      // Only the route of the answer just before this one is in the session: see `say`.
      const timer = checked(session?.attributes?.timer, now)
      if (!timer) return ask()
      return request.intent.name === 'AMAZON.NoIntent' ? say('Okay, gute Fahrt!') : setTimer(timer, context.System, now, true)
    }
    case 'AMAZON.StopIntent':
    case 'AMAZON.CancelIntent':
    case 'AMAZON.NavigateHomeIntent':
      return say('Tschüss!')
    default: // AMAZON.HelpIntent and AMAZON.FallbackIntent
      return ask()
  }
}
