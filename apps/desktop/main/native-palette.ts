import {
  preferredAppearance,
  type Appearance,
} from "../../../packages/neoread-core/src/appearance";
import type { ReaderTheme } from "../../../packages/neoread-core/src/index";

export type NativePalette = { appearance: Appearance } & Pick<
  ReaderTheme, "systemLightMode" | "systemDarkContrast" | "pdfDarkContrast"
>;

/** Project untrusted preferences (or an older appearance-only cache) to native chrome. */
export function nativePalette(settings: unknown, choice?: Appearance): NativePalette {
  const values = (settings ?? {}) as Record<string, unknown>;
  return {
    appearance: preferredAppearance({
      appearance: choice ?? values.appearance,
      mode: values.mode,
    }),
    systemLightMode: values.systemLightMode === "sage" || values.systemLightMode === "sepia"
      ? values.systemLightMode : undefined,
    systemDarkContrast: values.systemDarkContrast === "high" ? "high" : undefined,
    pdfDarkContrast: values.pdfDarkContrast === "high" ? "high" : undefined,
  };
}

export function nativeThemeSource({ appearance }: NativePalette) {
  return appearance === "dark" || appearance === "system" ? appearance : "light";
}

const backgrounds = {
  light: "#ffffff", sage: "#F2F2F2", sepia: "#eeede7", dark: "#211e21", black: "#171717",
};

export function nativeWindowTone(palette: NativePalette, systemDark: boolean) {
  const follows = palette.appearance === "system";
  const mode = palette.appearance === "system"
    ? systemDark ? "dark" : palette.systemLightMode ?? "light"
    : palette.appearance;
  const contrast = follows ? palette.systemDarkContrast : palette.pdfDarkContrast;
  const tone = mode === "dark" && contrast === "high" ? "black" : mode;
  return { tone, background: backgrounds[tone] };
}
