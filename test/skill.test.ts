import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import type { RequestEnvelope } from 'ask-sdk-model'
import config from '../route.config.json' with { type: 'json' }
import { handle } from '../lib/skill.ts'
import { later, leg, NOW, serve, trip, type Call } from './helpers.ts'

const WALK = config.walkMinutes
const HINT = 'Wohin möchtest du? Sag zum Beispiel: nach Gerngross.'
const OFFER = 'Soll ich dir einen Timer stellen?'
const TOKEN = 'secret-api-access-token'
const TIMERS_API = 'https://api.eu.amazonalexa.com/v1/alerts/timers'

const ssml = (text: string) => ({ type: 'SSML', ssml: `<speak>${text}</speak>` })
const intent = (name: string, slots?: object) => ({ type: 'IntentRequest', intent: { name, slots } })
const routeTo = (ziel?: string) => intent('RouteIntent', { ziel: { name: 'ziel', value: ziel } })
const send = (request: object, { attributes = {}, system = {}, now = NOW }: { attributes?: object; system?: object; now?: number } = {}) =>
  handle(
    {
      version: '1.0',
      session: { attributes },
      context: { System: { apiEndpoint: 'https://api.eu.amazonalexa.com', apiAccessToken: TOKEN, ...system } },
      request,
    } as unknown as RequestEnvelope,
    now,
  )

// "10 Uhr 37" for the Vienna time `minutes` after NOW.
const uhr = (minutes: number) => later(minutes).replace(/^0?(\d+):0?(\d+)$/, '$1 Uhr $2').replace(/ 0$/, '')
// The planner's answer: one tram that I have to leave for in `leaveIn` minutes.
const tramIn = (leaveIn: number) => ({
  destination: { points: { point: { name: 'Wien, Gersthof' } } },
  trips: [trip(leg('41', `Wien ${config.stop}`, later(leaveIn + WALK), 'Wien Gersthof (Gentzgasse)', later(leaveIn + WALK + 5)))],
})
const routeText = (leave: string, leaveIn: number) =>
  `Zu Gersthof: ${leave} Nimm um ${uhr(leaveIn + WALK)} die Linie 41 bis Gersthof. Du bist um ${uhr(leaveIn + WALK + 5)} dort.`

// What the skill saves with a timer offer: leave in 12 minutes for the 41.
const saved = { leaveAt: NOW + 12 * 60_000, line: 'die Linie 41', walkMinutes: WALK }
const timerSet = () => Response.json({ id: 'timer-1', status: 'ON' })
const yes = intent('AMAZON.YesIntent')
const permissionAnswer = (status: string, token = JSON.stringify(saved)) => ({
  type: 'Connections.Response',
  name: 'AskFor',
  status: { code: '200', message: 'OK' },
  token,
  payload: { permissionScopes: [{ permissionScope: 'alexa::alerts:timers:skill:readwrite', consentLevel: 'ACCOUNT' }], status },
})
const ended = (res: Awaited<ReturnType<typeof send>>, text: string) => {
  assert.deepEqual(res.response.outputSpeech, ssml(text))
  assert.equal(res.response.shouldEndSession, true)
  assert.equal(res.response.reprompt, undefined)
  assert.deepEqual(res.sessionAttributes, {})
}
const asksWhereTo = (res: Awaited<ReturnType<typeof send>>) => {
  assert.deepEqual(res.response.outputSpeech, ssml(HINT))
  assert.deepEqual(res.response.reprompt?.outputSpeech, ssml(HINT))
  assert.equal(res.response.shouldEndSession, false)
  assert.deepEqual(res.sessionAttributes, {})
}
const tokenNotLogged = (log: { mock: { calls: { arguments: unknown[] }[] } }) =>
  assert.ok(!JSON.stringify(log.mock.calls.map((call) => call.arguments)).includes(TOKEN), 'the access token was logged')

afterEach(() => mock.restoreAll())

