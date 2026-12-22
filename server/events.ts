import type express from "express";

export type WorkspaceEventType = "workspace" | "note-chat";

export class WorkspaceEventBus {
  private clients = new Set<express.Response>();
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  get clientCount() {
    return this.clients.size;
  }

  subscribe(res: express.Response) {
    if (this.closed) {
      res.status(503).end();
      return;
    }
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();
    res.write(": connected\n\n");

    this.clients.add(res);
    this.ensureHeartbeat();

    const cleanup = () => {
      this.clients.delete(res);
      if (!this.clients.size && this.heartbeat) {
        clearInterval(this.heartbeat);
        this.heartbeat = null;
      }
    };
    res.on("close", cleanup);
    res.on("error", cleanup);
  }

  emit(event: WorkspaceEventType, payload: unknown) {
    if (this.closed || !this.clients.size) return;
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of [...this.clients]) {
      if (client.writableEnded || client.destroyed) {
        this.clients.delete(client);
        continue;
      }
      try {
        client.write(frame);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  private ensureHeartbeat() {
    if (this.heartbeat || this.closed) return;
    this.heartbeat = setInterval(() => {
      for (const client of [...this.clients]) {
        if (client.writableEnded || client.destroyed) {
          this.clients.delete(client);
          continue;
        }
        try {
          client.write(": ping\n\n");
        } catch {
          this.clients.delete(client);
        }
      }
    }, 25_000);
    this.heartbeat.unref?.();
  }

  close() {
    this.closed = true;
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
    for (const client of [...this.clients]) {
      try {
        client.end();
      } catch {
        // Ignore already-closed client sockets.
      }
    }
    this.clients.clear();
  }
}
