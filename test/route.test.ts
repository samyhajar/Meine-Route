import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import { address, route, type Config } from '../lib/route.ts'
import { leg, NOW, serve, slow, trip, type Call } from './helpers.ts'

// Its own config, so these sentences don't change when route.config.json does. NOW is 10:15, so with
// 10 walking minutes the planner is asked for departures from 10:25.
const config: Config = { stop: 'Scheibenbergstraße', diva: '60201202', walkMinutes: 10 }
const ask = (ziel: string, now = NOW) => route(ziel, now, config)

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
  'Geh in 5 Minuten los. Nimm um 10 Uhr 30 die Linie 41 bis Gersthof, dann die S45 bis Ottakring, dann die U3 bis Neubaugasse. Danach 4 Minuten zu Fuß. Du bist um 11 Uhr 4 dort.'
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
const house = (street: string, buildingNumber: string, postcode = '1070', place = 'Wien') => ({
  name: `${place}, ${street}  ${buildingNumber}`,
  anyType: 'singlehouse',
  object: `${street} `,
  street: `${street} `,
  buildingNumber,
  postcode,
  ref: { place, coords: '16.353372,48.199710' },
})
const sentTo = (calls: Call[], host: string) => calls.filter((call) => call.url.hostname.includes(host))
const destination = ({ url }: Call) => [url.searchParams.get('type_destination'), url.searchParams.get('name_destination')]

afterEach(() => mock.restoreAll())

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
    'Zu Praterstern: Geh in 13 Minuten los. Nimm um 10 Uhr 38 die Linie 41 bis Schottentor, dann die U2 bis Praterstern. Du bist um 11 Uhr 7 dort.',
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

test('Nominatim gets at most one request per second', async () => {
  const calls = serve({ nominatim: () => [], planner: () => ({ destination: { points: null }, trips: null }) })
  await ask('erster laden')
  await ask('zweiter laden')
  const [first, second] = sentTo(calls, 'nominatim')
  assert.ok(second.at - first.at >= 990, `only ${second.at - first.at} ms apart`)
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
  assert.equal(answer.text, 'Zu Gersthof: Geh in 5 Minuten los. Nimm um 10 Uhr 30 die Linie 41 bis Gersthof. Du bist um 10 Uhr 35 dort.')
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
    'Zu Neustift am Walde: Geh in 20 Minuten los. Nimm um 10 Uhr 45 die Linie 41 bis Türkenschanzplatz, dann ab Hardtgasse den Bus 10A bis Gatterburggasse, dann den Bus 35A bis Neustift am Walde. Du bist um 11 Uhr 23 dort.',
  )
})

test('a trip that starts with a walk to another stop: leave for the walk, and the timer knows when the bus comes', async () => {
  serve({
    planner: () =>
      exact([trip(leg('', 'Wien Scheibenbergstraße', '10:30', 'Wien Erndtgasse', '10:36'), leg('10A', 'Wien Erndtgasse', '10:38', 'Wien Heiligenstadt S U', '10:50'))]),
  })
  const answer = await ask('bahnhof heiligenstadt') // "Bhf. Heiligenstadt" in the stop list
  assert.equal(answer.text, 'Zu Bahnhof Heiligenstadt: Geh in 5 Minuten los. Nimm um 10 Uhr 38 ab Erndtgasse den Bus 10A bis Heiligenstadt. Du bist um 10 Uhr 50 dort.')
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
    'Zu Liesing: Geh in 5 Minuten los. Nimm um 10 Uhr 30 die Linie 41 bis Gersthof, dann die S45 bis Hütteldorf. Danach steigst du noch 3 Mal um. Du bist um 12 Uhr dort.',
  )
})

test('the earliest arrival wins, but within 3 minutes of it fewer changes win', async () => {
  const withChange = (arr: string) => trip(tram('10:30', '10:35'), leg('U6', 'Wien Gersthof', '10:40', 'Wien Westbahnhof', arr))
  const direct = (arr: string) => trip(leg('41', 'Wien Scheibenbergstraße', '10:32', 'Wien Westbahnhof', arr))
  const left = trip(leg('41', 'Wien Scheibenbergstraße', '10:22', 'Wien Westbahnhof', '10:40')) // before I can be at the stop

  serve({ planner: () => exact([left, withChange('11:04'), direct('11:07')]) })
  assert.match((await ask('Westbahnhof')).text, /Nimm um 10 Uhr 32 die Linie 41 bis Westbahnhof\. Du bist um 11 Uhr 7 dort\.$/)

  serve({ planner: () => exact([left, direct('11:08'), withChange('11:04')]) })
  assert.match((await ask('Westbahnhof')).text, /dann die U6 bis Westbahnhof\. Du bist um 11 Uhr 4 dort\.$/)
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
  assert.equal(answer.text, 'Zu Schottentor: Geh in 5 Minuten los. Nimm um 0 Uhr 5 die Linie 41 bis Schottentor. Du bist um 0 Uhr 30 dort.')
  assert.equal(answer.timer?.leaveAt, lateEvening + 5 * 60_000)
  assert.deepEqual([calls[0].url.searchParams.get('itdDate'), calls[0].url.searchParams.get('itdTime')], ['20261217', '0000'])
})

test('summer time: Vienna is two hours ahead of UTC', async () => {
  const calls = serve({ planner: () => exact([trip(leg('41', 'Wien Scheibenbergstraße', '12:30', 'Wien Gersthof', '12:35', '01.07.2026'))]) })
  const answer = await ask('Gersthof', Date.parse('2026-07-01T10:15:00Z')) // 12:15 in Vienna
  assert.match(answer.text, /^Zu Gersthof: Geh in 5 Minuten los\. Nimm um 12 Uhr 30 /)
  assert.equal(calls[0].url.searchParams.get('itdTime'), '1225')
})

test('no time left: "Geh jetzt los!", and no timer below 2 minutes', async () => {
  serve({ planner: () => exact([trip(tram('10:25', '10:30'))]) })
  const now = await ask('Gersthof')
  assert.match(now.text, /^Zu Gersthof: Geh jetzt los! Nimm um 10 Uhr 25 /)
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
