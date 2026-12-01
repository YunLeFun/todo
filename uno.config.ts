import { presetYunlefun } from '@yunlefun/ui/unocss'
import {
  defineConfig,
  presetIcons,
  presetWind4,
  transformerDirectives,
  transformerVariantGroup,
} from 'unocss'

export default defineConfig({
  rules: [
    [
      /^z-ylf-(base|sticky|overlay|modal|popover|tooltip|toast)$/,
      ([, name]) => ({ 'z-index': `var(--ylf-z-${name})` }),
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
