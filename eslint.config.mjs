import firebaseRulesPlugin from '@firebase/eslint-plugin-security-rules';

export default [
  {
    ignores: ['dist/**/*', 'node_modules/**/*', 'pcil_data/**/*'],
  },
  firebaseRulesPlugin.configs['flat/recommended'],
];