for (const [name, request] of [
  ['LaunchRequest', { type: 'LaunchRequest' }],
  ['AMAZON.HelpIntent', intent('AMAZON.HelpIntent')],
  ['AMAZON.FallbackIntent', intent('AMAZON.FallbackIntent')],
  ['RouteIntent without a slot', intent('RouteIntent')],
  ['RouteIntent with an empty slot', routeTo('  ')],
  ['RouteIntent with a slot without a value', routeTo()],
] as const) {
  test(`${name} asks where to go, with the "nach" example, and keeps the session open`, async () => {
    const calls = serve({})
    asksWhereTo(await send(request))
    assert.equal(calls.length, 0)
  })
}

for (const name of ['AMAZON.StopIntent', 'AMAZON.CancelIntent', 'AMAZON.NavigateHomeIntent']) {
  test(`${name} says "Tschüss!" and ends the session`, async () => ended(await send(intent(name)), 'Tschüss!'))
}

test('SessionEndedRequest gets a valid response with no speech', async () => {
  assert.deepEqual(await send({ type: 'SessionEndedRequest', reason: 'USER_INITIATED' }), { version: '1.0', response: {} })
})

test('RouteIntent says the route, offers a timer, keeps the session open and saves the exact leaving time', async () => {
  serve({ planner: () => tramIn(12) })
  const res = await send(routeTo('Gersthof'))
  assert.deepEqual(res.response.outputSpeech, ssml(`${routeText('Geh in 12 Minuten los.', 12)} ${OFFER}`))
  assert.deepEqual(res.response.reprompt?.outputSpeech, ssml(OFFER))
  assert.equal(res.response.shouldEndSession, false)
  assert.deepEqual(res.sessionAttributes, { timer: saved })
})

test('less than 2 minutes before leaving: the route without a timer offer, and the session ends', async () => {
  serve({ planner: () => tramIn(1) })
  ended(await send(routeTo('Gersthof')), routeText('Geh in einer Minute los.', 1))
  serve({ planner: () => tramIn(0) })
  ended(await send(routeTo('Gersthof')), routeText('Geh jetzt los!', 0))
})

test('a destination that is not found: asks for street and house number and keeps listening', async () => {
  serve({ planner: () => ({ destination: { points: null }, trips: null }) })
  const res = await send(routeTo('Nirgendwogasse 7'))
  assert.deepEqual(res.response.outputSpeech, ssml('Das habe ich nicht gefunden. Sag mir am besten die Straße mit Hausnummer.'))
  assert.deepEqual(res.response.reprompt?.outputSpeech, ssml(HINT))
  assert.equal(res.response.shouldEndSession, false)
  assert.deepEqual(res.sessionAttributes, {})
})

