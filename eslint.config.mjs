import github from 'eslint-plugin-github'

const {recommended, typescript} = github.getFlatConfigs()

export default [
  {ignores: ['dist/', 'lib/', 'node_modules/']},
  recommended,
  ...typescript,
  {
    files: ['src/**/*.ts'],
    languageOptions: {
      parserOptions: {project: './tsconfig.json'}
    },
    rules: {
      // TypeScript already reports undefined names and unresolved modules, and
      // the import plugin cannot resolve packages that only publish `exports`
      // (such as octokit)
      'no-undef': 'off',
      'import/no-unresolved': 'off',
      // This action is English only, there is no translation of log messages
      'i18n-text/no-en': 'off',
      'eslint-comments/no-use': 'off',
      // `import * as core from '@actions/core'` is the documented usage
      'import/no-namespace': 'off',
      'no-console': 'off',
      // Allow Windows checkouts with CRLF line endings
      'prettier/prettier': ['error', {endOfLine: 'auto'}],

      '@typescript-eslint/array-type': ['error', {default: 'array'}],
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/consistent-type-assertions': 'error',
      '@typescript-eslint/explicit-function-return-type': [
        'error',
        {allowExpressions: true}
      ],
      '@typescript-eslint/explicit-member-accessibility': [
        'error',
        {accessibility: 'no-public'}
      ],
      '@typescript-eslint/no-extraneous-class': 'error',
      '@typescript-eslint/no-for-in-array': 'error',
      '@typescript-eslint/no-inferrable-types': 'error',
      '@typescript-eslint/no-non-null-assertion': 'warn',
      '@typescript-eslint/no-unnecessary-qualifier': 'error',
      '@typescript-eslint/no-unnecessary-type-assertion': 'error',
      '@typescript-eslint/no-useless-constructor': 'error',
      '@typescript-eslint/prefer-for-of': 'warn',
      '@typescript-eslint/prefer-function-type': 'warn',
      '@typescript-eslint/prefer-includes': 'error',
      '@typescript-eslint/prefer-string-starts-ends-with': 'error',
      '@typescript-eslint/promise-function-async': 'error',
      '@typescript-eslint/require-array-sort-compare': 'error',
      '@typescript-eslint/restrict-plus-operands': 'error',
      '@typescript-eslint/unbound-method': 'error'
    }
  }
]
