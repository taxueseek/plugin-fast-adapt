export const name = 'fixture-lifecycle-managed-and-cli'

export function apply(ctx) {
  ctx.on('ready', () => {})
}

export function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => resolve(''))
  })
}
