import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import { savedPlace } from '../lib/places.ts'
import { address, clock, route, type Config } from '../lib/route.ts'
import { house, leg, NOW, serve, slow, trip, type Call } from './helpers.ts'

// Its own config, so these sentences don't change when route.config.json does. NOW is 10:15, so with
// 10 walking minutes the planner is asked for departures from 10:25.
const config: Config = { stop: 'Scheibenbergstraße', diva: '60201202', walkMinutes: 10 }
const ask = async (ziel: string, now = NOW, arriveBy?: string) => {
  const answer = await route(ziel, now, config, arriveBy)
  // Alexa read "11 Uhr 38" as "11.38 Uhr achtunddreißig", so no clock time may have a digit next to "Uhr".
  assert.doesNotMatch(answer.text, /\d\s*Uhr|Uhr\s*\d/)
  return answer
}
/** A Vienna time on the test day, such as "13:22". */
const at = (time: string) => Date.parse(`2026-12-16T${time}:00+01:00`)

const NOT_FOUND = 'Das habe ich nicht gefunden. Sag mir am besten die Straße mit Hausnummer.'
const DOWN = 'Ich erreiche den Routenplaner gerade nicht. Versuch es gleich noch einmal.'

// The route from the spec: tram, S-Bahn, U-Bahn and a 4 minute walk.
const toGerngross = trip(
  leg('41', 'Wien Scheibenbergstraße', '10:30', 'Wien Gersthof (Gentzgasse)', '10:35'),
  leg('S45', 'Wien Gersthof', '10:41', 'Wien Ottakring S U', '10:46'),
  leg('U3', 'Wien Ottakring', '10:51', 'Wien Neubaugasse U', '11:00'),
  leg('', 'Wien Neubaugasse', '11:00', 'Wien, Mariahilfer Straße 42-48', '11:04'),
)
const SPOKEN =
  'Geh in 5 Minuten los. Nimm um zehn Uhr dreißig die Linie 41 bis Gersthof, dann die S45 bis Ottakring, dann die U3 bis Neubaugasse. Danach 4 Minuten zu Fuß. Du bist um elf Uhr vier dort.'
const tram = (dep = '10:30', arr = '10:35') => leg('41', 'Wien Scheibenbergstraße', dep, 'Wien Gersthof (Gentzgasse)', arr)

const exact = (trips: unknown) => ({ destination: { points: { point: { name: 'Wien, Irgendwo' } } }, trips })
const hit = (name: string, road: string, extra: object = {}) => ({
  name,
  category: 'shop',
  type: 'mall',
  lon: '16.3532275',
  lat: '48.2000845',
  address: { road, 'ISO3166-2-lvl4': 'AT-9' },
  ...extra,
})
const sentTo = (calls: Call[], host: string) => calls.filter((call) => call.url.hostname.includes(host))
const destination = ({ url }: Call) => [url.searchParams.get('type_destination'), url.searchParams.get('name_destination')]

afterEach(() => {
  mock.restoreAll()
  delete process.env.SAVED_PLACES
})

