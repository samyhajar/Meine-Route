import { mock } from 'node:test'

/** 10:15 in Vienna on 16.12.2026. */
export const NOW = Date.parse('2026-12-16T09:15:00Z')
export const TODAY = '16.12.2026'

const product = (line: string) =>
  !line ? 'Fussweg' : line.startsWith('U') ? 'U-Bahn' : line.startsWith('S') ? 'S-Bahn' : /[A-Z]$/.test(line) ? 'Stadtbus' : 'Straßenbahn'
const toMinutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3))

/** One leg as the planner sends it. An empty `line` is a walk. Times are Vienna times such as "10:30". */
export function leg(line: string, from: string, dep: string, to: string, arr: string, date = TODAY) {
  const point = (name: string, time: string) => ({ name, dateTime: { date, time, rtDate: date, rtTime: time } })
  return {
    timeMinute: String((toMinutes(arr) - toMinutes(dep) + 1440) % 1440),
    points: [point(from, dep), point(to, arr)],
    mode: { name: line && `${product(line)} ${line}`, number: line, product: product(line) },
  }
}
export const trip = (...legs: object[]) => ({ legs })

/** "10:27" in Vienna, `minutes` after NOW. */
export const later = (minutes: number) =>
  new Intl.DateTimeFormat('de-AT', { timeZone: 'Europe/Vienna', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(
    NOW + minutes * 60_000,
  )

/** One address as the planner's search sends it. */
export const house = (street: string, buildingNumber: string, postcode = '1070', place = 'Wien') => ({
  name: `${place}, ${street}  ${buildingNumber}`,
  anyType: 'singlehouse',
  object: `${street} `,
  street: `${street} `,
  buildingNumber,
  postcode,
  ref: { place, coords: '16.353372,48.199710' },
})

export type Call = { url: URL; init?: RequestInit; at: number }
type Answers = {
  planner?: (query: URLSearchParams) => unknown
  nominatim?: (query: URLSearchParams) => unknown
  timers?: (init: RequestInit) => Response
}

/** Replaces `fetch` with canned answers for the three services and returns the list of requests that were made. */
export function serve(answers: Answers): Call[] {
  const calls: Call[] = []
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    calls.push({ url, init, at: Date.now() })
    init?.signal?.throwIfAborted() // a service that is too slow
    if (url.pathname === '/v1/alerts/timers' && answers.timers) return answers.timers(init!)
    const answer =
      url.hostname === 'www.wienerlinien.at' ? answers.planner : url.hostname === 'nominatim.openstreetmap.org' ? answers.nominatim : undefined
    if (!answer) throw new Error(`Unexpected request to ${url.hostname}`)
    const body = answer(url.searchParams)
    return body instanceof Response ? body : Response.json(body)
  })
  return calls
}

/** Makes every time limit run out at once and returns the limits that were asked for. */
export function slow(): number[] {
  const limits: number[] = []
  mock.method(AbortSignal, 'timeout', (ms: number) => {
    limits.push(ms)
    return AbortSignal.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
  })
  return limits
}
