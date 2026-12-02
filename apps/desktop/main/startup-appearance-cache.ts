import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { nativePalette, type NativePalette } from "./native-palette";
const filename = "startup-appearance.json";

/** A tiny local hint; authoritative reader settings still come from the library. */
export function readStartupAppearance(directory: string): NativePalette {
  let fd: number | undefined;
  try {
    fd = openSync(join(directory, filename), "r");
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 256) return nativePalette(null);
    return nativePalette(JSON.parse(readFileSync(fd, "utf8")));
  } catch {
    return nativePalette(null);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

let pending = Promise.resolve();
export function saveStartupAppearance(directory: string, palette: NativePalette) {
  // Serialize changes so an older write cannot replace the user's latest choice.
  pending = pending
    .catch(() => {})
    .then(async () => {
      await mkdir(directory, { recursive: true });
      const target = join(directory, filename);
      const temporary = `${target}.tmp`;
      await writeFile(temporary, JSON.stringify(palette), {
        mode: 0o600,
      });
      await rename(temporary, target);
    });
  return pending;
}
