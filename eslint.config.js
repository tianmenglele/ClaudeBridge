const globals = require('globals');

module.exports = [
  {
    ignores: [
      'node_modules/**',
      'build/**',
      'desktop/**',
      'work/**',
      'WebView2Runtime/**',
      'winapp/**',
      '.agents/**',
      '.cursor/**',
      'server/public/vendor/**',
      'server/public/wizard-*.js',
    ],
  },
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
    rules: {
      'no-undef': 'error',
      'no-unused-vars': 'off',
      'no-empty': 'off',
    },
  },
  {
    files: ['server/public/claudebridge-*.js', 'server/public/aionui-media-enhance.js', 'server/public/aionui-quota-widget.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'script',
      globals: {
        ...globals.browser,
        chrome: 'readonly',
      },
    },
    rules: {
      'no-undef': 'error',
      'no-unused-vars': 'off',
      'no-empty': 'off',
    },
  },
];
