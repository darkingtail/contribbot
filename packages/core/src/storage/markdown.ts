/** Markdown table rendering shared by Todo records (core) and MCP tool output. */
export function markdownTable(headers: string[], rows: string[][]): string {
  const escape = (s: string) => s.replace(/\|/g, '\\|')
  const separator = headers.map(() => '---')
  const lines = [
    `| ${headers.map(escape).join(' | ')} |`,
    `| ${separator.join(' | ')} |`,
    ...rows.map(row => `| ${row.map(escape).join(' | ')} |`),
  ]
  return lines.join('\n')
}
