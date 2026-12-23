import antfu from '@antfu/eslint-config'

export default antfu({
  vue: true,
  unocss: true,
  typescript: true,
  rules: {
    '@typescript-eslint/consistent-type-imports': 'off',
    'ts/consistent-type-imports': 'off',
    'test/prefer-lowercase-title': 'off',
  },
  settings: {
    unocss: {
      configPath: 'apps/web/uno.config.ts',
    },
  },
  ignores: [
    'dist',
    'apps/web/dist',
    'apps/server/dist',
    'packages/cli/dist',
    'apps/server/.wrangler',
    'apps/server/worker-configuration.d.ts',
    'apps/android/**/build',
    'apps/android/.gradle',
    'apps/android/.kotlin',
    'apps/android/gradle',
    'apps/ios/build',
    'apps/ios/.build',
    'apps/ios/*.xcodeproj',
    'apps/macos/build',
    'apps/macos/.build',
    'apps/macos/*.xcodeproj',
    '**/Assets.xcassets/**',
    '**/*.md',
    '.edgeone',
  ],
})
