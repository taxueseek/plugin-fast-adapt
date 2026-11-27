export const name = 'fixture-waterfall-delegated-next'
export const inject = []

export function apply(ctx: any, iot: any, processSelector: any) {
  ctx.on('llm/stream', (options: any, next: any) => {
    const intent = processSelector.take(options)
    const stream = iot.stream(options, next)
    if (intent === undefined) return stream
    return processSelector.handle(options, () => stream, intent)
  })
}
