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
      ],
    },
  },
  rules: [
    [
      /^z-ylf-(base|sticky|overlay|modal|popover|tooltip|toast)$/,
      ([, name]) => ({ 'z-index': `var(--ylf-z-${name})` }),
    ],
    [
      'font-heading',
      { 'font-family': 'var(--ylf-font-heading)' },
    ],
    [
      'rounded-r-ylf-pill',
      {
        'border-top-right-radius': 'var(--ylf-radius-pill)',
        'border-bottom-right-radius': 'var(--ylf-radius-pill)',
      },
    ],
  ],
  presets: [
    presetWind4({
      preflights: { reset: true },
    }),
    presetYunlefun(),
    presetIcons({
      scale: 1.15,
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
