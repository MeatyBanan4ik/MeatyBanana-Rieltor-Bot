import { createHash } from 'node:crypto';
import { createProvider } from './providers/index.js';
import { makeFetcher } from './http.js';
import { matchesFilters } from './filters.js';

export function sourceScope(source) {
  return createHash('sha256').update(JSON.stringify([source.id,source.kind,source.searchUrls])).digest('hex');
}

export class Monitor {
  constructor({config,store,telegram,log=console,providerFactory=createProvider,fetcherFactory=makeFetcher,proxyPool=null}) {
    Object.assign(this,{config,store,telegram,log,providerFactory,fetcherFactory,proxyPool});
    this.health = new Map();
    this.busy = false;
  }
  settings() {
    const chatIds=[...new Set([...this.store.get('recipients',this.config.telegram.chatIds),...(this.config.telegram.adminChatIds??[])])].map(String);
    return {...this.config,...this.store.get('runtime',{}),telegram:{...this.config.telegram,chatIds}};
  }
  async scanSource(source, settings) {
    const health = this.health.get(source.id) ?? {};
    if (health.nextAttempt > Date.now()) return;
    const provider = this.providerFactory(source,{fetchPage:this.fetcherFactory({timeoutMs:settings.requestTimeoutMs,delayMs:source.requestDelayMs,connectTimeoutMs:this.config.proxy?.connectTimeoutMs,proxy:source.proxy===false?null:this.proxyPool?.route(source.id)}),log:this.log});
    try {
      const refs = await provider.discover();
      const candidates = this.store.register(sourceScope(source),source.id,refs,settings.firstRun);
      const visibleIds=new Set(refs.map(ref=>String(ref.id)));
      let failures=0,processed=0;
      for (const candidate of candidates.filter(c=>visibleIds.has(c.id)).slice(0,source.maxListings)) {
        try {
          const listing = await provider.hydrate({id:candidate.id,url:candidate.url});
          if (!listing?.id || !listing.url || !listing.title) throw new Error('Incomplete listing data');
          listing.source = source.id;
          listing.id = candidate.id;
          const current=this.settings();
          if(!current.sources.some(s=>s.enabled&&sourceScope(s)===sourceScope(source))) return;
          listing.searchScope=candidate.scope;
          const recipients = matchesFilters(listing,current.filters) ? current.telegram.chatIds : [];
          this.store.ingest(candidate,listing,recipients);
          processed++;
          await this.deliver();
        } catch(error) {
          failures++;
          this.log.warn(`[${source.id}] listing ${candidate.id}: ${error.message}`);
          if ([403,429].includes(error.status)) throw error;
        }
      }
      this.health.set(source.id,{checkedAt:Date.now(),found:refs.length,processed,failures,error:failures ? `Не удалось загрузить ${failures} объявлений; повторим` : null});
      this.log.info(`[${source.id}] found=${refs.length} processed=${processed} failed=${failures}`);
    } catch(error) {
      const failures = (health.consecutiveFailures ?? 0)+1;
      const backoff = Math.max(error.retryAfter*1000 || 0,Math.min(3600000,settings.pollIntervalSeconds*1000*2**Math.min(failures,5)));
      this.health.set(source.id,{...health,checkedAt:Date.now(),error:error.message,consecutiveFailures:failures,nextAttempt:Date.now()+backoff});
      this.log.warn(`[${source.id}] ${error.message}; retry in ${Math.ceil(backoff/1000)}s`);
    }
  }
  async deliver() {
    if(this.delivering || this.store.get('paused',false) || this.telegramNextAttempt>Date.now()) return;
    this.delivering=true;
    try {
    for (const row of this.store.pending(this.settings().maxDeliveriesPerCycle)) {
      if(this.store.get('paused',false)) break;
      const settings=this.settings();
      // Recheck authorization and current filters before a queued send.
      const activeSource=settings.sources.find(s=>s.enabled&&s.id===row.source);
      if (!activeSource || (row.listing.searchScope && sourceScope(activeSource)!==row.listing.searchScope) ||
        !settings.telegram.chatIds.map(String).includes(row.chat_id) || !matchesFilters(row.listing,settings.filters)) {
        this.store.updateDelivery(row,{status:'skipped'}); continue;
      }
      try {
        await this.telegram.sendListing(row.chat_id,row.listing,{progress:row.progress,onProgress:progress=>this.store.updateDelivery(row,{progress})});
        this.store.updateDelivery(row,{status:'sent',error:null});
      } catch(error) {
        const attempts=row.attempts+1;
        const unknown=error.deliveryUnknown;
        const permanent=[400,401,403,404].includes(error.code ?? error.status ?? error.errorCode) && !error.transient;
        this.store.updateDelivery(row,{status:unknown ? 'unknown' : permanent ? 'failed' : 'pending',attempts,error:error.message,
          next_attempt:Date.now()+Math.max(error.retryAfter*1000 || 0,Math.min(3600000,15000*2**Math.min(attempts,8)))});
        this.log.warn(`[telegram] chat=${row.chat_id} listing=${row.id}: ${error.message}`);
        if (error.retryAfter) { this.telegramNextAttempt=Date.now()+error.retryAfter*1000;break; }
      }
    }
    } finally { this.delivering=false; }
  }
  async tick({scan=true}={}) {
    if(this.busy) return;
    this.busy=true;
    try {
      const settings=this.settings();
      if (scan && !this.store.get('paused',false)) await Promise.all(settings.sources.filter(s=>s.enabled).map(s=>this.scanSource(s,settings)));
      if (!this.store.get('paused',false)) await this.deliver();
    } finally { this.busy=false; }
  }
}
