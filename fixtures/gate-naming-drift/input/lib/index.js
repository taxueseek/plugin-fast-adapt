export const name = 'fixture'
export const inject = ['tools']
export function apply(ctx) {
  ctx.tools.register({ name: 'fixture_query', description: 'x', parameters: { type: 'object', properties: {} }, async execute() { return {} } })
}