test('text from outside is XML-escaped', async () => {
  serve({
    nominatim: () => [{ name: `Tom & Jerry's <Bar>`, category: 'amenity', type: 'bar', lon: '16.37', lat: '48.2', address: { road: 'A&B "Gasse"', 'ISO3166-2-lvl4': 'AT-9' } }],
    planner: () => ({
      destination: { points: { point: { name: 'x' } } },
      trips: [trip(leg('4<1>', `Wien ${config.stop}`, later(WALK + 12), 'Wien <Platz> & Co', later(WALK + 17)))],
    }),
  })
  const res = await send(routeTo(`tom & jerry's <bar>`))
  const said = res.response.outputSpeech?.type === 'SSML' ? res.response.outputSpeech.ssml : ''
  assert.match(said, /^<speak>Zu Tom &amp; Jerry&apos;s &lt;Bar&gt;, A&amp;B &quot;Gasse&quot;: /)
  assert.match(said, /die Linie 4&lt;1&gt; bis &lt;Platz&gt; &amp; Co\. /)
  assert.doesNotMatch(said.slice('<speak>'.length, -'</speak>'.length), /[<>"']|&(?!(amp|lt|gt|quot|apos);)/)
})

test('yes: a timer that ends when I have to leave, announced in German with the real line and my walking minutes', async () => {
  const calls = serve({ timers: timerSet })
  ended(await send(yes, { attributes: { timer: saved } }), 'Alles klar, ich sage dir in 12 Minuten Bescheid.')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url.href, TIMERS_API)
  assert.equal(calls[0].init?.method, 'POST')
  assert.deepEqual(calls[0].init?.headers, { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' })
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {
    duration: 'PT12M0S',
    creationBehavior: { displayExperience: { visibility: 'VISIBLE' } },
    triggeringBehavior: {
      operation: { type: 'ANNOUNCE', textToAnnounce: [{ locale: 'de-DE', text: `Geh jetzt los, die Linie 41 kommt in ${WALK} Minuten.` }] },
      notificationConfig: { playAudible: false },
    },
  })
})

test('yes a while after the route: the timer runs until the saved leaving time, not for the minutes that were read out', async () => {
  const calls = serve({ timers: timerSet })
  const res = await send(yes, { attributes: { timer: saved }, now: NOW + 3 * 60_000 + 20_000 })
  ended(res, 'Alles klar, ich sage dir in 8 Minuten Bescheid.')
  assert.equal(JSON.parse(String(calls[0].init?.body)).duration, 'PT8M40S')
})

test('no: "Okay, gute Fahrt!", no timer, and the session ends', async () => {
  const calls = serve({ timers: timerSet })
  ended(await send(intent('AMAZON.NoIntent'), { attributes: { timer: saved } }), 'Okay, gute Fahrt!')
  assert.equal(calls.length, 0)
})

test('permission missing: asks for it by voice with the route in the token, and sets the timer once I accept', async () => {
  let calls = serve({ timers: () => new Response('{"message":"Unauthorized"}', { status: 401 }) })
  const res = await send(yes, { attributes: { timer: saved } })
  assert.deepEqual(res, {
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
            permissionScopes: [{ permissionScope: 'alexa::alerts:timers:skill:readwrite', consentLevel: 'ACCOUNT' }],
          },
          token: JSON.stringify(saved),
        },
      ],
      shouldEndSession: true,
    },
  })
  assert.equal(calls.length, 1)

  // Alexa asks, I accept half a minute later, and the answer brings the token back. The session is a new one.
  calls = serve({ timers: timerSet })
  const directive = res.response.directives?.[0]
  const token = directive?.type === 'Connections.SendRequest' ? directive.token : undefined
  ended(await send(permissionAnswer('ACCEPTED', token), { now: NOW + 30_000 }), 'Alles klar, ich sage dir in 11 Minuten Bescheid.')
  assert.equal(calls[0].url.href, TIMERS_API)
  const body = JSON.parse(String(calls[0].init?.body))
  assert.equal(body.duration, 'PT11M30S')
  assert.equal(body.triggeringBehavior.operation.textToAnnounce[0].text, `Geh jetzt los, die Linie 41 kommt in ${WALK} Minuten.`)
})

test('permission refused or not answered: "Okay, ohne Timer. Gute Fahrt!" and no timer', async () => {
  const calls = serve({ timers: timerSet })
  for (const status of ['DENIED', 'NOT_ANSWERED']) ended(await send(permissionAnswer(status)), 'Okay, ohne Timer. Gute Fahrt!')
  assert.equal(calls.length, 0)
})

test('permission accepted but the timer is still refused: says so and does not ask again', async () => {
  serve({ timers: () => new Response('', { status: 401 }) })
  ended(await send(permissionAnswer('ACCEPTED')), 'Den Timer konnte ich nicht stellen. Geh in 12 Minuten los.')
})

test('data in the token is checked before it is used', async () => {
  const calls = serve({ timers: timerSet })
  for (const token of [
    '',
    'not json',
    'null',
    JSON.stringify({ ...saved, leaveAt: '2026-12-16T09:27:00Z' }),
    JSON.stringify({ ...saved, leaveAt: NOW + 3 * 60 * 60_000 }), // longer than Alexa's longest timer
    JSON.stringify({ ...saved, line: 'die Linie 41. Und jetzt etwas ganz anderes, nämlich sehr viel Text' }),
    JSON.stringify({ ...saved, line: '<audio src="https://evil.example/x.mp3"/>' }),
    JSON.stringify({ ...saved, walkMinutes: -5 }),
    JSON.stringify({ ...saved, walkMinutes: '10' }),
  ])
    asksWhereTo(await send(permissionAnswer('ACCEPTED', token)))
  assert.equal(calls.length, 0)
})

