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
  ignores: [
    'dist',
    '**/*.md',
    '.edgeone',
  ],
})
