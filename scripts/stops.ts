import { existsSync, writeFileSync } from 'node:fs'

// Saves the Wiener Linien stop names in the project, so that no question has to download the list.
// Runs before every build. If the download fails, the saved list stays.
const CSV = 'https://www.wienerlinien.at/ogd_realtime/doku/ogd/wienerlinien-ogd-haltestellen.csv'
const FILE = new URL('../lib/stops.json', import.meta.url)

try {
  const res = await fetch(CSV, { signal: AbortSignal.timeout(20_000) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  // Columns: DIVA;PlatformText;Municipality;MunicipalityID;Longitude;Latitude
  const stops = (await res.text())
    .trim()
    .split(/\r?\n/)
    .slice(1)
    .map((row) => row.split(';'))
    .map(([diva, name]) => [name, diva])
  if (stops.length < 1000 || !stops.every(([name, diva]) => name && /^\d+$/.test(diva))) throw new Error('unexpected content')
  writeFileSync(FILE, `[\n${stops.map((stop) => JSON.stringify(stop)).join(',\n')}\n]\n`)
  console.log(`Saved ${stops.length} stop names.`)
} catch (err) {
  if (!existsSync(FILE)) throw err
  console.warn('Could not refresh the stop list, keeping the saved one:', String(err))
}
