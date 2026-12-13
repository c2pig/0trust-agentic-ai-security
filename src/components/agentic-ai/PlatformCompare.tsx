import React, { useState } from 'react';

interface Row { call: string; tool: string; platform: 'allow' | 'deny'; ours: 'allow' | 'deny' | 'error' | null; outcome: string | null }
interface RunResponse { enabled: boolean; ok?: boolean; rows: Row[]; message?: string }

const verdict = (v: string | null) => (v === 'allow' ? 'Allowed' : v === 'deny' ? 'Blocked' : v === 'error' ? 'Error' : 'Not reached');

/**
 * Platform gateway vs our gateway (J08). The same agent, running on Agent Runtime with its own Agent Identity, makes the same
 * calls. The platform layer answers "may this agent call this endpoint"; our MCP gateway answers "is this call safe, for this
 * user, now". Shown only when the environment has the comparison agent turned on.
 */
export function PlatformCompare({ sessionId }: { sessionId: string }) {
  const [busy, setBusy] = useState(false);
  const [data, setData] = useState<RunResponse | null>(null);
  const run = async () => {
    setBusy(true);
    try {
      const res = await fetch('/api/agentic-ai/platform-run', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Session-Id': sessionId }, body: JSON.stringify({ session_id: sessionId }) });
      setData((await res.json()) as RunResponse);
    } catch {
      setData({ enabled: true, ok: false, rows: [], message: 'The comparison could not be started.' });
    } finally {
      setBusy(false);
    }
  };
  return (
    <details className="agentic-platform-compare" data-focus="platform-compare">
      <summary>Compare: platform gateway vs our gateway</summary>
      <p>
        An agent on Google's Agent Runtime makes the same calls twice over. The platform gateway only decides whether this agent may reach an endpoint. Our MCP gateway decides whether the call is safe for this user right now.
      </p>
      <button type="button" className="btn btn-primary" disabled={busy} onClick={run}>{busy ? 'Running the agent…' : 'Run the comparison'}</button>
      {data && !data.enabled && <p role="status">The comparison agent is not turned on in this environment.</p>}
      {data?.message && <p role="alert">{data.message}</p>}
      {data?.enabled && data.rows.length > 0 && (
        <table className="data-table" style={{ marginTop: 10 }}>
          <thead><tr><th>Call</th><th>Platform gateway</th><th>Our MCP gateway</th></tr></thead>
          <tbody>
            {data.rows.map((r, i) => (
              <tr key={`${r.call}-${i}`}>
                <td>{r.call}</td>
                <td className={r.platform === 'deny' ? 'is-blocked' : 'is-allowed'}>{verdict(r.platform)}</td>
                <td className={r.ours === 'deny' ? 'is-blocked' : r.ours === 'allow' ? 'is-allowed' : ''}>{verdict(r.ours)}{r.outcome ? ` (${r.outcome})` : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </details>
  );
}