test('a stop name goes to the planner by its DIVA number, and never to Nominatim', async () => {
  const calls = serve({
    planner: () =>
      exact([
        trip(
          leg('41', 'Wien Scheibenbergstraße', '10:38', 'Wien Schottentor (Tiefgeschoß)', '10:59'),
          leg('U2', 'Wien Schottentor', '11:03', 'Wien Praterstern', '11:07'),
        ),
      ]),
  })
  const answer = await ask('praterstern')
  assert.equal(
    answer.text,
    'Zu Praterstern: Geh in 13 Minuten los. Nimm um zehn Uhr achtunddreißig die Linie 41 bis Schottentor, dann die U2 bis Praterstern. Du bist um elf Uhr sieben dort.',
  )
  assert.deepEqual(answer.timer, { leaveAt: NOW + 13 * 60_000, line: 'die Linie 41', walkMinutes: 10 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url.origin + calls[0].url.pathname, 'https://www.wienerlinien.at/ogd_routing/XML_TRIP_REQUEST2')
  assert.deepEqual(Object.fromEntries(calls[0].url.searchParams), {
    outputFormat: 'JSON',
    language: 'de',
    locationServerActive: '1',
    coordOutputFormat: 'WGS84[DD.ddddd]',
    type_origin: 'stopID',
    name_origin: '60201202',
    type_destination: 'stopID',
    name_destination: '60201040',
    itdDate: '20261216',
    itdTime: '1025', // now plus my walking minutes, in Vienna time
    itdTripDateTimeDepArr: 'dep',
    calcNumberOfTrips: '2',
  })
})

test('a shop name is looked up with Nominatim in Vienna, routed by its coordinates, and said with its street', async () => {
  const calls = serve({ nominatim: () => [hit('Gerngross', 'Mariahilfer Straße')], planner: () => exact([toGerngross]) })
  const answer = await ask('gerngross')
  assert.equal(answer.text, `Zu Gerngross, Mariahilfer Straße: ${SPOKEN}`)
  assert.deepEqual(answer.timer, { leaveAt: NOW + 5 * 60_000, line: 'die Linie 41', walkMinutes: 10 })

  const [lookup, planner] = calls
  assert.equal(lookup.url.origin + lookup.url.pathname, 'https://nominatim.openstreetmap.org/search')
  assert.deepEqual(Object.fromEntries(lookup.url.searchParams), {
    q: 'gerngross',
    format: 'jsonv2',
    countrycodes: 'at',
    viewbox: '16.18,48.33,16.58,48.11',
    bounded: '1',
    addressdetails: '1',
    'accept-language': 'de',
    limit: '5',
  })
  assert.match(new Headers(lookup.init?.headers).get('user-agent') ?? '', /^meine-route\/1\.0 \(\+https:\/\/\S+\)$/)
  assert.deepEqual(destination(planner), ['coord', '16.3532275:48.2000845:WGS84[DD.ddddd]'])

  // Asked again: the place comes from the cache, only the planner is asked.
  await ask('Gerngross')
  assert.equal(sentTo(calls, 'nominatim').length, 1)
  assert.equal(sentTo(calls, 'wienerlinien').length, 2)
})

test('Nominatim gets at most one request per second, also after a request that went out late', async () => {
  const calls = serve({ nominatim: () => [], planner: () => ({ destination: { points: null }, trips: null }) })
  await ask('erster laden')
  // The wait before the second request takes 200 ms too long, as timers do on a busy machine.
  const timeout = globalThis.setTimeout
  let late = 200
  mock.method(globalThis, 'setTimeout', (fn: () => void, ms = 0) => {
    const extra = late
    late = 0
    return timeout(fn, ms + extra)
  })
  await ask('zweiter laden')
  await ask('dritter laden')
  const [first, second, third] = sentTo(calls, 'nominatim')
  for (const gap of [second.at - first.at, third.at - second.at]) assert.ok(gap >= 990, `only ${gap} ms apart`)
})

test('an address goes to the planner only, and the house that fits is asked for again by its coordinates', async () => {
  const calls = serve({
    planner: (query) =>
      query.get('type_destination') === 'any'
        ? { destination: { points: [house('Mariahilfer Gürtel', '34 (GGUE.34(STAND))', '1060'), house('Mariahilfer Straße', '42-48')] }, trips: null }
        : exact([toGerngross]),
  })
  const answer = await ask('Mariahilfer Straße 42')
  assert.equal(answer.text, `Zu Mariahilfer Straße 42: ${SPOKEN}`)
  assert.equal(sentTo(calls, 'nominatim').length, 0)
  assert.deepEqual(calls.map(destination), [
    ['any', 'Wien, Mariahilfer Straße 42'],
    ['coord', '16.353372:48.199710:WGS84[DD.ddddd]'],
  ])
  assert.equal(calls[0].url.searchParams.get('anyObjFilter_destination'), '8') // addresses only
})

test('a house number said as a word is an address too', async () => {
  const calls = serve({ planner: () => ({ destination: { points: { point: house('Mariahilfer Straße', '42-48') } }, trips: [toGerngross] }) })
  const answer = await ask('mariahilfer straße zweiundvierzig')
  assert.equal(answer.text, `Zu Mariahilfer Straße 42: ${SPOKEN}`)
  // One exact match already comes with trips, so there is no second request.
  assert.deepEqual(calls.map(destination), [['any', 'Wien, mariahilfer straße 42']])
})

test('street and house number are told apart from place names', () => {
  assert.deepEqual(address('Mariahilfer Straße 42'), { street: 'Mariahilfer Straße', number: '42' })
  assert.deepEqual(address('neubaugasse zehn'), { street: 'neubaugasse', number: '10' })
  assert.deepEqual(address('währinger straße einhundertdreißig'), { street: 'währinger straße', number: '130' })
  assert.deepEqual(address('Thaliastraße eins'), { street: 'Thaliastraße', number: '1' })
  assert.deepEqual(address('hütteldorfer straße 81 b'), { street: 'hütteldorfer straße', number: '81b' })
  for (const place of ['Gerngross', 'Haus des Meeres', 'Zwölf Apostelkeller', '25hours Hotel', 'Café ein Kaffee'])
    assert.equal(address(place), undefined, place)
})

test('a house the planner only matches loosely is not guessed', async () => {
  // What the planner really answers for "Praterstraße 999": one "exact" match with trips, for Praterstraße 9.
  const calls = serve({ planner: () => ({ destination: { points: { point: house('Praterstraße', '9', '1020') } }, trips: [toGerngross] }) })
  assert.deepEqual(await ask('Praterstraße 999'), { text: NOT_FOUND, retry: true })
  assert.equal(calls.length, 1)

  for (const [asked, found] of [
    ['Hütteldorfer Straße 130', house('Hütteldorfer Straße', '2H (Stadthallenbad)', '1150')], // another house
    ['Hütteldorfer Straße 2', house('Hütteldorfer Straße', '2H (Stadthallenbad)', '1150')], // 2 is not 2H
    ['Linzer Straße 11', house('Linzer Straße', '11 Stg. 3', '3002', 'Purkersdorf bei Wien')], // not in Vienna
  ] as const) {
    serve({ planner: () => ({ destination: { points: [found] }, trips: null }) })
    assert.deepEqual(await ask(asked), { text: NOT_FOUND, retry: true }, asked)
  }
})

test('one street name in two districts is not guessed, several staircases of one house are fine', async () => {
  serve({ planner: () => ({ destination: { points: [house('Kirchengasse (Neubau)', '10'), house('Kirchengasse (Aspern)', '10', '1220')] }, trips: null }) })
  assert.deepEqual(await ask('Kirchengasse 10'), { text: NOT_FOUND, retry: true })

  const calls = serve({
    planner: (query) =>
      query.get('type_destination') === 'any'
        ? { destination: { points: [house('Hütteldorfer Straße', '81B/3', '1150'), house('Hütteldorfer Straße', '81B/1', '1150')] }, trips: null }
        : exact([toGerngross]),
  })
  assert.equal((await ask('hütteldorfer straße 81 b')).text, `Zu Hütteldorfer Straße 81b: ${SPOKEN}`)
  assert.equal(calls.length, 2)
})

test('several matches: a name that neither Nominatim nor the planner knows exactly is not guessed', async () => {
  // What the planner really answers for "Gerngross": a list of loose matches and no trips.
  const loose = ['Groß-Enzersdorf', 'Wien, Großjedlersdorf', 'Wien, Gernotgasse'].map((name) => ({
    name,
    anyType: 'stop',
    object: name.replace('Wien, ', ''),
    ref: { place: name.startsWith('Wien') ? 'Wien' : name, coords: '16.5,48.2' },
  }))
  const calls = serve({ nominatim: () => [], planner: () => ({ destination: { points: loose }, trips: null }) })
  assert.deepEqual(await ask('gerngroß kaufhaus'), { text: NOT_FOUND, retry: true })
  assert.equal(sentTo(calls, 'nominatim').length, 1)
  assert.deepEqual(sentTo(calls, 'wienerlinien').map(destination), [['any', 'Wien, gerngroß kaufhaus']])
})

test('two branches of one chain in different streets are not guessed', async () => {
  serve({ nominatim: () => [hit('Billa', 'Flotowgasse'), hit('Billa', 'Kürschnergasse')], planner: () => ({ destination: { points: null }, trips: null }) })
  assert.deepEqual(await ask('billa'), { text: NOT_FOUND, retry: true })
})

test('Nominatim results outside Vienna, whole streets and districts do not count', async () => {
  const calls = serve({
    nominatim: () => [
      hit('Shopping City', 'Vösendorfer Südring', { address: { road: 'Vösendorfer Südring', 'ISO3166-2-lvl4': 'AT-3' } }),
      hit('Shopping City', 'Shopping City', { category: 'highway', type: 'residential' }),
      hit('Shopping City', '', { category: 'boundary', type: 'administrative' }),
    ],
    planner: () => ({ destination: { points: null }, trips: null }),
  })
  assert.deepEqual(await ask('shopping city'), { text: NOT_FOUND, retry: true })
  assert.deepEqual(sentTo(calls, 'wienerlinien').map(destination), [['any', 'Wien, shopping city']])
})

test('a longer name counts if it contains every word that was asked for', async () => {
  serve({ nominatim: () => [hit('Zum Schwarzen Kameel', 'Bognergasse')], planner: () => exact([toGerngross]) })
  assert.equal((await ask('schwarzen kameel')).text, `Zu Zum Schwarzen Kameel, Bognergasse: ${SPOKEN}`)
})

test('nothing found: asks for a street with house number and keeps listening', async () => {
  serve({ nominatim: () => [], planner: () => ({ destination: { points: null }, trips: null }) })
  assert.deepEqual(await ask('xyzzy quatschladen'), { text: NOT_FOUND, retry: true })
})

test('if Nominatim finds nothing, a place the planner knows by exactly that name is used', async () => {
  const poi = (name: string) => ({ name: `Wien, ${name}`, anyType: 'poi', object: name, ref: { place: 'Wien', coords: '16.41,48.24' } })
  const calls = serve({
    nominatim: () => [],
    planner: (query) =>
      query.get('type_destination') === 'any' ? { destination: { points: [poi('Wolkenturm'), poi('Wolkenturmpark')] }, trips: null } : exact([toGerngross]),
  })
  assert.equal((await ask('wolkenturm')).text, `Zu Wolkenturm: ${SPOKEN}`)
  assert.deepEqual(sentTo(calls, 'wienerlinien').map(destination), [
    ['any', 'Wien, wolkenturm'],
    ['coord', '16.41:48.24:WGS84[DD.ddddd]'],
  ])
})

test('one leg, also when the planner sends single objects instead of lists', async () => {
  serve({ planner: () => exact({ legs: tram() }) })
  const answer = await ask('Gersthof')
  assert.equal(answer.text, 'Zu Gersthof: Geh in 5 Minuten los. Nimm um zehn Uhr dreißig die Linie 41 bis Gersthof. Du bist um zehn Uhr fünfunddreißig dort.')
  assert.deepEqual(answer.legs, ['Straßenbahn 41 | Wien Scheibenbergstraße 10:30 → Wien Gersthof (Gentzgasse) 10:35 | 5 min'])
})

test('a bus, a change at another stop, and a short walk at the end that is not worth mentioning', async () => {
  serve({
    planner: () =>
      exact([
        trip(
          leg('41', 'Wien Scheibenbergstraße', '10:45', 'Wien Türkenschanzplatz', '10:48'),
          leg('', 'Wien Türkenschanzplatz', '10:48', 'Wien Hardtgasse (Peter-Jordan-Straße)', '10:54'),
          leg('10A', 'Wien Hardtgasse (Peter-Jordan-Straße)', '11:00', 'Wien Gatterburggasse', '11:05'),
          leg('35A', 'Wien Gatterburggasse (Billrothstraße)', '11:08', 'Wien Neustift am Walde', '11:22'),
          leg('', 'Wien Neustift am Walde', '11:22', 'Wien, Rathstraße 1', '11:23'),
        ),
      ]),
  })
  assert.equal(
    (await ask('Neustift am Walde')).text,
    'Zu Neustift am Walde: Geh in 20 Minuten los. Nimm um zehn Uhr fünfundvierzig die Linie 41 bis Türkenschanzplatz, dann ab Hardtgasse den Bus 10A bis Gatterburggasse, dann den Bus 35A bis Neustift am Walde. Du bist um elf Uhr dreiundzwanzig dort.',
  )
})

test('a trip that starts with a walk to another stop: leave for the walk, and the timer knows when the bus comes', async () => {
  serve({
    planner: () =>
      exact([trip(leg('', 'Wien Scheibenbergstraße', '10:30', 'Wien Erndtgasse', '10:36'), leg('10A', 'Wien Erndtgasse', '10:38', 'Wien Heiligenstadt S U', '10:50'))]),
  })
  const answer = await ask('bahnhof heiligenstadt') // "Bhf. Heiligenstadt" in the stop list
  assert.equal(answer.text, 'Zu Bahnhof Heiligenstadt: Geh in 5 Minuten los. Nimm um zehn Uhr achtunddreißig ab Erndtgasse den Bus 10A bis Heiligenstadt. Du bist um zehn Uhr fünfzig dort.')
  assert.deepEqual(answer.timer, { leaveAt: NOW + 5 * 60_000, line: 'der Bus 10A', walkMinutes: 18 })
})

test('more than 4 vehicles: only the first two steps and the arrival time', async () => {
  serve({
    planner: () =>
      exact([
        trip(
          leg('41', 'Wien Scheibenbergstraße', '10:30', 'Wien Gersthof', '10:35'),
          leg('S45', 'Wien Gersthof', '10:41', 'Wien Hütteldorf', '10:56'),
          leg('U4', 'Wien Hütteldorf', '11:00', 'Wien Karlsplatz', '11:20'),
          leg('U1', 'Wien Karlsplatz', '11:23', 'Wien Reumannplatz', '11:30'),
          leg('66A', 'Wien Reumannplatz', '11:35', 'Wien Liesing', '12:00'),
        ),
      ]),
  })
  assert.equal(
    (await ask('Liesing')).text,
    'Zu Liesing: Geh in 5 Minuten los. Nimm um zehn Uhr dreißig die Linie 41 bis Gersthof, dann die S45 bis Hütteldorf. Danach steigst du noch 3 Mal um. Du bist um zwölf Uhr dort.',
  )
})

test('the earliest arrival wins, but within 3 minutes of it fewer changes win', async () => {
  const withChange = (arr: string) => trip(tram('10:30', '10:35'), leg('U6', 'Wien Gersthof', '10:40', 'Wien Westbahnhof', arr))
  const direct = (arr: string) => trip(leg('41', 'Wien Scheibenbergstraße', '10:32', 'Wien Westbahnhof', arr))
  const left = trip(leg('41', 'Wien Scheibenbergstraße', '10:22', 'Wien Westbahnhof', '10:40')) // before I can be at the stop

  serve({ planner: () => exact([left, withChange('11:04'), direct('11:07')]) })
  assert.match((await ask('Westbahnhof')).text, /Nimm um zehn Uhr zweiunddreißig die Linie 41 bis Westbahnhof\. Du bist um elf Uhr sieben dort\.$/)

  serve({ planner: () => exact([left, direct('11:08'), withChange('11:04')]) })
  assert.match((await ask('Westbahnhof')).text, /dann die U6 bis Westbahnhof\. Du bist um elf Uhr vier dort\.$/)
})

test('walking only', async () => {
  const onFoot = (n: number) => `Zu Gersthof: Zu Fuß bist du am schnellsten, etwa ${n} Minuten ab der Haltestelle Scheibenbergstraße.`
  // The planner's answer for a destination next to my stop: no trips, only how far the stop is.
  const near = { points: { point: { name: 'Wien, Irgendwo' } }, itdOdvAssignedStops: [{ stopID: '60200287', distanceTime: '7' }, { stopID: '60201202', distanceTime: '2' }] }
  serve({ planner: () => ({ destination: near, trips: null }) })
  assert.deepEqual(await ask('Gersthof'), { text: onFoot(2), found: 'Gersthof' })

  // A trip made of walking legs only.
  serve({ planner: () => exact([trip(leg('', 'Wien Scheibenbergstraße', '10:25', 'Wien Gersthof', '10:34'))]) })
  assert.deepEqual(await ask('Gersthof'), { text: onFoot(9), found: 'Gersthof' })

  // Walking 2 minutes from the stop beats a tram that arrives 10 minutes after I get there.
  serve({ planner: () => ({ destination: near, trips: [trip(tram())] }) })
  assert.deepEqual(await ask('Gersthof'), { text: onFoot(2), found: 'Gersthof' })
})

test('a time past midnight', async () => {
  const lateEvening = Date.parse('2026-12-16T22:50:00Z') // 23:50 in Vienna
  const calls = serve({ planner: () => exact([trip(leg('41', 'Wien Scheibenbergstraße', '00:05', 'Wien Schottentor', '00:30', '17.12.2026'))]) })
  const answer = await ask('Schottentor', lateEvening)
  assert.equal(answer.text, 'Zu Schottentor: Geh in 5 Minuten los. Nimm um null Uhr fünf die Linie 41 bis Schottentor. Du bist um null Uhr dreißig dort.')
  assert.equal(answer.timer?.leaveAt, lateEvening + 5 * 60_000)
  assert.deepEqual([calls[0].url.searchParams.get('itdDate'), calls[0].url.searchParams.get('itdTime')], ['20261217', '0000'])
})

test('summer time: Vienna is two hours ahead of UTC', async () => {
  const calls = serve({ planner: () => exact([trip(leg('41', 'Wien Scheibenbergstraße', '12:30', 'Wien Gersthof', '12:35', '01.07.2026'))]) })
  const answer = await ask('Gersthof', Date.parse('2026-07-01T10:15:00Z')) // 12:15 in Vienna
  assert.match(answer.text, /^Zu Gersthof: Geh in 5 Minuten los\. Nimm um zwölf Uhr dreißig /)
  assert.equal(calls[0].url.searchParams.get('itdTime'), '1225')
})

test('no time left: "Geh jetzt los!", and no timer below 2 minutes', async () => {
  serve({ planner: () => exact([trip(tram('10:25', '10:30'))]) })
  const now = await ask('Gersthof')
  assert.match(now.text, /^Zu Gersthof: Geh jetzt los! Nimm um zehn Uhr fünfundzwanzig /)
  assert.equal(now.timer, undefined)

  serve({ planner: () => exact([trip(tram('10:26', '10:31'))]) })
  const soon = await ask('Gersthof')
  assert.match(soon.text, /^Zu Gersthof: Geh in einer Minute los\. /)
  assert.equal(soon.timer, undefined)

  serve({ planner: () => exact([trip(tram('10:27', '10:32'))]) })
  assert.equal((await ask('Gersthof')).timer?.leaveAt, NOW + 2 * 60_000)
})

test('no route', async () => {
  serve({ planner: () => exact(null) })
  assert.deepEqual(await ask('Gersthof'), { text: 'Dafür finde ich gerade keine Verbindung.', found: 'Gersthof' })
})

test('a slow or broken service: an apology, within the time limits, and the destination is never logged', async () => {
  const log = mock.method(console, 'error', () => {})
  const quiet = (ziel: string) => assert.ok(!JSON.stringify(log.mock.calls.map((call) => call.arguments)).includes(ziel), 'the destination was logged')

  // The planner is too slow: 4 seconds at most.
  let limits = slow()
  serve({ planner: () => exact([toGerngross]) })
  assert.deepEqual(await ask('Gersthof'), { text: DOWN })
  assert.deepEqual(limits, [4000])
  quiet('Gersthof')
  mock.restoreAll()

  // The place lookup is too slow: 2.5 seconds at most, and the planner is not asked.
  mock.method(console, 'error', () => {})
  limits = slow()
  const calls = serve({ nominatim: () => [hit('Langsamladen', 'Gasse')], planner: () => exact([toGerngross]) })
  assert.deepEqual(await ask('langsamladen'), { text: DOWN })
  assert.deepEqual(limits, [2500])
  assert.equal(sentTo(calls, 'wienerlinien').length, 0)
  mock.restoreAll()

  // An error page, and an answer that is not JSON but repeats the destination.
  for (const broken of [new Response('Wartung', { status: 503 }), new Response('<html>Geheimziel 7</html>')]) {
    const errors = mock.method(console, 'error', () => {})
    serve({ planner: () => broken })
    assert.deepEqual(await ask('Geheimziel 7'), { text: DOWN })
    assert.equal(errors.mock.callCount(), 1)
    assert.ok(!JSON.stringify(errors.mock.calls[0].arguments).includes('Geheimziel'), 'the destination was logged')
    mock.restoreAll()
  }
})

test('clock times are said in words, each part once', () => {
  // The two times that Alexa read with the minutes twice, as "11.38 Uhr achtunddreißig" and "12.13 Uhr dreizehn".
  assert.equal(clock(at('11:38')), 'elf Uhr achtunddreißig')
  assert.equal(clock(at('12:13')), 'zwölf Uhr dreizehn')
  for (const [time, spoken] of [
    ['00:00', 'null Uhr'],
    ['00:05', 'null Uhr fünf'],
    ['01:01', 'ein Uhr eins'],
    ['07:16', 'sieben Uhr sechzehn'],
    ['10:30', 'zehn Uhr dreißig'],
    ['14:00', 'vierzehn Uhr'],
    ['17:47', 'siebzehn Uhr siebenundvierzig'],
    ['21:21', 'einundzwanzig Uhr einundzwanzig'],
    ['23:59', 'dreiundzwanzig Uhr neunundfünfzig'],
  ])
    assert.equal(clock(at(time)), spoken)
  // Every minute of a day: words only, and no word twice in a row.
  for (let minute = 0; minute < 1440; minute++) {
    const spoken = clock(at('00:00') + minute * 60_000)
    assert.match(spoken, /^[a-zäöüß]+ Uhr( [a-zäöüß]+)?$/)
  }
  assert.equal(clock(Date.parse('2026-07-01T10:38:00Z')), 'zwölf Uhr achtunddreißig') // summer time
})

// What the planner really answers when asked by arrival time: the last trips that are on time, and one that is late.
const toPraterstern = (dep: string, change: string, arr: string, date?: string) =>
  trip(
    leg('41', 'Wien Scheibenbergstraße', dep, 'Wien Schottentor (Tiefgeschoß)', change, date),
    leg('U2', 'Wien Schottentor', change, 'Wien Praterstern', arr, date),
  )
const byTwo = (date?: string) =>
  exact([toPraterstern('13:20', '13:41', '13:48', date), toPraterstern('13:32', '13:50', '13:54', date), toPraterstern('13:38', '13:59', '14:08', date)])
const BY_TWO = 'Nimm die Linie 41 bis Schottentor, dann die U2 bis Praterstern. Du bist um dreizehn Uhr vierundfünfzig dort.'

test('arrive by 14:00: the planner is asked by arrival time, and the latest connection that is still on time wins', async () => {
  const calls = serve({ planner: () => byTwo() })
  const answer = await ask('Praterstern', at('12:34'), '14:00')
  assert.equal(
    answer.text,
    `Zu Praterstern: Damit du um vierzehn Uhr dort bist, geh um dreizehn Uhr zweiundzwanzig los, also in 48 Minuten. ${BY_TWO}`,
  )
  // Leaving home is my walking minutes before the tram, and close enough for a timer.
  assert.deepEqual(answer.timer, { leaveAt: at('13:22'), line: 'die Linie 41', walkMinutes: 10 })
  assert.equal(calls.length, 1)
  const query = Object.fromEntries(calls[0].url.searchParams)
  assert.deepEqual(
    [query.type_origin, query.name_origin, query.itdDate, query.itdTime, query.itdTripDateTimeDepArr, query.calcNumberOfTrips],
    ['stopID', '60201202', '20261216', '1400', 'arr', '2'],
  )
})

test('arrive by 14:00, asked hours before: the time until leaving in hours, and no timer because Alexa allows 2 hours at most', async () => {
  serve({ planner: () => byTwo() })
  const answer = await ask('Praterstern', NOW, '14:00')
  assert.equal(
    answer.text,
    `Zu Praterstern: Damit du um vierzehn Uhr dort bist, geh um dreizehn Uhr zweiundzwanzig los, also in 3 Stunden und 7 Minuten. ${BY_TWO} Timer kann ich erst zwei Stunden vorher stellen.`,
  )
  assert.equal(answer.timer, undefined)

  // Exactly 2 hours before leaving a timer is possible, and a full hour is said without minutes.
  const twoHours = await ask('Praterstern', at('11:22'), '14:00')
  assert.match(twoHours.text, /, also in 2 Stunden\. Nimm .* dort\.$/)
  assert.equal(twoHours.timer?.leaveAt, at('13:22'))
  assert.match((await ask('Praterstern', at('12:21'), '14:00')).text, /, also in einer Stunde und einer Minute\. /)
})

test('arrive by a time that has already passed today: tomorrow, and the answer says so', async () => {
  const calls = serve({ planner: () => byTwo('17.12.2026') })
  const answer = await ask('Praterstern', at('15:00'), '14:00')
  assert.equal(
    answer.text,
    `Zu Praterstern: Damit du morgen um vierzehn Uhr dort bist, geh um dreizehn Uhr zweiundzwanzig los, also in 22 Stunden und 22 Minuten. ${BY_TWO} Timer kann ich erst zwei Stunden vorher stellen.`,
  )
  assert.deepEqual([calls[0].url.searchParams.get('itdDate'), calls[0].url.searchParams.get('itdTime')], ['20261217', '1400'])

  // Exactly now counts as passed.
  await ask('Praterstern', at('14:00'), '14:00')
  assert.equal(calls[1].url.searchParams.get('itdDate'), '20261217')
})

test('arrive by 14:00 when I have to leave this minute: "musst du jetzt sofort los", and no timer', async () => {
  serve({ planner: () => byTwo() })
  for (const now of [at('13:22'), at('13:21') + 30_000]) {
    const answer = await ask('Praterstern', now, '14:00')
    assert.equal(answer.text, `Zu Praterstern: Damit du um vierzehn Uhr dort bist, musst du jetzt sofort los. ${BY_TWO}`)
    assert.equal(answer.timer, undefined)
  }
  // One minute left: a time to leave, but still no timer.
  const soon = await ask('Praterstern', at('13:21'), '14:00')
  assert.match(soon.text, /geh um dreizehn Uhr zweiundzwanzig los, also in einer Minute\. /)
  assert.equal(soon.timer, undefined)
})

test('arrive by 14:00 when no connection that I can still reach is on time: says so', async () => {
  // At 13:40 I am at the stop at 13:50: the trams that are on time have left, and the next one is late.
  serve({ planner: () => byTwo() })
  assert.deepEqual(await ask('Praterstern', at('13:40'), '14:00'), {
    text: 'Zu Praterstern: Ich finde keine Verbindung, mit der du um vierzehn Uhr dort bist.',
    found: 'Praterstern',
  })
  serve({ planner: () => exact(null) })
  assert.deepEqual(await ask('Praterstern', at('12:34'), '14:00'), { text: 'Dafür finde ich gerade keine Verbindung.', found: 'Praterstern' })
})

test('arrive by 14:00 at an address: both planner requests ask by arrival time', async () => {
  const calls = serve({
    planner: (query) =>
      query.get('type_destination') === 'any'
        ? { destination: { points: [house('Mariahilfer Gürtel', '34', '1060'), house('Mariahilfer Straße', '42-48')] }, trips: null }
        : byTwo(),
  })
  assert.match((await ask('Mariahilfer Straße 42', at('12:34'), '14:00')).text, /^Zu Mariahilfer Straße 42: Damit du um vierzehn Uhr dort bist, /)
  assert.deepEqual(
    calls.map(({ url }) => [url.searchParams.get('itdTripDateTimeDepArr'), url.searchParams.get('itdTime')]),
    [
      ['arr', '1400'],
      ['arr', '1400'],
    ],
  )
})

// Saved places. Mama's real address is private and only in the environment variable SAVED_PLACES, so this one is invented.
const MAMA = 'Erfundene Gasse 3'
const NOT_SAVED = 'Diesen Ort habe ich nicht gespeichert.'
const gym = { points: { point: house('Dominikanerbastei', '15', '1010') } }
const logged = (log: { mock: { calls: { arguments: unknown[] }[] } }) => JSON.stringify(log.mock.calls.map((call) => call.arguments))

test('a saved place is matched by its whole name, whatever the case, with or without articles and "meine"', () => {
  process.env.SAVED_PLACES = JSON.stringify({ Mama: MAMA })
  for (const said of ['Gym', 'gym', 'GYM', 'dem Gym', 'zum Gym', 'nach dem Gym', 'ins Gym', 'mein Gym', 'Fitness', 'Fitnessstudio', 'fitness studio', 'Fitnesscenter', 'John Reed', 'Training', 'zum Training', 'dschim', 'Jim'])
    assert.deepEqual(savedPlace(said), { name: 'Gym', say: 'Zum Gym', address: 'Dominikanerbastei 15' }, said)
  for (const said of ['Mama', 'mama', 'meine Mama', 'meiner Mama', 'zur Mama', 'zu Mama', 'zu meiner Mama', 'die Mama', 'Mutter', 'meine Mutter', 'meiner Mutter', 'Mom'])
    assert.deepEqual(savedPlace(said), { name: 'Mama', say: 'Zur Mama', address: MAMA }, said)
  // Only the whole destination counts: a street or a shop that starts the same way is something else.
  for (const said of ['Mariahilfer Straße', 'Mama Liu', 'Mamamia', 'Gymnasium', 'Gymnasiumstraße 3', 'Jimmy', 'Trainingszentrum', 'Fitnessgasse', 'zum', ''])
    assert.equal(savedPlace(said), undefined, said)
})

test('"zum Gym": the saved address goes straight to the planner, never to Nominatim, and the answer starts with "Zum Gym"', async () => {
  const calls = serve({ planner: () => ({ destination: gym, trips: [toGerngross] }) })
  const names = ['zum Gym', 'dem Gym', 'Fitnessstudio', 'john reed', 'dschim']
  for (const said of names) {
    const answer = await ask(said)
    assert.equal(answer.text, `Zum Gym: ${SPOKEN}`, said)
    assert.equal(answer.found, 'Gym')
    assert.deepEqual(answer.timer, { leaveAt: NOW + 5 * 60_000, line: 'die Linie 41', walkMinutes: 10 })
  }
  // serve() has no answer for Nominatim, so every request went to the planner, as an address.
  assert.deepEqual(calls.map(destination), names.map(() => ['any', 'Wien, Dominikanerbastei 15']))
  assert.equal(calls[0].url.searchParams.get('anyObjFilter_destination'), '8')
})

test('"zur Mama": the address comes from SAVED_PLACES, for a route from now and for one by arrival time', async () => {
  process.env.SAVED_PLACES = JSON.stringify({ Mama: MAMA })
  const calls = serve({
    planner: (query) => ({
      destination: { points: { point: house('Erfundene Gasse', '3') } },
      trips: query.get('itdTripDateTimeDepArr') === 'arr' ? byTwo().trips : [toGerngross],
    }),
  })
  assert.equal((await ask('meiner Mama')).text, `Zur Mama: ${SPOKEN}`)
  // Written with postcode and city, as on an envelope: only street and house number are asked for.
  process.env.SAVED_PLACES = JSON.stringify({ Mama: `${MAMA}, 1020 Wien` })
  const answer = await ask('zur Mama', at('12:34'), '14:00')
  assert.equal(answer.text, `Zur Mama: Damit du um vierzehn Uhr dort bist, geh um dreizehn Uhr zweiundzwanzig los, also in 48 Minuten. ${BY_TWO}`)
  assert.equal(answer.found, 'Mama')
  assert.deepEqual(answer.timer, { leaveAt: at('13:22'), line: 'die Linie 41', walkMinutes: 10 })
  assert.deepEqual(calls.map(destination), [
    ['any', `Wien, ${MAMA}`],
    ['any', `Wien, ${MAMA}`],
  ])
  assert.deepEqual(calls.map(({ url }) => url.searchParams.get('itdTripDateTimeDepArr')), ['dep', 'arr'])
})

test('the saved name also starts the walking answer and the too-late answer', async () => {
  serve({ planner: () => ({ destination: { ...gym, itdOdvAssignedStops: [{ stopID: '60201202', distanceTime: '2' }] }, trips: null }) })
  assert.deepEqual(await ask('Gym'), { text: 'Zum Gym: Zu Fuß bist du am schnellsten, etwa 2 Minuten ab der Haltestelle Scheibenbergstraße.', found: 'Gym' })
  serve({ planner: () => ({ destination: gym, trips: byTwo().trips }) })
  assert.deepEqual(await ask('Gym', at('13:40'), '14:00'), { text: 'Zum Gym: Ich finde keine Verbindung, mit der du um vierzehn Uhr dort bist.', found: 'Gym' })
})

test('SAVED_PLACES missing or broken: "Diesen Ort habe ich nicht gespeichert." without any request, and everything else still works', async () => {
  const log = mock.method(console, 'error', () => {})
  const calls = serve({ planner: () => ({ destination: gym, trips: [toGerngross] }) })
  for (const value of [undefined, '', '{', 'null', '[]', '7', `"${MAMA}"`, '{"Mama":3}', '{"Mama":""}', `{"Papa":"${MAMA}"}`, `{"Mama":"${MAMA}"`]) {
    if (value === undefined) delete process.env.SAVED_PLACES
    else process.env.SAVED_PLACES = value
    assert.deepEqual(await ask('zur Mama'), { text: NOT_SAVED }, value)
    assert.deepEqual(await ask('meiner Mutter', NOW, '14:00'), { text: NOT_SAVED }, value)
    assert.equal(calls.length, 0, value)
  }
  assert.ok(!logged(log).includes('Erfundene'), 'the content of SAVED_PLACES was logged')
  // Still broken: the place from the file and an ordinary stop work as before.
  assert.equal((await ask('zum Gym')).text, `Zum Gym: ${SPOKEN}`)
  assert.match((await ask('Gersthof')).text, /^Zu Gersthof: /)
})

test('the planner fails for a saved place: the usual apology, and the saved address is not logged', async () => {
  process.env.SAVED_PLACES = JSON.stringify({ Mama: MAMA })
  const log = mock.method(console, 'error', () => {})
  const calls = serve({ planner: () => new Response(`<html>${MAMA}</html>`) })
  assert.deepEqual(await ask('zur Mama'), { text: DOWN })
  assert.deepEqual(calls.map(destination), [['any', `Wien, ${MAMA}`]])
  assert.ok(!logged(log).includes('Erfundene'), 'the saved address was logged')
})

test('a saved address without a house number is still searched with the planner only', async () => {
  process.env.SAVED_PLACES = JSON.stringify({ Mama: 'Erfundene Gasse' })
  const calls = serve({ planner: () => ({ destination: { points: null }, trips: null }) })
  assert.deepEqual(await ask('zur Mama'), { text: NOT_FOUND, retry: true })
  assert.deepEqual(calls.map(destination), [['any', 'Wien, Erfundene Gasse']])
})

test('a name that only starts like a saved place still goes to the place search', async () => {
  process.env.SAVED_PLACES = JSON.stringify({ Mama: MAMA })
  const calls = serve({ nominatim: () => [], planner: () => ({ destination: { points: null }, trips: null }) })
  for (const ziel of ['Mama Liu', 'Gymnasium']) assert.deepEqual(await ask(ziel), { text: NOT_FOUND, retry: true }, ziel)
  assert.deepEqual(sentTo(calls, 'nominatim').map(({ url }) => url.searchParams.get('q')), ['Mama Liu', 'Gymnasium'])
})
