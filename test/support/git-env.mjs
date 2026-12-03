// A caller may run the suite from a Git hook with GIT_DIR or GIT_INDEX_FILE
// pointing to the real checkout. Fixtures must address only their own repository.
export function fixtureGitEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return {
    ...env,
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TEMPLATE_DIR: '',
    GIT_NO_LAZY_FETCH: '1',
    LC_ALL: 'C',
  };
}

/**
 * Builds a fixture Git environment with a controlled temporary user global config file
 * (e.g. testing `core.autocrlf=true`, `safe.directory`, `core.excludesFile`, or clean/smudge filters — R406).
 */
export function fixtureUserConfigEnv(globalConfigPath) {
  const env = fixtureGitEnv();
  env.GIT_CONFIG_GLOBAL = globalConfigPath;
  return env;
}
