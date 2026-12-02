import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  readStartupAppearance,
  saveStartupAppearance,
} from "./startup-appearance-cache";

it("persists the last chosen appearance and falls back safely for missing/corrupt cache", async () => {
  const directory = await mkdtemp(join(tmpdir(), "neoread-startup-theme-"));
  try {
    expect(readStartupAppearance(directory).appearance).toBe("sage");
    await Promise.all([
      saveStartupAppearance(directory, { appearance: "dark" }),
      saveStartupAppearance(directory, { appearance: "light" }),
    ]);
    expect(readStartupAppearance(directory).appearance).toBe("light");
    expect(
      JSON.parse(
        await readFile(join(directory, "startup-appearance.json"), "utf8"),
      ),
    ).toEqual({ appearance: "light" });
    const system = { appearance: "system", systemLightMode: "sage", systemDarkContrast: "high" } as const;
    await saveStartupAppearance(directory, system);
    expect(readStartupAppearance(directory)).toEqual(system);
    await writeFile(join(directory, "startup-appearance.json"), "broken");
    expect(readStartupAppearance(directory).appearance).toBe("sage");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
