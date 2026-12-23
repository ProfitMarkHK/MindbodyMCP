import { rmSync } from 'node:fs';

const RETRY_DELAY_MS = 100;
const MAX_TRIES = 50;

export async function removeOnceReleased(directory: string): Promise<void> {
  for (let tries = 1; ; tries += 1) {
    try {
      rmSync(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EBUSY' || tries === MAX_TRIES) throw error;
      await Bun.sleep(RETRY_DELAY_MS);
    }
  }
}
