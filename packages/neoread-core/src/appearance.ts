export const defaultAppearance = "sage";
export const appearances = ["light", "sage", "sepia", "dark", "system"] as const;
export type Appearance = (typeof appearances)[number];
export type PaletteMode = Exclude<Appearance, "system">;

export function isAppearance(value: unknown): value is Appearance {
  return (appearances as readonly unknown[]).includes(value);
}

/** Older settings stored only a mode, or represented paper as light + sepia. */
export function preferredAppearance(settings: {
  appearance?: unknown;
  mode?: unknown;
}): Appearance {
  const { appearance, mode } = settings;
  if (appearance === "light" && mode === "sepia") return "sepia";
  if (isAppearance(appearance)) return appearance;
  return isAppearance(mode) && mode !== "system" ? mode : defaultAppearance;
}
