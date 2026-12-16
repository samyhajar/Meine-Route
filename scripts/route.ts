import { route } from '../lib/route.ts'

// npm run route -- "Gerngross"
// Prints what Alexa would say right now, with the place that was found and the raw legs, to compare with WienMobil.
const ziel = process.argv.slice(2).join(' ')
if (!ziel) throw new Error('Usage: npm run route -- "Gerngross"')
const { text, found, legs = [], timer } = await route(ziel)
console.log(`Gefragt:  ${ziel}`)
console.log(`Gefunden: ${found ?? '-'}`)
for (const leg of legs) console.log(`  ${leg}`)
console.log(`Alexa:    ${text}${timer ? ' Soll ich dir einen Timer stellen?' : ''}`)
