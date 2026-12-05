declare module 'cloudflare:workers' {
  export const env: {
    MANAGEMENT_API?: { fetch(request: Request): Promise<Response> };
  };
}
