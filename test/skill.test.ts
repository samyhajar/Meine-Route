import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import type { RequestEnvelope } from 'ask-sdk-model'
import config from '../route.config.json' with { type: 'json' }
import { handle } from '../lib/skill.ts'
import { house, later, leg, NOW, serve, trip, type Call } from './helpers.ts'

const WALK = config.walkMinutes
const HINT = 'Wohin möchtest du? Sag zum Beispiel: nach Gerngross.'
const OFFER = 'Soll ich dir Timer stellen?'
const BEFORE = 'Wie viele Minuten vorher soll ich dich zuerst erinnern?'
const WHEN = 'Wann musst du dort sein?'
const WHEN_HINT = 'Wann musst du dort sein? Sag zum Beispiel: um vierzehn Uhr.'
const WHERE = 'Wohin musst du? Sag zum Beispiel: nach Gerngross.'
const AT_ONCE = 'Du musst jetzt sofort los.'
const NO_TIMER = 'Den Timer konnte ich nicht stellen. Geh in 12 Minuten los.'
const TOKEN = 'secret-api-access-token'
const TIMERS_API = 'https://api.eu.amazonalexa.com/v1/alerts/timers'

type Sent = Awaited<ReturnType<typeof handle>>
const ssml = (text: string) => ({ type: 'SSML', ssml: `<speak>${text}</speak>` })
const intent = (name: string, slots?: object) => ({ type: 'IntentRequest', intent: { name, slots } })
const routeTo = (ziel?: string) => intent('RouteIntent', { ziel: { name: 'ziel', value: ziel } })
const send = async (request: object, { attributes = {}, system = {}, now = NOW }: { attributes?: object; system?: object; now?: number } = {}) => {
  const res = await handle(
    {
      version: '1.0',
      session: { attributes },
      context: { System: { apiEndpoint: 'https://api.eu.amazonalexa.com', apiAccessToken: TOKEN, ...system } },
      request,
    } as unknown as RequestEnvelope,
    now,
  )
  // Alexa read "11 Uhr 38" as "11.38 Uhr achtunddreißig", so nothing she says may have a digit next to "Uhr".
  assert.doesNotMatch(JSON.stringify(res.response), /\d\s*Uhr|Uhr\s*\d/)
  return res
}

// The spoken clock time `minutes` after NOW (10:15 in Vienna). Written out, not computed: this is what Alexa must say.
const UHR: Record<string, string> = {
  '10:25': 'zehn Uhr fünfundzwanzig',
  '10:26': 'zehn Uhr sechsundzwanzig',
  '10:30': 'zehn Uhr dreißig',
  '10:31': 'zehn Uhr einunddreißig',
  '10:37': 'zehn Uhr siebenunddreißig',
  '10:42': 'zehn Uhr zweiundvierzig',
}
const uhr = (minutes: number) => UHR[later(minutes)] ?? assert.fail(`no spoken form for ${later(minutes)}`)
/** A Vienna time on the test day, such as "13:22". */
const at = (time: string) => Date.parse(`2026-12-16T${time}:00+01:00`)
// The planner's answer: one tram that I have to leave for in `leaveIn` minutes.
const tramIn = (leaveIn: number) => ({
  destination: { points: { point: { name: 'Wien, Gersthof' } } },
  trips: [trip(leg('41', `Wien ${config.stop}`, later(leaveIn + WALK), 'Wien Gersthof (Gentzgasse)', later(leaveIn + WALK + 5)))],
})
const routeText = (leave: string, leaveIn: number, to = 'Zu Gersthof') =>
  `${to}: ${leave} Nimm um ${uhr(leaveIn + WALK)} die Linie 41 bis Gersthof. Du bist um ${uhr(leaveIn + WALK + 5)} dort.`

