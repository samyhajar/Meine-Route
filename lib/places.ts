// My saved places. Say one of the `names` and the route goes to `address`, a street with house number in Vienna.
// To change or remove a place, edit this list.
//
// An address that must stay out of the code has no `address` here. It comes from the environment variable
// SAVED_PLACES instead, as JSON by place name: {"Mama":"Beispielgasse 1"}
const PLACES: { name: string; say: string; names: string[]; address?: string }[] = [
  {
    name: 'Gym', // John Reed Fitness Wien Schwedenplatz, 1010 Wien
    say: 'Zum Gym',
    address: 'Dominikanerbastei 15',
    // The last four are what Alexa may hear for "Gym".
    names: ['gym', 'fitness', 'fitnessstudio', 'fitnesscenter', 'john reed', 'training', 'dschim', 'jim', 'gim', 'tschim'],
  },
  {
    name: 'Mama', // temporary, an Airbnb: remove this entry and SAVED_PLACES when the stay is over
    say: 'Zur Mama',
    names: ['mama', 'mutter', 'mom'],
  },
]

// "zum Gym", "nach dem Gym" and "meiner Mama" are "gym" and "mama". So are "GYM" and "fitness studio".
const LEAD = /^((nach|zu|zur|zum|in|ins|im|bei|beim|dem|der|die|das|den|mein|meine|meiner|meinem|meinen)\s+)+/
const letters = (text: string) => text.toLowerCase().trim().replace(LEAD, '').replace(/[^a-zäöüß]/g, '')

/** The saved place that the whole of `text` names. Without an address if SAVED_PLACES should have it and does not. */
export function savedPlace(text: string): { name: string; say: string; address?: string } | undefined {
  const asked = letters(text)
  const place = PLACES.find(({ names }) => names.some((name) => letters(name) === asked))
  if (!place) return
  let { address } = place
  if (!address)
    try {
      const secret = JSON.parse(process.env.SAVED_PLACES || '{}')?.[place.name]
      if (typeof secret === 'string') address = secret
    } catch {
      console.error('SAVED_PLACES is not valid JSON') // never its content
    }
  return { name: place.name, say: place.say, address }
}
