import { SkillRequestSignatureVerifier, TimestampVerifier } from 'ask-sdk-express-adapter'
import type { RequestEnvelope } from 'ask-sdk-model'
import { handle } from '../../../lib/skill.ts'

export const runtime = 'nodejs'

const SKILL_ID = 'amzn1.ask.skill.49d20f9f-baab-4176-917e-7e6572715b4f'

// Created once per server instance, so Amazon's signing certificate is downloaded once and then cached.
const signature = new SkillRequestSignatureVerifier()
const timestamp = new TimestampVerifier()

export async function POST(req: Request): Promise<Response> {
  let envelope: RequestEnvelope
  try {
    // The signature covers these exact bytes, so verify the raw text and parse it only afterwards.
    const body = await req.text()
    await signature.verify(body, Object.fromEntries(req.headers))
    await timestamp.verify(body)
    envelope = JSON.parse(body)
    if (envelope.context.System.application.applicationId !== SKILL_ID) throw new Error('Request is for another skill')
  } catch (err) {
    console.warn('Rejected a request to /api/alexa:', String(err))
    return new Response('Bad Request', { status: 400 })
  }
  return Response.json(await handle(envelope))
}