// What the skill saves with a timer offer: leave in 12 minutes, at 10:27, for the 41.
const saved = { leaveAt: NOW + 12 * 60_000, line: 'die Linie 41', walkMinutes: WALK }
const offered = { timer: saved } // after the route: "Soll ich dir Timer stellen?"
const asked = { timer: saved, asked: true } // after yes: "Wie viele Minuten vorher ...?"
const timerSet = () => Response.json({ id: 'timer-1', status: 'ON' })
const yes = intent('AMAZON.YesIntent')
const no = intent('AMAZON.NoIntent')
/** The answer to "how many minutes before": a number, or a phrase that the model resolves to minutes. */
const before = (minuten?: string, phrase?: { id?: string }) =>
  intent('HeadsUpIntent', {
    minuten: { name: 'minuten', value: minuten },
    vorlauf: {
      name: 'vorlauf',
      ...(phrase && {
        value: 'gesagt',
        resolutions: {
          resolutionsPerAuthority: [
            phrase.id === undefined
              ? { authority: 'VORLAUF', status: { code: 'ER_SUCCESS_NO_MATCH' } }
              : { authority: 'VORLAUF', status: { code: 'ER_SUCCESS_MATCH' }, values: [{ value: { name: 'gesagt', id: phrase.id } }] },
          ],
        },
      }),
    },
  })
const permissionAnswer = (status: string, token = JSON.stringify({ ...saved, before: 10 })) => ({
  type: 'Connections.Response',
  name: 'AskFor',
  status: { code: '200', message: 'OK' },
  token,
  payload: { permissionScopes: [{ permissionScope: 'alexa::alerts:timers:skill:readwrite', consentLevel: 'ACCOUNT' }], status },
})

// One timer as the Timers API gets it.
const timer = (duration: string, timerLabel: string, text: string) => ({
  duration,
  timerLabel,
  creationBehavior: { displayExperience: { visibility: 'VISIBLE' } },
  triggeringBehavior: {
    operation: { type: 'ANNOUNCE', textToAnnounce: [{ locale: 'de-DE', text }] },
    notificationConfig: { playAudible: false },
  },
})
const leaveNow = (duration: string) => timer(duration, 'Jetzt losgehen', `Geh jetzt los, die Linie 41 kommt in ${WALK} Minuten.`)
const headsUp = (duration: string, minutes: number) => timer(duration, `In ${minutes} Minuten losgehen`, `In ${minutes} Minuten musst du los.`)
const timers = (calls: Call[]) => calls.map((call) => JSON.parse(String(call.init?.body)))
const ONLY_LEAVING = 'Okay, ich erinnere dich um zehn Uhr siebenundzwanzig, wenn du los musst.'

const ended = (res: Sent, text: string) => {
  assert.deepEqual(res.response.outputSpeech, ssml(text))
  assert.equal(res.response.shouldEndSession, true)
  assert.equal(res.response.reprompt, undefined)
  assert.deepEqual(res.sessionAttributes, {})
}
/** A question that keeps the session open and saves `attributes` for the answer. */
const asks = (res: Sent, text: string, attributes: object, reprompt = text) => {
  assert.deepEqual(res.response.outputSpeech, ssml(text))
  assert.deepEqual(res.response.reprompt?.outputSpeech, ssml(reprompt))
  assert.equal(res.response.shouldEndSession, false)
  assert.deepEqual(res.sessionAttributes, attributes)
}
const asksWhereTo = (res: Sent) => asks(res, HINT, {})
const tokenNotLogged = (log: { mock: { calls: { arguments: unknown[] }[] } }) =>
  assert.ok(!JSON.stringify(log.mock.calls.map((call) => call.arguments)).includes(TOKEN), 'the access token was logged')

afterEach(() => {
  mock.restoreAll()
  delete process.env.SAVED_PLACES
})

