// Keep a measurement together on the canvas, including its thousands separators and unit.
export function snapshotRows(lines: string[], fits: (row: string) => boolean): string[] {
  const rows: string[] = []
  for (const line of lines) {
    let row = ''
    const append = (part: string) => {
      if (part === '\n' || (row && !/^[。，、！；）]$/.test(part) && !fits(row + part))) {
        rows.push(row)
        row = ''
      }
      if (part !== '\n') row += part
    }
    for (const [part] of line.matchAll(/\d+(?:[,:.]\d+)*(?: ?(?:条\/秒|万条|万|条|组|分钟|秒))?|[\s\S]/gu)) {
      if (part.length > 1 && !fits(part)) {
        for (const char of part) append(char)
      } else append(part)
    }
    rows.push(row, '')
  }
  return rows
}
