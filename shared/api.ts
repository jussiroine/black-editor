/** Request header every mutating /api call must carry (CSRF defence). */
export const CSRF_HEADER = 'X-Requested-With';
export const CSRF_VALUE = 'black-editor';

/** Error code the API returns (503) until the GitHub App is created and installed. */
export const ERR_GITHUB_APP_NOT_CONFIGURED = 'github-app-not-configured';

export const SETUP_PATH = '/setup/github-app';
