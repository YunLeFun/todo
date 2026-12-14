import type { YunlefunPreset } from '@yunlefun/ui/unocss'
import type { Preset, Rule } from 'unocss'
import { presetYunlefun } from '@yunlefun/ui/unocss'
import {
  defineConfig,
  presetIcons,
  presetWind4,
  transformerDirectives,
  transformerVariantGroup,
} from 'unocss'

/**
 * Bridge `@yunlefun/ui`'s Wind3-oriented preset to UnoCSS Wind4:
 * - Maps `theme.borderRadius` -> `theme.radius` and `theme.fontFamily` -> `theme.font`.
 * - Lifts static `shadow-*` rules into Wind4's native `theme.shadow` so `shadow-*` and `ring-*` compose cleanly.
 * - Generates `z-*` rules dynamically from `theme.zIndex`.
 */
function adaptYunlefunForWind4(preset: YunlefunPreset): Preset {
  const shadowTheme: Record<string, string> = {}
  const keptRules: Rule[] = []

  for (const [matcher, declaration] of preset.rules) {
    if (
      matcher.startsWith('shadow-')
      && Object.keys(declaration).length === 1
      && typeof declaration['box-shadow'] === 'string'
    ) {
      shadowTheme[matcher.slice('shadow-'.length)] = declaration['box-shadow']
    }
    else {
      keptRules.push([matcher, declaration])
    }
  }

  const zIndexRules: Rule[] = Object.entries(preset.theme.zIndex).map(
    ([name, value]) => [
      `z-${name}`,
      { 'z-index': value },
    ],
  )

  return {
    name: `${preset.name}-wind4-adapter`,
    rules: [
      ...keptRules,
      ...zIndexRules,
    ],
    theme: {
      colors: preset.theme.colors,
      radius: { ...preset.theme.borderRadius },
      font: { ...preset.theme.fontFamily },
      shadow: shadowTheme,
    },
  }
}

export default defineConfig({
  content: {
    pipeline: {
      include: [
        /\.(vue|svelte|[jt]sx|mdx?|astro|elm|php|phtml|html)($|\?)/,
        'src/features/todos/view-theme.ts',
        'src/features/sync/categories.ts',
      ],
    },
  },
  presets: [
    presetWind4({
      preflights: { reset: true },
    }),
    adaptYunlefunForWind4(presetYunlefun()),
    presetIcons({
      scale: 1,
      extraProperties: {
        'display': 'inline-block',
        'vertical-align': '-0.15em',
      },
    }),
  ],
  transformers: [
    transformerDirectives(),
    transformerVariantGroup(),
  ],
})
