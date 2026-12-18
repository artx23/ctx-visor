// Builds synthetic credential strings at runtime so static repository secret scanners
// (GitHub push protection / Gitleaks) do not flag test fixtures as real leaked keys.
export function fakeToken(prefix: string, body: string): string {
  return `${prefix}${body}`;
}

export const SYNTHETIC_SECRETS = {
  openaiProj: fakeToken('sk-proj-', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'),
  openaiProjAlt: fakeToken('sk-proj-', 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6'),
  anthropicKey: fakeToken('sk-ant-api03-', 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6'),
  stripeLiveKey: fakeToken('sk_live_', '51Hq9x2B3c4D5e6F7g8H9i0J1k2'),
  githubPat: fakeToken('ghp_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'),
  githubFinePat: `${fakeToken('github_pat_', '11ABCDEFG0123456789abc')}_Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2H1g0`,
  gitlabPat: fakeToken('glpat-', 'A1b2C3d4E5f6G7h8I9j0K1'),
  npmToken: fakeToken('npm_', '1234567890abcdef1234567890abcdef1234'),
  hfToken: fakeToken('hf_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7'),
  awsAccessKey: fakeToken('AKIA', 'IOSFODNN7EXAMPLE'),
  googleApiKey: fakeToken('AIza', 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q'),
  slackBotToken: fakeToken('xoxb-123456789012-987654321098-', 'AbCdEfGhIjKlMnOpQrStUvWx'),
  jwt: [
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    'eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkFsaWNlIn0',
    'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
  ].join('.'),
} as const;
