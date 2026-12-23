import { presetYunlefun } from '@yunlefun/ui/unocss'
import {
  defineConfig,
  presetIcons,
  presetWind4,
  transformerDirectives,
  transformerVariantGroup,
} from 'unocss'

export default defineConfig({
  content: {
    pipeline: {
      include: [
        /\.(vue|svelte|[jt]sx|mdx?|astro|elm|php|phtml|html)($|\?)/,
        'src/features/todos/view-theme.ts',
        'src/features/todos/use-checklist-reorder.ts',
        'src/features/sync/tags.ts',
      ],
    },
  },
  presets: [
    presetWind4({
      preflights: { reset: true },
    }),
    presetYunlefun(),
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
