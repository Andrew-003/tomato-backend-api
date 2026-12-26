export class MetricsRegistry {
  public ordersCreated = 0;
  public offersDispatched = 0;
  public offersAccepted = 0;
  public offersExpired = 0;
  public webhookRejections = 0;
  public webhookSucceeded = 0;
  public webhookDuplicates = 0;
  public sseRejectedLimit = 0;
  public requestsTotal = 0;
  public requests5xx = 0;

  snapshot() {
    return {
      requests_total: this.requestsTotal,
      requests_5xx: this.requests5xx,
      orders_created: this.ordersCreated,
      offers_dispatched: this.offersDispatched,
      offers_accepted: this.offersAccepted,
      offers_expired: this.offersExpired,
      webhook_succeeded: this.webhookSucceeded,
      webhook_duplicates: this.webhookDuplicates,
      webhook_rejections: this.webhookRejections,
      sse_rejected_limit: this.sseRejectedLimit,
    };
  }
}
