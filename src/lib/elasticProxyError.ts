export type ElasticProxyErrorKind = 'redirect' | 'rejected' | 'http-error' | 'network' | 'timeout' | 'invalid-response';

export class ElasticProxyError extends Error {
  override readonly name = 'ElasticProxyError';
  readonly kind: ElasticProxyErrorKind;
  readonly status?: number;

  constructor(message: string, kind: ElasticProxyErrorKind, status?: number, options?: ErrorOptions) {
    super(message, options);
    this.kind = kind;
    this.status = status;
  }

  get isProxyFailure(): boolean {
    return this.kind !== 'rejected';
  }
}

export const elasticProxyCaptureContext = (error: ElasticProxyError, siteId: string) => ({
  tags: {
    site_id: siteId,
    elastic_proxy_error: error.kind,
    ...(error.status ? { http_status: String(error.status) } : {}),
  },
  fingerprint: ['elastic-proxy', siteId, error.kind],
});
