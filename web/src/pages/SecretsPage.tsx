import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { isSecretName } from '../../../shared/expressions.ts';
import type { SecretInfo } from '../../../shared/types.ts';
import { api, RequestError } from '../api.ts';
import { ErrorNotice, Loading } from '../components.tsx';
import { formatTime } from '../format.ts';
import { useActionError } from '../live.ts';

export function SecretsPage() {
  const [secrets, setSecrets] = useState<SecretInfo[] | null>(null);
  const [loadError, setLoadError] = useState<RequestError | null>(null);
  const [error, setError] = useActionError();
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const valueInput = useRef<HTMLInputElement>(null);

  const load = useCallback(() => api.listSecrets().then(setSecrets, setLoadError), []);
  useEffect(() => void load(), [load]);

  const trimmed = name.trim();
  const exists = !!secrets?.some((s) => s.name === trimmed);
  const nameProblem = trimmed && !isSecretName(trimmed) ? 'Use letters, digits and "_", starting with a letter or "_".' : null;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    // `saving`: the button stays focusable during the request, so a second press lands here.
    if (saving || !trimmed || nameProblem || !value) return;
    setSaving(true);
    setError(null);
    setSaved(null);
    try {
      await api.setSecret(trimmed, value);
      setSaved(trimmed);
      setName('');
      setValue('');
      // The emptied form disables its button, which would drop keyboard
      // focus; put it where the next secret starts instead.
      nameInput.current?.focus();
      await load();
    } catch (err) {
      setError(err as RequestError);
    } finally {
      setSaving(false);
    }
  };

  const remove = async (secret: SecretInfo) => {
    if (!window.confirm(`Delete the secret "${secret.name}"? Tasks that use it will fail until it is added again.`)) return;
    setError(null);
    setSaved(null);
    try {
      await api.deleteSecret(secret.name);
      await load();
    } catch (err) {
      setError(err as RequestError);
    }
  };

  return (
    <>
      <div className="page-head">
        <h1>Secrets</h1>
      </div>
      <p className="muted">
        Keep API keys and tokens here instead of typing them into a task. A task uses one by name, for example{' '}
        <code>{'Authorization: Bearer {{secrets.API_KEY}}'}</code>. Values are stored encrypted, are never shown again, and are blanked out
        of anything a task reports.
      </p>
      <ErrorNotice error={error} onDismiss={() => setError(null)} />

      <form className="card" onSubmit={submit}>
        <h2>{exists ? 'Replace a secret' : 'Add a secret'}</h2>
        <div className="task-row">
          <label className="field">
            <span className="field-label">Name</span>
            <input
              ref={nameInput}
              className="input mono"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="API_KEY"
              maxLength={64}
              spellCheck={false}
              autoComplete="off"
            />
          </label>
          <label className="field field-grow">
            <span className="field-label">Value</span>
            <input
              ref={valueInput}
              className="input mono"
              type="password"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              maxLength={8192}
              autoComplete="new-password"
            />
          </label>
          <button type="submit" className="btn btn-primary" disabled={!trimmed || !!nameProblem || !value} aria-disabled={saving || undefined}>
            {saving ? 'Saving…' : exists ? 'Replace' : 'Add secret'}
          </button>
        </div>
        <p className="small" role="status">
          {nameProblem ? (
            <span className="detail-error">{nameProblem}</span>
          ) : exists ? (
            <span className="muted">A secret with this name exists. Saving replaces its value.</span>
          ) : saved ? (
            <span className="muted">Saved “{saved}”.</span>
          ) : null}
        </p>
      </form>

      {!secrets ? (
        <Loading error={loadError} backLink={false} />
      ) : secrets.length === 0 ? (
        <p className="muted">No secrets yet.</p>
      ) : (
        <div className="card table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Use it as</th>
                <th>Last changed</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {secrets.map((secret) => (
                <tr key={secret.name}>
                  <td>
                    <span className="mono">{secret.name}</span>
                    {secret.readable ? null : <div className="detail-error small">Cannot be read with the current key. Save it again.</div>}
                  </td>
                  <td className="mono muted">{`{{secrets.${secret.name}}}`}</td>
                  <td className="nowrap">{formatTime(secret.updatedAt)}</td>
                  <td className="actions">
                    <button
                      className="btn"
                      onClick={() => {
                        setName(secret.name);
                        // The name is filled in; the new value is what is left to type.
                        valueInput.current?.focus();
                      }}
                    >
                      Replace
                    </button>
                    <button className="btn btn-quiet btn-danger" onClick={() => remove(secret)} aria-label={`Delete ${secret.name}`}>
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
