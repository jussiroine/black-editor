import { ERR_GITHUB_APP_NOT_CONFIGURED, SETUP_PATH } from '@shared/api';
import { ApiError } from './api';

export function ErrorPanel({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  if (error instanceof ApiError && error.code === ERR_GITHUB_APP_NOT_CONFIGURED) {
    return (
      <div className="panel" role="alert">
        <h2>GitHub isn't connected yet</h2>
        <p>{error.message}.</p>
        <p>
          <a href={SETUP_PATH}>Set up the GitHub App</a> to read and publish notes.
        </p>
      </div>
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return (
    <div className="panel" role="alert">
      <h2>Something went wrong</h2>
      <p>{message}</p>
      {onRetry && (
        <button type="button" className="btn" onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  );
}