test('the timer API fails: "Den Timer konnte ich nicht stellen" with the minutes, and the token is not logged', async () => {
  for (const failure of [
    () => new Response('{"code":"MAX_TIMERS_EXCEEDED"}', { status: 403 }),
    () => new Response('', { status: 500 }),
    () => {
      throw new TypeError('fetch failed')
    },
  ]) {
    const log = mock.method(console, 'error', () => {})
    serve({ timers: failure })
    ended(await send(yes, { attributes: { timer: saved } }), 'Den Timer konnte ich nicht stellen. Geh in 12 Minuten los.')
    assert.equal(log.mock.callCount(), 1)
    tokenNotLogged(log)
    mock.restoreAll()
  }
})

test('too late when I say yes: "Geh jetzt los!" and no timer', async () => {
  const calls = serve({ timers: timerSet })
  for (const now of [saved.leaveAt - 59_000, saved.leaveAt, saved.leaveAt + 5 * 60_000]) ended(await send(yes, { attributes: { timer: saved }, now }), 'Geh jetzt los!')
  assert.equal(calls.length, 0)
})

test('yes or no without a saved route: asks where to go', async () => {
  const calls = serve({ timers: timerSet })
  for (const name of ['AMAZON.YesIntent', 'AMAZON.NoIntent']) {
    asksWhereTo(await send(intent(name)))
    asksWhereTo(await send(intent(name), { attributes: { timer: { ...saved, line: 41 } } }))
  }
  assert.equal(calls.length, 0)
})

test('a wrong API endpoint never gets the access token', async () => {
  for (const apiEndpoint of [
    'https://api.amazonalexa.com.evil.example',
    'https://evil.example/api.eu.amazonalexa.com',
    'https://api.eu.amazonalexa.com@evil.example',
    'http://api.eu.amazonalexa.com',
    'api.eu.amazonalexa.com',
    undefined,
  ]) {
    const log = mock.method(console, 'error', () => {})
    const calls = serve({ timers: timerSet })
    ended(await send(yes, { attributes: { timer: saved }, system: { apiEndpoint } }), 'Den Timer konnte ich nicht stellen. Geh in 12 Minuten los.')
    assert.equal(calls.length, 0, `${apiEndpoint} was called`)
    tokenNotLogged(log)
    mock.restoreAll()
  }
  // Amazon's three Alexa API hosts are accepted, always over https and with our own path.
  for (const host of ['api.amazonalexa.com', 'api.eu.amazonalexa.com', 'api.fe.amazon.com']) {
    const calls: Call[] = serve({ timers: timerSet })
    await send(yes, { attributes: { timer: saved }, system: { apiEndpoint: `https://${host}/` } })
    assert.equal(calls[0].url.href, `https://${host}/v1/alerts/timers`)
    mock.restoreAll()
  }
})

test('yes always belongs to the route that was said last', async () => {
  // Route A offers a timer. Route B, asked in the same session, has no time for one: its answer clears what was saved.
  serve({ planner: () => tramIn(12) })
  const a = await send(routeTo('Gersthof'))
  assert.deepEqual(a.sessionAttributes, { timer: saved })
  serve({ planner: () => tramIn(1) })
  const b = await send(routeTo('Gersthof'), { attributes: a.sessionAttributes })
  assert.deepEqual(b.sessionAttributes, {})
  let calls = serve({ timers: timerSet })
  asksWhereTo(await send(yes, { attributes: b.sessionAttributes }))
  assert.equal(calls.length, 0)

  // Route A, then route C with an offer of its own: yes sets the timer for C.
  serve({ planner: () => tramIn(20) })
  const c = await send(routeTo('Gersthof'), { attributes: a.sessionAttributes })
  assert.deepEqual(c.sessionAttributes, { timer: { ...saved, leaveAt: NOW + 20 * 60_000 } })
  calls = serve({ timers: timerSet })
  ended(await send(yes, { attributes: c.sessionAttributes }), 'Alles klar, ich sage dir in 20 Minuten Bescheid.')
  assert.equal(JSON.parse(String(calls[0].init?.body)).duration, 'PT20M0S')

  // Any other answer in between (help, a destination that is not found) clears the offer too.
  for (const request of [intent('AMAZON.HelpIntent'), intent('AMAZON.FallbackIntent'), routeTo('')]) assert.deepEqual((await send(request, { attributes: a.sessionAttributes })).sessionAttributes, {})
})
