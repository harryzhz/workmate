import { dirname } from 'node:path'

// A parent API URL and token take precedence over even an explicit endpoint file.
// Only pass the fixture's own paths, credentials and session to the CLI.
export function loopbackCliEnv(fixture: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const dataDir =
    fixture.WORKMATE_DATA_DIR || (fixture.WORKMATE_ENDPOINT_FILE && dirname(fixture.WORKMATE_ENDPOINT_FILE))
  if (!dataDir) throw new Error('CLI fixture requires a temporary data directory or endpoint file')
  return {
    ...fixture,
    HOME: dataDir,
    USERPROFILE: dataDir,
    TMPDIR: dataDir,
    TMP: dataDir,
    TEMP: dataDir,
    WORKMATE_DATA_DIR: dataDir,
  }
}
