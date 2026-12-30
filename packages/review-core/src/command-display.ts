/** 给人看的命令文本。只是显示用，执行始终用参数数组。 */
export function formatCommand(argv: readonly string[]): string {
  return argv
    .map((part) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(part) ? part : `'${part.replace(/'/g, `'\\''`)}'`))
    .join(' ');
}

/** 单个元素可能是提供方给出的完整命令行。多元素才是拆开的参数，显示时保留分界。 */
export function displayApprovalCommand(command: readonly string[] | null | undefined): string | null {
  if (!command?.length) return null;
  return command.length === 1 ? command[0]! : formatCommand(command);
}
