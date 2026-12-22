import type { LocalnetCommand, LocalnetResult } from './protocol.ts';
import { clearVerificationInput } from './validation.ts';

/** File reads belong to the UI operation that requested them, before any Worker command exists. */
export type LocalnetUiCommand = LocalnetCommand | (() => Promise<LocalnetCommand>);

export async function runLocalnetUiCommand(
  input: LocalnetUiCommand,
  current: () => boolean,
  request: (command: LocalnetCommand) => Promise<LocalnetResult>,
): Promise<LocalnetResult | undefined> {
  let command: LocalnetCommand | undefined = typeof input !== 'function' && input.type === 'backup.verify' ? input : undefined;
  try {
    if (!current()) return undefined;
    command = typeof input === 'function' ? await input() : input;
    if (!current()) return undefined;
    return await request(command);
  } finally {
    if (command?.type === 'backup.restore') command.bytes.fill(0);
    else if (command?.type === 'backup.verify') clearVerificationInput(command);
  }
}
