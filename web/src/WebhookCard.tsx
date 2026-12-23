// Turning a pipeline's webhook on and off, and showing the URL to call.

import { useState } from 'react';
import type { Pipeline } from '../../shared/types.ts';
import { api, type RequestError } from './api.ts';

export function WebhookCard({ pipeline, disabled, onError }: { pipeline: Pipeline; disabled?: boolean; onError: (error: RequestError | null) => void }) {
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const url = pipeline.webhookToken ? `${window.location.origin}/api/hooks/${pipeline.webhookToken}` : null;

  const change = async (enabled: boolean, regenerate = false) => {
    // The buttons stay focusable while saving (a disabled button would drop
    // keyboard focus), so a repeat press is ignored here.
    if (busy) return;
    setBusy(true);
    onError(null);
    try {
      // The page updates through the event stream.
      await api.setWebhook(pipeline.id, enabled, regenerate);
    } catch (err) {
      onError(err as RequestError);
    } finally {
      setBusy(false);
    }
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url!);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard access can be refused; the address is selectable in the box.
    }
  };

  return (
    <section className="card">
      <div className="card-head">
        <h2>Webhook trigger</h2>
        {url ? (
          <div className="head-actions">
            <button
              className="btn"
              disabled={disabled}
              aria-disabled={busy || undefined}
              onClick={() => {
                // Still focusable while a change is being saved, so check here.
                if (busy) return;
                if (window.confirm('Replace the webhook address? Anything still calling the current one will stop working.')) void change(true, true);
              }}
            >
              New address
            </button>
            <button className="btn btn-danger" disabled={disabled} aria-disabled={busy || undefined} onClick={() => change(false)}>
              Turn off
            </button>
          </div>
        ) : (
          <button className="btn" disabled={disabled} aria-disabled={busy || undefined} onClick={() => change(true)}>
            Turn on
          </button>
        )}
      </div>
      {url ? (
        <>
          <p className="muted small">
            A POST request to this address starts a run. Anyone who has the address can do that, so treat it like a password. A JSON body
            sent with the request is available to tasks as <code>{'{{trigger.body}}'}</code>.
          </p>
          <div className="copy-row">
            <input className="input mono" readOnly value={url} aria-label="Webhook address" onFocus={(e) => e.target.select()} />
            <button className="btn" onClick={copy}>
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          <pre className="code">{`curl -X POST ${url} \\\n  -H "Content-Type: application/json" \\\n  -d '{"orderId": 123}'`}</pre>
          <p className="muted small">
            The app only accepts connections from this computer unless it is started with HOST=0.0.0.0 (see the README).
          </p>
        </>
      ) : (
        <p className="muted">Off. Turn it on to get an address that starts a run whenever another system sends a request to it.</p>
      )}
    </section>
  );
}
