import { route } from '../lib/route.ts'

// npm run route -- "Gerngross"         what Alexa would say right now
// npm run route -- "Gerngross" 14:00   ... to be there by 14:00
// Prints the place that was found and the raw legs too, to compare with WienMobil.
const args = process.argv.slice(2)
const by = /^\d\d:\d\d$/.test(args.at(-1) ?? '') ? args.pop() : undefined
const ziel = args.join(' ')
if (!ziel) throw new Error('Usage: npm run route -- "Gerngross" [14:00]')
const { text, found, legs = [], timer } = await route(ziel, undefined, undefined, by)
console.log(`Gefragt:  ${ziel}${by ? `, an um ${by}` : ''}`)
console.log(`Gefunden: ${found ?? '-'}`)
for (const leg of legs) console.log(`  ${leg}`)
console.log(`Alexa:    ${text}${timer ? ' Soll ich dir Timer stellen?' : ''}`)
