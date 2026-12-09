/**
 * Typed IPC client used by VSCodium's `contrib/zerogravity` workbench views
 * to communicate with the local `@zerogravity/daemon` server over loopback HTTP/SSE.
 */
export interface DaemonPreviewResponse {
  brief: {
    prompt: string;
    estimatedTokens: number;
    tokensSavedByPreFlight: number;
    sections: Array<{ label: string; tokens: number; tokensSaved: number }>;
  };
  budgetStatus: {
    sessionUsed: number;
    sessionLimit: number;
    dayUsed: number;
    dayLimit: number;
    state: 'ok' | 'warning' | 'blocked';
  };
}

export class ZerogravityDaemonClient {
  private readonly baseUrl: string;

  /**
   * @param baseUrl Loopback URL the daemon reported on startup.
   * @param token   The daemon's auth token (the value given to it via ZEROGRAVITY_DAEMON_TOKEN).
   */
  constructor(baseUrl: string, private readonly token: string) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { Authorization: `Bearer ${this.token}`, ...extra };
  }

  async health(): Promise<{ ok: boolean; service: string; workspaceRoot: string }> {
    const res = await fetch(`${this.baseUrl}/health`, { headers: this.headers() });
    if (!res.ok) throw new Error(`Daemon health check failed (${res.status})`);
    return res.json();
  }

  async previewTask(payload: Record<string, unknown>): Promise<DaemonPreviewResponse> {
    const res = await fetch(`${this.baseUrl}/api/preview`, {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`Preview failed (${res.status})`);
    return res.json();
  }
}