for (const [name, request] of [
  ['LaunchRequest', { type: 'LaunchRequest' }],
  ['AMAZON.HelpIntent', intent('AMAZON.HelpIntent')],
  ['AMAZON.FallbackIntent', intent('AMAZON.FallbackIntent')],
  ['RouteIntent without a slot', intent('RouteIntent')],
  ['RouteIntent with an empty slot', routeTo('  ')],
  ['RouteIntent with a slot without a value', routeTo()],
  ['ArrivalIntent without a slot', intent('ArrivalIntent')],
  ['ArrivalTimeIntent without a slot', intent('ArrivalTimeIntent')],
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

test('RouteIntent says the route, offers timers, keeps the session open and saves the exact leaving time', async () => {
  serve({ planner: () => tramIn(12) })
  asks(await send(routeTo('Gersthof')), `${routeText('Geh in 12 Minuten los.', 12)} ${OFFER}`, offered, OFFER)
})

test('less than 2 minutes before leaving: the route without a timer offer, and the session ends', async () => {
  serve({ planner: () => tramIn(1) })
  ended(await send(routeTo('Gersthof')), routeText('Geh in einer Minute los.', 1))
  serve({ planner: () => tramIn(0) })
  ended(await send(routeTo('Gersthof')), routeText('Geh jetzt los!', 0))
})

test('a destination that is not found: asks for street and house number and keeps listening', async () => {
  serve({ planner: () => ({ destination: { points: null }, trips: null }) })
  asks(await send(routeTo('Nirgendwogasse 7')), 'Das habe ich nicht gefunden. Sag mir am besten die Straße mit Hausnummer.', {}, HINT)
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

test('yes: asks how many minutes before I want the first reminder, and sets no timer yet', async () => {
  const calls = serve({ timers: timerSet })
  asks(await send(yes, { attributes: offered }), BEFORE, asked)
  // Yes again is not a number: the question comes again.
  asks(await send(yes, { attributes: asked }), BEFORE, asked)
  assert.equal(calls.length, 0)
})

test('10 minutes before: two timers, one 10 minutes before leaving and one for leaving, confirmed in one sentence', async () => {
  const calls = serve({ timers: timerSet })
  const res = await send(before('10'), { attributes: asked })
  ended(res, 'Okay, ich erinnere dich um zehn Uhr siebzehn und dann um zehn Uhr siebenundzwanzig, wenn du los musst.')
  // I leave in 12 minutes: the first reminder comes in 2, announced in German with the real line and my walking minutes.
  assert.deepEqual(timers(calls), [leaveNow('PT12M0S'), headsUp('PT2M0S', 10)])
  for (const call of calls) {
    assert.equal(call.url.href, TIMERS_API)
    assert.equal(call.init?.method, 'POST')
    assert.deepEqual(call.init?.headers, { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' })
  }
})

test('the minutes can be a number, a number right after the offer, or a phrase such as "eine Viertelstunde"', async () => {
  const far = { ...saved, leaveAt: NOW + 40 * 60_000 } // leave at 10:55
  for (const [request, attributes, minutes, first] of [
    [before('10'), { timer: far, asked: true }, 10, 'zehn Uhr fünfundvierzig'],
    [before('10'), { timer: far }, 10, 'zehn Uhr fünfundvierzig'], // "zehn Minuten" instead of "ja"
    [before(undefined, { id: '15' }), { timer: far, asked: true }, 15, 'zehn Uhr vierzig'],
    [before('?', { id: '30' }), { timer: far, asked: true }, 30, 'zehn Uhr fünfundzwanzig'],
    [before('5', {}), { timer: far, asked: true }, 5, 'zehn Uhr fünfzig'], // a phrase the model does not know
  ] as const) {
    const calls = serve({ timers: timerSet })
    ended(await send(request, { attributes }), `Okay, ich erinnere dich um ${first} und dann um zehn Uhr fünfundfünfzig, wenn du los musst.`)
    assert.deepEqual(timers(calls), [leaveNow('PT40M0S'), headsUp(`PT${40 - minutes}M0S`, minutes)])
    mock.restoreAll()
  }
  const calls = serve({ timers: timerSet })
  await send(before('1'), { attributes: { timer: far, asked: true } })
  assert.deepEqual(timers(calls)[1], timer('PT39M0S', 'In 1 Minute losgehen', 'In 1 Minute musst du los.'))
})

test('"keine", "nur einen" or no to the minutes question: only the timer for leaving', async () => {
  for (const request of [before(undefined, { id: '0' }), before('0'), no]) {
    const calls = serve({ timers: timerSet })
    ended(await send(request, { attributes: asked }), ONLY_LEAVING)
    assert.deepEqual(timers(calls), [leaveNow('PT12M0S')])
    mock.restoreAll()
  }
})

test('as many minutes before as are left, or more: no first reminder, and Alexa says so', async () => {
  for (const minutes of ['12', '13', '30', '600']) {
    const calls = serve({ timers: timerSet })
    const res = await send(before(minutes), { attributes: asked })
    ended(res, 'Bis zum Losgehen sind es nur noch 12 Minuten. Ich erinnere dich deshalb nur um zehn Uhr siebenundzwanzig, wenn du los musst.')
    assert.deepEqual(timers(calls), [leaveNow('PT12M0S')])
    mock.restoreAll()
  }
  // One minute fewer than are left still gets its reminder.
  const calls = serve({ timers: timerSet })
  await send(before('11'), { attributes: asked })
  assert.deepEqual(timers(calls), [leaveNow('PT12M0S'), headsUp('PT1M0S', 11)])
})

test('minutes that are not understood: the question comes again, and no timer is set', async () => {
  const calls = serve({ timers: timerSet })
  for (const request of [before(), before('?'), before(''), before('-5'), before('2.5'), before('viele'), intent('HeadsUpIntent'), intent('AMAZON.FallbackIntent')])
    asks(await send(request, { attributes: asked }), BEFORE, asked)
  assert.equal(calls.length, 0)
})

test('a while after the route: both timers run until the saved times, not for the minutes that were read out', async () => {
  const calls = serve({ timers: timerSet })
  const res = await send(before('5'), { attributes: asked, now: NOW + 3 * 60_000 + 20_000 })
  ended(res, 'Okay, ich erinnere dich um zehn Uhr zweiundzwanzig und dann um zehn Uhr siebenundzwanzig, wenn du los musst.')
  assert.deepEqual(timers(calls), [leaveNow('PT8M40S'), headsUp('PT3M40S', 5)])
})

test('no to the offer: "Okay, gute Fahrt!", no timer, and the session ends', async () => {
  const calls = serve({ timers: timerSet })
  ended(await send(no, { attributes: offered }), 'Okay, gute Fahrt!')
  assert.equal(calls.length, 0)
})

test('permission missing: asks for it by voice with the route and the minutes in the token, and sets both timers once I accept', async () => {
  let calls = serve({ timers: () => new Response('{"message":"Unauthorized"}', { status: 401 }) })
  const res = await send(before('10'), { attributes: asked })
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
          token: JSON.stringify({ ...saved, before: 10 }),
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
  const done = await send(permissionAnswer('ACCEPTED', token), { now: NOW + 30_000 })
  ended(done, 'Okay, ich erinnere dich um zehn Uhr siebzehn und dann um zehn Uhr siebenundzwanzig, wenn du los musst.')
  assert.deepEqual(timers(calls), [leaveNow('PT11M30S'), headsUp('PT1M30S', 10)])
  assert.equal(calls[0].url.href, TIMERS_API)

  // A token without minutes, as after "keine": only the timer for leaving.
  calls = serve({ timers: timerSet })
  ended(await send(permissionAnswer('ACCEPTED', JSON.stringify(saved))), ONLY_LEAVING)
  assert.deepEqual(timers(calls), [leaveNow('PT12M0S')])
})

test('permission refused or not answered: "Okay, ohne Timer. Gute Fahrt!" and no timer', async () => {
  const calls = serve({ timers: timerSet })
  for (const status of ['DENIED', 'NOT_ANSWERED']) ended(await send(permissionAnswer(status)), 'Okay, ohne Timer. Gute Fahrt!')
  assert.equal(calls.length, 0)
})

test('permission accepted but the timer is still refused: says so and does not ask again', async () => {
  const calls = serve({ timers: () => new Response('', { status: 401 }) })
  ended(await send(permissionAnswer('ACCEPTED')), NO_TIMER)
  assert.equal(calls.length, 1)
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
    JSON.stringify({ ...saved, before: -1 }),
    JSON.stringify({ ...saved, before: 2.5 }),
    JSON.stringify({ ...saved, before: '10' }),
    JSON.stringify({ ...saved, before: 100_000 }),
  ])
    asksWhereTo(await send(permissionAnswer('ACCEPTED', token)))
  assert.equal(calls.length, 0)
})

test('the timer API fails: "Den Timer konnte ich nicht stellen" with the minutes, no second try, and the token is not logged', async () => {
  for (const failure of [
    () => new Response('{"code":"MAX_TIMERS_EXCEEDED"}', { status: 403 }),
    () => new Response('', { status: 500 }),
    () => {
      throw new TypeError('fetch failed')
    },
  ]) {
    const log = mock.method(console, 'error', () => {})
    const calls = serve({ timers: failure })
    ended(await send(before('10'), { attributes: asked }), NO_TIMER)
    assert.equal(calls.length, 1)
    assert.equal(log.mock.callCount(), 1)
    tokenNotLogged(log)
    mock.restoreAll()
  }
})

test('only the first reminder fails: the timer for leaving stays, and Alexa says which one is missing', async () => {
  const log = mock.method(console, 'error', () => {})
  let n = 0
  const calls = serve({ timers: () => (n++ ? new Response('', { status: 500 }) : timerSet()) })
  const res = await send(before('10'), { attributes: asked })
  ended(res, 'Die erste Erinnerung konnte ich nicht stellen. Ich erinnere dich um zehn Uhr siebenundzwanzig, wenn du los musst.')
  assert.equal(calls.length, 2)
  tokenNotLogged(log)
})

test('both timers share one time limit of 4 seconds', async () => {
  const limits: number[] = []
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  mock.method(AbortSignal, 'timeout', (ms: number) => (limits.push(ms), timeout(ms)))
  const calls = serve({ timers: timerSet })
  await send(before('10'), { attributes: asked })
  assert.deepEqual(limits, [4000])
  assert.equal(calls[0].init?.signal, calls[1].init?.signal)
})

test('less than a minute before leaving: "Du musst jetzt sofort los." and no timer', async () => {
  const calls = serve({ timers: timerSet })
  for (const now of [saved.leaveAt - 59_000, saved.leaveAt, saved.leaveAt + 5 * 60_000]) {
    ended(await send(yes, { attributes: offered, now }), AT_ONCE)
    ended(await send(before('10'), { attributes: asked, now }), AT_ONCE)
    ended(await send(no, { attributes: asked, now }), AT_ONCE)
    ended(await send(permissionAnswer('ACCEPTED'), { now }), AT_ONCE)
  }
  // A full minute is enough for the timer for leaving.
  await send(before('0'), { attributes: asked, now: saved.leaveAt - 60_000 })
  assert.deepEqual(timers(calls), [leaveNow('PT1M0S')])
})

test('yes, no or minutes without a saved route: asks where to go', async () => {
  const calls = serve({ timers: timerSet })
  for (const request of [yes, no, before('10')]) {
    asksWhereTo(await send(request))
    asksWhereTo(await send(request, { attributes: { timer: { ...saved, line: 41 }, asked: true } }))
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
    ended(await send(before('10'), { attributes: asked, system: { apiEndpoint } }), NO_TIMER)
    assert.equal(calls.length, 0, `${apiEndpoint} was called`)
    tokenNotLogged(log)
    mock.restoreAll()
  }
  // Amazon's three Alexa API hosts are accepted, always over https and with our own path.
  for (const host of ['api.amazonalexa.com', 'api.eu.amazonalexa.com', 'api.fe.amazon.com']) {
    const calls: Call[] = serve({ timers: timerSet })
    await send(before('10'), { attributes: asked, system: { apiEndpoint: `https://${host}/` } })
    assert.deepEqual(calls.map((call) => call.url.href), [`https://${host}/v1/alerts/timers`, `https://${host}/v1/alerts/timers`])
    mock.restoreAll()
  }
})

test('the timers always belong to the route that was said last', async () => {
  // Route A offers timers. Route B, asked in the same session, has no time for one: its answer clears what was saved.
  serve({ planner: () => tramIn(12) })
  const a = await send(routeTo('Gersthof'))
  assert.deepEqual(a.sessionAttributes, offered)
  serve({ planner: () => tramIn(1) })
  const b = await send(routeTo('Gersthof'), { attributes: a.sessionAttributes })
  assert.deepEqual(b.sessionAttributes, {})
  let calls = serve({ timers: timerSet })
  asksWhereTo(await send(yes, { attributes: b.sessionAttributes }))
  assert.equal(calls.length, 0)

  // Route A and its minutes question, then route C with an offer of its own: the minutes set the timers for C.
  const aAsked = await send(yes, { attributes: a.sessionAttributes })
  serve({ planner: () => tramIn(20) })
  const c = await send(routeTo('Gersthof'), { attributes: aAsked.sessionAttributes })
  const timerC = { ...saved, leaveAt: NOW + 20 * 60_000 }
  assert.deepEqual(c.sessionAttributes, { timer: timerC })
  const cAsked = await send(yes, { attributes: c.sessionAttributes })
  assert.deepEqual(cAsked.sessionAttributes, { timer: timerC, asked: true })
  calls = serve({ timers: timerSet })
  await send(before('10'), { attributes: cAsked.sessionAttributes })
  assert.deepEqual(timers(calls), [leaveNow('PT20M0S'), headsUp('PT10M0S', 10)])

  // Any other answer in between (help, a destination that is not found) clears the offer and the question.
  for (const attributes of [offered, asked])
    for (const request of [intent('AMAZON.HelpIntent'), routeTo(''), intent('AMAZON.StopIntent')])
      assert.deepEqual((await send(request, { attributes })).sessionAttributes, {})
  assert.deepEqual((await send(intent('AMAZON.FallbackIntent'), { attributes: offered })).sessionAttributes, {})
})

// Arrive by 14:00. What the planner answers by arrival time: the last tram that is on time, and one that is late.
const arriveAt = (ziel?: string) => intent('ArrivalIntent', { ziel: { name: 'ziel', value: ziel } })
const by = (zeit?: string) => intent('ArrivalTimeIntent', { zeit: { name: 'zeit', value: zeit } })
const toPraterstern = (dep: string, change: string, arr: string) =>
  trip(leg('41', `Wien ${config.stop}`, dep, 'Wien Schottentor (Tiefgeschoß)', change), leg('U2', 'Wien Schottentor', change, 'Wien Praterstern', arr))
const byTwo = () => ({
  destination: { points: { point: { name: 'Wien, Praterstern' } } },
  trips: [toPraterstern('13:32', '13:50', '13:54'), toPraterstern('13:38', '13:59', '14:08')],
})
const ARRIVAL_ROUTE =
  'Damit du um vierzehn Uhr dort bist, geh um dreizehn Uhr zweiundzwanzig los, also in 48 Minuten. Nimm die Linie 41 bis Schottentor, dann die U2 bis Praterstern. Du bist um dreizehn Uhr vierundfünfzig dort.'
const ARRIVAL = `Zu Praterstern: ${ARRIVAL_ROUTE}`
const leaveAt1322 = { leaveAt: at('13:22'), line: 'die Linie 41', walkMinutes: 10 }

test('arrive by 14:00: destination, then the time, then the route with when to leave, then two timers', async () => {
  let calls = serve({ planner: byTwo, timers: timerSet })
  const where = await send(arriveAt('Praterstern'), { now: at('12:34') })
  asks(where, WHEN, { ziel: 'Praterstern' }, WHEN_HINT)
  assert.equal(calls.length, 0)

  const route = await send(by('14:00'), { attributes: where.sessionAttributes, now: at('12:34') })
  asks(route, `${ARRIVAL} ${OFFER}`, { timer: leaveAt1322 }, OFFER)
  assert.equal(calls.length, 1)
  const query = calls[0].url.searchParams
  assert.deepEqual([query.get('itdTripDateTimeDepArr'), query.get('itdDate'), query.get('itdTime')], ['arr', '20261216', '1400'])

  const minutes = await send(yes, { attributes: route.sessionAttributes, now: at('12:34') + 20_000 })
  asks(minutes, BEFORE, { timer: leaveAt1322, asked: true })

  calls = serve({ timers: timerSet })
  const done = await send(before('10'), { attributes: minutes.sessionAttributes, now: at('12:35') })
  ended(done, 'Okay, ich erinnere dich um dreizehn Uhr zwölf und dann um dreizehn Uhr zweiundzwanzig, wenn du los musst.')
  assert.deepEqual(timers(calls), [leaveNow('PT47M0S'), headsUp('PT37M0S', 10)])
})

test('arrive by 14:00, the time first: asks where to, and the destination that follows is planned by arrival time', async () => {
  for (const destination of [routeTo('Praterstern'), arriveAt('Praterstern')]) {
    const calls = serve({ planner: byTwo })
    const when = await send(by('14:00'), { now: at('12:34') })
    asks(when, WHERE, { zeit: '14:00' })
    assert.equal(calls.length, 0)
    asks(await send(destination, { attributes: when.sessionAttributes, now: at('12:34') }), `${ARRIVAL} ${OFFER}`, { timer: leaveAt1322 }, OFFER)
    assert.equal(calls[0].url.searchParams.get('itdTripDateTimeDepArr'), 'arr')
    mock.restoreAll()
  }
})

test('a time that is not understood: asks again with an example and keeps the destination', async () => {
  const calls = serve({ planner: byTwo })
  const open = { ziel: 'Praterstern' }
  for (const request of [by(), by('?'), by('AF'), by('25:00'), by('14:60'), by('1400'), intent('AMAZON.FallbackIntent'), yes, no, before('14')])
    asks(await send(request, { attributes: open }), WHEN_HINT, open)
  assert.equal(calls.length, 0)
})

test('a destination that is not found keeps the arrival time for the next try', async () => {
  serve({ planner: () => ({ destination: { points: null }, trips: null }) })
  const res = await send(by('14:00'), { attributes: { ziel: 'Nirgendwogasse 7' }, now: at('12:34') })
  asks(res, 'Das habe ich nicht gefunden. Sag mir am besten die Straße mit Hausnummer.', { zeit: '14:00' }, HINT)
})

test('what was saved for the arrival dialog is checked before it is used', async () => {
  const calls = serve({ planner: byTwo })
  // Not a destination: the time is kept and the destination asked for.
  for (const ziel of [42, null, '', '   ', 'x'.repeat(201), ['Praterstern']]) asks(await send(by('14:00'), { attributes: { ziel } }), WHERE, { zeit: '14:00' })
  // Not a time: the destination gets the question for one, or without ArrivalIntent a route from now.
  for (const zeit of [1400, null, '14 Uhr', '99:99']) asks(await send(arriveAt('Praterstern'), { attributes: { zeit } }), WHEN, { ziel: 'Praterstern' }, WHEN_HINT)
  assert.equal(calls.length, 0)
  serve({ planner: () => tramIn(12) })
  await send(routeTo('Gersthof'), { attributes: { zeit: '99:99' } })
})

test('a new destination by arrival time replaces an open timer offer', async () => {
  asks(await send(arriveAt('Praterstern'), { attributes: asked }), WHEN, { ziel: 'Praterstern' }, WHEN_HINT)
})

// Saved places. Mama's real address is private and only in the environment variable SAVED_PLACES, so this one is invented.
const NOT_SAVED = 'Diesen Ort habe ich nicht gespeichert.'
const sentAsAddress = (calls: Call[]) => calls.map(({ url }) => [url.searchParams.get('type_destination'), url.searchParams.get('name_destination')])

test('"zum Gym" from now: the saved address is planned, said as "Zum Gym", with the timer offer', async () => {
  const calls = serve({ planner: () => ({ destination: { points: { point: house('Dominikanerbastei', '15', '1010') } }, trips: tramIn(12).trips }) })
  for (const ziel of ['Gym', 'dem Gym', 'Fitnessstudio']) asks(await send(routeTo(ziel)), `${routeText('Geh in 12 Minuten los.', 12, 'Zum Gym')} ${OFFER}`, offered, OFFER)
  assert.deepEqual(sentAsAddress(calls), Array(3).fill(['any', 'Wien, Dominikanerbastei 15']))
})

test('"zur Mama" by 14:00: the time question, then "Zur Mama" with when to leave, then two timers', async () => {
  process.env.SAVED_PLACES = JSON.stringify({ Mama: 'Erfundene Gasse 3' })
  let calls = serve({ planner: () => ({ ...byTwo(), destination: { points: { point: house('Erfundene Gasse', '3') } } }), timers: timerSet })
  const where = await send(arriveAt('meiner Mama'), { now: at('12:34') })
  asks(where, WHEN, { ziel: 'meiner Mama' }, WHEN_HINT)
  assert.equal(calls.length, 0)

  const route = await send(by('14:00'), { attributes: where.sessionAttributes, now: at('12:34') })
  asks(route, `Zur Mama: ${ARRIVAL_ROUTE} ${OFFER}`, { timer: leaveAt1322 }, OFFER)
  assert.deepEqual(sentAsAddress(calls), [['any', 'Wien, Erfundene Gasse 3']])
  assert.equal(calls[0].url.searchParams.get('itdTripDateTimeDepArr'), 'arr')

  const minutes = await send(yes, { attributes: route.sessionAttributes, now: at('12:34') + 20_000 })
  asks(minutes, BEFORE, { timer: leaveAt1322, asked: true })
  calls = serve({ timers: timerSet })
  const done = await send(before('10'), { attributes: minutes.sessionAttributes, now: at('12:35') })
  ended(done, 'Okay, ich erinnere dich um dreizehn Uhr zwölf und dann um dreizehn Uhr zweiundzwanzig, wenn du los musst.')
  assert.deepEqual(timers(calls), [leaveNow('PT47M0S'), headsUp('PT37M0S', 10)])
})

test('"zur Mama" without SAVED_PLACES: "Diesen Ort habe ich nicht gespeichert.", no request, and the session ends', async () => {
  const calls = serve({})
  ended(await send(routeTo('Mama')), NOT_SAVED)
  ended(await send(by('14:00'), { attributes: { ziel: 'meiner Mama' }, now: at('12:34') }), NOT_SAVED)
  assert.equal(calls.length, 0)
})
