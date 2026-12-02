declare module 'sidecar_sdk' {
  export class Response {
    constructor(
      body: string | Uint8Array,
      options?: { status?: number; contentType?: string; headers?: Record<string, string> },
    );
  }

  export class SidecarApp {
    config: {
      conversationId?: string;
      [key: string]: unknown;
    };
    page(route: string, handler: (data: Record<string, unknown>) => string | Response | Promise<string | Response>): void;
    api(
      route: string,
      handler: (data: Record<string, unknown>) => unknown,
      method?: 'GET' | 'POST' | 'PUT' | 'DELETE',
    ): void;
    run(): void;
  }
}
