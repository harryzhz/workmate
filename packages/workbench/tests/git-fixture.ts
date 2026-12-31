import { execFileSync } from 'node:child_process'

// Use a synthetic identity for this command only, without writing Git config.
export function git(cwd: string, args: readonly string[]): string {
  const identity = ['-c', 'user.name=Demo Tester', '-c', 'user.email=demo@example.com']
  return execFileSync('git', ['-C', cwd, ...identity, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5_000,
  }).trim()
}
