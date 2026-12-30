import { compileStreamingApps } from './sandbox.js'

export { compileStreamingApps }
export type StreamingAppsFrame = Extract<ReturnType<typeof compileStreamingApps>, { kind: 'streaming' }>
