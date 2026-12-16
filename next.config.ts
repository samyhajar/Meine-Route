import type { NextConfig } from 'next'

const config: NextConfig = {
  serverExternalPackages: ['ask-sdk-core', 'ask-sdk-express-adapter'],
}

export default config
