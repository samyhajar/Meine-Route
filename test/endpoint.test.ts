import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import { SkillRequestSignatureVerifier } from 'ask-sdk-express-adapter'
import { POST } from '../app/api/alexa/route.ts'

const SKILL_ID = 'amzn1.ask.skill.49d20f9f-baab-4176-917e-7e6572715b4f'

// Odd indentation on purpose: the route must verify these exact bytes, not a re-serialised copy.
const body = ({ applicationId = SKILL_ID, timestamp = new Date().toISOString() } = {}) =>
  JSON.stringify(
    {
      version: '1.0',
      context: { System: { application: { applicationId } } },
      request: { type: 'IntentRequest', requestId: 'r1', timestamp, locale: 'de-DE', intent: { name: 'AMAZON.HelpIntent' } },
    },
    null,
    3,
  )
const post = (text: string, headers: Record<string, string> = {}) =>
  POST(new Request('https://example.test/api/alexa', { method: 'POST', body: text, headers }))

// Nobody but Amazon can sign a request, so the later checks are tested with the signature check stubbed here in the test.
const trustSignature = () => mock.method(SkillRequestSignatureVerifier.prototype, 'verify', async () => {})
const quiet = () => mock.method(console, 'warn', () => {})

afterEach(() => mock.restoreAll())

test('an unsigned POST gets HTTP 400', async () => {
  quiet()
  assert.equal((await post(body())).status, 400)
})

test('a POST with a forged signature gets HTTP 400', async () => {
  quiet()
  const forged = { SignatureCertChainUrl: 'https://evil.example/echo.api/cert.pem', 'Signature-256': 'AAAA' }
  assert.equal((await post(body(), forged)).status, 400)
})

test('a body that is not JSON gets HTTP 400', async () => {
  quiet()
  trustSignature()
  assert.equal((await post('not json')).status, 400)
})

test('the signature is checked against the raw body and plain-object headers', async () => {
  const verify = trustSignature()
  const raw = body()
  await post(raw, { 'Signature-256': 'AAAA' })
  const [checkedBody, checkedHeaders] = verify.mock.calls[0].arguments
  assert.equal(checkedBody, raw)
  assert.equal(Object.getPrototypeOf(checkedHeaders), Object.prototype)
  assert.equal(checkedHeaders?.['signature-256'], 'AAAA')
})

test('a stale timestamp gets HTTP 400', async () => {
  quiet()
  trustSignature()
  const stale = new Date(Date.now() - 5 * 60_000).toISOString()
  assert.equal((await post(body({ timestamp: stale }))).status, 400)
})

test('a request for another skill gets HTTP 400', async () => {
  quiet()
  trustSignature()
  assert.equal((await post(body({ applicationId: 'amzn1.ask.skill.someone-elses' }))).status, 400)
})

test('a verified request for this skill gets the Alexa response', async () => {
  trustSignature()
  const res = await post(body())
  assert.equal(res.status, 200)
  const { version, response } = await res.json()
  assert.equal(version, '1.0')
  assert.equal(response.shouldEndSession, false)
  assert.match(response.outputSpeech.ssml, /^<speak>Wohin möchtest du\?/)
})
